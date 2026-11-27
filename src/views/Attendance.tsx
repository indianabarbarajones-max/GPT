import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CalendarDays, Check, ClipboardCheck, Clock3, History, Plus } from 'lucide-react';
import type {
  AttendanceChange, AttendanceEntry, AttendanceSession, AttendanceStatus, Student, ViewProps,
} from '../../shared/types';
import { EmptyState, Field } from '../components/ui';
import { request, today } from '../lib';
import './attendance.css';

const tabs = [
  { id: 'register', label: 'Registrar chamada', icon: ClipboardCheck },
  { id: 'history', label: 'Histórico', icon: History },
] as const;
type Tab = typeof tabs[number]['id'];
type Mark = AttendanceStatus | null;
type RosterRow = { id: string; name: string; extra: boolean; mark: Mark };
type DayResult = { date: string; sessions: AttendanceSession[] };

const marks: { value: Mark; label: string }[] = [
  { value: 'present', label: 'Presente' },
  { value: 'absent', label: 'Falta' },
  { value: null, label: 'Sem marcação' },
];
const dateFormat = new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const dateLabel = (date: string) => dateFormat.format(new Date(date + 'T12:00:00Z'));
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Não foi possível concluir. Tente novamente.';
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'pt-BR');
const occurrence = (session: AttendanceSession) => [session.classId, session.date, session.startTime].join('/');
const classLabel = (session: AttendanceSession) => [session.startTime, session.title, session.instructor].filter(Boolean).join(' · ');
const getDay = (date: string, signal?: AbortSignal) =>
  request<AttendanceSession[]>('/api/attendance?' + new URLSearchParams({ date }), { signal });

function ClassInfo({ session }: { session: AttendanceSession }) {
  return <p className="attendance-class-info">
    <time dateTime={session.date}>{dateLabel(session.date)}</time>
    <span><Clock3 size={14} aria-hidden="true" /><time dateTime={session.startTime}>{session.startTime}</time></span>
    {session.instructor && <span>Com {session.instructor}</span>}
  </p>;
}

export default function Attendance({ state, notify, refresh }: ViewProps) {
  const [tab, setTab] = useState<Tab>('register');
  const [date, setDate] = useState(today);
  const [classId, setClassId] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void refresh?.().catch(() => { /* The attendance endpoints report their own errors. */ });
  }, [refresh]);

  function keyboardTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let target: Tab;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': target = tabs[1 - index].id; break;
      case 'Home': target = tabs[0].id; break;
      case 'End': target = tabs[1].id; break;
      default: return;
    }
    event.preventDefault();
    setTab(target);
    document.getElementById('attendance-tab-' + target)?.focus();
  }

  function openSession(session: AttendanceSession) {
    setDate(session.date);
    setClassId(session.classId);
    setTab('register');
    document.getElementById('attendance-tab-register')?.focus();
  }

  return <>
    <div className="page-heading attendance-heading">
      <div>
        <h1 className="page-title">Chamada</h1>
        <p className="page-subtitle">Registre quem participou de cada aula e consulte as presenças por data e horário.</p>
      </div>
    </div>
    <div className="attendance-tabs" role="tablist" aria-label="Áreas da chamada">
      {tabs.map(({ id, label, icon: Icon }, index) => <button
        type="button"
        key={id}
        id={'attendance-tab-' + id}
        role="tab"
        aria-selected={tab === id}
        aria-controls={'attendance-panel-' + id}
        tabIndex={tab === id ? 0 : -1}
        onClick={() => setTab(id)}
        onKeyDown={event => keyboardTab(event, index)}
      ><Icon size={16} aria-hidden="true" />{label}</button>)}
    </div>
    <section id="attendance-panel-register" role="tabpanel" aria-labelledby="attendance-tab-register" hidden={tab !== 'register'}>
      <AttendanceRegister
        date={date}
        classId={classId}
        students={state.students}
        notify={notify}
        busy={saving}
        setBusy={setSaving}
        onDateChange={value => { setDate(value); setClassId(''); }}
        onClassChange={setClassId}
      />
    </section>
    <section id="attendance-panel-history" role="tabpanel" aria-labelledby="attendance-tab-history" hidden={tab !== 'history'}>
      {tab === 'history' && <AttendanceHistory students={state.students} saving={saving} openSession={openSession} />}
    </section>
  </>;
}

interface RegisterProps {
  date: string;
  classId: string;
  students: Student[];
  notify: (message: string) => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
  onDateChange: (date: string) => void;
  onClassChange: (id: string) => void;
}

function AttendanceRegister({ date, classId, students, notify, busy, setBusy, onDateChange, onClassChange }: RegisterProps) {
  const [result, setResult] = useState<DayResult>();
  const [drafts, setDrafts] = useState<Record<string, AttendanceChange[]>>({});
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [retry, setRetry] = useState(0);
  const [extraStudent, setExtraStudent] = useState('');

  useEffect(() => {
    setLoadError('');
    if (!date) return;
    const controller = new AbortController();
    void getDay(date, controller.signal).then(sessions => {
      if (!controller.signal.aborted) setResult({ date, sessions });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(errorText(error));
    });
    return () => controller.abort();
  }, [date, retry]);

  const sessions = result?.date === date ? result.sessions : undefined;
  const current = sessions?.find(session => session.classId === classId) ?? sessions?.[0];
  const currentKey = current ? occurrence(current) : '';
  const changes = drafts[currentKey] ?? [];
  const savedMarks = new Map(current?.entries.map(entry => [entry.studentId, entry]));
  const draftMarks = new Map(changes.map(change => [change.studentId, change]));
  const studentMap = new Map(students.map(student => [student.id, student]));
  const rosterIds = new Set([...(current?.studentIds ?? []), ...savedMarks.keys(), ...draftMarks.keys()]);
  const names = (studentId: string) => savedMarks.get(studentId)?.studentName ?? studentMap.get(studentId)?.name ?? 'Aluno removido';
  const enrolled = new Set(current?.studentIds);
  const roster: RosterRow[] = Array.from(rosterIds, id => ({
    id,
    name: names(id),
    extra: !enrolled.has(id),
    mark: draftMarks.has(id) ? draftMarks.get(id)!.status : savedMarks.get(id)?.status ?? null,
  })).sort((a, b) => Number(a.extra) - Number(b.extra) || byName(a, b));
  const availableStudents = students.filter(student => !rosterIds.has(student.id)).sort(byName);
  const extra = availableStudents.some(student => student.id === extraStudent) ? extraStudent : '';
  const presentCount = roster.filter(row => row.mark === 'present').length;
  const absentCount = roster.filter(row => row.mark === 'absent').length;

  function markStudent(studentId: string, status: Mark) {
    if (!current) return;
    setSaveError('');
    const draft = draftMarks.get(studentId);
    const previousStatus = draft ? draft.previousStatus : savedMarks.get(studentId)?.status ?? null;
    const next = changes.filter(change => change.studentId !== studentId);
    if (status !== previousStatus) next.push({ studentId, status, previousStatus });
    setDrafts(previous => ({ ...previous, [currentKey]: next }));
  }

  async function saveCall(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || busy || !changes.length) return;
    setBusy(true);
    setSaveError('');
    const id = current.classId;
    const setChanges = (next: AttendanceChange[]) => setDrafts(previous => ({ ...previous, [currentKey]: next }));
    try {
      const updated = await request<AttendanceSession | null>('/api/attendance/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify({ date: current.date, startTime: current.startTime, changes }),
      });
      if (updated && occurrence(updated) === currentKey) {
        setResult(previous => previous?.date === date ? {
          date,
          sessions: previous.sessions.map(session => session.classId === id ? updated : session),
        } : previous);
      } else {
        setResult(undefined);
        setRetry(previous => previous + 1);
      }
      setChanges([]);
      notify('Chamada salva.');
    } catch (error) {
      if ((error as { status?: number }).status !== 409) {
        setSaveError(errorText(error));
        return;
      }
      try {
        const updated = await getDay(date);
        setResult({ date, sessions: updated });
        const serverSession = updated.find(item => item.classId === id);
        if (!serverSession || occurrence(serverSession) !== currentKey) {
          setChanges([]);
          setSaveError(serverSession
            ? 'O horário desta aula mudou. Confira a agenda e marque a chamada no novo horário.'
            : 'Esta aula não está mais disponível nesta data. Confira a agenda.');
          return;
        }
        const entries = new Map(serverSession.entries.map(entry => [entry.studentId, entry]));
        const safeChanges: AttendanceChange[] = [];
        const conflicts: string[] = [];
        for (const change of changes) {
          const record = entries.get(change.studentId);
          const saved = record?.status ?? null;
          if (saved === change.status) continue;
          if (saved === change.previousStatus) safeChanges.push(change);
          else conflicts.push(record?.studentName ?? names(change.studentId));
        }
        setChanges(safeChanges);
        setSaveError(conflicts.length
          ? 'Outra pessoa atualizou a chamada. Confira as marcações de ' + conflicts.join(', ') + ' antes de salvar novamente.'
          : 'A chamada foi atualizada por outra pessoa. Confira as marcações.');
      } catch {
        setSaveError('Outra pessoa atualizou a chamada. Tente salvar novamente para recarregar as marcações.');
      }
    } finally {
      setBusy(false);
    }
  }

  return <div className="attendance-layout">
    <div className="card attendance-filters">
      <Field label="Data da aula"><input
        type="date"
        value={date}
        disabled={busy}
        onChange={event => { setSaveError(''); setExtraStudent(''); onDateChange(event.target.value); }}
      /></Field>
      <Field label="Aula e horário"><select
        value={current?.classId ?? ''}
        disabled={busy || !sessions?.length}
        onChange={event => { setSaveError(''); setExtraStudent(''); onClassChange(event.target.value); }}
      >
        {!sessions?.length && <option value="">Selecione uma aula</option>}
        {sessions?.map((session, index) => {
          const label = classLabel(session);
          const matching = sessions.filter(item => classLabel(item) === label);
          const duplicateLabel = matching.length > 1 ? ' · Turma ' + (matching.findIndex(item => item.classId === session.classId) + 1) : '';
          return <option key={session.classId} value={session.classId}>{label + duplicateLabel}</option>;
        })}
      </select></Field>
    </div>
    {loadError && <div className="attendance-alert" role="alert"><p>{loadError}</p><button type="button" className="button secondary" onClick={() => setRetry(previous => previous + 1)}>Tentar novamente</button></div>}
    {saveError && <div className="attendance-alert" role="alert">{saveError}</div>}
    {date && !sessions && !loadError && <p className="muted" role="status">Carregando aulas…</p>}
    {(!date || sessions?.length === 0) && <section className="card attendance-empty">
      <EmptyState title={date ? 'Nenhuma aula nesta data' : 'Selecione a data da aula'} description={date ? 'Use a agenda para cadastrar uma aula e organizar as inscrições.' : undefined} />
      {date && <a className="button secondary" href="#schedule"><CalendarDays size={16} aria-hidden="true" /> Abrir agenda</a>}
    </section>}
    {current && <form className="card attendance-class" onSubmit={saveCall}>
      <header className="attendance-class-header">
        <div><h2>{current.title}</h2><ClassInfo session={current} /></div>
        <span className={'attendance-status ' + (changes.length ? 'pending' : current.entries.length ? 'saved' : '')}>
          {changes.length ? 'Alterações pendentes' : current.entries.length ? 'Chamada salva' : 'Aguardando chamada'}
        </span>
      </header>
      {roster.length ? <ul className="attendance-roster" role="list">
        {roster.map(student => <li key={student.id} className="attendance-roster-row">
          <div><strong>{student.name}</strong>{student.extra && <p className="muted">Fora da lista de inscritos</p>}</div>
          <fieldset className="attendance-marks" disabled={busy}>
            <legend className="sr-only">{'Chamada de ' + student.name}</legend>
            {marks.map(({ value, label }) => <label className={'attendance-mark ' + (value ?? 'unmarked')} key={label}>
              <input type="radio" name={'attendance-' + student.id} checked={student.mark === value} onChange={() => markStudent(student.id, value)} />
              <span>{label}</span>
            </label>)}
          </fieldset>
        </li>)}
      </ul> : <EmptyState title="Nenhum aluno inscrito" description="Adicione à chamada os alunos cadastrados que participaram da aula." />}
      {!!availableStudents.length && <div className="attendance-add">
        <Field label="Aluno para adicionar"><select value={extra} disabled={busy} onChange={event => setExtraStudent(event.target.value)}>
          <option value="">Selecione um aluno</option>
          {availableStudents.map(student => <option key={student.id} value={student.id}>{student.name}</option>)}
        </select></Field>
        <button type="button" className="button secondary" disabled={busy || !extra} onClick={() => {
          markStudent(extra, 'present');
          setExtraStudent('');
        }}><Plus size={16} aria-hidden="true" /> Adicionar à chamada</button>
      </div>}
      <footer className="attendance-save">
        <p><strong>{presentCount}</strong> {presentCount === 1 ? 'presença' : 'presenças'} <span aria-hidden="true">·</span> <strong>{absentCount}</strong> {absentCount === 1 ? 'falta' : 'faltas'}</p>
        <button className="button primary" disabled={busy || !changes.length}><Check size={16} aria-hidden="true" /> {busy ? 'Salvando…' : 'Salvar chamada'}</button>
      </footer>
    </form>}
  </div>;
}

type Period = { from: string; to: string };

function AttendanceHistory({ students, saving, openSession }: { students: Student[]; saving: boolean; openSession: (session: AttendanceSession) => void }) {
  const [period, setPeriod] = useState<Period>(() => {
    const day = today();
    return { from: day.slice(0, 7) + '-01', to: day };
  });
  const [query, setQuery] = useState(period);
  const [studentId, setStudentId] = useState('');
  const [pastStudents, setPastStudents] = useState<Map<string, string>>(() => new Map());
  const [sessions, setSessions] = useState<AttendanceSession[]>();
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
    setSessions(undefined);
    const controller = new AbortController();
    void request<AttendanceSession[]>('/api/attendance/history?' + new URLSearchParams(query), { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setSessions(result);
        setPastStudents(previous => {
          const next = new Map(previous);
          for (const session of result) {
            for (const entry of session.entries) if (!next.has(entry.studentId)) next.set(entry.studentId, entry.studentName);
          }
          return next;
        });
      })
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)); });
    return () => controller.abort();
  }, [query]);

  const choices = new Map(pastStudents);
  for (const student of students) choices.set(student.id, student.name);
  const filterStudents = Array.from(choices, ([id, name]) => ({ id, name })).sort(byName);
  const rendered: { session: AttendanceSession; entries: AttendanceEntry[] }[] = [];
  for (const session of sessions ?? []) {
    const entries = studentId ? session.entries.filter(entry => entry.studentId === studentId) : session.entries;
    if (entries.length) rendered.push({ session, entries });
  }

  return <div className="attendance-layout">
    <form className="card attendance-filters attendance-history-filters" onSubmit={event => { event.preventDefault(); setQuery({ ...period }); }}>
      <Field label="De"><input type="date" required value={period.from} max={period.to || undefined} onChange={event => setPeriod(old => ({ ...old, from: event.target.value }))} /></Field>
      <Field label="Até"><input type="date" required value={period.to} min={period.from || undefined} onChange={event => setPeriod(old => ({ ...old, to: event.target.value }))} /></Field>
      <Field label="Aluno"><select value={studentId} disabled={!filterStudents.length} onChange={event => setStudentId(event.target.value)}>
        <option value="">Todos os alunos</option>
        {filterStudents.map(student => <option key={student.id} value={student.id}>{student.name}</option>)}
      </select></Field>
      <button className="button primary">Buscar</button>
    </form>
    {error && <p className="attendance-alert" role="alert">{error}</p>}
    {!sessions && !error && <p className="muted" role="status">Carregando histórico…</p>}
    {sessions && rendered.length === 0 && <section className="card"><EmptyState title="Nenhuma chamada encontrada" description="Escolha outro período ou aluno para consultar o histórico." /></section>}
    {rendered.map(({ session, entries }) => <article key={session.classId} className="card attendance-history-card">
      <header className="attendance-class-header">
        <div><h2>{session.title}</h2><ClassInfo session={session} /></div>
        <button type="button" className="button secondary" disabled={saving} onClick={() => openSession(session)} aria-label={'Abrir chamada de ' + session.title + ' às ' + session.startTime}>Abrir chamada</button>
      </header>
      <ul className="attendance-history-list" role="list" aria-label={'Marcações da aula ' + session.title}>
        {entries.map(entry => <li key={entry.studentId}>
          <strong>{entry.studentName}</strong>
          <span className={'attendance-status ' + (entry.status === 'present' ? 'saved' : 'absent')}>{entry.status === 'present' ? 'Presente' : 'Falta'}</span>
        </li>)}
      </ul>
    </article>)}
  </div>;
}

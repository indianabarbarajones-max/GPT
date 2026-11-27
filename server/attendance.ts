import type { AttendanceChange, AttendanceEntry, AttendanceSession, Student, YogaClass } from '../shared/types.ts';
import type { DatabaseAdapter, Repository } from './repository.ts';
import { allowedKeys, choice, date, object, text, time, ValidationError } from './validation.ts';

export class AttendanceHttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

type SessionDetails = Omit<AttendanceSession, 'studentIds' | 'entries'>;
type SessionUpdate = Pick<AttendanceSession, 'date' | 'startTime'> & { changes: AttendanceChange[] };
type EntryUpdate = Omit<AttendanceEntry, 'updatedAt'> | { studentId: string; status: null };
const sessionFields = 's.class_id AS classId, s.title, s.date, s.start_time AS startTime, s.instructor';
const entryFields = 'e.student_id AS studentId, e.student_name AS studentName, e.status, e.updated_at AS updatedAt';
const statuses = ['present', 'absent'] as const;

function scheduledSession(cls: YogaClass): AttendanceSession {
  return { classId: cls.id, title: cls.title, date: cls.date, startTime: cls.startTime, instructor: cls.instructor, studentIds: cls.studentIds, entries: [] };
}

function roster(details: SessionDetails, cls: YogaClass | undefined): string[] {
  return cls?.date === details.date && cls.startTime === details.startTime ? cls.studentIds : [];
}

function byTime(left: AttendanceSession, right: AttendanceSession) {
  return left.startTime.localeCompare(right.startTime) || left.title.localeCompare(right.title, 'pt-BR') || left.classId.localeCompare(right.classId);
}

function byStudent(left: AttendanceEntry, right: AttendanceEntry) {
  return left.studentName.localeCompare(right.studentName, 'pt-BR') || left.studentId.localeCompare(right.studentId);
}

export class AttendanceStore {
  constructor(private readonly db: DatabaseAdapter, private readonly studio: Pick<Repository, 'get' | 'list'>) {
    // Snapshots outlive agenda and student records, including their original names and times.
    db.run(`CREATE TABLE IF NOT EXISTS attendance_sessions (
      class_id TEXT PRIMARY KEY, title TEXT NOT NULL, date TEXT NOT NULL, start_time TEXT NOT NULL, instructor TEXT NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS attendance_sessions_date ON attendance_sessions(date, start_time)');
    db.run(`CREATE TABLE IF NOT EXISTS attendance_entries (
      class_id TEXT NOT NULL REFERENCES attendance_sessions(class_id), student_id TEXT NOT NULL, student_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('present', 'absent')), updated_at TEXT NOT NULL,
      PRIMARY KEY (class_id, student_id)
    )`);
  }

  clearData() {
    this.db.run('DELETE FROM attendance_entries');
    this.db.run('DELETE FROM attendance_sessions');
  }

  private details(classId: string): SessionDetails | undefined {
    const [row] = this.db.all(`SELECT ${sessionFields} FROM attendance_sessions s WHERE s.class_id=?`, classId);
    return row as unknown as SessionDetails | undefined;
  }

  private savedSessions(from: string, to: string, classes: Map<string, YogaClass>): AttendanceSession[] {
    const rows = this.db.all(`
      SELECT ${sessionFields}, ${entryFields}
      FROM attendance_sessions s JOIN attendance_entries e ON e.class_id=s.class_id
      WHERE s.date BETWEEN ? AND ?
    `, from, to) as unknown as Array<SessionDetails & AttendanceEntry>;
    const grouped = new Map<string, AttendanceSession>();
    for (const { studentId, studentName, status, updatedAt, ...details } of rows) {
      let session = grouped.get(details.classId);
      if (!session) {
        session = { ...details, studentIds: roster(details, classes.get(details.classId)), entries: [] };
        grouped.set(session.classId, session);
      }
      session.entries.push({ studentId, studentName, status, updatedAt });
    }
    const sessions = [...grouped.values()];
    for (const session of sessions) session.entries.sort(byStudent);
    return sessions;
  }

  forDate(day: string): AttendanceSession[] {
    const classes = this.studio.list<YogaClass>('classes');
    const scheduled = new Map(classes.map(cls => [cls.id, cls]));
    const sessions = this.savedSessions(day, day, scheduled);
    for (const cls of classes) {
      if (cls.date === day && !this.details(cls.id)) sessions.push(scheduledSession(cls));
    }
    return sessions.sort(byTime);
  }

  history(from: string, to: string): AttendanceSession[] {
    const scheduled = new Map(this.studio.list<YogaClass>('classes').map(cls => [cls.id, cls]));
    return this.savedSessions(from, to, scheduled).sort((left, right) => right.date.localeCompare(left.date) || byTime(left, right));
  }

  update(classId: string, input: SessionUpdate): AttendanceSession | null {
    return this.db.transaction(() => {
      const cls = this.studio.get('classes', classId) as YogaClass | undefined;
      const saved = this.details(classId);
      const scheduled = cls && scheduledSession(cls);
      const details = saved ?? scheduled;
      if (!details) throw new AttendanceHttpError(404, 'Aula não encontrada.');
      if (details.date !== input.date || details.startTime !== input.startTime) {
        throw new AttendanceHttpError(409, 'O horário da aula mudou. Abra a aula no horário atualizado antes de salvar a chamada.');
      }
      const rows = this.db.all(`SELECT ${entryFields} FROM attendance_entries e WHERE e.class_id=?`, classId) as unknown as AttendanceEntry[];
      const entries = new Map(rows.map(entry => [entry.studentId, entry]));

      // Validate against the current records before applying the complete batch.
      const pending: EntryUpdate[] = [];
      for (const { studentId, status, previousStatus } of input.changes) {
        const entry = entries.get(studentId);
        const current = entry?.status ?? null;
        if (current === status) continue;
        if (current !== previousStatus) {
          throw new AttendanceHttpError(409, 'A chamada foi alterada por outra pessoa. Atualize a aula e confira as marcações.');
        }
        if (status === null) {
          pending.push({ studentId, status });
        } else {
          const studentName = entry?.studentName ?? (this.studio.get('students', studentId) as Student | undefined)?.name;
          if (studentName === undefined) throw new ValidationError('Aluno não encontrado no cadastro.');
          pending.push({ studentId, status, studentName });
        }
      }

      if (!saved && pending.length) {
        this.db.run('INSERT INTO attendance_sessions (class_id,title,date,start_time,instructor) VALUES (?,?,?,?,?)',
          classId, details.title, details.date, details.startTime, details.instructor);
      }
      const updatedAt = new Date().toISOString();
      for (const change of pending) {
        if (change.status === null) {
          this.db.run('DELETE FROM attendance_entries WHERE class_id=? AND student_id=?', classId, change.studentId);
          entries.delete(change.studentId);
        } else {
          const entry = { ...change, updatedAt };
          this.db.run(`
            INSERT INTO attendance_entries (class_id,student_id,student_name,status,updated_at) VALUES (?,?,?,?,?)
            ON CONFLICT(class_id,student_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at
          `, classId, entry.studentId, entry.studentName, entry.status, entry.updatedAt);
          entries.set(entry.studentId, entry);
        }
      }
      if (!entries.size) {
        if (saved) this.db.run('DELETE FROM attendance_sessions WHERE class_id=?', classId);
        return scheduled ?? null;
      }
      return { ...details, studentIds: roster(details, cls), entries: [...entries.values()].sort(byStudent) };
    });
  }
}

function validateUpdate(body: unknown): SessionUpdate {
  const input = object(body);
  allowedKeys(input, ['date', 'startTime', 'changes']);
  if (!Array.isArray(input.changes) || !input.changes.length) throw new ValidationError('Informe as marcações da chamada.');
  const checked = new Set<string>();
  const changes = input.changes.map(raw => {
    const item = object(raw);
    allowedKeys(item, ['studentId', 'status', 'previousStatus']);
    const studentId = text(item.studentId, 'Aluno', 100);
    if (checked.has(studentId)) throw new ValidationError('Envie apenas uma marcação por aluno.');
    checked.add(studentId);
    return {
      studentId,
      status: item.status === null ? null : choice(item.status, statuses, 'Marcação'),
      previousStatus: item.previousStatus === null ? null : choice(item.previousStatus, statuses, 'Marcação anterior'),
    };
  });
  return { date: date(input.date, 'Data da aula'), startTime: time(input.startTime), changes };
}

export async function routeAttendance(
  attendance: AttendanceStore, method: string, url: URL, readBody: () => Promise<unknown>,
): Promise<AttendanceSession[] | AttendanceSession | null> {
  if (method === 'GET' && url.pathname === '/api/attendance') {
    return attendance.forDate(date(url.searchParams.get('date'), 'Data'));
  }
  if (method === 'GET' && url.pathname === '/api/attendance/history') {
    const from = date(url.searchParams.get('from'), 'Data inicial');
    const to = date(url.searchParams.get('to'), 'Data final');
    if (to < from) throw new ValidationError('A data final deve ser igual ou posterior à data inicial.');
    if (Date.parse(to) - Date.parse(from) >= 366 * 24 * 60 * 60 * 1000) {
      throw new ValidationError('Consulte um período de até 366 dias.');
    }
    return attendance.history(from, to);
  }
  const session = url.pathname.match(/^\/api\/attendance\/([^/]+)$/);
  if (method === 'PATCH' && session) return attendance.update(session[1], validateUpdate(await readBody()));
  throw new AttendanceHttpError(404, 'Rota não encontrada.');
}

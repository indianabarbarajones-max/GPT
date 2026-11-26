import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowLeft, CalendarClock, CalendarPlus, Check, FlaskConical, Inbox as InboxIcon, Kanban, MessageCircle, Plus, Search, Send } from 'lucide-react';
import {
  crmStageLabels,
  crmStages,
  type CrmLead,
  type CrmLeadSummary,
  type CrmMessage,
  type CrmMode,
  type CrmReminder,
  type CrmSnapshot,
  type CrmThread,
  type LeadStage,
} from '../../shared/types';
import { EmptyState, Field, Modal } from '../components/ui';
import { request, today } from '../lib';
import './crm.css';

const tabs = [
  { id: 'pipeline', label: 'Funil', icon: Kanban },
  { id: 'reminders', label: 'Lembretes', icon: CalendarClock },
  { id: 'inbox', label: 'Caixa de entrada', icon: InboxIcon },
] as const;
export type CrmTab = typeof tabs[number]['id'];
type Dialog = { kind: 'lead' } | { kind: 'simulate' } | { kind: 'reminder'; leadId?: string };
type CrmProps = {
  tab: CrmTab;
  onTabChange: (tab: CrmTab) => void;
  notify: (message: string) => void;
  onAttentionChange?: () => void;
};

const refreshEvery = 10_000;
const dateTime = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
const reminderDate = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' });
const modeLabel = {
  simulated: 'Modo simulado',
  live: 'WhatsApp Business configurado',
  unavailable: 'Configuração pendente',
} satisfies Record<CrmMode, string>;
const statusLabel = {
  received: 'Recebida',
  simulated: 'Simulada',
  pending: 'Aguardando envio',
  accepted: 'Aceita pelo WhatsApp',
  sent: 'Enviada',
  delivered: 'Entregue',
  read: 'Lida',
  failed: 'Falha no envio',
  unknown: 'Status de envio desconhecido',
} satisfies Record<CrmMessage['status'], string>;

const errorText = (error: unknown) => error instanceof Error ? error.message : 'Não foi possível concluir. Tente novamente.';
const leadEndpoint = (id: string) => '/api/crm/leads/' + encodeURIComponent(id);
const write = <T,>(path: string, method: 'POST' | 'PATCH', data: object) =>
  request<T>(path, { method, body: JSON.stringify(data) });
const displayPhone = (phone: string) => phone.startsWith('+') ? phone : '+' + phone;
const initials = (name: string) => name.split(/\s+/).slice(0, 2).map(word => [...word][0]).join('').toLocaleUpperCase('pt-BR');
const unreadLabel = (count: number) => count === 1 ? '1 mensagem não lida' : count + ' mensagens não lidas';

export default function Crm({ tab, onTabChange, notify, onAttentionChange }: CrmProps) {
  const [snapshot, setSnapshot] = useState<CrmSnapshot>();
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState<Dialog>();
  const [selectedId, setSelectedId] = useState('');
  const [busy, setBusy] = useState('');
  const revision = useRef(0);
  const stageFocus = useRef('');

  const load = useCallback(async (signal?: AbortSignal) => {
    const current = ++revision.current;
    try {
      const result = await request<CrmSnapshot>('/api/crm', { signal });
      if (current === revision.current && !signal?.aborted) {
        setSnapshot(result);
        setLoadError('');
      }
    } catch (error) {
      if (current === revision.current && !signal?.aborted) setLoadError(errorText(error));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, tab]);

  useEffect(() => {
    if (tab !== 'inbox') return;
    const controller = new AbortController();
    const poll = () => { if (!document.hidden) void load(controller.signal); };
    const timer = window.setInterval(poll, refreshEvery);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [tab, load]);

  const refresh = useCallback(async () => {
    await load();
    onAttentionChange?.();
  }, [load, onAttentionChange]);

  const leads = snapshot?.leads ?? [];
  const reminders = snapshot?.reminders ?? [];
  const unread = leads.reduce((total, lead) => total + lead.unread, 0);
  const mode = snapshot?.mode;
  const available = Boolean(mode && mode !== 'unavailable');

  useEffect(() => {
    if (busy || !stageFocus.current) return;
    if (tab === 'pipeline' && document.activeElement === document.body) {
      document.getElementById('crm-stage-' + stageFocus.current)?.focus();
    }
    stageFocus.current = '';
  }, [busy, tab]);

  function selectTab(id: CrmTab) {
    setActionError('');
    onTabChange(id);
  }

  function changeTabWithKeyboard(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let target: number;
    switch (event.key) {
      case 'ArrowLeft': target = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': target = (index + 1) % tabs.length; break;
      case 'Home': target = 0; break;
      case 'End': target = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const { id } = tabs[target];
    selectTab(id);
    document.getElementById('crm-tab-' + id)?.focus();
  }

  function openConversation(leadId: string) {
    setSelectedId(leadId);
    if (tab !== 'inbox') selectTab('inbox');
  }

  function openDialog(value: Dialog) {
    setActionError('');
    setDialog(value);
  }

  async function changeStage(lead: CrmLead, stage: LeadStage) {
    setActionError('');
    stageFocus.current = lead.id;
    setBusy(lead.id);
    try {
      await write<CrmLead>(leadEndpoint(lead.id), 'PATCH', { stage });
      await refresh();
      notify('Etapa atualizada.');
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusy('');
    }
  }

  async function changeReminder(reminder: CrmReminder) {
    setActionError('');
    setBusy(reminder.id);
    try {
      await write<CrmReminder>('/api/crm/reminders/' + encodeURIComponent(reminder.id), 'PATCH', { done: !reminder.done });
      await refresh();
      notify(reminder.done ? 'Lembrete reaberto.' : 'Retorno concluído.');
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusy('');
    }
  }

  const selected = leads.find(lead => lead.id === selectedId);
  return (
    <>
      <div className="page-heading crm-heading">
        <div>
          <h1 className="page-title">CRM</h1>
          <p className="page-subtitle">Acompanhe interessados, organize retornos e responda pelo WhatsApp Business.</p>
        </div>
        {mode && <span className={'crm-mode ' + mode}>{mode === 'simulated' ? <FlaskConical size={15} aria-hidden="true" /> : <MessageCircle size={15} aria-hidden="true" />}{modeLabel[mode]}</span>}
      </div>
      <div className="crm-toolbar">
        <div className="crm-tabs" role="tablist" aria-label="Áreas do CRM">
          {tabs.map(({ id, label, icon: Icon }, index) => (
            <button
              key={id}
              className="crm-tab"
              type="button"
              id={'crm-tab-' + id}
              role="tab"
              tabIndex={id === tab ? 0 : -1}
              aria-selected={id === tab}
              aria-controls={'crm-panel-' + id}
              aria-describedby={id === 'inbox' && unread > 0 ? 'crm-unread-total' : undefined}
              onClick={() => selectTab(id)}
              onKeyDown={event => changeTabWithKeyboard(event, index)}
            >
              <Icon size={16} aria-hidden="true" />
              {label}
              {id === 'inbox' && unread > 0 && <>
                <span className="crm-count" aria-hidden="true">{unread}</span>
                <span id="crm-unread-total" className="sr-only" aria-hidden="true">{unreadLabel(unread)}</span>
              </>}
            </button>
          ))}
        </div>
        {available && tab === 'pipeline' && <button className="button primary" onClick={() => openDialog({ kind: 'lead' })}><Plus size={17} aria-hidden="true" /> Novo lead</button>}
        {available && tab === 'reminders' && <button className="button primary" disabled={!leads.length} onClick={() => openDialog({ kind: 'reminder' })}><CalendarPlus size={16} aria-hidden="true" /> Novo lembrete</button>}
        {mode === 'simulated' && tab === 'inbox' && <button className="button secondary" onClick={() => openDialog({ kind: 'simulate' })}><FlaskConical size={16} aria-hidden="true" /> Simular mensagem</button>}
      </div>
      {mode === 'unavailable' && <p className="crm-status" role="status">O CRM está indisponível até concluir a configuração do WhatsApp Business na hospedagem.</p>}
      {loadError && <div className="crm-status" role="alert"><p>{loadError}</p><button className="button secondary" onClick={() => void load()}>Tentar novamente</button></div>}
      {actionError && <div className="crm-status" role="alert">{actionError}</div>}
      {tabs.map(({ id }) => <section key={id} className="crm-panel" id={'crm-panel-' + id} role="tabpanel" aria-labelledby={'crm-tab-' + id} hidden={tab !== id}>
        {tab === id && <>
          {!snapshot && !loadError && <p className="muted" role="status">Carregando CRM…</p>}
          {available && id === 'pipeline' && (
            <Pipeline leads={leads} busy={busy} changeStage={changeStage} openConversation={openConversation} schedule={leadId => openDialog({ kind: 'reminder', leadId })}/>
          )}
          {available && id === 'reminders' && (
            <Reminders leads={leads} reminders={reminders} busy={busy} openConversation={openConversation} changeReminder={changeReminder}/>
          )}
          {available && id === 'inbox' && (
            <Inbox
              leads={leads}
              selected={selected}
              openConversation={openConversation}
              back={() => setSelectedId('')}
              simulated={mode === 'simulated'}
              refresh={refresh}
              notify={notify}
            />
          )}
        </>}
      </section>)}
      {dialog && available && <CrmDialog dialog={dialog} leads={leads} onClose={() => setDialog(undefined)} refresh={refresh} notify={notify} />}
    </>
  );
}

interface PipelineProps {
  leads: CrmLeadSummary[];
  busy: string;
  changeStage: (lead: CrmLead, stage: LeadStage) => Promise<void>;
  openConversation: (id: string) => void;
  schedule: (id: string) => void;
}

function Pipeline({ leads, busy, changeStage, openConversation, schedule }: PipelineProps) {
  return (
    <div className="crm-pipeline">
      {crmStages.map(stage => {
        const records = leads.filter(lead => lead.stage === stage);
        return (
          <section className="crm-stage" key={stage} aria-label={crmStageLabels[stage]}>
            <header className="crm-stage-header"><h2>{crmStageLabels[stage]}</h2><span className="crm-count" aria-label={records.length + ' leads'}>{records.length}</span></header>
            {records.length ? <ul className="crm-leads" role="list">
              {records.map(lead => (
                <li className="crm-lead" key={lead.id}>
                  <div><strong>{lead.name}</strong><span className="crm-phone">{displayPhone(lead.phone)}</span></div>
                  <select id={'crm-stage-' + lead.id} aria-label={'Etapa de ' + lead.name} value={lead.stage} disabled={Boolean(busy)} onChange={event => void changeStage(lead, event.target.value as LeadStage)}>
                    {crmStages.map(option => <option key={option} value={option}>{crmStageLabels[option]}</option>)}
                  </select>
                  <div className="crm-lead-actions">
                    <button type="button" className="icon-button" aria-label={'Abrir conversa com ' + lead.name} title="Abrir conversa" onClick={() => openConversation(lead.id)}><MessageCircle size={16} aria-hidden="true" /></button>
                    <button type="button" className="icon-button" aria-label={'Agendar retorno para ' + lead.name} title="Agendar retorno" onClick={() => schedule(lead.id)}><CalendarPlus size={16} aria-hidden="true" /></button>
                  </div>
                </li>
              ))}
            </ul> : <p className="crm-no-leads">Sem leads</p>}
          </section>
        );
      })}
    </div>
  );
}

interface RemindersProps {
  leads: CrmLeadSummary[];
  reminders: CrmReminder[];
  busy: string;
  openConversation: (id: string) => void;
  changeReminder: (reminder: CrmReminder) => Promise<void>;
}

function Reminders({ leads, reminders, busy, openConversation, changeReminder }: RemindersProps) {
  const now = today();
  const sorted = [...reminders].sort((a, b) => Number(a.done) - Number(b.done) || a.dueDate.localeCompare(b.dueDate));
  const names = new Map(leads.map(lead => [lead.id, lead.name]));
  return (
    <section className="card" aria-label="Retornos">
      {sorted.length === 0 ? <EmptyState title="Nenhum retorno agendado" description={leads.length ? 'Escolha um contato para agendar o próximo retorno.' : 'Cadastre um lead ou receba uma mensagem para agendar um retorno.'} /> : (
        <ul className="crm-reminder-list" role="list">
          {sorted.map(reminder => {
            const name = names.get(reminder.leadId) ?? 'Contato';
            const status = reminder.done ? { label: 'Concluído', tone: 'sage' }
              : reminder.dueDate < now ? { label: 'Atrasado', tone: 'rose' }
              : reminder.dueDate === now ? { label: 'Hoje', tone: 'amber' }
              : { label: 'Agendado', tone: 'neutral' };

            return <li className="crm-reminder" key={reminder.id}>
              <div>
                <button className="crm-reminder-person" aria-label={'Abrir conversa com ' + name} onClick={() => openConversation(reminder.leadId)}>{name}</button>
                {reminder.note && <p className="crm-reminder-note">{reminder.note}</p>}
                <p className="crm-reminder-meta"><CalendarClock size={14} aria-hidden="true" /><time dateTime={reminder.dueDate}>{reminderDate.format(new Date(reminder.dueDate + 'T12:00:00Z'))}</time><span className={'badge ' + status.tone}>{status.label}</span></p>
              </div>
              <button
                className="button secondary"
                aria-label={(reminder.done ? 'Reabrir retorno de ' : 'Concluir retorno de ') + name}
                disabled={Boolean(busy)}
                onClick={() => void changeReminder(reminder)}
              >
                {!reminder.done && <Check size={15} aria-hidden="true" />}
                {reminder.done ? 'Reabrir' : 'Concluir'}
              </button>
            </li>;
          })}
        </ul>
      )}
    </section>
  );
}

interface InboxProps {
  leads: CrmLeadSummary[];
  selected?: CrmLeadSummary;
  openConversation: (id: string) => void;
  back: () => void;
  simulated: boolean;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}

function Inbox({ leads, selected, openConversation, back, simulated, refresh, notify }: InboxProps) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const conversations = leads.filter(lead => lead.lastMessage)
    .sort((a, b) => (b.lastMessage?.at ?? '').localeCompare(a.lastMessage?.at ?? ''));
  const searchTerm = query.trim().toLocaleLowerCase('pt-BR');
  const numberTerm = searchTerm.replace(/[()\s+.-]/g, '');
  const results = conversations.filter(lead =>
    lead.name.toLocaleLowerCase('pt-BR').includes(searchTerm)
    || (/^\d+$/.test(numberTerm) && lead.phone.includes(numberTerm)),
  );
  return (
    <div className={'card crm-inbox' + (selected ? ' crm-has-selection' : '')}>
      <section className="crm-inbox-sidebar" aria-label="Conversas">
        <label className="search-box"><Search size={16} aria-hidden="true" /><input ref={search} aria-label="Buscar conversa" placeholder="Buscar conversa" value={query} onChange={event => setQuery(event.target.value)} /></label>
        {results.length === 0 ? (
          <EmptyState title={query ? 'Nenhuma conversa encontrada' : 'Nenhuma conversa'} description={query ? undefined : simulated ? 'Simule uma mensagem para testar a caixa de entrada.' : 'As mensagens de texto recebidas aparecerão aqui.'} />
        ) : (
          <ul className="crm-conversations" role="list">
            {results.map(lead => <li key={lead.id}>
              <button
                className="crm-conversation"
                aria-label={'Abrir conversa com ' + lead.name}
                aria-current={selected?.id === lead.id ? 'true' : undefined}
                aria-describedby={lead.unread > 0 ? 'crm-unread-' + lead.id : undefined}
                onClick={() => openConversation(lead.id)}
              >
                <span className="crm-avatar" aria-hidden="true">{initials(lead.name)}</span>
                <span><strong className="crm-conversation-name">{lead.name}</strong><span className="crm-conversation-preview">{lead.lastMessage?.text}</span></span>
                <span className="crm-conversation-meta">
                  {lead.lastMessage && <time dateTime={lead.lastMessage.at}>{dateTime.format(new Date(lead.lastMessage.at))}</time>}
                  {lead.unread > 0 && <>
                    <span className="crm-count" aria-label={unreadLabel(lead.unread)}>{lead.unread}</span>
                    <span id={'crm-unread-' + lead.id} className="sr-only" aria-hidden="true">{unreadLabel(lead.unread)}</span>
                  </>}
                </span>
              </button>
            </li>)}
          </ul>
        )}
      </section>
      {selected ? <Conversation
        key={selected.id}
        lead={selected}
        simulated={simulated}
        back={() => { back(); window.requestAnimationFrame(() => search.current?.focus()); }}
        refresh={refresh}
        notify={notify}
      /> : <section className="crm-chat crm-chat-placeholder"><EmptyState title="Selecione uma conversa" /></section>}
    </div>
  );
}

interface ConversationProps {
  lead: CrmLeadSummary;
  simulated: boolean;
  back: () => void;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}

function Conversation({ lead, simulated, back, refresh, notify }: ConversationProps) {
  const endpoint = leadEndpoint(lead.id);
  const [thread, setThread] = useState<CrmThread>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [readError, setReadError] = useState('');
  const [sendError, setSendError] = useState('');
  const readThrough = useRef<string | undefined>(undefined);
  const revision = useRef(0);
  const attempt = useRef<{ id: string; text: string } | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);

  const load = useCallback(async (signal?: AbortSignal) => {
    const current = ++revision.current;
    try {
      const result = await request<CrmThread>(endpoint + '/messages', { signal });
      if (current === revision.current && !signal?.aborted) {
        setThread(result);
        setLoadError('');
      }
      return result;
    } catch (error) {
      if (current === revision.current && !signal?.aborted) setLoadError(errorText(error));
    }
  }, [endpoint]);

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const poll = () => { if (!document.hidden) void load(controller.signal); };
    poll();
    const timer = window.setInterval(poll, refreshEvery);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [load]);

  useEffect(() => {
    const through = thread?.readThrough;
    if (!through || !lead.unread || through === readThrough.current || document.hidden) return;
    readThrough.current = through;
    void write<void>(endpoint + '/read', 'POST', { through }).then(() => {
      setReadError('');
      return refresh();
    }).catch(error => {
      if (readThrough.current === through) readThrough.current = undefined;
      setReadError(errorText(error));
    });
  }, [endpoint, lead.unread, refresh, thread]);

  const lastMessage = thread?.messages.at(-1)?.id;
  useEffect(() => {
    if (nearBottom.current && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [lastMessage]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (busy || !thread?.canReply || !text) return;
    const existing = attempt.current;
    const current = existing?.text === text ? existing : { id: globalThis.crypto.randomUUID(), text };
    attempt.current = current;
    nearBottom.current = true;
    setBusy(true);
    setSendError('');
    try {
      const message = await write<CrmMessage>(endpoint + '/messages', 'POST', { text, requestId: current.id });
      setDraft('');
      attempt.current = undefined;
      if (message.status === 'failed' || message.status === 'unknown') setSendError(statusLabel[message.status] + '. Confira o histórico da conversa.');
      else notify(simulated ? 'Resposta simulada registrada.' : 'Resposta registrada.');
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      const updated = await load();
      if (updated?.messages.some(message => message.requestId === current.id)) {
        setDraft('');
        attempt.current = undefined;
      }
      await refresh();
      setBusy(false);
    }
  }

  return (
    <section className="crm-chat" aria-label="Histórico da conversa">
      <header className="crm-chat-header">
        <button className="icon-button crm-back-button" aria-label="Voltar para conversas" onClick={back}><ArrowLeft size={19} aria-hidden="true" /></button>
        <span className="crm-avatar" aria-hidden="true">{initials(lead.name)}</span>
        <div className="crm-chat-person"><h2 ref={heading} tabIndex={-1}>{lead.name}</h2><p className="crm-phone">{displayPhone(lead.phone)}</p></div>
        <span className="badge neutral">{crmStageLabels[lead.stage]}</span>
      </header>
      <div className="crm-thread" ref={history} onScroll={event => {
        const element = event.currentTarget;
        nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 45;
      }}>
        {!thread && !loadError && <p className="muted" role="status">Carregando conversa…</p>}
        {loadError && <div className="crm-status" role="alert"><p>{loadError}</p><button className="button secondary" onClick={() => void load()}>Tentar novamente</button></div>}
        {readError && <p className="crm-status" role="alert">{readError}</p>}
        {thread && (thread.messages.length ? <ol className="crm-thread-list" role="list" aria-label="Mensagens">
          {thread.messages.map(message => <li className={'crm-message ' + message.direction} key={message.id}>
            <span className="sr-only">{message.direction === 'inbound' ? 'Mensagem do contato. ' : 'Resposta da equipe. '}</span>
            <p>{message.text}</p>
            <div className="crm-message-meta">
              <time dateTime={message.at}>{dateTime.format(new Date(message.at))}</time>
              {message.direction === 'outbound' && <span className={message.status === 'failed' || message.status === 'unknown' ? 'crm-message-failure' : undefined}>{statusLabel[message.status]}</span>}
            </div>
          </li>)}
        </ol> : <EmptyState title="Nenhuma mensagem nesta conversa" />)}
      </div>
      <form className="crm-composer" onSubmit={send}>
        {!simulated && thread && <p className="crm-chat-notice">
          {thread.canReply && thread.replyUntil
            ? 'Respostas de texto disponíveis até ' + dateTime.format(new Date(thread.replyUntil)) + ' (horário de Brasília).'
            : 'Aguarde uma mensagem do contato para abrir a janela de 24 horas para respostas de texto.'}
        </p>}
        {sendError && <p className="form-error" role="alert">{sendError}</p>}
        <Field label="Resposta"><textarea rows={2} maxLength={4096} value={draft} disabled={busy || !thread?.canReply} onChange={event => setDraft(event.target.value)} /></Field>
        <button className="button primary" disabled={busy || !thread?.canReply || !draft.trim()}><Send size={15} aria-hidden="true" />{busy ? 'Enviando…' : simulated ? 'Enviar resposta simulada' : 'Enviar resposta'}</button>
      </form>
    </section>
  );
}

interface DialogProps {
  dialog: Dialog;
  leads: CrmLeadSummary[];
  onClose: () => void;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}

function CrmDialog({ dialog, leads, onClose, refresh, notify }: DialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = dialog.kind === 'lead' ? 'Novo lead' : dialog.kind === 'simulate' ? 'Simular mensagem' : 'Novo lembrete';
  const actionLabel = dialog.kind === 'lead' ? 'Salvar lead' : dialog.kind === 'simulate' ? 'Receber mensagem simulada' : 'Salvar lembrete';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const val = (key: string) => String(form.get(key) ?? '').trim();
    setError('');
    setBusy(true);
    try {
      if (dialog.kind === 'lead') {
        await write('/api/crm/leads', 'POST', { name: val('name'), phone: val('phone'), stage: val('stage') });
        notify('Lead cadastrado.');
      } else if (dialog.kind === 'simulate') {
        await write('/api/crm/simulate', 'POST', { name: val('name'), phone: val('phone'), text: val('text') });
        notify('Mensagem simulada recebida.');
      } else {
        await write('/api/crm/reminders', 'POST', { leadId: val('leadId'), dueDate: val('dueDate'), note: val('note') });
        notify('Lembrete agendado.');
      }
      await refresh();
      onClose();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={title} onClose={onClose}>
      <form className="stack crm-modal-fields" onSubmit={submit}>
        {dialog.kind === 'simulate' && <p className="muted">Use dados fictícios. A mensagem fica no ambiente simulado do CRM.</p>}
        {dialog.kind !== 'reminder' && <>
          <Field label="Nome do contato"><input name="name" maxLength={120} required autoFocus autoComplete="off" /></Field>
          <Field label="Telefone / WhatsApp"><input name="phone" type="tel" maxLength={40} required autoComplete="off" placeholder="(11) 99999-9999" /></Field>
        </>}
        {dialog.kind === 'lead' && <Field label="Etapa"><select name="stage" defaultValue="new">{crmStages.map(stage => <option key={stage} value={stage}>{crmStageLabels[stage]}</option>)}</select></Field>}
        {dialog.kind === 'simulate' && <Field label="Mensagem recebida"><textarea name="text" required rows={4} maxLength={4096} /></Field>}
        {dialog.kind === 'reminder' && <>
          <Field label="Contato"><select name="leadId" required autoFocus defaultValue={dialog.leadId ?? ''}><option value="" disabled>Selecione um lead</option>{leads.map(lead => <option key={lead.id} value={lead.id}>{lead.name} · {displayPhone(lead.phone)}</option>)}</select></Field>
          <Field label="Data do retorno"><input name="dueDate" type="date" required defaultValue={today()} /></Field>
          <Field label="Nota do retorno"><textarea name="note" rows={3} maxLength={500} /></Field>
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="form-actions">
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancelar</button>
          <button className="button primary" disabled={busy}>{busy ? 'Salvando…' : actionLabel}</button>
        </div>
      </form>
    </Modal>
  );
}

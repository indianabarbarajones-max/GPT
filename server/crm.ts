import { randomUUID } from 'node:crypto';
import type {
  CrmAttention, CrmLead, CrmLeadSummary, CrmMessage, CrmMode, CrmReminder, CrmSnapshot, CrmThread, LeadStage,
} from '../shared/types.ts';
import type { DatabaseAdapter } from './repository.ts';
import { text, ValidationError } from './validation.ts';

export type CrmPartition = 'simulated' | `live:${string}`;
export interface CrmInbound {
  providerId: string;
  phone: string;
  name: string;
  text: string;
  timestamp: string;
}
export interface CrmDelivery {
  providerId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: string;
  outboundId?: string;
}
export class CrmHttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

const leadFields = 'id, name, phone, stage, created_at AS createdAt, updated_at AS updatedAt';
const messageFields = 'id, lead_id AS leadId, direction, text, at, status, request_id AS requestId';
const reminderFields = 'r.id, r.lead_id AS leadId, r.due_date AS dueDate, r.note, r.done';
const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayMs = 24 * 60 * 60 * 1000;
const pendingTimeoutMs = 30_000;
const deliveryOrder: Partial<Record<CrmMessage['status'], number>> = { pending: 0, unknown: 0, accepted: 1, sent: 2, failed: 3, delivered: 4, read: 5 };

function readMessage({ requestId, ...row }: Record<string, unknown>): CrmMessage {
  const message = row as unknown as CrmMessage;
  // A process can stop between reserving a reply and recording the provider response.
  // Keep the reservation for reconciliation and present aged, unconfirmed sends as unknown.
  const status = message.status === 'pending' && Date.parse(message.at) + pendingTimeoutMs <= Date.now() ? 'unknown' : message.status;
  return { ...message, status, ...(typeof requestId === 'string' ? { requestId } : {}) };
}

export function normalizeCrmPhone(value: unknown): string {
  const formatted = text(value, 'Telefone', 40);
  const invalidPhone = 'Informe um telefone válido com DDD ou código do país.';
  if (!/^\+?[\d().\s-]+$/.test(formatted)) throw new ValidationError(invalidPhone);
  let digits = formatted.replace(/\D/g, '');
  if (!formatted.startsWith('+')) {
    if (digits.startsWith('00')) digits = digits.slice(2);
    else if (digits.length < 10) throw new ValidationError(invalidPhone);
    else if (digits.length <= 11) digits = '55' + digits;
  }
  if (!/^[1-9]\d{7,14}$/.test(digits) || (digits.startsWith('55') && !/^55[1-9]\d{9,10}$/.test(digits))) {
    throw new ValidationError(invalidPhone);
  }
  return digits;
}

export class CrmStore {
  constructor(private readonly db: DatabaseAdapter) {
    db.run(`CREATE TABLE IF NOT EXISTS crm_leads (
      id TEXT PRIMARY KEY, partition TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, stage TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(partition, phone)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS crm_messages (
      id TEXT PRIMARY KEY, partition TEXT NOT NULL, lead_id TEXT NOT NULL REFERENCES crm_leads(id), direction TEXT NOT NULL,
      text TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL, read_at TEXT, provider_id TEXT, request_id TEXT,
      UNIQUE(partition, provider_id), UNIQUE(lead_id, request_id)
    )`);
    db.run('CREATE INDEX IF NOT EXISTS crm_messages_activity ON crm_messages(lead_id, at DESC)');
    db.run(`CREATE INDEX IF NOT EXISTS crm_messages_unread ON crm_messages(lead_id) WHERE direction='inbound' AND read_at IS NULL`);
    db.run(`CREATE INDEX IF NOT EXISTS crm_partition_unread ON crm_messages(partition) WHERE direction='inbound' AND read_at IS NULL`);
    db.run(`CREATE TABLE IF NOT EXISTS crm_reminders (
      id TEXT PRIMARY KEY, lead_id TEXT NOT NULL REFERENCES crm_leads(id), due_date TEXT NOT NULL, note TEXT NOT NULL, done INTEGER NOT NULL
    )`);
    db.run('CREATE INDEX IF NOT EXISTS crm_reminders_due ON crm_reminders(lead_id, done, due_date)');
  }

  clearData() {
    this.db.run('DELETE FROM crm_messages');
    this.db.run('DELETE FROM crm_reminders');
    this.db.run('DELETE FROM crm_leads');
  }

  private lead(partition: CrmPartition, id: string): CrmLead {
    const row = this.db.all(`SELECT ${leadFields} FROM crm_leads WHERE partition=? AND id=?`, partition, id)[0];
    if (!row) throw new CrmHttpError(404, 'Lead não encontrado.');
    return row as unknown as CrmLead;
  }

  private leadByPhone(partition: CrmPartition, phone: string): CrmLead | undefined {
    return this.db.all(`SELECT ${leadFields} FROM crm_leads WHERE partition=? AND phone=?`, partition, phone)[0] as unknown as CrmLead | undefined;
  }

  private insertLead(partition: CrmPartition, name: string, phone: string, stage: LeadStage, at: string): CrmLead {
    const id = randomUUID();
    this.db.run('INSERT INTO crm_leads (id,partition,name,phone,stage,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', id, partition, name, phone, stage, at, at);
    return { id, name, phone, stage, createdAt: at, updatedAt: at };
  }

  addLead(partition: CrmPartition, name: string, phone: string, stage: LeadStage) {
    return this.db.transaction(() => {
      if (this.leadByPhone(partition, phone)) throw new CrmHttpError(409, 'Já existe um lead com este WhatsApp.');
      return this.insertLead(partition, name, phone, stage, new Date().toISOString());
    });
  }

  setStage(partition: CrmPartition, id: string, stage: LeadStage): CrmLead {
    return this.db.transaction(() => {
      const lead = this.lead(partition, id);
      if (lead.stage === stage) return lead;
      const updatedAt = new Date().toISOString();
      this.db.run('UPDATE crm_leads SET stage=?, updated_at=? WHERE id=?', stage, updatedAt, id);
      return { ...lead, stage, updatedAt };
    });
  }

  snapshot(mode: CrmMode, partition: CrmPartition | undefined): CrmSnapshot {
    if (!partition) return { mode, leads: [], reminders: [] };
    const leads = this.db.all(`
      SELECT l.id, l.name, l.phone, l.stage, l.created_at AS createdAt, l.updated_at AS updatedAt,
        (SELECT count(*) FROM crm_messages WHERE lead_id=l.id AND direction='inbound' AND read_at IS NULL) AS unread,
        (SELECT json_object('id',id,'leadId',lead_id,'direction',direction,'text',text,'at',at,'status',status,'requestId',request_id)
          FROM crm_messages WHERE lead_id=l.id ORDER BY at DESC, rowid DESC LIMIT 1) AS lastMessage
      FROM crm_leads l WHERE l.partition=? ORDER BY l.updated_at DESC, l.name, l.id
    `, partition).map(({ lastMessage, ...lead }) => ({
      ...lead as unknown as Omit<CrmLeadSummary, 'lastMessage'>,
      ...(typeof lastMessage === 'string' ? { lastMessage: readMessage(JSON.parse(lastMessage)) } : {}),
    }));
    const reminders = this.db.all(`
      SELECT ${reminderFields} FROM crm_reminders r JOIN crm_leads l ON l.id=r.lead_id
      WHERE l.partition=? ORDER BY r.done, r.due_date, r.rowid
    `, partition).map(row => ({ ...row, done: row.done === 1 }) as unknown as CrmReminder);
    return { mode, leads, reminders };
  }

  attention(mode: CrmMode, partition: CrmPartition | undefined): CrmAttention {
    if (!partition) return { mode, unread: 0, due: 0 };
    const unread = this.db.all(`SELECT count(*) AS total FROM crm_messages WHERE partition=? AND direction='inbound' AND read_at IS NULL`, partition)[0];
    const due = this.db.all(`SELECT count(*) AS total FROM crm_reminders r JOIN crm_leads l ON l.id=r.lead_id
      WHERE l.partition=? AND r.done=0 AND r.due_date<=?`, partition, localDay.format(new Date()))[0];
    return { mode, unread: Number(unread.total), due: Number(due.total) };
  }

  receive(partition: CrmPartition, input: CrmInbound) {
    return this.db.transaction(() => {
      const prior = this.db.all('SELECT lead_id FROM crm_messages WHERE partition=? AND provider_id=?', partition, input.providerId)[0];
      if (prior) return { leadId: prior.lead_id as string, created: false };
      // Existing leads keep their CRM name and stage across new messages.
      const now = new Date().toISOString();
      const lead = this.leadByPhone(partition, input.phone) ?? this.insertLead(partition, input.name || `+${input.phone}`, input.phone, 'new', now);
      this.db.run(`INSERT INTO crm_messages (id,partition,lead_id,direction,text,at,status,provider_id)
        VALUES (?,?,?,'inbound',?,?,'received',?)`, randomUUID(), partition, lead.id, input.text, input.timestamp, input.providerId);
      this.db.run('UPDATE crm_leads SET updated_at=? WHERE id=?', now, lead.id);
      return { leadId: lead.id, created: true };
    });
  }

  private replyUntil(id: string): string | undefined {
    const row = this.db.all(`SELECT at FROM crm_messages WHERE lead_id=? AND direction='inbound' ORDER BY at DESC LIMIT 1`, id)[0];
    if (!row) return undefined;
    return new Date(Date.parse(row.at as string) + dayMs).toISOString();
  }

  thread(partition: CrmPartition, id: string): CrmThread {
    this.lead(partition, id);
    let inboundSequence = 0;
    let readThrough: string | undefined;
    let lastInboundAt: string | undefined;
    const messages = this.db.all(`SELECT ${messageFields}, rowid AS sequence FROM crm_messages WHERE lead_id=? ORDER BY at, rowid`, id)
      .map(({ sequence, ...row }) => {
        const message = readMessage(row);
        if (message.direction === 'inbound') {
          lastInboundAt = message.at;
          if (Number(sequence) > inboundSequence) {
            inboundSequence = Number(sequence);
            readThrough = message.id;
          }
        }
        return message;
      });
    const replyUntil = partition !== 'simulated' && lastInboundAt ? new Date(Date.parse(lastInboundAt) + dayMs).toISOString() : undefined;
    return {
      messages,
      canReply: partition === 'simulated' || Boolean(replyUntil && Date.parse(replyUntil) > Date.now()),
      ...(replyUntil ? { replyUntil } : {}),
      ...(readThrough ? { readThrough } : {}),
    };
  }

  markRead(partition: CrmPartition, id: string, through: string) {
    this.lead(partition, id);
    const boundary = this.db.all(`SELECT id FROM crm_messages WHERE lead_id=? AND id=? AND direction='inbound'`, id, through)[0];
    if (!boundary) throw new CrmHttpError(404, 'Mensagem recebida não encontrada.');
    this.db.run(`UPDATE crm_messages SET read_at=? WHERE lead_id=? AND direction='inbound' AND read_at IS NULL
      AND rowid<=(SELECT rowid FROM crm_messages WHERE id=?)`, new Date().toISOString(), id, through);
  }

  reserveReply(partition: CrmPartition, leadId: string, requestId: string, body: string) {
    return this.db.transaction(() => {
      const lead = this.lead(partition, leadId);
      const row = this.db.all(`SELECT ${messageFields} FROM crm_messages WHERE lead_id=? AND request_id=?`, leadId, requestId)[0];
      if (row) {
        const prior = readMessage(row);
        if (prior.text !== body) throw new CrmHttpError(409, 'Este identificador de envio já foi usado para outra mensagem.');
        return { message: prior, lead, created: false };
      }
      if (partition !== 'simulated') {
        const until = this.replyUntil(leadId);
        if (!until || Date.parse(until) <= Date.now()) throw new CrmHttpError(409, 'A janela de 24 horas para responder terminou. Aguarde uma nova mensagem do contato.');
      }
      const at = new Date().toISOString();
      const message: CrmMessage = { id: randomUUID(), leadId, direction: 'outbound', text: body, at, status: partition === 'simulated' ? 'simulated' : 'pending', requestId };
      this.db.run(`INSERT INTO crm_messages (id,partition,lead_id,direction,text,at,status,request_id)
        VALUES (?,?,?,'outbound',?,?,?,?)`, message.id, partition, leadId, body, at, message.status, requestId);
      this.db.run('UPDATE crm_leads SET updated_at=? WHERE id=?', at, leadId);
      return { message, lead, created: true };
    });
  }

  finishReply(id: string, status: 'accepted' | 'failed' | 'unknown', providerId?: string): CrmMessage {
    return this.db.transaction(() => {
      // A status webhook can arrive before the API call completes, so keep its newer state.
      if (providerId) this.db.run(`UPDATE crm_messages SET provider_id=? WHERE id=? AND provider_id IS NULL`, providerId, id);
      this.db.run(`UPDATE crm_messages SET status=? WHERE id=? AND status='pending'`, status, id);
      return readMessage(this.db.all(`SELECT ${messageFields} FROM crm_messages WHERE id=?`, id)[0]);
    });
  }

  updateStatus(partition: CrmPartition, delivery: CrmDelivery) {
    this.db.transaction(() => {
      const byProvider = this.db.all('SELECT id,status,direction FROM crm_messages WHERE partition=? AND provider_id=?', partition, delivery.providerId)[0];
      if (byProvider && byProvider.direction !== 'outbound') return;
      const row = byProvider ?? (delivery.outboundId
        ? this.db.all(`SELECT id,status FROM crm_messages WHERE partition=? AND id=? AND direction='outbound' AND provider_id IS NULL`, partition, delivery.outboundId)[0]
        : undefined);
      if (!row) return;
      const current = row.status as CrmMessage['status'];
      const status = (deliveryOrder[delivery.status] ?? 0) > (deliveryOrder[current] ?? 0) ? delivery.status : current;
      this.db.run('UPDATE crm_messages SET status=?, provider_id=? WHERE id=?', status, delivery.providerId, row.id as string);
    });
  }

  addReminder(partition: CrmPartition, leadId: string, dueDate: string, note: string): CrmReminder {
    this.lead(partition, leadId);
    const reminder = { id: randomUUID(), leadId, dueDate, note, done: false };
    this.db.run('INSERT INTO crm_reminders (id,lead_id,due_date,note,done) VALUES (?,?,?,?,0)', reminder.id, leadId, dueDate, note);
    return reminder;
  }

  changeReminder(partition: CrmPartition, id: string, update: Partial<Pick<CrmReminder, 'dueDate' | 'note' | 'done'>>): CrmReminder {
    return this.db.transaction(() => {
      const row = this.db.all(`SELECT ${reminderFields} FROM crm_reminders r JOIN crm_leads l ON l.id=r.lead_id
        WHERE l.partition=? AND r.id=?`, partition, id)[0];
      if (!row) throw new CrmHttpError(404, 'Lembrete não encontrado.');
      const reminder = { ...row, done: row.done === 1, ...update } as unknown as CrmReminder;
      this.db.run('UPDATE crm_reminders SET due_date=?, note=?, done=? WHERE id=?', reminder.dueDate, reminder.note, reminder.done ? '1' : '0', id);
      return reminder;
    });
  }
}

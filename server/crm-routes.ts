import { randomUUID } from 'node:crypto';
import { crmStages } from '../shared/types.ts';
import { CrmHttpError, normalizeCrmPhone, type CrmStore } from './crm.ts';
import { allowedKeys, choice, date, object, text, ValidationError } from './validation.ts';
import { WhatsAppError, type WhatsAppTransport } from './whatsapp.ts';

interface CrmResponse { status: number; data?: unknown }

async function inputOf(readBody: () => Promise<unknown>, keys: string[]) {
  const input = object(await readBody());
  allowedKeys(input, keys);
  return input;
}

export async function routeCrm(
  crm: CrmStore, whatsapp: WhatsAppTransport, method: string, path: string, readBody: () => Promise<unknown>,
): Promise<CrmResponse> {
  const { mode, partition } = whatsapp;
  if (method === 'GET' && path === '/api/crm') return { status: 200, data: crm.snapshot(mode, partition) };
  if (method === 'GET' && path === '/api/crm/attention') return { status: 200, data: crm.attention(mode, partition) };
  if (!partition) throw new CrmHttpError(503, 'A configuração do WhatsApp Business está incompleta.');

  if (method === 'POST' && path === '/api/crm/leads') {
    const input = await inputOf(readBody, ['name', 'phone', 'stage']);
    const stage = choice(input.stage ?? 'new', crmStages, 'Etapa');
    return { status: 201, data: crm.addLead(partition, text(input.name, 'Nome', 120), normalizeCrmPhone(input.phone), stage) };
  }

  if (method === 'POST' && path === '/api/crm/reminders') {
    const input = await inputOf(readBody, ['leadId', 'dueDate', 'note']);
    return {
      status: 201,
      data: crm.addReminder(partition, text(input.leadId, 'Lead', 80), date(input.dueDate, 'Data do retorno'), text(input.note ?? '', 'Observação', 500, true)),
    };
  }

  if (method === 'POST' && path === '/api/crm/simulate') {
    if (partition !== 'simulated') throw new CrmHttpError(409, 'A simulação está disponível apenas em modo simulado.');
    const input = await inputOf(readBody, ['name', 'phone', 'text', 'eventId']);
    const received = crm.receive(partition, {
      name: text(input.name, 'Nome', 120), phone: normalizeCrmPhone(input.phone),
      text: text(input.text, 'Mensagem', 4096), timestamp: new Date().toISOString(),
      providerId: input.eventId === undefined ? randomUUID() : text(input.eventId, 'Identificador da mensagem', 256),
    });
    return { status: received.created ? 201 : 200, data: { leadId: received.leadId } };
  }

  const reminder = path.match(/^\/api\/crm\/reminders\/([^/]+)$/);
  if (method === 'PATCH' && reminder) {
    const input = await inputOf(readBody, ['dueDate', 'note', 'done']);
    if (!Object.keys(input).length) throw new ValidationError('Informe os dados do lembrete a atualizar.');
    if (input.done !== undefined && typeof input.done !== 'boolean') throw new ValidationError('Conclusão: informe verdadeiro ou falso.');
    const update = {
      ...(input.dueDate !== undefined ? { dueDate: date(input.dueDate, 'Data do retorno') } : {}),
      ...(input.note !== undefined ? { note: text(input.note, 'Observação', 500, true) } : {}),
      ...(input.done !== undefined ? { done: input.done } : {}),
    };
    return { status: 200, data: crm.changeReminder(partition, reminder[1], update) };
  }

  const lead = path.match(/^\/api\/crm\/leads\/([^/]+)(?:\/(messages|read))?$/);
  if (!lead) throw new CrmHttpError(404, 'Rota não encontrada.');
  const [, id, action] = lead;
  if (method === 'PATCH' && !action) {
    const input = await inputOf(readBody, ['stage']);
    return { status: 200, data: crm.setStage(partition, id, choice(input.stage, crmStages, 'Etapa')) };
  }
  if (method === 'POST' && action === 'read') {
    const input = await inputOf(readBody, ['through']);
    crm.markRead(partition, id, text(input.through, 'Última mensagem visualizada', 80));
    return { status: 204 };
  }
  if (method === 'GET' && action === 'messages') return { status: 200, data: crm.thread(partition, id) };
  if (method === 'POST' && action === 'messages') {
    const input = await inputOf(readBody, ['text', 'requestId']);
    const requestId = text(input.requestId, 'Identificador de envio', 128);
    if (!/^[A-Za-z0-9_-]+$/.test(requestId)) throw new ValidationError('Identificador de envio inválido.');
    const reservation = crm.reserveReply(partition, id, requestId, text(input.text, 'Mensagem', 4096));
    if (!reservation.created) return { status: 200, data: reservation.message };
    if (partition === 'simulated') return { status: 201, data: reservation.message };
    let providerId: string;
    try { providerId = await whatsapp.sendText(reservation.lead.phone, reservation.message.text, reservation.message.id); }
    catch (error) {
      if (error instanceof WhatsAppError) {
        const message = crm.finishReply(reservation.message.id, error.deliveryUnknown ? 'unknown' : 'failed');
        // A webhook can confirm delivery even if the HTTP response was lost.
        if (message.status === 'sent' || message.status === 'delivered' || message.status === 'read') return { status: 201, data: message };
        throw new CrmHttpError(error.status, error.message);
      }
      crm.finishReply(reservation.message.id, 'unknown');
      throw error;
    }
    return { status: 201, data: crm.finishReply(reservation.message.id, 'accepted', providerId) };
  }
  throw new CrmHttpError(404, 'Rota não encontrada.');
}

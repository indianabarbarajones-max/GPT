import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { CrmMode } from '../shared/types.ts';
import type { CrmPartition, CrmStore } from './crm.ts';

export const whatsappWebhookPath = '/api/integrations/whatsapp/webhook';
export const whatsappWebhookBodyLimit = 1024 * 1024;

export interface WhatsAppConfig {
  WHATSAPP_MODE?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_GRAPH_VERSION?: string;
}

export interface WhatsAppTransport {
  readonly mode: CrmMode;
  readonly partition?: CrmPartition;
  sendText(phone: string, text: string, outboundId: string): Promise<string>;
}

export class WhatsAppError extends Error {
  constructor(public readonly status: number, message: string, public readonly deliveryUnknown = false) {
    super(message);
  }
}

type InboundMessage = Parameters<CrmStore['receive']>[1];
type StatusUpdate = Parameters<CrmStore['updateStatus']>[1];
const graphOrigin = 'https://graph.facebook.com';
const phonePattern = /^[1-9]\d{7,14}$/;
const mediaLabels = new Map([
  ['audio', 'Áudio'], ['document', 'Documento'], ['image', 'Imagem'],
  ['sticker', 'Figurinha'], ['video', 'Vídeo'], ['location', 'Localização'], ['contacts', 'Contato'],
]);
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const isProviderId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;

function parseTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return;
  return new Date(Number(value) * 1000).toISOString();
}

function isDeliveryStatus(value: unknown): value is StatusUpdate['status'] {
  return value === 'sent' || value === 'delivered' || value === 'read' || value === 'failed';
}

function inboundText(message: Record<string, unknown>): string | undefined {
  if (message.type === 'text') {
    const body = asRecord(message.text).body;
    if (typeof body === 'string' && body.length <= 8192 && body.trim() &&
        (body.length <= 4096 || Array.from(body).length <= 4096)) return body;
  }
  const label = typeof message.type === 'string' ? mediaLabels.get(message.type) : undefined;
  if (label) return `[${label} · anexo recebido pelo WhatsApp]`;
}

function unknownDelivery() {
  return new WhatsAppError(502, 'O WhatsApp não confirmou o envio. Confira o histórico antes de enviar novamente.', true);
}

export class WhatsAppIntegration implements WhatsAppTransport {
  readonly mode: CrmMode;
  readonly partition?: CrmPartition;
  private readonly phoneNumberId: string;
  private readonly accessToken: string;
  private readonly appSecret: string;
  private readonly verifyToken: string;
  private readonly graphVersion: string;

  constructor(config: WhatsAppConfig, private readonly fetcher: typeof fetch = fetch.bind(globalThis)) {
    const requestedMode = config.WHATSAPP_MODE?.trim() || 'simulated';
    this.phoneNumberId = config.WHATSAPP_PHONE_NUMBER_ID?.trim() || '';
    this.accessToken = config.WHATSAPP_ACCESS_TOKEN?.trim() || '';
    this.appSecret = config.WHATSAPP_APP_SECRET?.trim() || '';
    this.verifyToken = config.WHATSAPP_VERIFY_TOKEN?.trim() || '';
    this.graphVersion = config.WHATSAPP_GRAPH_VERSION?.trim() || 'v25.0';
    const complete = /^\d{1,32}$/.test(this.phoneNumberId) && /^[!-~]+$/.test(this.accessToken) &&
      this.appSecret && this.verifyToken && this.verifyToken.length <= 1024 && /^v\d{1,3}\.\d{1,2}$/.test(this.graphVersion);
    if (requestedMode === 'simulated') {
      this.mode = 'simulated';
      this.partition = 'simulated';
    } else if (requestedMode === 'live' && complete) {
      this.mode = 'live';
      this.partition = `live:${this.phoneNumberId}`;
    } else {
      this.mode = 'unavailable';
    }
  }

  private requireLivePartition(): CrmPartition {
    if (this.mode !== 'live' || !this.partition) throw new WhatsAppError(404, 'Webhook do WhatsApp indisponível.');
    return this.partition;
  }

  verifyChallenge(query: URLSearchParams): string {
    this.requireLivePartition();
    const token = query.get('hub.verify_token') || '';
    const challenge = query.get('hub.challenge');
    if (query.get('hub.mode') !== 'subscribe' || !token || token.length > 1024 ||
        !timingSafeEqual(sha256(token), sha256(this.verifyToken)) || !challenge || challenge.length > 256) {
      throw new WhatsAppError(403, 'Verificação do WhatsApp recusada.');
    }
    return challenge;
  }

  receiveWebhook(crm: CrmStore, bytes: Uint8Array, signature: string | null | undefined): void {
    const partition = this.requireLivePartition();
    if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature) ||
        !timingSafeEqual(createHmac('sha256', this.appSecret).update(bytes).digest(), Buffer.from(signature.slice(7), 'hex'))) {
      throw new WhatsAppError(403, 'Assinatura do WhatsApp inválida.');
    }
    let payload: Record<string, unknown>;
    try { payload = asRecord(JSON.parse(new TextDecoder().decode(bytes))); }
    catch { throw new WhatsAppError(400, 'O corpo da solicitação contém JSON inválido.'); }
    if (payload.object !== 'whatsapp_business_account') return;
    for (const entry of asArray(payload.entry)) {
      for (const rawChange of asArray(asRecord(entry).changes)) {
        const change = asRecord(rawChange);
        const value = asRecord(change.value);
        if (change.field !== 'messages' || asRecord(value.metadata).phone_number_id !== this.phoneNumberId) continue;
        for (const incoming of this.messages(value)) crm.receive(partition, incoming);
        for (const status of this.statuses(value)) crm.updateStatus(partition, status);
      }
    }
  }

  async sendText(phone: string, text: string, outboundId: string): Promise<string> {
    if (this.mode !== 'live') throw new WhatsAppError(503, 'O WhatsApp Business está indisponível.');
    if (!phonePattern.test(phone)) throw new WhatsAppError(400, 'Telefone inválido para o WhatsApp.');
    const url = `${graphOrigin}/${this.graphVersion}/${this.phoneNumberId}/messages`;
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', recipient_type: 'individual', to: phone,
          type: 'text', text: { body: text, preview_url: false }, biz_opaque_callback_data: outboundId,
        }),
        signal: AbortSignal.timeout(10000),
        // Workers support manual redirects, which keep the bearer token on the Graph origin.
        redirect: 'manual',
      });
    } catch { throw unknownDelivery(); }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status >= 500 || response.status === 408) throw unknownDelivery();
      throw new WhatsAppError(502, 'O WhatsApp recusou o envio. Confira a integração e a janela de resposta.');
    }
    try {
      const body = asRecord(await response.json());
      const providerId = asRecord(asArray(body.messages)[0]).id;
      if (isProviderId(providerId)) return providerId;
    } catch { /* A malformed success response leaves delivery unconfirmed. */ }
    throw unknownDelivery();
  }

  private *messages(value: Record<string, unknown>): Generator<InboundMessage> {
    const names = new Map<string, string>();
    for (const rawContact of asArray(value.contacts)) {
      const contact = asRecord(rawContact);
      const name = asRecord(contact.profile).name;
      if (typeof contact.wa_id === 'string' && typeof name === 'string' && name.trim()) {
        names.set(contact.wa_id, name.trim().slice(0, 120));
      }
    }
    for (const rawMessage of asArray(value.messages)) {
      const message = asRecord(rawMessage);
      const { id, from } = message;
      const text = inboundText(message);
      const timestamp = parseTimestamp(message.timestamp);
      if (!text || !timestamp || !isProviderId(id) || typeof from !== 'string' || !phonePattern.test(from)) continue;
      yield { providerId: id, phone: from, name: names.get(from) || `WhatsApp +${from}`, text, timestamp };
    }
  }

  private *statuses(value: Record<string, unknown>): Generator<StatusUpdate> {
    for (const rawStatus of asArray(value.statuses)) {
      const update = asRecord(rawStatus);
      const { id, status, biz_opaque_callback_data: outboundId } = update;
      const timestamp = parseTimestamp(update.timestamp);
      if (!isProviderId(id) || !isDeliveryStatus(status) || !timestamp) continue;
      yield { providerId: id, status, timestamp, ...(isProviderId(outboundId) ? { outboundId } : {}) };
    }
  }
}

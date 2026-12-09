/**
 * Shared WhatsApp Cloud API HTTP layer.
 *
 * ONE implementation mounted by both runtimes:
 *   - Express dev/prod server  (server.ts)            -> app.use('/api', createApiRouter())
 *   - Vercel serverless        (api/[...path].ts)     -> same router inside a tiny express app
 *
 * Responsibilities
 *   - Meta webhook handshake (strict verify-token check, no guessable fallbacks)
 *   - Meta webhook delivery  (HMAC-SHA256 over the RAW body, idempotent, awaited before 200)
 *   - Graph API proxy        (send text/template/media, batch send, templates, phone numbers, media download)
 *   - Durable event feed     (Supabase `webhook_events`, so live-chat polling works on serverless)
 */

import express, { Router, type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import {
  getMetaConfig,
  updateRuntimeMetaConfig,
  verifyMetaCredentials,
  registerPhoneNumberWithPin,
  updateVerifiedDisplayName,
  fetchTemplatesFromMeta,
  createTemplateInMeta,
  fetchPhoneNumbersFromMeta,
  sendWhatsAppMessage,
  markMessageAsRead,
  verifyWebhookSignature,
  buildOutboundPayload,
  buildTemplateBodyComponents,
  normalizePhone,
} from './metaCloudApi';
import { requireAuth } from './auth';
import { getServerSupabase, hasServiceRole } from './db';
import {
  requireTenant,
  requireAdmin,
  getTenant,
  getTenantMetaConfig,
  loadCompanyMetaConfig,
  saveCompanyCredentials,
  type Tenant,
} from './tenant';
import { pickBotRule, ruleReply, type BotRuleRow } from './bot';
import type { MetaConfig } from './metaCloudApi';

// ============================================================================
// SHARED TYPES & HELPERS
// ============================================================================

export interface WebhookEventLog {
  id: string;
  type: 'VERIFICATION' | 'STATUS_UPDATE' | 'INBOUND_MESSAGE' | 'TEMPLATE_UPDATE' | 'UNSUPPORTED';
  timestamp: string;
  details: any;
  wamid?: string;
  status?: string;
  from?: string;
  signatureValid: boolean;
  /** Owning company; null for platform-level events (handshakes, bad signatures). */
  companyId?: string | null;
}

export interface InboundChatMessage {
  id: string;
  wamid: string;
  from: string;
  contactName: string;
  text: string;
  type: string;
  timestamp: string;
  rawTimestamp?: string | number;
  mediaId?: string;
}

const isProduction = () => process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

/** Parse JSON while keeping the raw bytes - required for X-Hub-Signature-256 verification. */
export const jsonBodyParser = express.json({
  limit: '2mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  },
});

/** Constant-time string comparison that does not leak length. */
function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const makeId = (prefix: string) => `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

const istTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

// ============================================================================
// EVENT FEED (memory buffer for dev + durable Supabase table for serverless)
// ============================================================================

const memoryEvents: WebhookEventLog[] = [];
let webhookEventsTableMissing = false;

async function recordWebhookEvent(
  event: Omit<WebhookEventLog, 'id' | 'timestamp'>,
  companyId?: string
): Promise<WebhookEventLog> {
  const item: WebhookEventLog = { id: makeId('ev'), timestamp: new Date().toISOString(), ...event, companyId: companyId || null };

  memoryEvents.unshift(item);
  if (memoryEvents.length > 100) memoryEvents.pop();

  const supabase = getServerSupabase();
  if (supabase && !webhookEventsTableMissing) {
    const { error } = await supabase.from('webhook_events').insert({
      id: item.id,
      company_id: companyId || null,
      type: item.type,
      wamid: item.wamid || null,
      status: item.status || null,
      from_phone: item.from || null,
      details: item.details ?? {},
      signature_valid: item.signatureValid,
      created_at: item.timestamp,
    });
    if (error) {
      if (/relation .* does not exist|schema cache|Could not find the table/i.test(error.message)) {
        webhookEventsTableMissing = true;
        console.warn('[Webhook] `webhook_events` table missing - run supabase/migrations/20261206_webhook_events.sql. Using memory buffer only.');
      } else {
        console.warn('[Webhook] Could not persist event:', error.message);
      }
    }
  }
  return item;
}

/** `companyId` undefined = every company (super admin / dev). Otherwise only that company's events. */
async function readWebhookEvents(since?: string, limit = 100, companyId?: string | null): Promise<WebhookEventLog[]> {
  const supabase = getServerSupabase();
  if (supabase && !webhookEventsTableMissing) {
    let query = supabase.from('webhook_events').select('*').order('created_at', { ascending: false }).limit(limit);
    if (since) query = query.gt('created_at', since);
    if (companyId) query = query.eq('company_id', companyId);
    const { data, error } = await query;
    if (!error && data) {
      return data.map((r: any) => ({
        id: r.id,
        type: r.type,
        timestamp: new Date(r.created_at).toISOString(),
        details: r.details,
        wamid: r.wamid || undefined,
        status: r.status || undefined,
        from: r.from_phone || undefined,
        signatureValid: Boolean(r.signature_valid),
        companyId: r.company_id || null,
      }));
    }
    if (error && /relation .* does not exist|schema cache|Could not find the table/i.test(error.message)) {
      webhookEventsTableMissing = true;
    }
  }

  const sinceMs = since ? new Date(since).getTime() : 0;
  return memoryEvents
    .filter((e) => (!companyId || e.companyId === companyId) && (!sinceMs || new Date(e.timestamp).getTime() > sinceMs))
    .slice(0, limit);
}

// ============================================================================
// WEBHOOK VERIFICATION
// ============================================================================

/**
 * A verify token is valid ONLY if it matches a token the operator configured:
 *   1. WHATSAPP_WEBHOOK_VERIFY_TOKEN (env)
 *   2. the runtime-configured token (non-production only, see /whatsapp/config)
 *   3. a company's stored webhook_verify_token in Supabase (exact match)
 * There are deliberately no built-in tokens, prefix rules or "permissive" fallbacks.
 */
async function isValidVerifyToken(candidate: string, scope?: { companyId: string | null; includePlatform: boolean }): Promise<boolean> {
  if (!candidate) return false;

  if (!scope || scope.includePlatform) {
    const config = getMetaConfig();
    const known = [process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN, config.webhookVerifyToken]
      .map((t) => (t || '').trim())
      .filter(Boolean);
    if (known.some((t) => safeEqual(t, candidate))) return true;
  }
  if (scope && !scope.companyId) return false;

  const supabase = getServerSupabase();
  if (supabase) {
    try {
      let q = supabase
        .from('companies')
        .select('id')
        .eq('webhook_verify_token', candidate);
      if (scope?.companyId) q = q.eq('id', scope.companyId);
      const { data } = await q.limit(1);
      if (data && data.length > 0) return true;
    } catch (err) {
      console.warn('[Webhook Verification] DB lookup error:', err);
    }
  }
  return false;
}

async function webhookGetHandler(req: Request, res: Response) {
  const mode = String(req.query['hub.mode'] ?? '');
  const challenge = String(req.query['hub.challenge'] ?? '');
  const queryToken = String(req.query['hub.verify_token'] ?? '').trim();
  // Optional: token carried in the callback URL path (/webhooks/whatsapp/<token>)
  const pathToken = decodeURIComponent(String((req.params as any)?.[0] ?? '')).replace(/^\+/, '').trim();
  const candidate = queryToken || pathToken;

  if (mode === 'subscribe' && challenge && (await isValidVerifyToken(candidate))) {
    await recordWebhookEvent({ type: 'VERIFICATION', details: { mode, status: 'SUCCESS' }, signatureValid: true });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).send(challenge);
  }

  await recordWebhookEvent({
    type: 'VERIFICATION',
    details: { mode, status: 'FAILED', reason: candidate ? 'Verify token mismatch' : 'No verify token supplied' },
    signatureValid: false,
  });
  return res.status(403).send('Forbidden: webhook verify token mismatch');
}

// ============================================================================
// WEBHOOK PAYLOAD PROCESSING
// ============================================================================

const companyByPhoneNumberId = new Map<string, string>();

async function resolveCompanyId(phoneNumberId?: string): Promise<string> {
  const fallback = process.env.DEFAULT_COMPANY_ID || 'cmp_webcraft';
  if (!phoneNumberId) return fallback;
  const cached = companyByPhoneNumberId.get(phoneNumberId);
  if (cached) return cached;

  const supabase = getServerSupabase();
  if (supabase) {
    try {
      const { data } = await supabase.from('companies').select('id').eq('phone_number_id', phoneNumberId).limit(1);
      if (data && data[0]?.id) {
        companyByPhoneNumberId.set(phoneNumberId, data[0].id);
        return data[0].id;
      }
    } catch {
      /* fall through */
    }
  }
  return fallback;
}

/** Turn any inbound message type into display text + optional media id. */
function describeInboundMessage(msg: any): { text: string; mediaId?: string; mediaType: 'image' | 'document' | 'audio' | 'none' } {
  switch (msg.type) {
    case 'text':
      return { text: msg.text?.body || '', mediaType: 'none' };
    case 'button':
      return { text: msg.button?.text || msg.button?.payload || '[Button reply]', mediaType: 'none' };
    case 'interactive': {
      const r = msg.interactive?.button_reply || msg.interactive?.list_reply;
      return { text: r?.title || '[Interactive reply]', mediaType: 'none' };
    }
    case 'image':
      return { text: msg.image?.caption || '[Image]', mediaId: msg.image?.id, mediaType: 'image' };
    case 'document':
      return { text: msg.document?.caption || `[Document] ${msg.document?.filename || ''}`.trim(), mediaId: msg.document?.id, mediaType: 'document' };
    case 'audio':
      return { text: '[Voice/Audio message]', mediaId: msg.audio?.id, mediaType: 'audio' };
    case 'video':
      return { text: msg.video?.caption || '[Video]', mediaId: msg.video?.id, mediaType: 'none' };
    case 'sticker':
      return { text: '[Sticker]', mediaId: msg.sticker?.id, mediaType: 'none' };
    case 'location':
      return { text: `[Location] ${msg.location?.latitude},${msg.location?.longitude}${msg.location?.name ? ` - ${msg.location.name}` : ''}`, mediaType: 'none' };
    case 'reaction':
      return { text: `[Reaction] ${msg.reaction?.emoji || ''}`.trim(), mediaType: 'none' };
    case 'contacts':
      return { text: '[Shared contact]', mediaType: 'none' };
    default:
      return { text: `[${msg.type || 'unsupported'} message]`, mediaType: 'none' };
  }
}

const OPT_OUT_KEYWORDS = new Set(['stop', 'unsubscribe', 'opt out', 'optout', 'cancel', 'stop all']);
const OPT_IN_KEYWORDS = new Set(['start', 'subscribe', 'unstop']);

const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3 };
/** Statuses a message may move FROM, so out-of-order webhooks never downgrade (read -> delivered). */
function allowedPreviousStatuses(next: string): string[] | null {
  if (next === 'failed') return ['queued', 'sent', 'delivered'];
  const rank = STATUS_RANK[next];
  if (rank === undefined) return null;
  return Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < rank);
}

async function handleInboundMessage(msg: any, value: any, companyId: string, signatureValid: boolean) {
  const supabase = getServerSupabase();
  const wamid: string = msg.id;
  const from: string = String(msg.from || '');
  const digits = from.replace(/\D/g, '');
  const formattedPhone = `+${digits}`;
  const contactName: string = value.contacts?.find((c: any) => c.wa_id === msg.from)?.profile?.name || value.contacts?.[0]?.profile?.name || `Customer ${digits.slice(-4)}`;
  const { text, mediaId, mediaType } = describeInboundMessage(msg);
  const messageIso = msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString();
  const lowered = text.trim().toLowerCase();

  // Idempotency: Meta retries deliveries. If we've already stored this wamid, do nothing.
  if (supabase) {
    const { data: existing } = await supabase.from('messages').select('id').eq('id', wamid).limit(1);
    if (existing && existing.length > 0) return;
  } else if (memoryEvents.some((e) => e.type === 'INBOUND_MESSAGE' && e.wamid === wamid)) {
    return;
  }

  console.log(`[Webhook] Inbound ${msg.type} from ${from} (${contactName})`);

  await recordWebhookEvent(
    {
      type: 'INBOUND_MESSAGE',
      wamid,
      from,
      details: { contactName, type: msg.type, text, mediaId, timestamp: msg.timestamp, messageIso },
      signatureValid,
    },
    companyId
  );

  if (!supabase) return;

  let optedOut = OPT_OUT_KEYWORDS.has(lowered);
  let assignedToHuman = false;
  let convIdForBot = '';

  try {
    // ---- Contact: create if new, NEVER silently re-opt-in an existing contact ----
    const { data: contacts } = await supabase
      .from('contacts')
      .select('id, consent_status')
      .eq('company_id', companyId)
      .in('phone', [digits, formattedPhone])
      .limit(1);
    let contactId: string;
    if (contacts && contacts.length > 0) {
      contactId = contacts[0].id;
      const patch: any = { updated_at: messageIso };
      if (OPT_OUT_KEYWORDS.has(lowered)) {
        patch.consent_status = 'OPTED_OUT';
        patch.consent_source = 'INBOUND_KEYWORD';
        patch.consent_timestamp = messageIso;
      } else if (OPT_IN_KEYWORDS.has(lowered)) {
        patch.consent_status = 'OPTED_IN';
        patch.consent_source = 'INBOUND_KEYWORD';
        patch.consent_timestamp = messageIso;
      }
      await supabase.from('contacts').update(patch).eq('id', contactId);
      optedOut = (patch.consent_status ?? contacts[0].consent_status) === 'OPTED_OUT';
    } else {
      contactId = `cnt_${digits}`;
      await supabase.from('contacts').upsert(
        {
          id: contactId,
          company_id: companyId,
          phone: formattedPhone,
          name: contactName,
          consent_status: OPT_OUT_KEYWORDS.has(lowered) ? 'OPTED_OUT' : 'OPTED_IN',
          consent_source: 'INBOUND_WHATSAPP',
          consent_timestamp: messageIso,
          updated_at: messageIso,
        },
        { onConflict: 'id' }
      );
    }

    // ---- Conversation: reuse existing thread, increment unread ----
    const { data: convs } = await supabase
      .from('conversations')
      .select('id, unread_count, assigned_agent_id')
      .eq('company_id', companyId)
      .in('contact_phone', [digits, formattedPhone])
      .limit(1);
    let convId: string;
    if (convs && convs.length > 0) {
      convId = convs[0].id;
      assignedToHuman = Boolean((convs[0] as any).assigned_agent_id);
      await supabase
        .from('conversations')
        .update({
          status: 'open',
          unread_count: (convs[0].unread_count || 0) + 1,
          last_message: text,
          last_message_time: istTime(messageIso),
        })
        .eq('id', convId);
    } else {
      convId = `conv_${digits}`;
      await supabase.from('conversations').upsert(
        {
          id: convId,
          company_id: companyId,
          contact_id: contactId,
          contact_phone: formattedPhone,
          contact_name: contactName,
          status: 'open',
          unread_count: 1,
          last_message: text,
          last_message_time: istTime(messageIso),
          created_at: messageIso,
        },
        { onConflict: 'id' }
      );
    }

    // ---- Message ----
    await supabase.from('messages').upsert(
      {
        id: wamid,
        conversation_id: convId,
        company_id: companyId,
        direction: 'incoming',
        sender_type: 'CUSTOMER',
        sender_name: contactName,
        content: text,
        media_type: mediaType,
        media_url: mediaId ? `wa-media:${mediaId}` : null,
        delivery_status: 'delivered',
        waba_message_id: wamid,
        whatsapp_message_id: wamid,
        timestamp: messageIso,
        created_at: messageIso,
      },
      { onConflict: 'id' }
    );

    await supabase.from('audit_logs').insert({
      id: makeId('aud'),
      company_id: companyId,
      category: 'WHATSAPP',
      action: 'WEBHOOK_INBOUND_MESSAGE',
      details: `Received inbound WhatsApp ${msg.type} message from ${from} (${contactName})`,
      timestamp: messageIso,
    });
    convIdForBot = convId;
  } catch (err: any) {
    console.warn('[Supabase Inbound Sync]', err?.message || err);
  }

  // ---- Bot auto-reply (runs on the server, so it works with the browser closed) ----
  const botEligible = ['text', 'button', 'interactive'].includes(msg.type) && text.trim().length > 0;
  if (convIdForBot && botEligible && !optedOut && !assignedToHuman && !OPT_IN_KEYWORDS.has(lowered)) {
    try {
      await runBotAutoReply({ companyId, convId: convIdForBot, digits, formattedPhone, contactName, text });
    } catch (err: any) {
      console.warn('[Bot] auto-reply failed:', err?.message || err);
    }
  }
}

/** Finds the first matching active rule for the company and sends its reply through that company's WhatsApp number. */
async function runBotAutoReply(args: { companyId: string; convId: string; digits: string; formattedPhone: string; contactName: string; text: string }) {
  const supabase = getServerSupabase();
  if (!supabase) return;

  const { data: rules, error } = await supabase.from('bot_rules').select('*').eq('company_id', args.companyId);
  if (error || !rules || rules.length === 0) return;

  const rule = pickBotRule(rules as BotRuleRow[], args.text);
  if (!rule) return;

  const resolved = await loadCompanyMetaConfig(args.companyId);
  if (!resolved) {
    console.warn(`[Bot] Rule "${rule.name}" matched but company ${args.companyId} has no WhatsApp credentials.`);
    return;
  }

  const reply = ruleReply(rule);
  const built = buildOutboundPayload({ to: args.digits, type: 'text', text: reply });
  if (!built.payload) return;

  const sent = await sendWhatsAppMessage(resolved.config, built.payload);
  const nowIso = new Date().toISOString();

  if (!sent.success || !sent.wamid) {
    await supabase.from('audit_logs').insert({
      id: makeId('aud'),
      company_id: args.companyId,
      category: 'WHATSAPP',
      action: 'BOT_REPLY_FAILED',
      details: `Bot rule "${rule.name}" could not reply to ${args.formattedPhone}: ${sent.error || 'send failed'}`,
      timestamp: nowIso,
    });
    return;
  }

  await supabase.from('messages').upsert(
    {
      id: sent.wamid,
      conversation_id: args.convId,
      company_id: args.companyId,
      direction: 'outgoing',
      sender_type: 'BOT',
      sender_name: `${rule.name || 'Bot'} (Bot)`,
      sender_id: rule.id,
      content: reply,
      delivery_status: 'sent',
      waba_message_id: sent.wamid,
      whatsapp_message_id: sent.wamid,
      timestamp: nowIso,
      created_at: nowIso,
    },
    { onConflict: 'id' }
  );
  await supabase
    .from('conversations')
    .update({ last_message: reply, last_message_time: istTime(nowIso), is_bot_handled: true })
    .eq('id', args.convId)
    .eq('company_id', args.companyId);
  await supabase
    .from('bot_rules')
    .update({ hit_count: (rule.hit_count || 0) + 1 })
    .eq('id', rule.id)
    .eq('company_id', args.companyId);
}

async function handleStatusUpdate(statusObj: any, companyId: string, signatureValid: boolean) {
  const supabase = getServerSupabase();
  const wamid: string = statusObj.id;
  const status: string = String(statusObj.status || '').toLowerCase();
  const errors = statusObj.errors;

  console.log(`[Webhook] Status ${wamid} -> ${status}`);

  await recordWebhookEvent(
    {
      type: 'STATUS_UPDATE',
      wamid,
      status,
      from: statusObj.recipient_id,
      details: { timestamp: statusObj.timestamp, errors: errors || null, pricing: statusObj.pricing || null },
      signatureValid,
    },
    companyId
  );

  if (!supabase || !wamid || !status) return;
  try {
    let query = supabase
      .from('messages')
      .update({
        delivery_status: status,
        error_code: errors?.[0]?.code ? String(errors[0].code) : null,
      })
      .eq('waba_message_id', wamid);
    const previous = allowedPreviousStatuses(status);
    if (previous) query = query.in('delivery_status', previous);
    await query;
  } catch (err: any) {
    console.warn('[Supabase Status Sync]', err?.message || err);
  }
}

async function handleTemplateStatus(value: any, companyId: string, signatureValid: boolean) {
  const supabase = getServerSupabase();
  const name: string = value.message_template_name;
  console.log(`[Webhook] Template ${name} -> ${value.event}`);

  await recordWebhookEvent(
    {
      type: 'TEMPLATE_UPDATE',
      details: { templateId: value.message_template_id, templateName: name, event: value.event, reason: value.reason },
      signatureValid,
    },
    companyId
  );

  // Meta template names are [a-z0-9_]; refuse anything else before it touches a query.
  if (!supabase || !name || !/^[a-z0-9_]+$/.test(name)) return;
  const patch = {
    status: String(value.event || 'APPROVED').toUpperCase(),
    rejection_reason: value.reason || null,
    last_synced_at: new Date().toISOString(),
  };
  try {
    await supabase.from('templates').update(patch).eq('name', name);
    await supabase.from('templates').update(patch).eq('whatsapp_template_name', name);
  } catch (err: any) {
    console.warn('[Supabase Template Sync]', err?.message || err);
  }
}

async function processWebhookPayload(body: any, signatureValid: boolean) {
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const companyId = await resolveCompanyId(value.metadata?.phone_number_id);

      if (change.field === 'message_template_status_update') {
        await handleTemplateStatus(value, companyId, signatureValid);
        continue;
      }

      for (const statusObj of value.statuses || []) {
        await handleStatusUpdate(statusObj, companyId, signatureValid);
      }
      for (const msg of value.messages || []) {
        await handleInboundMessage(msg, value, companyId, signatureValid);
      }
    }
  }
}

async function webhookPostHandler(req: any, res: Response) {
  const signature = req.headers['x-hub-signature-256'] as string | undefined;
  const config = getMetaConfig();
  const rawBody: Buffer | undefined = req.rawBody;

  let signatureValid = false;
  if (config.appSecret) {
    if (!rawBody || !verifyWebhookSignature(rawBody, signature, config.appSecret)) {
      console.warn('[Webhook POST] Rejected: missing/invalid X-Hub-Signature-256');
      await recordWebhookEvent({
        type: 'UNSUPPORTED',
        details: { error: 'Invalid or missing HMAC signature', headerPresent: Boolean(signature) },
        signatureValid: false,
      });
      return res.status(401).json({ error: 'Invalid X-Hub-Signature-256' });
    }
    signatureValid = true;
  } else if (isProduction() && process.env.ALLOW_UNSIGNED_WEBHOOKS !== 'true') {
    console.error('[Webhook POST] META_APP_SECRET is not set - refusing unsigned webhook in production.');
    return res.status(503).json({ error: 'Webhook signature secret (META_APP_SECRET) is not configured.' });
  } else {
    console.warn('[Webhook POST] META_APP_SECRET not set - accepting UNSIGNED webhook (non-production only).');
  }

  const body = req.body;
  if (!body || body.object !== 'whatsapp_business_account') {
    await recordWebhookEvent({ type: 'UNSUPPORTED', details: { message: 'Non-WhatsApp or empty payload' }, signatureValid });
    return res.status(200).json({ success: true, ignored: true });
  }

  // Process BEFORE responding: serverless platforms may freeze the function once the response is sent.
  // Errors are contained so Meta always receives 200 (otherwise it retries and eventually disables the webhook).
  try {
    await processWebhookPayload(body, signatureValid);
  } catch (err: any) {
    console.error('[Webhook] Processing error:', err?.message || err);
  }
  return res.status(200).json({ success: true, received: true });
}

// ============================================================================
// ROUTER
// ============================================================================

function blockInProduction(flagEnvVar: string, what: string) {
  return (_req: Request, res: Response, next: NextFunction) => {
    if (isProduction() && process.env[flagEnvVar] !== 'true') {
      return res.status(403).json({
        error: `${what} is disabled in production. Configure it with server environment variables (or set ${flagEnvVar}=true to override).`,
      });
    }
    next();
  };
}

/** Run `worker` over `items` with at most `limit` in flight. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

const MAX_BATCH_RECIPIENTS = 100;
const BATCH_CONCURRENCY = 5;

export function createApiRouter(): Router {
  const router = Router();

  // ---------------------------------------------------------------- webhook
  const webhookPaths = ['/webhook', '/webhook/*', '/webhooks/whatsapp', '/webhooks/whatsapp/*'];
  router.get(webhookPaths, webhookGetHandler);
  router.post(webhookPaths, webhookPostHandler);

  // ------------------------------------------------------------ auth gate
  // Webhooks above are authenticated by Meta's HMAC signature. Every route below requires a valid
  // Supabase session (requireAuth) that maps to an active workspace user and company (requireTenant).
  router.use(requireAuth);
  router.use(requireTenant);

  const NOT_CONNECTED =
    'WhatsApp is not connected for your company. An administrator needs to add the Phone Number ID and access token in WhatsApp setup.';

  /** The caller's stored credentials, or a 400 response (returns null). */
  const tenantConfigOr400 = async (req: Request, res: Response): Promise<MetaConfig | null> => {
    const resolved = await getTenantMetaConfig(getTenant(req));
    if (!resolved) {
      res.status(400).json({ success: false, error: NOT_CONNECTED });
      return null;
    }
    return resolved.config;
  };

  /**
   * Setup-time config: stored credentials, with optional candidate overrides.
   * Overrides are honoured for ADMINS only (they are testing credentials before saving them);
   * everyone else always gets their company's stored credentials.
   */
  const configWithAdminOverrides = async (req: Request, overrides: Partial<MetaConfig>): Promise<MetaConfig> => {
    const tenant = getTenant(req);
    const base = (await getTenantMetaConfig(tenant))?.config;
    const o = tenant.isAdmin ? overrides : {};
    const graphApiVersion = o.graphApiVersion || base?.graphApiVersion || process.env.META_GRAPH_API_VERSION || 'v22.0';
    return {
      graphApiVersion,
      baseUrl: `https://graph.facebook.com/${graphApiVersion}`,
      accessToken: o.accessToken || base?.accessToken || '',
      wabaId: o.wabaId || base?.wabaId || '',
      phoneNumberId: o.phoneNumberId || base?.phoneNumberId || '',
      appId: process.env.META_APP_ID || '',
      appSecret: process.env.META_APP_SECRET || '',
      webhookVerifyToken: base?.webhookVerifyToken || '',
    };
  };

  const pickOverrides = (body: any): Partial<MetaConfig> => {
    const out: Partial<MetaConfig> = {};
    if (body?.accessToken && String(body.accessToken).trim()) out.accessToken = String(body.accessToken).trim();
    if (body?.phoneNumberId && String(body.phoneNumberId).trim()) out.phoneNumberId = String(body.phoneNumberId).trim();
    if (body?.wabaId && String(body.wabaId).trim()) out.wabaId = String(body.wabaId).trim();
    if (body?.graphApiVersion && String(body.graphApiVersion).trim()) out.graphApiVersion = String(body.graphApiVersion).trim();
    return out;
  };

  /** Events a caller may see: super admins everything, everyone else only their own company. */
  const eventScope = (tenant: Tenant): string | null | undefined =>
    tenant.isSuperAdmin ? undefined : tenant.companyId;

  // ---------------------------------------------------------------- config
  // Who am I? The signed-in workspace user plus their company (no secrets). The browser builds its
  // session from this instead of any built-in demo accounts.
  router.get('/whatsapp/me', async (req: Request, res: Response) => {
    const tenant = getTenant(req);
    let company: Record<string, any> | null = null;
    const supabase = getServerSupabase();
    if (supabase && tenant.companyId) {
      const { data } = await supabase
        .from('companies')
        .select('id, company_uid, name, code, status, plan_id, plan_name, owner_name, owner_email, phone, mobile, address, timezone, currency, cached_credit_balance, waba_id, phone_number_id, graph_api_version, display_phone_number, verified_name, quality_rating, webhook_connected, created_at')
        .eq('id', tenant.companyId)
        .limit(1);
      company = data?.[0] || null;
    }
    res.json({
      user: {
        id: tenant.rowId || tenant.userId,
        name: tenant.name || tenant.email,
        email: tenant.email,
        mobile: tenant.mobile || '',
        role: tenant.role,
        companyId: tenant.companyId,
      },
      company,
    });
  });

  router.get('/whatsapp/config', async (req: Request, res: Response) => {
    const tenant = getTenant(req);
    const resolved = await getTenantMetaConfig(tenant);
    const cfg = resolved?.config;
    res.json({
      isConfigured: Boolean(cfg),
      source: resolved?.source || 'none',
      role: tenant.role,
      graphApiVersion: cfg?.graphApiVersion || process.env.META_GRAPH_API_VERSION || 'v22.0',
      wabaId: cfg?.wabaId || 'Not Configured',
      phoneNumberId: cfg?.phoneNumberId || 'Not Configured',
      webhookVerifyTokenConfigured: Boolean(cfg?.webhookVerifyToken || process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN),
      metaAppConfigured: Boolean(process.env.META_APP_SECRET && process.env.META_APP_ID),
      appIdConfigured: Boolean(process.env.META_APP_ID),
      appSecretConfigured: Boolean(process.env.META_APP_SECRET),
      accessTokenConfigured: Boolean(cfg?.accessToken),
      // The browser must NOT also run bot rules when the server does, or customers get two replies.
      serverBotEnabled: hasServiceRole(),
      callbackUrl: '/api/webhooks/whatsapp',
    });
  });

  /**
   * POST /whatsapp/config  (admin) - verify credentials with Meta, then store them SERVER-SIDE.
   * The access token is written to `company_secrets` (readable only by this server) and is never
   * returned to any browser again.
   */
  router.post('/whatsapp/config', requireAdmin, async (req: Request, res: Response) => {
    const tenant = getTenant(req);
    const body = req.body || {};
    const targetCompanyId = tenant.isSuperAdmin && body.companyId ? String(body.companyId) : tenant.companyId;
    if (!targetCompanyId) return res.status(400).json({ success: false, message: 'No company to save credentials for.' });

    const candidate = await (async () => {
      const base = (await loadCompanyMetaConfig(targetCompanyId, { isSuperAdmin: tenant.isSuperAdmin }))?.config;
      const o = pickOverrides(body);
      const graphApiVersion = o.graphApiVersion || base?.graphApiVersion || process.env.META_GRAPH_API_VERSION || 'v22.0';
      return {
        graphApiVersion,
        baseUrl: `https://graph.facebook.com/${graphApiVersion}`,
        accessToken: o.accessToken || base?.accessToken || '',
        wabaId: o.wabaId || base?.wabaId || '',
        phoneNumberId: o.phoneNumberId || base?.phoneNumberId || '',
        appId: process.env.META_APP_ID || '',
        appSecret: process.env.META_APP_SECRET || '',
        webhookVerifyToken: base?.webhookVerifyToken || '',
      } as MetaConfig;
    })();

    if (!candidate.accessToken || !candidate.phoneNumberId) {
      return res.status(400).json({ success: false, message: 'Both an access token and a Phone Number ID are required.' });
    }

    // Never store credentials Meta rejects.
    const verification: any = await verifyMetaCredentials(candidate);
    if (!verification?.success) {
      return res.status(400).json({ success: false, message: verification?.error || 'Meta rejected these credentials.', ...verification });
    }

    // Local development without a database: keep the verified credentials in memory only.
    if (!getServerSupabase() && !isProduction()) {
      updateRuntimeMetaConfig({
        accessToken: candidate.accessToken,
        phoneNumberId: candidate.phoneNumberId,
        wabaId: candidate.wabaId,
        graphApiVersion: candidate.graphApiVersion,
        ...(body.webhookVerifyToken !== undefined && { webhookVerifyToken: String(body.webhookVerifyToken).trim() }),
      });
      return res.json({
        success: true,
        message: 'Credentials verified with Meta (kept in memory for local development).',
        isConfigured: true,
        graphApiVersion: candidate.graphApiVersion,
        wabaId: candidate.wabaId,
        phoneNumberId: candidate.phoneNumberId,
        metaAppConfigured: Boolean(process.env.META_APP_SECRET && process.env.META_APP_ID),
      });
    }

    const saved = await saveCompanyCredentials(targetCompanyId, {
      accessToken: body.accessToken ? String(body.accessToken).trim() : undefined,
      phoneNumberId: candidate.phoneNumberId,
      wabaId: candidate.wabaId,
      graphApiVersion: candidate.graphApiVersion,
      webhookVerifyToken: body.webhookVerifyToken !== undefined ? String(body.webhookVerifyToken).trim() : undefined,
    });
    if (!saved.success) return res.status(500).json({ success: false, message: saved.error });

    res.json({
      success: true,
      message: 'Credentials verified with Meta and stored securely on the server.',
      isConfigured: true,
      graphApiVersion: candidate.graphApiVersion,
      wabaId: candidate.wabaId,
      phoneNumberId: candidate.phoneNumberId,
      metaAppConfigured: Boolean(process.env.META_APP_SECRET && process.env.META_APP_ID),
    });
  });

  router.post('/whatsapp/verify-connection', requireAdmin, async (req: Request, res: Response) => {
    const config = await configWithAdminOverrides(req, pickOverrides(req.body));
    if (!config.accessToken || !config.phoneNumberId) {
      return res.status(400).json({ success: false, error: NOT_CONNECTED });
    }
    const verification = await verifyMetaCredentials(config);
    if (!verification.success) return res.status(400).json(verification);
    res.json(verification);
  });

  router.post('/whatsapp/register-pin', requireAdmin, async (req: Request, res: Response) => {
    const { pin } = req.body || {};
    if (!pin) return res.status(400).json({ success: false, error: '6-digit PIN is required.' });
    const config = await configWithAdminOverrides(req, pickOverrides(req.body));
    const result = await registerPhoneNumberWithPin(config, pin);
    if (!result.success) return res.status(400).json({ success: false, error: result.error });
    res.json({ success: true, message: 'Phone number registered successfully with WhatsApp Cloud API!', data: result.data });
  });

  router.post('/whatsapp/display-name', requireAdmin, async (req: Request, res: Response) => {
    // The browser client sends `displayName`; older callers sent `newDisplayName`. Accept both.
    const { displayName, newDisplayName, pin } = req.body || {};
    const name = String(displayName || newDisplayName || '').trim();
    if (!name) return res.status(400).json({ success: false, error: 'Display Name is required.' });
    const config = await configWithAdminOverrides(req, pickOverrides(req.body));
    const result = await updateVerifiedDisplayName(config, name, pin);
    if (!result.success) return res.status(400).json({ success: false, error: result.error });
    res.json({ success: true, message: `Display Name request submitted: "${name}". Meta will review it shortly.`, data: result.data });
  });

  // -------------------------------------------------------------- templates
  router.get('/whatsapp/templates', async (req: Request, res: Response) => {
    const config = await tenantConfigOr400(req, res);
    if (!config) return;
    if (!config.wabaId) return res.status(400).json({ error: NOT_CONNECTED });

    const result = await fetchTemplatesFromMeta(config, req.query.after as string | undefined);
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ templates: result.data || [], nextCursor: result.nextCursor });
  });

  router.post('/whatsapp/templates', requireAdmin, async (req: Request, res: Response) => {
    const { name, category, language, components } = req.body || {};
    if (!name || !category || !language || !components) {
      return res.status(400).json({ error: 'Missing required template fields (name, category, language, components)' });
    }
    const config = await configWithAdminOverrides(req, pickOverrides(req.body));
    if (!config.accessToken || !config.wabaId) return res.status(400).json({ error: NOT_CONNECTED });

    const result = await createTemplateInMeta(config, { name, category, language, components });
    if (!result.success) return res.status(400).json({ error: result.error });
    res.status(201).json(result.data);
  });

  router.get('/whatsapp/phone-numbers', async (req: Request, res: Response) => {
    const config = await tenantConfigOr400(req, res);
    if (!config) return;
    const result = await fetchPhoneNumbersFromMeta(config);
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ phoneNumbers: result.data || [] });
  });

  // --------------------------------------------------------------- messages
  /** POST /whatsapp/messages/send  { to, type: text|template|image|document|video|audio|interactive, ... } */
  router.post('/whatsapp/messages/send', async (req: Request, res: Response) => {
    const { payload, error } = buildOutboundPayload(req.body || {});
    if (error || !payload) return res.status(400).json({ success: false, error });

    const config = await tenantConfigOr400(req, res);
    if (!config) return;

    const result = await sendWhatsAppMessage(config, payload);
    if (!result.success) {
      return res.status(502).json({ success: false, error: result.error, errorCode: result.errorCode });
    }
    res.json({ success: true, wamid: result.wamid, data: result.data });
  });

  router.post('/whatsapp/messages/read', async (req: Request, res: Response) => {
    const wamid = String(req.body?.wamid || '').trim();
    if (!wamid) return res.status(400).json({ success: false, error: 'wamid is required.' });
    const config = await tenantConfigOr400(req, res);
    if (!config) return;
    const result = await markMessageAsRead(config, wamid);
    if (!result.success) return res.status(502).json(result);
    res.json({ success: true });
  });

  /**
   * POST /whatsapp/campaigns/send-batch
   * { templateName, languageCode?, headerMedia?: {type, link}, recipients: [{ id, phone, variables }] }
   * Sends with bounded concurrency (5 in flight). Returns a per-recipient result - never a fake success.
   */
  router.post('/whatsapp/campaigns/send-batch', async (req: Request, res: Response) => {
    const { recipients, templateName, languageCode, headerMedia } = req.body || {};
    if (!templateName) return res.status(400).json({ error: 'templateName is required.' });
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'Recipients array is required.' });
    }
    if (recipients.length > MAX_BATCH_RECIPIENTS) {
      return res.status(400).json({ error: `A single batch is limited to ${MAX_BATCH_RECIPIENTS} recipients. Split the campaign into smaller chunks.` });
    }

    const config = await tenantConfigOr400(req, res);
    if (!config) return;
    const seen = new Set<string>();

    const results = await mapWithConcurrency(recipients as any[], BATCH_CONCURRENCY, async (item) => {
      const recipientId = item.id || item.contactId;
      const phone = normalizePhone(item.phone);
      if (!phone) {
        return { recipientId, phone: item.phone, success: false, error: 'Invalid phone number.', errorCode: 100 };
      }
      if (seen.has(phone)) {
        return { recipientId, phone: item.phone, success: false, error: 'Duplicate number in the same batch - skipped.', errorCode: 0 };
      }
      seen.add(phone);

      const components: any[] = [];
      if (headerMedia?.link && ['image', 'document', 'video'].includes(headerMedia.type)) {
        components.push({ type: 'header', parameters: [{ type: headerMedia.type, [headerMedia.type]: { link: headerMedia.link } }] });
      }
      components.push(...(buildTemplateBodyComponents(item.variables) || []));

      const built = buildOutboundPayload({
        to: phone,
        type: 'template',
        template: { name: templateName, language: { code: languageCode || 'en_US' }, components },
      });
      if (!built.payload) {
        return { recipientId, phone: item.phone, success: false, error: built.error, errorCode: 100 };
      }

      const sendRes = await sendWhatsAppMessage(config, built.payload);
      return {
        recipientId,
        phone: item.phone,
        success: sendRes.success,
        wamid: sendRes.wamid,
        error: sendRes.error,
        errorCode: sendRes.errorCode,
      };
    });

    res.json({
      totalProcessed: results.length,
      sentCount: results.filter((r) => r.success).length,
      failedCount: results.filter((r) => !r.success).length,
      results,
    });
  });

  // ------------------------------------------------------------------ media
  /** GET /whatsapp/media/:id - streams an inbound media file, only if it belongs to the caller's company. */
  router.get('/whatsapp/media/:id', async (req: Request, res: Response) => {
    const tenant = getTenant(req);
    const mediaId = String(req.params.id || '');
    if (!/^\d+$/.test(mediaId)) return res.status(400).json({ error: 'Invalid media id.' });

    const supabase = getServerSupabase();
    let owningCompanyId: string | null = tenant.companyId;
    if (supabase) {
      let q = supabase.from('messages').select('company_id').eq('media_url', `wa-media:${mediaId}`);
      if (!tenant.isSuperAdmin && tenant.companyId) q = q.eq('company_id', tenant.companyId);
      const { data } = await q.limit(1);
      if (!data || data.length === 0) return res.status(404).json({ error: 'Unknown media id.' });
      owningCompanyId = (data[0] as any).company_id || owningCompanyId;
    } else if (isProduction()) {
      // Without a message table to check against, this would be an open proxy for our access token.
      return res.status(503).json({ error: 'Media proxy requires Supabase to be configured.' });
    }

    const resolved = owningCompanyId
      ? await loadCompanyMetaConfig(owningCompanyId, { isSuperAdmin: tenant.isSuperAdmin })
      : null;
    if (!resolved) return res.status(400).json({ error: NOT_CONNECTED });
    const config = resolved.config;
    try {
      const metaRes = await fetch(`${config.baseUrl}/${mediaId}`, { headers: { Authorization: `Bearer ${config.accessToken}` } });
      const meta: any = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok || !meta.url) return res.status(404).json({ error: meta?.error?.message || 'Media not found or expired.' });

      const fileRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${config.accessToken}` } });
      if (!fileRes.ok) return res.status(502).json({ error: 'Failed to download media from Meta.' });

      res.setHeader('Content-Type', meta.mime_type || fileRes.headers.get('content-type') || 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(Buffer.from(await fileRes.arrayBuffer()));
    } catch (err: any) {
      return res.status(502).json({ error: err?.message || 'Media download failed.' });
    }
  });

  // ------------------------------------------------------------ event feeds
  router.get('/whatsapp/webhook-events', requireAdmin, async (req: Request, res: Response) => {
    const events = await readWebhookEvents(undefined, 100, eventScope(getTenant(req)));
    res.json({ total: events.length, events });
  });

  router.get('/whatsapp/inbound-events', async (req: Request, res: Response) => {
    const since = (req.query.since as string | undefined) || undefined;
    const events = await readWebhookEvents(since, since ? 200 : 50, eventScope(getTenant(req)));

    const messages: InboundChatMessage[] = events
      .filter((e) => e.type === 'INBOUND_MESSAGE' && e.wamid)
      .map((e) => ({
        id: e.wamid!,
        wamid: e.wamid!,
        from: e.from || '',
        contactName: e.details?.contactName || 'WhatsApp Contact',
        text: e.details?.text || '',
        type: e.details?.type || 'text',
        timestamp: e.details?.messageIso || e.timestamp,
        rawTimestamp: e.details?.timestamp,
        mediaId: e.details?.mediaId,
      }));

    // Cursor = newest event we are returning, so nothing between polls can be skipped.
    const latestTimestamp = events.length
      ? events.reduce((max, e) => (e.timestamp > max ? e.timestamp : max), events[0].timestamp)
      : since || new Date().toISOString();

    res.json({
      success: true,
      totalEvents: events.length,
      totalMessages: messages.length,
      events,
      messages,
      latestTimestamp,
    });
  });

  router.post('/whatsapp/inbound-events/clear', requireAdmin, blockInProduction('ENABLE_SIMULATION', 'Clearing the event buffer'), (_req: Request, res: Response) => {
    memoryEvents.length = 0;
    res.json({ success: true, message: 'In-memory event buffer cleared.' });
  });

  // ------------------------------------------------------ diagnostics (dev)
  router.post('/whatsapp/simulate-inbound', requireAdmin, blockInProduction('ENABLE_SIMULATION', 'Inbound simulation'), async (req: Request, res: Response) => {
    const tenant = getTenant(req);
    const { phone, name, text, type } = req.body || {};
    const normalized = normalizePhone(phone);
    if (!normalized || !text) return res.status(400).json({ error: 'A valid phone and text are required to simulate an inbound message.' });

    const wamid = `wamid.SIM${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const nowIso = new Date().toISOString();
    const msgItem: InboundChatMessage = {
      id: wamid,
      wamid,
      from: normalized,
      contactName: name ? String(name).trim() : 'WhatsApp Customer',
      text: String(text).trim(),
      type: type || 'text',
      timestamp: nowIso,
    };
    await recordWebhookEvent(
      {
        type: 'INBOUND_MESSAGE',
        wamid,
        from: normalized,
        details: { contactName: msgItem.contactName, type: msgItem.type, text: msgItem.text, messageIso: nowIso, simulated: true },
        signatureValid: true,
      },
      tenant.companyId || undefined
    );
    res.json({ success: true, message: `Simulated inbound message from ${normalized}`, inboundMessage: msgItem });
  });

  router.post('/whatsapp/test-handshake', requireAdmin, async (req: Request, res: Response) => {
    const tenant = getTenant(req);
    const verifyToken = String(req.body?.verifyToken || '').trim();
    // Scoped: a tenant can only test against ITS OWN token, so this can't be used to probe other companies' tokens.
    const scope = tenant.isSuperAdmin ? undefined : { companyId: tenant.companyId, includePlatform: false };
    const match = await isValidVerifyToken(verifyToken, scope);
    res.json({
      match,
      configured: Boolean(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || (await getTenantMetaConfig(tenant))?.config.webhookVerifyToken),
      message: match
        ? 'Verify token matches the server configuration.'
        : 'Verify token does NOT match the token stored for your company.',
    });
  });

  return router;
}

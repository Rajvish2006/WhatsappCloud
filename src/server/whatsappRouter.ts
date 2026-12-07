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

import express, { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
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

let cachedSupabase: SupabaseClient | null | undefined;
function getServerSupabase(): SupabaseClient | null {
  if (cachedSupabase !== undefined) return cachedSupabase;

  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const anonKey =
    process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const key = serviceKey || anonKey;

  if (url && key && !url.includes('mock-instance')) {
    if (!serviceKey) {
      console.warn('[Supabase] SUPABASE_SERVICE_ROLE_KEY not set - webhook writes will be blocked by RLS.');
    }
    cachedSupabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  } else {
    cachedSupabase = null;
  }
  return cachedSupabase;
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
  const item: WebhookEventLog = { id: makeId('ev'), timestamp: new Date().toISOString(), ...event };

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

async function readWebhookEvents(since?: string, limit = 100): Promise<WebhookEventLog[]> {
  const supabase = getServerSupabase();
  if (supabase && !webhookEventsTableMissing) {
    let query = supabase.from('webhook_events').select('*').order('created_at', { ascending: false }).limit(limit);
    if (since) query = query.gt('created_at', since);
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
      }));
    }
    if (error && /relation .* does not exist|schema cache|Could not find the table/i.test(error.message)) {
      webhookEventsTableMissing = true;
    }
  }

  const sinceMs = since ? new Date(since).getTime() : 0;
  return (sinceMs ? memoryEvents.filter((e) => new Date(e.timestamp).getTime() > sinceMs) : memoryEvents).slice(0, limit);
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
async function isValidVerifyToken(candidate: string): Promise<boolean> {
  if (!candidate) return false;

  const config = getMetaConfig();
  const known = [process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN, config.webhookVerifyToken]
    .map((t) => (t || '').trim())
    .filter(Boolean);
  if (known.some((t) => safeEqual(t, candidate))) return true;

  const supabase = getServerSupabase();
  if (supabase) {
    try {
      const { data } = await supabase
        .from('companies')
        .select('id')
        .eq('webhook_verify_token', candidate)
        .limit(1);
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
      .select('id, unread_count')
      .eq('company_id', companyId)
      .in('contact_phone', [digits, formattedPhone])
      .limit(1);
    let convId: string;
    if (convs && convs.length > 0) {
      convId = convs[0].id;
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
  } catch (err: any) {
    console.warn('[Supabase Inbound Sync]', err?.message || err);
  }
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
  // Webhooks above are authenticated by Meta's HMAC signature. Every route below
  // requires a valid Supabase session (Authorization: Bearer <access token>).
  router.use(requireAuth);

  // ---------------------------------------------------------------- config
  router.get('/whatsapp/config', (_req: Request, res: Response) => {
    const config = getMetaConfig();
    res.json({
      isConfigured: Boolean(config.accessToken && config.wabaId && config.phoneNumberId),
      graphApiVersion: config.graphApiVersion,
      wabaId: config.wabaId || 'Not Configured',
      phoneNumberId: config.phoneNumberId || 'Not Configured',
      webhookVerifyTokenConfigured: Boolean(config.webhookVerifyToken),
      metaAppConfigured: Boolean(config.appSecret && config.appId),
      appIdConfigured: Boolean(config.appId),
      appSecretConfigured: Boolean(config.appSecret),
      accessTokenConfigured: Boolean(config.accessToken),
      callbackUrl: '/api/webhooks/whatsapp',
    });
  });

  // Runtime config is in-memory and unauthenticated -> dev only unless explicitly enabled.
  router.post('/whatsapp/config', blockInProduction('ALLOW_RUNTIME_CONFIG', 'Runtime credential updates'), (req: Request, res: Response) => {
    const { accessToken, phoneNumberId, wabaId, webhookVerifyToken, graphApiVersion } = req.body || {};
    const updated = updateRuntimeMetaConfig({
      ...(accessToken !== undefined && { accessToken: String(accessToken).trim() }),
      ...(phoneNumberId !== undefined && { phoneNumberId: String(phoneNumberId).trim() }),
      ...(wabaId !== undefined && { wabaId: String(wabaId).trim() }),
      ...(webhookVerifyToken !== undefined && { webhookVerifyToken: String(webhookVerifyToken).trim() }),
      ...(graphApiVersion !== undefined && { graphApiVersion: String(graphApiVersion).trim() }),
    });
    res.json({
      success: true,
      message: 'Backend server Meta configuration updated successfully.',
      isConfigured: Boolean(updated.accessToken && updated.wabaId && updated.phoneNumberId),
      graphApiVersion: updated.graphApiVersion,
      wabaId: updated.wabaId,
      phoneNumberId: updated.phoneNumberId,
      metaAppConfigured: Boolean(updated.appSecret && updated.appId),
    });
  });

  router.post('/whatsapp/verify-connection', async (req: Request, res: Response) => {
    const overrides = req.body || {};
    const verification = await verifyMetaCredentials(getMetaConfig(overrides));
    if (!verification.success) return res.status(400).json(verification);
    res.json(verification);
  });

  router.post('/whatsapp/register-pin', async (req: Request, res: Response) => {
    const { pin, accessToken, phoneNumberId } = req.body || {};
    if (!pin) return res.status(400).json({ success: false, error: '6-digit PIN is required.' });
    const overrides: any = {};
    if (accessToken) overrides.accessToken = String(accessToken).trim();
    if (phoneNumberId) overrides.phoneNumberId = String(phoneNumberId).trim();
    const result = await registerPhoneNumberWithPin(getMetaConfig(overrides), pin);
    if (!result.success) return res.status(400).json({ success: false, error: result.error });
    res.json({ success: true, message: 'Phone number registered successfully with WhatsApp Cloud API!', data: result.data });
  });

  router.post('/whatsapp/display-name', async (req: Request, res: Response) => {
    // The browser client sends `displayName`; older callers sent `newDisplayName`. Accept both.
    const { displayName, newDisplayName, pin, accessToken, phoneNumberId } = req.body || {};
    const name = String(displayName || newDisplayName || '').trim();
    if (!name) return res.status(400).json({ success: false, error: 'Display Name is required.' });
    const overrides: any = {};
    if (accessToken) overrides.accessToken = String(accessToken).trim();
    if (phoneNumberId) overrides.phoneNumberId = String(phoneNumberId).trim();
    const result = await updateVerifiedDisplayName(getMetaConfig(overrides), name, pin);
    if (!result.success) return res.status(400).json({ success: false, error: result.error });
    res.json({ success: true, message: `Display Name request submitted: "${name}". Meta will review it shortly.`, data: result.data });
  });

  // -------------------------------------------------------------- templates
  router.get('/whatsapp/templates', async (req: Request, res: Response) => {
    const clientWabaId = (req.query.wabaId as string | undefined)?.trim();
    const clientAuth = (req.headers['x-meta-access-token'] as string | undefined)?.trim();
    const overrides: any = {};
    if (clientWabaId) overrides.wabaId = clientWabaId;
    if (clientAuth && !clientAuth.includes('sample')) overrides.accessToken = clientAuth;

    const result = await fetchTemplatesFromMeta(getMetaConfig(overrides), req.query.after as string | undefined);
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ templates: result.data || [], nextCursor: result.nextCursor });
  });

  router.post('/whatsapp/templates', async (req: Request, res: Response) => {
    const { name, category, language, components, wabaId, accessToken } = req.body || {};
    if (!name || !category || !language || !components) {
      return res.status(400).json({ error: 'Missing required template fields (name, category, language, components)' });
    }
    const clientAuth = (accessToken || (req.headers['x-meta-access-token'] as string | undefined))?.trim();
    const overrides: any = {};
    if (wabaId && String(wabaId).trim()) overrides.wabaId = String(wabaId).trim();
    if (clientAuth && !clientAuth.includes('sample')) overrides.accessToken = clientAuth;

    const result = await createTemplateInMeta(getMetaConfig(overrides), { name, category, language, components });
    if (!result.success) return res.status(400).json({ error: result.error });
    res.status(201).json(result.data);
  });

  router.get('/whatsapp/phone-numbers', async (_req: Request, res: Response) => {
    const result = await fetchPhoneNumbersFromMeta(getMetaConfig());
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ phoneNumbers: result.data || [] });
  });

  // --------------------------------------------------------------- messages
  /** POST /whatsapp/messages/send  { to, type: text|template|image|document|video|audio|interactive, ... } */
  router.post('/whatsapp/messages/send', async (req: Request, res: Response) => {
    const { payload, error } = buildOutboundPayload(req.body || {});
    if (error || !payload) return res.status(400).json({ success: false, error });

    const result = await sendWhatsAppMessage(getMetaConfig(), payload);
    if (!result.success) {
      return res.status(502).json({ success: false, error: result.error, errorCode: result.errorCode });
    }
    res.json({ success: true, wamid: result.wamid, data: result.data });
  });

  router.post('/whatsapp/messages/read', async (req: Request, res: Response) => {
    const wamid = String(req.body?.wamid || '').trim();
    if (!wamid) return res.status(400).json({ success: false, error: 'wamid is required.' });
    const result = await markMessageAsRead(getMetaConfig(), wamid);
    if (!result.success) return res.status(502).json(result);
    res.json({ success: true });
  });

  /**
   * POST /whatsapp/campaigns/send-batch
   * { templateName, languageCode?, headerMedia?: {type, link}, recipients: [{ id, phone, variables }] }
   * Sends sequentially-bounded (5 in flight). Returns a per-recipient result - never a fake success.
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

    const config = getMetaConfig();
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
  /** GET /whatsapp/media/:id - streams an inbound media file (only ids we actually received). */
  router.get('/whatsapp/media/:id', async (req: Request, res: Response) => {
    const mediaId = String(req.params.id || '');
    if (!/^\d+$/.test(mediaId)) return res.status(400).json({ error: 'Invalid media id.' });

    const supabase = getServerSupabase();
    if (supabase) {
      const { data } = await supabase.from('messages').select('id').eq('media_url', `wa-media:${mediaId}`).limit(1);
      if (!data || data.length === 0) return res.status(404).json({ error: 'Unknown media id.' });
    } else if (isProduction()) {
      // Without a message table to check against, this would be an open proxy for our access token.
      return res.status(503).json({ error: 'Media proxy requires Supabase to be configured.' });
    }

    const config = getMetaConfig();
    if (!config.accessToken) return res.status(503).json({ error: 'Access token not configured.' });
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
  router.get('/whatsapp/webhook-events', async (_req: Request, res: Response) => {
    const events = await readWebhookEvents(undefined, 100);
    res.json({ total: events.length, events });
  });

  router.get('/whatsapp/inbound-events', async (req: Request, res: Response) => {
    const since = (req.query.since as string | undefined) || undefined;
    const events = await readWebhookEvents(since, since ? 200 : 50);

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

  router.post('/whatsapp/inbound-events/clear', blockInProduction('ENABLE_SIMULATION', 'Clearing the event buffer'), (_req: Request, res: Response) => {
    memoryEvents.length = 0;
    res.json({ success: true, message: 'In-memory event buffer cleared.' });
  });

  // ------------------------------------------------------ diagnostics (dev)
  router.post('/whatsapp/simulate-inbound', blockInProduction('ENABLE_SIMULATION', 'Inbound simulation'), async (req: Request, res: Response) => {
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
    await recordWebhookEvent({
      type: 'INBOUND_MESSAGE',
      wamid,
      from: normalized,
      details: { contactName: msgItem.contactName, type: msgItem.type, text: msgItem.text, messageIso: nowIso, simulated: true },
      signatureValid: true,
    });
    res.json({ success: true, message: `Simulated inbound message from ${normalized}`, inboundMessage: msgItem });
  });

  router.post('/whatsapp/test-handshake', async (req: Request, res: Response) => {
    const verifyToken = String(req.body?.verifyToken || '').trim();
    const match = await isValidVerifyToken(verifyToken);
    res.json({
      match,
      configured: Boolean(getMetaConfig().webhookVerifyToken || process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN),
      message: match
        ? 'Verify token matches the server configuration.'
        : 'Verify token does NOT match WHATSAPP_WEBHOOK_VERIFY_TOKEN (or any stored company token).',
    });
  });

  return router;
}

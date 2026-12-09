/**
 * Client API utility to communicate with WhatsApp Cloud API.
 * Features dual-mode support:
 * 1. Uses backend proxy (/api/whatsapp/...) when running on Express/full-stack runtime.
 * 2. All Meta calls happen on the server; the browser never holds or sends a Meta access token.
 * 3. Never throws raw HTML syntax errors like "Unexpected token 'T'".
 */

import { supabase, getSupabaseConfig } from './supabase';

/**
 * fetch() for OUR OWN /api/* routes. Attaches the signed-in user's Supabase access token so the
 * server can authenticate the call. Never used for graph.facebook.com or the public webhook handshake.
 */
async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers || {});
  if (!headers.has('Authorization') && getSupabaseConfig().isConfigured) {
    try {
      const { data } = await supabase.auth.getSession();
      const token = data?.session?.access_token;
      if (token) headers.set('Authorization', `Bearer ${token}`);
    } catch {
      /* no session available - the server will answer 401 */
    }
  }
  return fetch(input, { ...init, headers });
}

export interface WhatsAppServerConfig {
  isConfigured: boolean;
  graphApiVersion: string;
  wabaId: string;
  phoneNumberId: string;
  webhookVerifyTokenConfigured: boolean;
  appSecretConfigured: boolean;
  accessTokenConfigured: boolean;
  callbackUrl: string;
  /** true when the server itself sends bot auto-replies (the browser must not) */
  serverBotEnabled?: boolean;
}

export interface ServerMetaTemplate {
  id: string;
  name: string;
  status: 'APPROVED' | 'REJECTED' | 'PENDING' | 'PAUSED';
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  language: string;
  components: Array<{
    type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
    format?: 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'VIDEO';
    text?: string;
    example?: {
      header_text?: string[];
      body_text?: string[][];
    };
    buttons?: Array<{
      type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER';
      text: string;
      url?: string;
      phone_number?: string;
    }>;
  }>;
  rejected_reason?: string;
}

export interface WebhookEventRecord {
  id: string;
  type: 'VERIFICATION' | 'STATUS_UPDATE' | 'INBOUND_MESSAGE' | 'TEMPLATE_UPDATE' | 'UNSUPPORTED';
  timestamp: string;
  details: any;
  wamid?: string;
  status?: string;
  from?: string;
  signatureValid: boolean;
}

export interface MetaVerificationResult {
  success: boolean;
  phoneNumber?: {
    id: string;
    verifiedName: string;
    displayPhoneNumber: string;
    qualityRating: string;
    codeVerificationStatus?: string;
  };
  waba?: {
    id: string;
    name: string;
    timezone?: string;
    currency?: string;
  };
  error?: string;
  errorCode?: number;
  recommendation?: string;
}

/**
 * Safely parse HTTP response ensuring HTML error pages (like Vercel 404 "The page could not be found")
 * do NOT throw unhandled SyntaxError "Unexpected token 'T'".
 */
async function safeParseResponse(res: Response): Promise<{ isJson: boolean; data: any; text: string }> {
  try {
    const text = await res.text();
    try {
      const data = JSON.parse(text);
      return { isJson: true, data, text };
    } catch {
      return { isJson: false, data: null, text };
    }
  } catch (err: any) {
    return { isJson: false, data: null, text: err?.message || 'Failed to read response body' };
  }
}

/**
 * Map Meta Graph API error codes into actionable user advice
 */
export function mapMetaClientError(errorObj: any): { code: number; message: string; recommendation: string } {
  const code = Number(errorObj?.code) || 0;
  const msg = errorObj?.message || 'Meta Graph API request failed.';

  switch (code) {
    case 190:
      return {
        code,
        message: 'Invalid or expired Meta Access Token.',
        recommendation: 'Generate a new permanent System User token in Meta Business Manager & assign whatsapp_business_messaging permissions.',
      };
    case 100:
      return {
        code,
        message: `Invalid parameter: ${msg}`,
        recommendation: 'Check the 15-digit Phone Number ID and WABA ID. Ensure they belong to your Meta WhatsApp Business Account.',
      };
    case 131030:
      return {
        code,
        message: 'Recipient mobile number is not registered on WhatsApp.',
        recommendation: 'Verify the mobile number or ask the customer to register on WhatsApp.',
      };
    case 131047:
      return {
        code,
        message: 'Re-engagement message failed: 24-hour customer care window is closed.',
        recommendation: 'You can only send free-form messages within 24h of customer inbound messages. Use an APPROVED template message instead.',
      };
    case 131056:
      return {
        code,
        message: 'Rate limit hit on WhatsApp Cloud API.',
        recommendation: 'Slow down message dispatch rate or check your account messaging tier in WhatsApp Manager.',
      };
    default:
      return {
        code,
        message: msg,
        recommendation: 'Verify your Meta token, permissions, and network access to graph.facebook.com.',
      };
  }
}

/**
 * Fetch server-side WhatsApp configuration metadata (safe for UI)
 */
export async function fetchWhatsAppServerConfig(): Promise<WhatsAppServerConfig> {
  try {
    const res = await apiFetch('/api/whatsapp/config');
    const parsed = await safeParseResponse(res);
    if (!res.ok || !parsed.isJson) {
      return {
        isConfigured: false,
        graphApiVersion: 'v22.0',
        wabaId: 'Not Configured',
        phoneNumberId: 'Not Configured',
        webhookVerifyTokenConfigured: false,
        appSecretConfigured: false,
        accessTokenConfigured: false,
        callbackUrl: '/api/webhooks/whatsapp',
      };
    }
    return parsed.data;
  } catch {
    return {
      isConfigured: false,
      graphApiVersion: 'v22.0',
      wabaId: 'Not Configured',
      phoneNumberId: 'Not Configured',
      webhookVerifyTokenConfigured: false,
      appSecretConfigured: false,
      accessTokenConfigured: false,
      callbackUrl: '/api/webhooks/whatsapp',
    };
  }
}

/**
 * Fetch real message templates from Meta Graph API
 */
export async function fetchServerTemplates(after?: string, fallbackWabaId?: string, _fallbackToken?: string): Promise<{
  templates: ServerMetaTemplate[];
  nextCursor?: string;
  error?: string;
}> {
  try {
    const params = new URLSearchParams();
    if (after) params.append('after', after);
    if (fallbackWabaId) params.append('wabaId', fallbackWabaId);

    const url = `/api/whatsapp/templates${params.toString() ? `?${params.toString()}` : ''}`;
    const res = await apiFetch(url);
    const parsed = await safeParseResponse(res);

    if (res.ok && parsed.isJson && parsed.data?.templates) {
      return {
        templates: parsed.data.templates,
        nextCursor: parsed.data.nextCursor,
      };
    }

    if (!res.ok && parsed.data?.error) {
      console.warn('Server template proxy error:', parsed.data.error);
    }
  } catch (err) {
    console.warn('Templates fetch failed:', err);
  }

  return { templates: [], error: 'Could not load templates from the server. Check that you are signed in and WhatsApp credentials are saved.' };
}

/**
 * Create a new message template in Meta Cloud API
 */
export async function createServerTemplate(templateData: {
  name: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  language: string;
  components: any[];
}, _fallbackWabaId?: string, _fallbackToken?: string): Promise<any> {
  try {
    const res = await apiFetch('/api/whatsapp/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(templateData),
    });
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson) {
      return parsed.data;
    }
    throw new Error(parsed.data?.error || `Template creation failed (HTTP ${res.status}).`);
  } catch (err: any) {
    throw new Error(err?.message || 'Unable to reach the WhatsApp template service.');
  }
}

/**
 * Fetch registered phone numbers for the WABA
 */
export async function fetchServerPhoneNumbers(_fallbackWabaId?: string, _fallbackToken?: string): Promise<any[]> {
  try {
    const res = await apiFetch('/api/whatsapp/phone-numbers');
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson && parsed.data?.phoneNumbers) {
      return parsed.data.phoneNumbers;
    }
  } catch (err) {
    console.warn('Phone-numbers fetch failed:', err);
  }

  return [];
}

/**
 * Send a single WhatsApp message via the server's Cloud API proxy.
 * Resolves ONLY when Meta accepted the message (real wamid). Throws with Meta's error otherwise -
 * it never fabricates a message id or reports a send that did not happen.
 */
export async function sendServerWhatsAppMessage(params: {
  to: string;
  type?: 'template' | 'text' | 'image' | 'document' | 'video' | 'audio' | 'interactive';
  text?: string;
  template?: {
    name: string;
    language: { code: string };
    components?: any[];
  };
  media?: { link?: string; id?: string; caption?: string; filename?: string };
  interactive?: any;
  replyToWamid?: string;
}, _fallbackPhoneId?: string, _fallbackToken?: string): Promise<{ success: boolean; wamid: string; data: any; errorCode?: number }> {
  let res: Response;
  try {
    res = await apiFetch('/api/whatsapp/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  } catch (err: any) {
    throw new Error(`Could not reach the WhatsApp API server: ${err?.message || 'network error'}`);
  }

  const parsed = await safeParseResponse(res);
  if (res.ok && parsed.isJson && parsed.data?.success && parsed.data?.wamid) {
    return parsed.data;
  }

  const message = parsed.isJson
    ? parsed.data?.error || `WhatsApp send failed (HTTP ${res.status}).`
    : `WhatsApp API route is unavailable (HTTP ${res.status}). Make sure the server/API function is deployed.`;
  const err: any = new Error(message);
  err.errorCode = parsed.data?.errorCode;
  throw err;
}

/**
 * Dispatch a batch of template messages via the server's Cloud API proxy.
 * Returns Meta's real per-recipient outcome; throws if the batch request itself could not be made.
 */
export async function sendServerCampaignBatch(params: {
  recipients: Array<{
    id?: string;
    contactId?: string;
    phone: string;
    variables?: Record<string, string>;
  }>;
  templateName: string;
  languageCode?: string;
  headerMedia?: { type: 'image' | 'document' | 'video'; link: string };
}): Promise<{
  totalProcessed: number;
  sentCount: number;
  failedCount: number;
  results: Array<{
    recipientId: string;
    phone: string;
    success: boolean;
    wamid?: string;
    error?: string;
    errorCode?: number;
  }>;
}> {
  let res: Response;
  try {
    res = await apiFetch('/api/whatsapp/campaigns/send-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  } catch (err: any) {
    throw new Error(`Could not reach the WhatsApp API server: ${err?.message || 'network error'}`);
  }

  const parsed = await safeParseResponse(res);
  if (res.ok && parsed.isJson && Array.isArray(parsed.data?.results)) {
    return parsed.data;
  }
  throw new Error(
    parsed.isJson
      ? parsed.data?.error || `Campaign batch failed (HTTP ${res.status}).`
      : `WhatsApp API route is unavailable (HTTP ${res.status}). Make sure the server/API function is deployed.`
  );
}

/**
 * Fetch recent webhook events log for real-time observability
 */
export async function fetchServerWebhookEvents(): Promise<{
  total: number;
  events: WebhookEventRecord[];
}> {
  try {
    const res = await apiFetch('/api/whatsapp/webhook-events');
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson) {
      return parsed.data;
    }
  } catch {}
  return { total: 0, events: [] };
}

export interface InboundMessageSyncResponse {
  success: boolean;
  totalEvents: number;
  totalMessages: number;
  events: WebhookEventRecord[];
  messages: Array<{
    id: string;
    wamid: string;
    from: string;
    contactName: string;
    text: string;
    type: string;
    timestamp: string;
  }>;
  latestTimestamp: string;
}

/**
 * Fetch inbound messages and delivery events from server for live chat synchronization
 */
export async function fetchInboundWebhookEvents(since?: string): Promise<InboundMessageSyncResponse> {
  try {
    const url = since
      ? `/api/whatsapp/inbound-events?since=${encodeURIComponent(since)}`
      : '/api/whatsapp/inbound-events';
    const res = await apiFetch(url);
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson && parsed.data?.success) {
      return parsed.data;
    }
  } catch (err) {
    console.warn('Inbound webhook polling error:', err);
  }
  return {
    success: false,
    totalEvents: 0,
    totalMessages: 0,
    events: [],
    messages: [],
    latestTimestamp: new Date().toISOString(),
  };
}

/**
 * Simulate inbound message for testing Live Chat webhook ingestion
 */
export async function simulateInboundWebhookMessage(
  phone: string,
  name: string,
  text: string
): Promise<{ success: boolean; message: string; inboundMessage?: any }> {
  try {
    const res = await apiFetch('/api/whatsapp/simulate-inbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, name, text }),
    });
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson) {
      return parsed.data;
    }
  } catch (err: any) {
    return { success: false, message: err?.message || 'Failed to simulate inbound message' };
  }
  return { success: false, message: 'Server did not respond with success' };
}

/**
 * Test verify token against backend verification logic
 */
export async function testServerVerifyToken(verifyToken: string): Promise<{
  match: boolean;
  configured: boolean;
  message: string;
}> {
  try {
    const res = await apiFetch('/api/whatsapp/test-handshake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verifyToken }),
    });
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson) {
      return parsed.data;
    }
  } catch {}
  return {
    match: false,
    configured: false,
    message: 'Could not reach the server to verify the token. Check that the API is running.',
  };
}

/**
 * Save & update runtime credentials on the backend server (non-blocking)
 */
export async function saveWhatsAppServerConfig(config: {
  accessToken?: string;
  phoneNumberId?: string;
  wabaId?: string;
  appId?: string;
  appSecret?: string;
  webhookVerifyToken?: string;
  graphApiVersion?: string;
}): Promise<{
  success: boolean;
  message: string;
  isConfigured: boolean;
  wabaId: string;
  phoneNumberId: string;
}> {
  try {
    const res = await apiFetch('/api/whatsapp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson) {
      return parsed.data;
    }
    if (parsed.isJson && parsed.data?.error) {
      return {
        success: false,
        message: parsed.data.error,
        isConfigured: false,
        wabaId: config.wabaId || '',
        phoneNumberId: config.phoneNumberId || '',
      };
    }
  } catch {}
  return {
    success: false,
    message: 'Server unreachable - credentials were NOT saved on the server.',
    isConfigured: Boolean(config.accessToken && config.wabaId && config.phoneNumberId),
    wabaId: config.wabaId || '',
    phoneNumberId: config.phoneNumberId || '',
  };
}

/**
 * Test & verify WhatsApp Cloud API connection live against Meta Graph API
 * Priority 1: Backend Express server (/api/whatsapp/verify-connection)
 */
export async function verifyWhatsAppMetaConnection(credentials?: {
  accessToken?: string;
  phoneNumberId?: string;
  wabaId?: string;
  graphApiVersion?: string;
}): Promise<MetaVerificationResult> {
  // 1. Try Backend Server Proxy first
  try {
    const res = await apiFetch('/api/whatsapp/verify-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials || {}),
    });
    const parsed = await safeParseResponse(res);

    if (parsed.isJson) {
      return parsed.data;
    }
    // If response was HTML (e.g. Vercel 404 "The page could not be found"), fall through to Direct Graph API
  } catch (err) {
    console.warn('Backend verify proxy unreachable, falling back to direct Meta Graph API:', err);
  }

  return {
    success: false,
    error: 'Could not reach the server to verify the connection. Sign in again and retry.',
    recommendation: 'Meta credentials are verified by the server, never directly from the browser.',
  };
}

/**
 * Register WhatsApp Phone Number with 6-digit PIN
 * Direct implementation of POST /{phone-number-id}/register
 */
export async function registerWhatsAppPhoneNumberWithPin(
  pin: string,
  credentials?: {
    accessToken?: string;
    phoneNumberId?: string;
    graphApiVersion?: string;
  }
): Promise<{ success: boolean; message: string; data?: any }> {
  const cleanPin = pin.replace(/\D/g, '').padStart(6, '0');
  // 1. Try Backend Server Proxy first
  try {
    const res = await apiFetch('/api/whatsapp/register-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: cleanPin, ...credentials }),
    });
    const parsed = await safeParseResponse(res);
    if (parsed.isJson && parsed.data?.success) {
      return {
        success: true,
        message: 'Phone number registered successfully with 6-digit PIN via Meta Graph API.',
        data: parsed.data,
      };
    }
    if (parsed.isJson && parsed.data && !parsed.data.success) {
      return {
        success: false,
        message: parsed.data.error || 'Registration failed.',
        data: parsed.data,
      };
    }
  } catch (err) {
    console.warn('register-pin request failed:', err);
  }

  return { success: false, message: 'Registration failed: the server could not be reached.' };
}

/**
 * Update or submit WhatsApp Verified Display Name
 * Direct implementation of POST /{phone-number-id} with verified_name
 */
export async function updateWhatsAppDisplayName(
  displayName: string,
  pin?: string,
  credentials?: {
    accessToken?: string;
    phoneNumberId?: string;
    graphApiVersion?: string;
  }
): Promise<{ success: boolean; message: string; data?: any }> {
  // 1. Try Backend Server Proxy first
  try {
    const res = await apiFetch('/api/whatsapp/display-name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName, pin, ...credentials }),
    });
    const parsed = await safeParseResponse(res);
    if (parsed.isJson && parsed.data?.success) {
      return {
        success: true,
        message: parsed.data.message || `Display name '${displayName}' submitted to Meta successfully!`,
        data: parsed.data,
      };
    }
  } catch (err) {
    console.warn('display-name request failed:', err);
  }

  return { success: false, message: 'Display name update failed: the server could not be reached.' };
}

/**
 * Test Webhook Handshake Endpoint (Simulates Meta & Google Apps Script verifyWebhook test)
 * Performs GET {callbackUrl}?hub.mode=subscribe&hub.verify_token={verifyToken}&hub.challenge={challenge}
 */
export async function testWebhookHandshakeEndpoint(
  callbackUrl: string,
  verifyToken: string
): Promise<{
  success: boolean;
  statusCode: number;
  responseBody: string;
  message: string;
  challengeSent: string;
}> {
  const challenge = `test_challenge_${Math.floor(Math.random() * 899999 + 100000)}`;
  const fullUrl = `${callbackUrl}${callbackUrl.includes('?') ? '&' : '?'}hub.mode=subscribe&hub.verify_token=${encodeURIComponent(verifyToken)}&hub.challenge=${encodeURIComponent(challenge)}`;

  try {
    const res = await fetch(fullUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/plain, application/json, */*',
      },
    });
    const text = await res.text();
    const cleanText = text.trim();

    if (res.ok && cleanText === challenge) {
      return {
        success: true,
        statusCode: res.status,
        responseBody: cleanText,
        challengeSent: challenge,
        message: 'Verified (200 OK): Hub challenge matched perfectly! Meta Webhook handshake is operational.',
      };
    } else if (res.ok) {
      return {
        success: false,
        statusCode: res.status,
        responseBody: cleanText.substring(0, 200),
        challengeSent: challenge,
        message: `HTTP ${res.status} OK received, but challenge text did not match. Returned: "${cleanText.substring(0, 60)}..."`,
      };
    } else if (res.status === 404) {
      return {
        success: false,
        statusCode: res.status,
        responseBody: cleanText.substring(0, 200),
        challengeSent: challenge,
        message: `Failed (HTTP 404: Endpoint not found at ${callbackUrl}). Ensure the API (server.ts, or the Vercel function api/[...path].ts) is deployed.`,
      };
    } else if (res.status === 403) {
      return {
        success: false,
        statusCode: res.status,
        responseBody: cleanText.substring(0, 200),
        challengeSent: challenge,
        message: `Failed (HTTP 403 Forbidden: Verify token mismatch). Ensure verify token matches: "${verifyToken}"`,
      };
    } else {
      return {
        success: false,
        statusCode: res.status,
        responseBody: cleanText.substring(0, 200),
        challengeSent: challenge,
        message: `Failed (HTTP ${res.status}): ${cleanText.substring(0, 100)}`,
      };
    }
  } catch (err: any) {
    return {
      success: false,
      statusCode: 0,
      responseBody: err?.message || 'Network error',
      challengeSent: challenge,
      message: `Execution Error: ${err?.message || 'Unable to reach webhook URL'}`,
    };
  }
}



export interface SessionProfile {
  user: { id: string; name: string; email: string; mobile: string; role: string; companyId: string | null };
  company: Record<string, any> | null;
}

/** Who is signed in, according to the server (workspace user + company). */
export async function fetchSessionProfile(): Promise<{ profile?: SessionProfile; status: number; error?: string }> {
  try {
    const res = await apiFetch('/api/whatsapp/me');
    const parsed = await safeParseResponse(res);
    if (res.ok && parsed.isJson) return { profile: parsed.data as SessionProfile, status: res.status };
    return { status: res.status, error: parsed.data?.error || `Server answered HTTP ${res.status}.` };
  } catch (err: any) {
    return { status: 0, error: err?.message || 'Could not reach the server.' };
  }
}

-- ============================================================================
-- Durable webhook event feed
-- Lets the live-chat poller (/api/whatsapp/inbound-events) work on serverless
-- hosts (Vercel) where in-memory buffers do not survive between invocations.
-- Written ONLY by the server (service role). No anon/authenticated policies are
-- created on purpose: with RLS enabled and no policy, browsers cannot read it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.webhook_events (
    id TEXT PRIMARY KEY,
    company_id TEXT,
    type TEXT NOT NULL,
    wamid TEXT,
    status TEXT,
    from_phone TEXT,
    details JSONB DEFAULT '{}'::jsonb,
    signature_valid BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_created_at ON public.webhook_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_events_wamid ON public.webhook_events (wamid);

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

-- Speeds up the idempotency / status lookups the webhook performs on every delivery.
CREATE INDEX IF NOT EXISTS idx_messages_waba_message_id ON public.messages (waba_message_id);

-- Optional housekeeping: keep 30 days of events.
-- DELETE FROM public.webhook_events WHERE created_at < NOW() - INTERVAL '30 days';

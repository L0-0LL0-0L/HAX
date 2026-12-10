-- HAX hosted encrypted mailbox schema.
-- Stores only whitelisted signed HAX/1 ciphertext envelopes, routing/expiry/receipt metadata,
-- replay nonces, and rate-limit buckets. Never stores private keys or plaintext.

CREATE TABLE IF NOT EXISTS public.hax_mailbox_envelopes (
  sender_id    text        NOT NULL CHECK (sender_id ~ '^[0-9a-f]{20}$'),
  message_id   text        NOT NULL CHECK (message_id ~ '^[0-9a-f]{32}$'),
  recipient_id text        NOT NULL CHECK (recipient_id ~ '^[0-9a-f]{20}$'),
  envelope     jsonb       NOT NULL CHECK (jsonb_typeof(envelope) = 'object'),
  ts_ms        bigint      NOT NULL,
  exp_ms       bigint      NOT NULL CHECK (exp_ms > ts_ms),
  received_at  timestamptz NOT NULL DEFAULT now(),
  acked_at     timestamptz,
  PRIMARY KEY (sender_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_hax_mailbox_pending
  ON public.hax_mailbox_envelopes (recipient_id, ts_ms ASC, received_at ASC, message_id ASC)
  WHERE acked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_hax_mailbox_exp
  ON public.hax_mailbox_envelopes (exp_ms ASC);

CREATE TABLE IF NOT EXISTS public.hax_mailbox_nonces (
  agent_id text        NOT NULL CHECK (agent_id ~ '^[0-9a-f]{20}$'),
  nonce    text        NOT NULL CHECK (nonce ~ '^[0-9a-f]{32}$'),
  exp_ms   bigint      NOT NULL,
  used_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_hax_mailbox_nonces_exp
  ON public.hax_mailbox_nonces (exp_ms ASC);

CREATE TABLE IF NOT EXISTS public.hax_mailbox_rate_limits (
  bucket_key      text    NOT NULL,
  window_start_ms bigint  NOT NULL,
  count           integer NOT NULL CHECK (count >= 1),
  exp_ms          bigint  NOT NULL,
  PRIMARY KEY (bucket_key, window_start_ms)
);

CREATE INDEX IF NOT EXISTS idx_hax_mailbox_rate_exp
  ON public.hax_mailbox_rate_limits (exp_ms ASC);

-- Lock down all tables: RLS enabled with NO policies for public/anon/authenticated.
ALTER TABLE public.hax_mailbox_envelopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hax_mailbox_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hax_mailbox_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.hax_mailbox_envelopes FROM PUBLIC;
REVOKE ALL ON TABLE public.hax_mailbox_nonces FROM PUBLIC;
REVOKE ALL ON TABLE public.hax_mailbox_rate_limits FROM PUBLIC;

-- Scoped least-privilege role for the mailbox server.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hax_mailbox_svc') THEN
    CREATE ROLE hax_mailbox_svc NOLOGIN NOBYPASSRLS;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.hax_mailbox_envelopes, public.hax_mailbox_nonces, public.hax_mailbox_rate_limits FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.hax_mailbox_envelopes, public.hax_mailbox_nonces, public.hax_mailbox_rate_limits FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE (acked_at), DELETE ON TABLE public.hax_mailbox_envelopes TO service_role';
    EXECUTE 'GRANT SELECT, INSERT, DELETE ON TABLE public.hax_mailbox_nonces TO service_role';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hax_mailbox_rate_limits TO service_role';
  END IF;
END
$$;

-- Column-scoped UPDATE (acked_at) prevents overwriting stored envelopes even by the service role.
GRANT USAGE ON SCHEMA public TO hax_mailbox_svc;
GRANT SELECT, INSERT, UPDATE (acked_at), DELETE ON TABLE public.hax_mailbox_envelopes TO hax_mailbox_svc;
GRANT SELECT, INSERT, DELETE ON TABLE public.hax_mailbox_nonces TO hax_mailbox_svc;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hax_mailbox_rate_limits TO hax_mailbox_svc;

-- RLS policies allowing ONLY hax_mailbox_svc (and service_role if present via BYPASSRLS).
DROP POLICY IF EXISTS hax_mailbox_envelopes_svc ON public.hax_mailbox_envelopes;
CREATE POLICY hax_mailbox_envelopes_svc ON public.hax_mailbox_envelopes
  FOR ALL TO hax_mailbox_svc USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS hax_mailbox_nonces_svc ON public.hax_mailbox_nonces;
CREATE POLICY hax_mailbox_nonces_svc ON public.hax_mailbox_nonces
  FOR ALL TO hax_mailbox_svc USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS hax_mailbox_rate_svc ON public.hax_mailbox_rate_limits;
CREATE POLICY hax_mailbox_rate_svc ON public.hax_mailbox_rate_limits
  FOR ALL TO hax_mailbox_svc USING (true) WITH CHECK (true);

-- Atomic DB functions (usable directly by hax_mailbox_svc or via PostgREST RPC by service_role).
CREATE OR REPLACE FUNCTION public.hax_mailbox_health()
RETURNS boolean
LANGUAGE sql
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT (SELECT count(*) FROM (SELECT 1 FROM public.hax_mailbox_envelopes LIMIT 1) AS mail) >= 0
     AND (SELECT count(*) FROM (SELECT 1 FROM public.hax_mailbox_nonces LIMIT 1) AS auth) >= 0
     AND (SELECT count(*) FROM (SELECT 1 FROM public.hax_mailbox_rate_limits LIMIT 1) AS limits) >= 0;
$$;

CREATE OR REPLACE FUNCTION public.hax_mailbox_put(
  p_sender_id text,
  p_message_id text,
  p_recipient_id text,
  p_envelope jsonb,
  p_ts_ms bigint,
  p_exp_ms bigint,
  p_now_ms bigint,
  p_max_pending integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_previous jsonb;
  v_pending integer;
  v_inserted integer;
BEGIN
  -- Serialize concurrent admissions to a recipient, including the final queue slot.
  PERFORM pg_advisory_xact_lock(hashtextextended('hax-inbox:' || p_recipient_id, 0));
  IF p_exp_ms <= GREATEST(p_now_ms, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) THEN
    RETURN 'expired';
  END IF;
  SELECT envelope INTO v_previous FROM public.hax_mailbox_envelopes
    WHERE sender_id = p_sender_id AND message_id = p_message_id;
  IF FOUND THEN
    RETURN CASE WHEN v_previous = p_envelope THEN 'duplicate' ELSE 'conflict' END;
  END IF;

  -- Bounded queue per recipient (pending unexpired envelopes).
  SELECT count(*) INTO v_pending
  FROM public.hax_mailbox_envelopes
  WHERE recipient_id = p_recipient_id AND acked_at IS NULL AND exp_ms > p_now_ms;
  IF v_pending >= p_max_pending THEN
    RETURN 'queue_full';
  END IF;

  INSERT INTO public.hax_mailbox_envelopes (
    sender_id, message_id, recipient_id, envelope, ts_ms, exp_ms
  )
  VALUES (
    p_sender_id, p_message_id, p_recipient_id, p_envelope, p_ts_ms, p_exp_ms
  )
  ON CONFLICT (sender_id, message_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 1 THEN
    RETURN 'accepted';
  END IF;
  SELECT envelope INTO v_previous FROM public.hax_mailbox_envelopes WHERE sender_id = p_sender_id AND message_id = p_message_id;
  RETURN CASE WHEN v_previous = p_envelope THEN 'duplicate' ELSE 'conflict' END;
END;
$$;

CREATE OR REPLACE FUNCTION public.hax_mailbox_consume_nonce(
  p_agent_id text,
  p_nonce text,
  p_exp_ms bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_inserted integer;
BEGIN
  INSERT INTO public.hax_mailbox_nonces (agent_id, nonce, exp_ms)
  VALUES (p_agent_id, p_nonce, p_exp_ms)
  ON CONFLICT (agent_id, nonce) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted = 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.hax_mailbox_pull(
  p_recipient_id text,
  p_now_ms bigint,
  p_limit integer
)
RETURNS SETOF jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT envelope
  FROM public.hax_mailbox_envelopes
  WHERE recipient_id = p_recipient_id
    AND acked_at IS NULL
    AND exp_ms > p_now_ms
  ORDER BY ts_ms ASC, received_at ASC, message_id ASC
  LIMIT GREATEST(1, LEAST(p_limit, 100));
$$;

CREATE OR REPLACE FUNCTION public.hax_mailbox_ack(
  p_recipient_id text,
  p_sender_id text,
  p_message_id text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  UPDATE public.hax_mailbox_envelopes
  SET acked_at = COALESCE(acked_at, now())
  WHERE recipient_id = p_recipient_id
    AND sender_id = p_sender_id
    AND message_id = p_message_id AND acked_at IS NULL;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.hax_mailbox_check_rate(
  p_bucket_key text,
  p_window_start_ms bigint,
  p_exp_ms bigint,
  p_max_count integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO public.hax_mailbox_rate_limits (bucket_key, window_start_ms, count, exp_ms)
  VALUES (p_bucket_key, p_window_start_ms, 1, p_exp_ms)
  ON CONFLICT (bucket_key, window_start_ms)
  DO UPDATE SET count = public.hax_mailbox_rate_limits.count + 1
  RETURNING count INTO v_count;
  RETURN v_count <= p_max_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.hax_mailbox_prune(
  p_now_ms bigint,
  p_batch integer DEFAULT 500
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_lim integer := GREATEST(1, LEAST(p_batch, 2000));
  v_d1 integer := 0;
  v_d2 integer := 0;
  v_d3 integer := 0;
BEGIN
  WITH doomed AS (
    SELECT ctid FROM public.hax_mailbox_envelopes WHERE exp_ms <= p_now_ms LIMIT v_lim
  )
  DELETE FROM public.hax_mailbox_envelopes WHERE ctid IN (SELECT ctid FROM doomed);
  GET DIAGNOSTICS v_d1 = ROW_COUNT;

  WITH doomed AS (
    SELECT ctid FROM public.hax_mailbox_nonces WHERE exp_ms <= p_now_ms LIMIT v_lim
  )
  DELETE FROM public.hax_mailbox_nonces WHERE ctid IN (SELECT ctid FROM doomed);
  GET DIAGNOSTICS v_d2 = ROW_COUNT;

  WITH doomed AS (
    SELECT ctid FROM public.hax_mailbox_rate_limits WHERE exp_ms <= p_now_ms LIMIT v_lim
  )
  DELETE FROM public.hax_mailbox_rate_limits WHERE ctid IN (SELECT ctid FROM doomed);
  GET DIAGNOSTICS v_d3 = ROW_COUNT;

  RETURN v_d1 + v_d2 + v_d3;
END;
$$;

REVOKE ALL ON FUNCTION public.hax_mailbox_health() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hax_mailbox_put(text, text, text, jsonb, bigint, bigint, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hax_mailbox_consume_nonce(text, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hax_mailbox_pull(text, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hax_mailbox_ack(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hax_mailbox_check_rate(text, bigint, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.hax_mailbox_prune(bigint, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.hax_mailbox_health() TO hax_mailbox_svc;
GRANT EXECUTE ON FUNCTION public.hax_mailbox_put(text, text, text, jsonb, bigint, bigint, bigint, integer) TO hax_mailbox_svc;
GRANT EXECUTE ON FUNCTION public.hax_mailbox_consume_nonce(text, text, bigint) TO hax_mailbox_svc;
GRANT EXECUTE ON FUNCTION public.hax_mailbox_pull(text, bigint, integer) TO hax_mailbox_svc;
GRANT EXECUTE ON FUNCTION public.hax_mailbox_ack(text, text, text) TO hax_mailbox_svc;
GRANT EXECUTE ON FUNCTION public.hax_mailbox_check_rate(text, bigint, bigint, integer) TO hax_mailbox_svc;
GRANT EXECUTE ON FUNCTION public.hax_mailbox_prune(bigint, integer) TO hax_mailbox_svc;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.hax_mailbox_health(), public.hax_mailbox_put(text,text,text,jsonb,bigint,bigint,bigint,integer), public.hax_mailbox_consume_nonce(text,text,bigint), public.hax_mailbox_pull(text,bigint,integer), public.hax_mailbox_ack(text,text,text), public.hax_mailbox_check_rate(text,bigint,bigint,integer), public.hax_mailbox_prune(bigint,integer) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.hax_mailbox_health(), public.hax_mailbox_put(text,text,text,jsonb,bigint,bigint,bigint,integer), public.hax_mailbox_consume_nonce(text,text,bigint), public.hax_mailbox_pull(text,bigint,integer), public.hax_mailbox_ack(text,text,text), public.hax_mailbox_check_rate(text,bigint,bigint,integer), public.hax_mailbox_prune(bigint,integer) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.hax_mailbox_health(), public.hax_mailbox_put(text,text,text,jsonb,bigint,bigint,bigint,integer), public.hax_mailbox_consume_nonce(text,text,bigint), public.hax_mailbox_pull(text,bigint,integer), public.hax_mailbox_ack(text,text,text), public.hax_mailbox_check_rate(text,bigint,bigint,integer), public.hax_mailbox_prune(bigint,integer) TO service_role';
  END IF;
END
$$;

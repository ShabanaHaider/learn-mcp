-- 0016: PLANS, PAYMENTS and USAGE LIMITS (step 20).
--
-- Accounting picture: `plans` is the PRICE LIST (the same for every customer), `company_billing` is each
-- company's SUBSCRIPTION CARD (which plan it is on today), `billing_checkout_sessions` is the book of
-- PAYMENT SLIPS we handed out (each slip names the company it was made for), and `stripe_events` is the
-- register of Stripe's notices we have already processed, so one notice is never booked twice.
--
-- Like every migration this runs in EVERY tenant database, but only the SHARED database's copy is used:
-- billing is about the company as a customer of Stockroom, not part of the company's own sales data.
--
-- A company with no row in company_billing is on the default plan (src/billing.ts: "free" on the live
-- server). Only the Worker's Stripe webhook ever writes company_billing, and it does so only after
-- checking Stripe's signature; no tool can change a plan.

-- ---------------------------------------------------------------------------
-- The price list. Reference data: no company in it, so no row-level security. The connector may READ
-- it and nothing else; npm run stripe:setup (run by you, as the owner) writes the Stripe price IDs.
-- ---------------------------------------------------------------------------
CREATE TABLE plans (
  code            text    PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,20}$'),
  name            text    NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  -- Usage units a company may use per calendar month (UTC). An ordinary tool call costs 1 unit; the
  -- heavy ones (sales reports, bulk imports) cost more (src/billing.ts, TOOL_COST).
  monthly_units   integer NOT NULL CHECK (monthly_units > 0),
  -- Whether the plan includes background jobs: bulk order imports and year-end sales reports.
  background_jobs boolean NOT NULL,
  -- Price in US cents per month, for display. The real price lives in Stripe (stripe_price_id).
  price_usd_cents integer NOT NULL CHECK (price_usd_cents >= 0),
  stripe_price_id text    CHECK (stripe_price_id IS NULL OR stripe_price_id ~ '^price_[A-Za-z0-9]+$')
);

INSERT INTO plans (code, name, monthly_units, background_jobs, price_usd_cents) VALUES
  -- Limits are set from COST: roughly 1 unit = one database round trip plus a little Worker time. See BILLING.md.
  ('free', 'Free',     100, false,     0),
  ('pro',  'Pro',     2000, true,   2900),
  ('team', 'Team',   20000, true,   9900);

GRANT SELECT ON plans TO stockroom_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plans FROM PUBLIC, stockroom_app;

-- ---------------------------------------------------------------------------
-- Each company's current plan.
-- ---------------------------------------------------------------------------
CREATE TABLE company_billing (
  org_id                 text        PRIMARY KEY CHECK (org_id <> ''),
  plan_code              text        NOT NULL REFERENCES plans (code),
  stripe_customer_id     text,
  stripe_subscription_id text,
  -- The `created` time (seconds since 1970) of the newest Stripe event applied. An event older than this
  -- arrived late and is ignored, so it can't undo a newer change.
  last_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- The payment slips: every Checkout session the server created, and for WHICH company and plan.
-- When Stripe's webhook says "session cs_... was paid", THIS row (not any metadata Stripe or a client
-- sends) says which company to upgrade.
-- ---------------------------------------------------------------------------
CREATE TABLE billing_checkout_sessions (
  session_id text        PRIMARY KEY CHECK (session_id ~ '^cs_[A-Za-z0-9_]+$'),
  org_id     text        NOT NULL CHECK (org_id <> ''),
  plan_code  text        NOT NULL REFERENCES plans (code),
  created_by text        NOT NULL CHECK (created_by <> ''), -- the admin who asked for it
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Stripe events already processed. The row is written in the SAME transaction as the plan change, so
-- either both happen or neither does, and a second delivery of the same event finds it and does nothing.
-- ---------------------------------------------------------------------------
CREATE TABLE stripe_events (
  event_id     text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]+$'),
  org_id       text        NOT NULL CHECK (org_id <> ''),
  event_type   text        NOT NULL CHECK (length(event_type) <= 80),
  processed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE company_billing IS 'Step 20: each company''s current plan. Written only by the verified Stripe webhook (src/billing.ts).';
COMMENT ON TABLE billing_checkout_sessions IS 'Step 20: the Checkout sessions the server created and for which company. The webhook finds the company here.';
COMMENT ON TABLE stripe_events IS 'Step 20: Stripe events already processed (idempotency).';

GRANT SELECT, INSERT, UPDATE ON company_billing, billing_checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;
-- No DELETE for the connector (a payment record is never rubbed out), and no TRUNCATE for anyone (it ignores row-level security).
REVOKE DELETE ON company_billing, billing_checkout_sessions, stripe_events FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_billing, billing_checkout_sessions, stripe_events FROM PUBLIC, stockroom_app, CURRENT_USER;
REVOKE UPDATE ON stripe_events FROM PUBLIC, stockroom_app;

ALTER TABLE company_billing           ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_billing           FORCE  ROW LEVEL SECURITY;
ALTER TABLE billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_checkout_sessions FORCE  ROW LEVEL SECURITY;
ALTER TABLE stripe_events             ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events             FORCE  ROW LEVEL SECURITY;

CREATE POLICY stripe_events_tenant ON stripe_events FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- THE NARROW LOOKUP. A Stripe webhook arrives with no signed-in person, so no company is set, and forced
-- row-level security would show it nothing. These two policies add ONE extra way to see ONE row: by
-- presenting the exact Stripe ID (a long unguessable value) in a setting that only forBillingLookup() in
-- src/db.ts sets. There is no way to list rows, and writes always need the company (WITH CHECK).
-- (A SECURITY DEFINER function would also work, but the role check forbids those for the connector.)
CREATE POLICY billing_sessions_tenant ON billing_checkout_sessions FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true)
              OR session_id = current_setting('app.lookup_session_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY company_billing_tenant ON company_billing FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true)
              OR (stripe_subscription_id IS NOT NULL AND stripe_subscription_id = current_setting('app.lookup_subscription_id', true)))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

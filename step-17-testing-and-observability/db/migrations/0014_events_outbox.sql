-- 0014: business EVENTS (step 15), written with the TRANSACTIONAL OUTBOX pattern.
--
-- Step 15 lets the server tell apps when something happens (the MCP Events extension,
-- io.modelcontextprotocol/events), instead of the model asking again and again. Two events:
--   order.created            a new order was saved (create_order, or submit_draft)
--   sales.threshold_reached  this month's sales crossed the company's monthly revenue target
--                            (the target in the company playbook, from step 10)
--
-- THE OUTBOX. An event row is written in the SAME transaction as the order that caused it. So:
--   * the order is saved  -> its event is saved too (all or nothing)
--   * the order rolls back -> its event disappears with it, and nothing is ever sent for it
--   * sending fails after the commit -> the row is still here, marked "not published yet", and the
--     outbox sweeper (a cron every 5 minutes) puts it on the queue again. No event is lost.
-- Accounting analogy: the outbox is the "documents to post" tray. The invoice and its copy for the
-- customer go into the file together; the post room (the queue) sends the copies later. If the post
-- room loses one, the tray still shows it as unsent, and the next round sends it.
--
-- Like every migration, this runs in EVERY tenant database (npm run db:migrate).

CREATE TABLE events_outbox (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- The event's ID: a random UUID made by the Worker. Apps that receive the same event twice
  -- (a retry, a poll after a webhook) see the same ID and ignore the copy.
  event_id     uuid        NOT NULL,
  -- The position in the company's event stream, for the poll cursor. Within one company, events are
  -- written while holding the company's order-number lock (src/orders.ts), so they commit in this order.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- The payload: small, IDs and totals only, never a full customer record (book lesson 17.7).
  data         jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND length(data::text) <= 2000),
  -- "Only once" rule. order.created: the order number. sales.threshold_reached: month + target, so a
  -- month's target sends ONE event, however many orders come after it (the unique index below).
  dedupe_key   text        NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  -- The tenant envelope of the request that caused it (who, and which request, for the logs).
  caused_by    text        NOT NULL CHECK (caused_by <> ''),
  request_id   text        NOT NULL CHECK (request_id <> ''),
  -- Set when the queue consumer has handed it to every webhook subscriber. NULL = still to send.
  published_at timestamptz,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);

CREATE UNIQUE INDEX events_outbox_seq_idx ON events_outbox (org_id, seq);
CREATE INDEX events_outbox_unpublished_idx ON events_outbox (org_id, occurred_at) WHERE published_at IS NULL;

COMMENT ON TABLE events_outbox IS
  'Business events (step 15), written in the same transaction as the change that caused them, then published through a queue.';

-- WHO in each company has webhook subscriptions. The subscriptions themselves (URL, secret, filters)
-- live in each person's UserState Durable Object (step 11). This small index lets a company-wide event
-- such as sales.threshold_reached find every person who subscribed, without asking every object.
CREATE TABLE event_subscribers (
  org_id     text        NOT NULL CHECK (org_id <> ''),
  user_id    text        NOT NULL CHECK (user_id <> ''),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

COMMENT ON TABLE event_subscribers IS
  'Which people in a company have event webhook subscriptions (the details are in their UserState Durable Object).';

-- What the connector may do. The outbox: write new events and mark them published, never delete them.
-- Identity columns need no separate sequence permission.
GRANT SELECT, INSERT ON events_outbox TO stockroom_app;
GRANT UPDATE (published_at) ON events_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscribers TO stockroom_app;
REVOKE TRUNCATE ON events_outbox, event_subscribers FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as on every business table: enabled AND forced, company checked on read and write.
ALTER TABLE events_outbox     ENABLE ROW LEVEL SECURITY;
ALTER TABLE events_outbox     FORCE  ROW LEVEL SECURITY;
ALTER TABLE event_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscribers FORCE  ROW LEVEL SECURITY;

CREATE POLICY events_outbox_tenant ON events_outbox FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY event_subscribers_tenant ON event_subscribers FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Trading: business day, shift, sale, lines, payments. PLAN.md sections 8 and 9.
-- Rows arrive from devices by sync push (phase 4); the ids are client-generated UUIDs.

-- Manager-set trading rules, one row per tenant, delivered to tablets by pull. Defaults here must
-- match DEFAULT_SETTINGS in packages/shared/src/settings.ts. A tenant with no row uses the defaults.
CREATE TABLE tenant_setting (
  tenant_id     uuid PRIMARY KEY REFERENCES tenant(id),
  max_line_qty  int  NOT NULL DEFAULT 99 CHECK (max_line_qty BETWEEN 1 AND 999),
  gst_rounding  text NOT NULL DEFAULT 'half_up' CHECK (gst_rounding IN ('half_up', 'up', 'down')),
  bill_round_to int  NOT NULL DEFAULT 0 CHECK (bill_round_to IN (0, 10, 50, 100)),
  offline_days  int  NOT NULL DEFAULT 7 CHECK (offline_days BETWEEN 1 AND 60),
  -- Reasons a cashier picks from when refunding (docs/refunds-plan.md); they can still type their own. Each one is
  -- 1..60 characters, checked by the API (TradingSettings); the list is short so the tablet's picker stays short.
  refund_reasons text[] NOT NULL DEFAULT ARRAY['Wrong item served', 'Customer changed mind', 'Food quality', 'Item ran out', 'Charged by mistake']
                CHECK (cardinality(refund_reasons) <= 10),
  -- Bill discounts (docs/discounts-plan.md): the largest a tablet offers, in basis points (0 = off), and the reasons
  -- it offers (a typed one is still allowed). A sale over the cap in force is flagged at ingest, never refused.
  discount_max_bp  int NOT NULL DEFAULT 0 CHECK (discount_max_bp BETWEEN 0 AND 10000),
  discount_reasons text[] NOT NULL DEFAULT ARRAY['Staff meal', 'Regular customer', 'Complaint', 'Late order']
                   CHECK (cardinality(discount_reasons) <= 10),
  -- Kitchen notes a cashier or waiter taps onto an order line (docs/kitchen-display-plan.md rule 6); free text is
  -- still allowed. Each one is a valid line note (1..80 characters, plain text), checked by the API.
  line_notes text[] NOT NULL DEFAULT ARRAY['No onion', 'No garlic', 'Less spicy', 'Extra spicy', 'Less oil', 'Parcel']
             CHECK (cardinality(line_notes) <= 20),
  version      bigint NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
SELECT app.make_versioned('tenant_setting');

-- The tenant's logo: one row per tenant, bytes in Postgres (small, and it backs up with everything else).
-- PNG, JPEG or WebP only, never SVG (scripts). Removal is a tombstone with the bytes cleared, so tablets
-- learn of it through pull; the bytes themselves are fetched from /branding/logo, not carried in pull.
CREATE TABLE tenant_logo (
  tenant_id    uuid PRIMARY KEY REFERENCES tenant(id),
  content_type text CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes        bytea CHECK (length(bytes) BETWEEN 1 AND 262144),
  sha256       text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  version      bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  -- Live: all three present. Tombstone: all three cleared.
  CHECK ((deleted_at IS NULL AND content_type IS NOT NULL AND bytes IS NOT NULL AND sha256 IS NOT NULL)
      OR (deleted_at IS NOT NULL AND content_type IS NULL AND bytes IS NULL AND sha256 IS NULL))
);
SELECT app.make_versioned('tenant_logo');

CREATE TABLE business_day (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  outlet_id uuid NOT NULL,
  date      date NOT NULL,
  closed_at timestamptz,
  closed_by uuid,
  -- Frozen at close (PLAN 14): never edited afterwards. Sales that arrive later are flagged late_arrival
  -- and shown on the next close; they do not change this.
  totals    jsonb,
  UNIQUE (tenant_id, id),
  UNIQUE (outlet_id, date),
  CHECK ((closed_at IS NULL) = (totals IS NULL)),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlet(tenant_id, id),
  FOREIGN KEY (tenant_id, closed_by) REFERENCES app_user(tenant_id, id)
);
SELECT app.enable_tenant_rls('business_day');
REVOKE DELETE, TRUNCATE ON business_day FROM pos_app;

CREATE TABLE shift (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  outlet_id           uuid NOT NULL,
  device_id           uuid NOT NULL,
  user_id             uuid NOT NULL,
  opened_at           timestamptz NOT NULL,
  closed_at           timestamptz,
  opening_cash_paise  bigint NOT NULL CHECK (opening_cash_paise >= 0),
  counted_cash_paise  bigint CHECK (counted_cash_paise >= 0),
  expected_cash_paise bigint,
  variance_paise      bigint,
  -- Cash this drawer took for payments the server refused (phase 12 step 7d: the table was already paid on another
  -- device, or its order voided there). It is in the drawer, so it is part of expected_cash_paise; kept here so day
  -- close can say how much of the expected figure is money to refund or hand to a manager.
  refused_cash_paise  bigint CHECK (refused_cash_paise >= 0),
  -- Set only when a manager closed the shift for the cashier (a lost tablet, a cashier who went home).
  closed_by           uuid,
  -- Versioned so a tablet can pull the closing of its own shift when a manager did it (PLAN 7.4).
  version             bigint NOT NULL DEFAULT 0,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlet(tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES device(tenant_id, id),
  FOREIGN KEY (tenant_id, user_id)   REFERENCES app_user(tenant_id, id),
  FOREIGN KEY (tenant_id, closed_by) REFERENCES app_user(tenant_id, id),
  CHECK (closed_by IS NULL OR closed_at IS NOT NULL),
  -- A closed shift carries its whole count; an open one carries none of it.
  CHECK ((closed_at IS NULL) = (counted_cash_paise IS NULL)),
  CHECK ((closed_at IS NULL) = (expected_cash_paise IS NULL)),
  CHECK ((closed_at IS NULL) = (variance_paise IS NULL)),
  CHECK ((closed_at IS NULL) = (refused_cash_paise IS NULL))
);
-- One drawer per tablet at a time.
CREATE UNIQUE INDEX shift_one_open_per_device ON shift (device_id) WHERE closed_at IS NULL;
SELECT app.enable_tenant_rls('shift');
SELECT app.add_versioning('shift'); -- stamps version on every write, and withholds DELETE and TRUNCATE

CREATE TABLE sale (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  outlet_id       uuid NOT NULL,
  business_day_id uuid,                 -- assigned at ingest
  business_date   date NOT NULL,        -- the device's local business date; part of receipt uniqueness
  shift_id        uuid,
  device_id       uuid NOT NULL,
  created_by      uuid NOT NULL,        -- the waiter/cashier who took the order
  table_id        uuid,                 -- the table slot the order sits on (PLAN D14); NULL for online orders
  channel        text NOT NULL DEFAULT 'counter' CHECK (channel IN ('counter', 'zomato', 'swiggy')),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'refunded', 'void')),
  receipt_no      text,
  receipt_seq     int CHECK (receipt_seq > 0),
  device_seq      bigint,
  menu_version    bigint NOT NULL,
  -- A running order (PLAN D15, phase 12): the first sale of a table visit is its own root; a sale split off for
  -- lines that arrived after a payment points at that root. NULL: a whole sale (v1 `sale.created`, online order).
  order_root_id   uuid,
  subtotal_paise  bigint NOT NULL CHECK (subtotal_paise >= 0),
  -- A bill discount, fixed at payment (docs/discounts-plan.md): taken off before GST and split over the lines, so it is
  -- the sum of the lines' discount_paise (checked at commit, app.assert_sale_lines). discount_bp is the percentage
  -- given (NULL for a flat amount); the reason is required with any discount.
  discount_paise  bigint NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
  discount_bp     int CHECK (discount_bp BETWEEN 1 AND 10000),
  discount_reason text CHECK (length(discount_reason) BETWEEN 1 AND 200),
  tax_paise       bigint NOT NULL CHECK (tax_paise >= 0),
  round_off_paise bigint NOT NULL DEFAULT 0 CHECK (abs(round_off_paise) <= 50), -- signed; the largest step is 100, to nearest
  -- An open order may be empty (0); money that changed hands never is.
  total_paise     bigint NOT NULL CHECK (total_paise >= 0),
  created_at_device timestamptz NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now(),
  void_reason     text,
  -- The device that took the payment, whose receipt series the number is from (phase 12 step 7b: any device of the
  -- outlet may pay a table order). Set by ingest on every payment; NULL on rows written before it (fixtures) reads as
  -- device_id. Use COALESCE(paid_device_id, device_id) wherever a receipt series is meant.
  paid_device_id  uuid,
  flags           text[] NOT NULL DEFAULT '{}',
  UNIQUE (tenant_id, id),
  CHECK (total_paise = subtotal_paise - discount_paise + tax_paise + round_off_paise),
  CHECK (total_paise > 0 OR status IN ('open', 'void')),
  -- Something is always left to pay (a free meal is not a 100% discount), and a discount always says why.
  CHECK (discount_paise = 0 OR discount_paise < subtotal_paise),
  CHECK ((discount_paise > 0) = (discount_reason IS NOT NULL)),
  CHECK (discount_bp IS NULL OR discount_paise > 0),
  CHECK (discount_paise = 0 OR channel = 'counter'),
  -- A running order always sits on a table and is rung up at a counter.
  CHECK (order_root_id IS NULL OR (table_id IS NOT NULL AND channel = 'counter')),
  FOREIGN KEY (tenant_id, order_root_id)   REFERENCES sale(tenant_id, id),
  -- The receipt number is assigned at payment (PLAN 9), so only paid/refunded counter sales carry one.
  -- An online order (PLAN 11) is created by the server, not drawn from a tablet's gap-free series: it never
  -- has one, and the platform's order id is its reference.
  CHECK (CASE WHEN channel = 'counter'
              THEN (status IN ('paid', 'refunded')) = (receipt_no IS NOT NULL AND receipt_seq IS NOT NULL) OR status = 'void'
              ELSE receipt_no IS NULL AND receipt_seq IS NULL END),
  CHECK (status <> 'void' OR void_reason IS NOT NULL),
  CHECK (paid_device_id IS NULL OR receipt_seq IS NOT NULL),
  FOREIGN KEY (tenant_id, outlet_id, paid_device_id) REFERENCES device(tenant_id, outlet_id, id),
  FOREIGN KEY (tenant_id, outlet_id)       REFERENCES outlet(tenant_id, id),
  FOREIGN KEY (tenant_id, business_day_id) REFERENCES business_day(tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id)        REFERENCES shift(tenant_id, id),
  FOREIGN KEY (tenant_id, device_id)       REFERENCES device(tenant_id, id),
  FOREIGN KEY (tenant_id, created_by)      REFERENCES app_user(tenant_id, id),
  -- The table must belong to the sale's own outlet (NULL skips the check).
  FOREIGN KEY (tenant_id, outlet_id, table_id) REFERENCES dining_table(tenant_id, outlet_id, id)
);
-- Invariant 5: a receipt number is unique per device per business day: per the device that PAID (step 7b).
CREATE UNIQUE INDEX sale_receipt_uq ON sale ((COALESCE(paid_device_id, device_id)), business_date, receipt_seq) WHERE receipt_seq IS NOT NULL;
CREATE INDEX sale_creator_open_ix ON sale (created_by) WHERE status = 'open';
-- One table visit has at most one open sale: lines that arrive after a payment all land on the same split.
CREATE UNIQUE INDEX sale_one_open_per_order ON sale (order_root_id) WHERE status = 'open' AND order_root_id IS NOT NULL;
CREATE INDEX sale_order_root_ix ON sale (order_root_id) WHERE order_root_id IS NOT NULL;
SELECT app.enable_tenant_rls('sale');
-- Paid sales are never deleted (invariant 4); they are voided or refunded.
REVOKE DELETE, TRUNCATE ON sale FROM pos_app;

CREATE TABLE sale_line (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  sale_id          uuid NOT NULL,
  -- The tablet's line id for a running-order line (`order.line_added`); generated for a whole sale's lines. One
  -- logical line may have a row on a paid sale and a row for its unpaid excess on the split, so unique per sale.
  line_id          uuid NOT NULL DEFAULT gen_random_uuid(),
  item_id          uuid NOT NULL,
  name_snapshot    text NOT NULL,
  unit_price_paise bigint NOT NULL CHECK (unit_price_paise >= 0),
  gst_rate_bp      int NOT NULL CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  qty              int NOT NULL CHECK (qty > 0),
  line_total_paise bigint NOT NULL CHECK (line_total_paise >= 0),
  -- This line's share of the sale's bill discount; its GST (tax_paise) is on line_total_paise - discount_paise.
  discount_paise   bigint NOT NULL DEFAULT 0,
  tax_paise        bigint NOT NULL CHECK (tax_paise >= 0),
  -- Who rang the line up, and who took it off (a removed line is kept so reports can show it). Order lines only.
  added_by         uuid,
  added_at         timestamptz,
  removed_by       uuid,
  removed_at       timestamptz,
  -- The kitchen (phase 13, docs/kitchen-display-plan.md): the line's note ("no onion", rule 6: plain text, no money) and
  -- its prep. Set only by ingest from the fold of the order's events, which stays the truth; these serve queries and
  -- reports. Prep moves on a closed sale's lines too (a paid dish is still cooked), see sale_line_guard.
  note             text CHECK (note IS NULL OR (length(note) BETWEEN 1 AND 80 AND note !~ '[[:cntrl:]]')),
  fired_round      int CHECK (fired_round > 0),
  started_at       timestamptz,
  ready_at         timestamptz,
  served_at        timestamptz,
  UNIQUE (sale_id, line_id),
  -- Only a line the kitchen was sent can be cooking or cooked.
  CONSTRAINT sale_line_prep_fired CHECK (fired_round IS NOT NULL OR (started_at IS NULL AND ready_at IS NULL)),
  CHECK (line_total_paise = unit_price_paise * qty),
  CHECK (discount_paise BETWEEN 0 AND line_total_paise),
  CHECK ((added_by IS NULL) = (added_at IS NULL)),
  CHECK ((removed_by IS NULL) = (removed_at IS NULL)),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sale(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES item(tenant_id, id),
  FOREIGN KEY (tenant_id, added_by)   REFERENCES app_user(tenant_id, id),
  FOREIGN KEY (tenant_id, removed_by) REFERENCES app_user(tenant_id, id)
);
SELECT app.enable_tenant_rls('sale_line');
-- A running order's lines change while it is open (quantity, removal, moving to a split); once the sale has left
-- 'open' they are facts. UPDATE and DELETE are granted for that, and the guard below refuses them on any sale that
-- is not open, except for the note and prep columns. TRUNCATE is withheld (default privileges grant it).
REVOKE TRUNCATE ON sale_line FROM pos_app;

CREATE FUNCTION app.sale_line_guard() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM sale WHERE id = OLD.sale_id;
  IF st IS DISTINCT FROM 'open' THEN
    -- Kitchen rules 2 and 5: a paid or void sale's dish may still be cooked, readied or served. Every other column,
    -- including any added later, stays a fact.
    IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - ARRAY['note', 'fired_round', 'started_at', 'ready_at', 'served_at']
                          = to_jsonb(OLD) - ARRAY['note', 'fired_round', 'started_at', 'ready_at', 'served_at'] THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'a line of a % sale cannot be changed', st;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF (NEW.tenant_id, NEW.sale_id, NEW.line_id, NEW.item_id, NEW.name_snapshot, NEW.unit_price_paise, NEW.gst_rate_bp, NEW.added_by, NEW.added_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.sale_id, OLD.line_id, OLD.item_id, OLD.name_snapshot, OLD.unit_price_paise, OLD.gst_rate_bp, OLD.added_by, OLD.added_at) THEN
    RAISE EXCEPTION 'what a line is (item, name, price, rate, who added it) is immutable';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER sale_line_guard BEFORE UPDATE OR DELETE ON sale_line FOR EACH ROW EXECUTE FUNCTION app.sale_line_guard();

-- One send of a running order to the kitchen (`order.fired`, phase 13): round `round` of the visit whose root is
-- sale_id, numbered by the sending tablet. The lines it sent carry fired_round. Keyed by the event id, so a report can
-- join the ledger. An online order's accept is its one send (round 1 of the online sale, server clock, a generated id;
-- routes/online.ts moveOrder). Append-only: a send happened. REVOKE is what withholds (default privileges grant all four).
CREATE TABLE order_fire (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  sale_id     uuid NOT NULL,
  round       int NOT NULL CHECK (round > 0),
  fired_at    timestamptz NOT NULL, -- the sending tablet's clock
  fired_by    uuid NOT NULL,
  device_id   uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, sale_id)   REFERENCES sale(tenant_id, id),
  FOREIGN KEY (tenant_id, fired_by)  REFERENCES app_user(tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES device(tenant_id, id)
);
CREATE INDEX order_fire_sale_ix ON order_fire (sale_id);
SELECT app.enable_tenant_rls('order_fire');
REVOKE UPDATE, DELETE, TRUNCATE ON order_fire FROM pos_app;

CREATE TABLE payment (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  sale_id        uuid NOT NULL,
  method         text NOT NULL CHECK (method IN ('cash', 'upi', 'aggregator')),
  amount_paise   bigint NOT NULL CHECK (amount_paise > 0),
  tendered_paise bigint CHECK (tendered_paise >= 0),
  change_paise   bigint NOT NULL DEFAULT 0 CHECK (change_paise >= 0),
  upi_ref        text,
  -- Change exists only for cash, and tendered = amount + change.
  CHECK (method = 'cash' OR change_paise = 0),
  CHECK (tendered_paise IS NULL OR tendered_paise = amount_paise + change_paise),
  FOREIGN KEY (tenant_id, sale_id) REFERENCES sale(tenant_id, id)
);
SELECT app.enable_tenant_rls('payment');
REVOKE UPDATE, DELETE, TRUNCATE ON payment FROM pos_app;

-- A refund of a whole paid counter sale (PLAN 17 Q15, docs/refunds-plan.md): one row per payment method, paying back
-- exactly what that method took (checked with the payments below). The sale itself is never edited (invariant 4);
-- only its status moves to 'refunded'. Cash comes out of the drawer of shift_id, which the route takes from the
-- refunding cashier's own open shift, never from the request.
CREATE TABLE refund (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  sale_id      uuid NOT NULL,
  method       text NOT NULL CHECK (method IN ('cash', 'upi')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  reason       text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  shift_id     uuid,
  device_id    uuid,
  refunded_by  uuid NOT NULL,
  refunded_at  timestamptz NOT NULL DEFAULT now(),
  -- Pull (routes/sync.ts) sends a tablet its own refunds, so its shift slip agrees with the server even when the
  -- route's answer was lost. Stamped by app.add_versioning below.
  version      bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sale_id, method),
  -- Cash leaves a particular drawer, so a cash refund always names the shift and tablet it came from.
  CHECK (method <> 'cash' OR (shift_id IS NOT NULL AND device_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, sale_id)     REFERENCES sale(tenant_id, id),
  FOREIGN KEY (tenant_id, shift_id)    REFERENCES shift(tenant_id, id),
  FOREIGN KEY (tenant_id, device_id)   REFERENCES device(tenant_id, id),
  FOREIGN KEY (tenant_id, refunded_by) REFERENCES app_user(tenant_id, id)
);
CREATE INDEX refund_shift_ix ON refund (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX refund_pull_ix ON refund (device_id, version);
SELECT app.make_versioned('refund');
REVOKE UPDATE, DELETE, TRUNCATE ON refund FROM pos_app;

-- The sync ledger: one row per event the server has DECIDED (applied or rejected), keyed by the
-- client's event id so a retry finds its earlier answer. (tenant_id, id) rather than id alone: an id
-- another tenant used must not look like "already seen" through RLS. A deferred event (its sale has not
-- arrived yet) is not decided and leaves no row. The payload is kept so a rejected event is not lost
-- if the tablet is. The ledger is append-only: REVOKE withholds (default privileges grant all four).
CREATE TABLE sync_event (
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  id                uuid NOT NULL,
  device_id         uuid NOT NULL,
  seq               bigint NOT NULL CHECK (seq > 0),
  type              text NOT NULL,
  entity_id         uuid,                    -- the sale or shift an event is about, when it names one
  schema_version    int,
  created_at_device timestamptz NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now(),
  outcome           text NOT NULL CHECK (outcome IN ('applied', 'rejected')),
  reason            text,
  payload           jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK ((outcome = 'rejected') = (reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, device_id) REFERENCES device(tenant_id, id)
);
-- A device numbers its events 1, 2, 3...; one number is one event.
CREATE UNIQUE INDEX sync_event_device_seq_uq ON sync_event (device_id, seq);
-- Entity first: a running order's events come from every device at the outlet (phase 12, D18).
CREATE INDEX sync_event_entity_ix ON sync_event (entity_id, device_id) WHERE entity_id IS NOT NULL;
SELECT app.enable_tenant_rls('sync_event');
REVOKE UPDATE, DELETE, TRUNCATE ON sync_event FROM pos_app;

-- Invariant 4: once a sale leaves 'open' its money cannot change, and the only
-- moves are open->paid|void and paid->refunded|void.
CREATE FUNCTION app.sale_guard() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.id <> OLD.id OR NEW.outlet_id <> OLD.outlet_id
     OR NEW.device_id <> OLD.device_id OR NEW.created_by <> OLD.created_by OR NEW.order_root_id IS DISTINCT FROM OLD.order_root_id THEN
    RAISE EXCEPTION 'sale identity is immutable';
  END IF;
  IF OLD.status <> 'open' AND (NEW.subtotal_paise, NEW.discount_paise, NEW.discount_bp, NEW.discount_reason, NEW.tax_paise, NEW.round_off_paise, NEW.total_paise,
                               NEW.receipt_no, NEW.receipt_seq, NEW.business_date, NEW.table_id, NEW.paid_device_id)
       IS DISTINCT FROM (OLD.subtotal_paise, OLD.discount_paise, OLD.discount_bp, OLD.discount_reason, OLD.tax_paise, OLD.round_off_paise, OLD.total_paise,
                         OLD.receipt_no, OLD.receipt_seq, OLD.business_date, OLD.table_id, OLD.paid_device_id) THEN
    RAISE EXCEPTION 'a % sale cannot be edited', OLD.status;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status IN ('paid', 'void'))
    OR (OLD.status = 'paid' AND NEW.status IN ('refunded', 'void'))) THEN
    RAISE EXCEPTION 'sale cannot go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER sale_guard BEFORE UPDATE ON sale FOR EACH ROW EXECUTE FUNCTION app.sale_guard();

-- Invariant 3: a paid sale's payments sum to its total. A payment's amount is the part of the
-- total it covers; cash tendered above that is recorded as change (see the payment CHECKs).
-- A refunded sale is refunded whole: each method gets back exactly what it paid, and only a refunded sale has refunds.
-- Deferred to commit so the sale, its payments and its refunds can be written in any order within one transaction.
CREATE FUNCTION app.assert_sale_payments(sid uuid) RETURNS void
LANGUAGE plpgsql AS
$$
DECLARE s record; paid bigint;
BEGIN
  SELECT id, status, total_paise INTO s FROM sale WHERE id = sid;
  IF s.id IS NULL THEN RETURN; END IF;
  IF s.status <> 'refunded' AND EXISTS (SELECT 1 FROM refund WHERE sale_id = s.id) THEN
    RAISE EXCEPTION 'sale % is % but has refunds', s.id, s.status;
  END IF;
  IF s.status NOT IN ('paid', 'refunded') THEN RETURN; END IF;
  SELECT COALESCE(sum(amount_paise), 0) INTO paid FROM payment WHERE sale_id = s.id;
  IF paid <> s.total_paise THEN
    RAISE EXCEPTION 'sale % payments (%) do not equal its total (%)', s.id, paid, s.total_paise;
  END IF;
  IF s.status = 'refunded' AND EXISTS (
       SELECT 1 FROM (SELECT method, sum(amount_paise) AS a FROM payment WHERE sale_id = s.id GROUP BY method) p
       FULL JOIN (SELECT method, amount_paise AS a FROM refund WHERE sale_id = s.id) r USING (method)
       WHERE p.a IS DISTINCT FROM r.a) THEN
    RAISE EXCEPTION 'sale % refunds do not match its payments method by method', s.id;
  END IF;
END
$$;
CREATE FUNCTION app.sale_payments_ck() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN PERFORM app.assert_sale_payments(NEW.id); RETURN NULL; END $$;
CREATE FUNCTION app.payment_sale_ck() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN PERFORM app.assert_sale_payments(NEW.sale_id); RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER sale_payments_ck AFTER INSERT OR UPDATE ON sale
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.sale_payments_ck();
CREATE CONSTRAINT TRIGGER payment_sale_ck AFTER INSERT ON payment
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.payment_sale_ck();
CREATE CONSTRAINT TRIGGER refund_sale_ck AFTER INSERT ON refund
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.payment_sale_ck();

-- Every sale's bill discount is the sum of its live lines' shares (docs/discounts-plan.md). A running order's money is
-- also a cache of its live lines (phase 12): subtotal and tax are their sums, open or paid. (A whole v1 sale's
-- arithmetic is checked at ingest, where the device's own rounding is known.) Deferred to commit, like the payments
-- check, so lines and the sale can be rewritten in any order within one transaction.
CREATE FUNCTION app.assert_sale_lines(sid uuid) RETURNS void
LANGUAGE plpgsql AS
$$
DECLARE s record; net bigint; tax bigint; off bigint;
BEGIN
  SELECT id, order_root_id, subtotal_paise, discount_paise, tax_paise INTO s FROM sale WHERE id = sid;
  IF s.id IS NULL THEN RETURN; END IF;
  SELECT COALESCE(sum(line_total_paise), 0), COALESCE(sum(tax_paise), 0), COALESCE(sum(discount_paise), 0) INTO net, tax, off
    FROM sale_line WHERE sale_id = s.id AND removed_at IS NULL;
  IF off <> s.discount_paise THEN
    RAISE EXCEPTION 'sale % discount (%) is not the sum of its lines'' shares (%)', s.id, s.discount_paise, off;
  END IF;
  IF s.order_root_id IS NULL THEN RETURN; END IF;
  IF (net, tax) IS DISTINCT FROM (s.subtotal_paise, s.tax_paise) THEN
    RAISE EXCEPTION 'order % money (% + % tax) is not the sum of its live lines (% + % tax)', s.id, s.subtotal_paise, s.tax_paise, net, tax;
  END IF;
END
$$;
CREATE FUNCTION app.sale_order_lines_ck() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN PERFORM app.assert_sale_lines(NEW.id); RETURN NULL; END $$;
CREATE FUNCTION app.line_order_lines_ck() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM app.assert_sale_lines(OLD.sale_id); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM app.assert_sale_lines(NEW.sale_id); END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER sale_order_lines_ck AFTER INSERT OR UPDATE ON sale
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.sale_order_lines_ck();
CREATE CONSTRAINT TRIGGER line_order_lines_ck AFTER INSERT OR UPDATE OR DELETE ON sale_line
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.line_order_lines_ck();

-- The open-orders pull (phase 12 step 7, "12b"): one row per table visit, stamped with the tenant's commit-ordered
-- version (app.next_version, see 0003) every time any sale of the visit is written. A device that has pulled up to
-- version N can never later miss a visit change below N, for the same reason the menu pull cannot.
-- Every change to a visit writes its sale row (lines are a cache the sale's money must match, so a line write always
-- comes with a sale write; status changes are sale writes), so a trigger on `sale` alone sees every change, from
-- ingest or from a route. The stamp is DEFERRED to commit: the tenant's version row is locked only for the moment
-- between the stamp and the commit, not for the whole ingest transaction.
CREATE TABLE order_visit (
  tenant_id uuid NOT NULL REFERENCES tenant(id),
  root_id   uuid PRIMARY KEY,
  outlet_id uuid NOT NULL,
  version   bigint NOT NULL,
  FOREIGN KEY (tenant_id, root_id)   REFERENCES sale(tenant_id, id),
  FOREIGN KEY (tenant_id, outlet_id) REFERENCES outlet(tenant_id, id)
);
CREATE INDEX order_visit_pull_ix ON order_visit (outlet_id, version);
SELECT app.enable_tenant_rls('order_visit');
-- Only the trigger below writes it; the app role reads. REVOKE is what withholds (default privileges grant all four).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON order_visit FROM pos_app;

CREATE FUNCTION app.stamp_order_visit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS
$$
BEGIN
  INSERT INTO order_visit (tenant_id, root_id, outlet_id, version)
  VALUES (NEW.tenant_id, NEW.order_root_id, NEW.outlet_id, app.next_version(NEW.tenant_id))
  ON CONFLICT (root_id) DO UPDATE SET version = EXCLUDED.version;
  RETURN NULL;
END
$$;
REVOKE EXECUTE ON FUNCTION app.stamp_order_visit() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER sale_stamp_order_visit AFTER INSERT OR UPDATE ON sale
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.order_root_id IS NOT NULL) EXECUTE FUNCTION app.stamp_order_visit();

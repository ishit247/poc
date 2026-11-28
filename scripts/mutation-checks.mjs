// Mutation checks for the phase 3 guards: remove or weaken ONE guard, rebuild a fresh database,
// run the tests that are meant to protect it, and require at least one to fail.
//   node scripts/mutation-checks.mjs [--check] [--slow] [id ...]   (no ids = all; --check only validates patterns; --slow = old full rebuild per mutant)
// Each run is on a fresh database (a failing test can leave state that corrupts later results).
// The mutated file is always restored, including on Ctrl-C. A mutant whose schema or code does not
// load is reported BROKEN, not "caught": it proves nothing.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import pg from 'pg';

const API_TESTS = (...f) => ({ cwd: 'apps/api', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', ...f.map((x) => `test/${x}`)] });
const DB_TESTS = { cwd: '.', cmd: ['node', '--test', 'db/test/rls.test.mjs', 'db/test/trading.test.mjs'] };

const ONLINE = 'db/migrations/0005_online.sql';
const ONLINE_DB_TESTS = { cwd: '.', cmd: ['node', '--test', 'db/test/online.test.mjs'] };

const AUTH = 'apps/api/src/routes/auth.ts';
const ADMIN = 'apps/api/src/routes/admin.ts';
const SYNC = 'apps/api/src/routes/sync.ts';
const ORDERS = 'apps/api/src/routes/orders.ts';
const TRADING = 'db/migrations/0004_trading.sql';
const MENU = 'db/migrations/0003_menu.sql';
const OUTLETS = 'apps/api/src/routes/outlets.ts';
const TABLES_DB = { cwd: '.', cmd: ['node', '--test', 'db/test/tables.test.mjs'] };
const M = (id, file, from, to, tests, all = false) => ({ id, file, from, to, tests, all });
const ORDER = 'packages/shared/src/order.ts';
// `noDb`: the tests touch no database, so the fresh start before and after is skipped.
const SHARED_CSV = { cwd: 'packages/shared', cmd: ['node', '--import', 'tsx', '--test', 'test/csv.test.ts'], noDb: true };
const SHARED_ORDER ={ cwd: 'packages/shared', cmd: ['node', '--import', 'tsx', '--test', 'test/order.test.ts'], noDb: true };
const TABLET_ORDER = { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/order.test.ts'], noDb: true };
const TABLET_VISITS = { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/visits.test.ts'], noDb: true };
const TABLET_REFUSED = { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/refused.test.ts'], noDb: true };
const PULL_TESTS = API_TESTS('orders-pull.test.ts');

const staff = API_TESTS('staff.test.ts');
const orders = API_TESTS('orders.test.ts');
const MUTANTS = [
  // --- PIN sign-in and lockout
  M('pin-lock-ignored', AUTH, "if (state.locked) return { kind: 'locked' as const, until: state.lockedUntil };", '', staff),
  M('pin-threshold', AUTH, 'const PIN_MAX_FAILED = 5;', 'const PIN_MAX_FAILED = 50;', staff),
  M('pin-lock-per-lockstate', 'apps/api/src/lockout.ts', 'const lock = state.failed + 1 >= max;', 'const lock = state.failed + 1 >= max + 100;', API_TESTS('staff.test.ts', 'auth.test.ts')),
  M('pin-manager-allowed', AUTH, '[body.data.userId, p.outletId, TABLET_ROLES.till, p.counterKind]', "[body.data.userId, p.outletId, [...TABLET_ROLES.till, 'manager'], p.counterKind]", staff),
  M('pin-outlet-scope', AUTH, 'uo.deleted_at IS NULL AND uo.outlet_id = $2', 'uo.deleted_at IS NULL AND $2::uuid IS NOT NULL', staff),
  M('pin-inactive-user', AUTH, 'WHERE u.id = $1 AND u.active AND', 'WHERE u.id = $1 AND', staff),
  M('unlock-no-scope', ADMIN, "if (!(await manageable(c, ps.data.id, p.outletIds))) return false;\n      await clearLockout(c, ps.data.id, 'pin');", "await clearLockout(c, ps.data.id, 'pin');", staff),
  M('unlock-any-staff', ADMIN, "app.post('/users/:id/unlock', { config: { ...cfg,", "app.post('/users/:id/unlock', { config: { scope: 'outlet', permission: 'staff',", staff),
  M('session-ignores-revoked-device', 'apps/api/src/auth.ts', 'AND (s.device_id IS NULL OR d.revoked_at IS NULL)', 'AND true', staff),
  M('app-version-unvalidated', 'apps/api/src/auth.ts', 'APP_VERSION.test(reported) ? reported : null', 'reported ? String(reported) : null', staff),
  // --- users in the pull
  M('pull-tombstone-leaks-verifier', SYNC, "CASE WHEN uo.deleted_at IS NOT NULL OR NOT u.active THEN '{}'::jsonb", "CASE WHEN false THEN '{}'::jsonb", staff),
  M('pull-managers', SYNC, 'p.deviceId, TABLET_ROLES[p.counterKind]]', "p.deviceId, [...TABLET_ROLES[p.counterKind], 'manager']]", staff),
  M('pull-other-outlets', SYNC, 'WHERE uo.outlet_id = $2 AND u.role', 'WHERE $2::uuid IS NOT NULL AND u.role', staff),
  M('pull-membership-version-ignored', SYNC, 'GREATEST(u.version, uo.version)', 'u.version', staff, true),
  M('membership-noop-reversioned', ADMIN, 'DO UPDATE SET deleted_at = NULL WHERE user_outlet.deleted_at IS NOT NULL', 'DO UPDATE SET deleted_at = NULL', staff),
  M('user-not-versioned', 'db/migrations/0003_menu.sql', "SELECT app.add_versioning('app_user');", '', API_TESTS('staff.test.ts')),
  // --- order scope
  M('orders-waiter-any-order', ORDERS, "OR ($1 = 'waiter' AND sale.created_by = $2 AND sale.status = 'open'))", "OR ($1 = 'waiter' AND sale.status = 'open'))", orders),
  M('orders-waiter-sees-paid', ORDERS, "OR ($1 = 'waiter' AND sale.created_by = $2 AND sale.status = 'open'))", "OR ($1 = 'waiter' AND sale.created_by = $2))", orders),
  M('orders-outlet-scope', ORDERS, 'sale.outlet_id = ANY($3::uuid[]) AND (', '$3::uuid[] IS NOT NULL AND (', orders),
  M('orders-cashier-any-shift', ORDERS, 'sale.shift_id IN (SELECT id FROM shift WHERE user_id = $2)', 'sale.shift_id IS NOT NULL', orders),
  M('orders-void-paid', ORDERS, "WHERE sale.id = $4 AND sale.status = 'open' AND ${ORDER_SCOPE} RETURNING", 'WHERE sale.id = $4 AND ${ORDER_SCOPE} RETURNING', orders),
  M('orders-route-scope-undeclared', ORDERS, "app.post('/orders/:id/void', { config: cfg }", "app.post('/orders/:id/void', { config: { scope: 'tenant', permission: 'staff' } }", orders),
  // --- trading schema
  M('sale-edit-after-paid', TRADING, "IF OLD.status <> 'open' AND (NEW.subtotal_paise", "IF false AND (NEW.subtotal_paise", DB_TESTS),
  M('sale-reopen', TRADING, "OR (OLD.status = 'paid' AND NEW.status IN ('refunded', 'void'))) THEN", "OR (OLD.status = 'paid' AND NEW.status IN ('refunded', 'void', 'open'))) THEN", DB_TESTS),
  M('payments-overpay-ok', TRADING, 'IF paid <> s.total_paise THEN', 'IF paid < s.total_paise THEN', DB_TESTS),
  M('sale-trigger-missing', TRADING, 'CREATE CONSTRAINT TRIGGER sale_payments_ck AFTER INSERT OR UPDATE ON sale', 'CREATE CONSTRAINT TRIGGER sale_payments_ck AFTER DELETE ON sale', DB_TESTS),
  M('payment-trigger-missing', TRADING, 'CREATE CONSTRAINT TRIGGER payment_sale_ck AFTER INSERT ON payment', 'CREATE CONSTRAINT TRIGGER payment_sale_ck AFTER DELETE ON payment', DB_TESTS),
  M('sale-deletable', TRADING, 'REVOKE DELETE, TRUNCATE ON sale FROM pos_app;', '', DB_TESTS),
  M('sale-line-editable', TRADING, "IF st IS DISTINCT FROM 'open' THEN", 'IF false THEN', DB_TESTS),
  M('payment-editable', TRADING, 'REVOKE UPDATE, DELETE, TRUNCATE ON payment FROM pos_app;', '', DB_TESTS),
  M('receipt-not-unique', TRADING, 'CREATE UNIQUE INDEX sale_receipt_uq', 'CREATE INDEX sale_receipt_uq', DB_TESTS),
  M('sale-total-unchecked', TRADING, 'CHECK (total_paise = subtotal_paise - discount_paise + tax_paise + round_off_paise),', '', DB_TESTS),
  M('payment-change-on-upi', TRADING, "CHECK (method = 'cash' OR change_paise = 0),", '', DB_TESTS),
  M('open-sale-with-receipt', TRADING, "(status IN ('paid', 'refunded')) = (receipt_no IS NOT NULL AND receipt_seq IS NOT NULL)", 'true', DB_TESTS),
  M('shift-deletable', TRADING, "SELECT app.add_versioning('shift');", '', DB_TESTS),
  M('sale-line-no-rls', TRADING, "SELECT app.enable_tenant_rls('sale_line');", '', DB_TESTS),
  M('lockout-no-rls', 'db/migrations/0002_auth.sql', "SELECT app.enable_tenant_rls('login_lockout');", '', DB_TESTS),
  M('user-outlet-deletable', 'db/migrations/0003_menu.sql', "SELECT app.add_versioning('user_outlet');", '', API_TESTS('staff.test.ts')),
  // --- phase 4: push and ingest
  ...[
    ['ingest-no-duplicate-check', 'if (seen) {', 'if (false) {'],
    ['ingest-no-device-lock', "await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [p.deviceId]);", ''],
    ['ingest-defer-becomes-reject', 'throw new Defer();', "throw new Reject('sale_not_found');", true],
    ['ingest-sale-rejected-waits', "if (refused.rowCount) throw new Reject('sale_rejected');", ''],
    // A whole (v1) sale is paid where it was rung up; only a table order may be paid elsewhere (7b).
    ['ingest-pay-other-devices-sale', "if ((as === 'pay' || as === 'void') && sale.order_root_id) {", "if (as === 'pay' || as === 'void') {"],
    ['ingest-after-revocation-accepted', 'if (p.revokedAt && new Date(e.createdAt) > p.revokedAt)', 'if (false)'],
    ['ingest-line-net-unchecked', "if (l.netPaise !== l.unitPaise * l.qty) throw new Reject('line_net_mismatch');", ''],
    ['ingest-line-tax-unchecked', "if (!taxes.includes(l.taxPaise)) throw new Reject('line_tax_mismatch');", ''],
    ['ingest-subtotal-unchecked', "if (net !== ev.subtotalPaise) throw new Reject('subtotal_mismatch');", ''],
    ['ingest-tax-unchecked', "if (tax !== ev.taxPaise) throw new Reject('tax_mismatch');", ''],
    ['ingest-round-off-unbounded', "if (Math.abs(ev.roundOffPaise) > 50) throw new Reject('round_off_too_large');", ''],
    ['ingest-channel-unchecked', "if (ev.channel !== 'counter') throw new Reject('channel_not_allowed');", ''],
    ['ingest-unknown-user-ok', "if (!who.rowCount) throw new Reject('unknown_user');", '', true],
    ['ingest-unknown-item-ok', "if (items.rowCount !== ids.length) throw new Reject('unknown_item');", ''],
    ['ingest-payments-unchecked', "!== Number(sale.total_paise)) throw new Reject('payments_not_total');", '!== Number(sale.total_paise) && false) throw new Reject(\'payments_not_total\');'],
    ['ingest-receipt-no-unchecked', "if (ev.receiptNo !== `${code}-${ev.businessDate.replaceAll('-', '')}-${ev.receiptSeq}`) throw new Reject('bad_receipt_no');", ''],
    ['ingest-double-payment', "if (sale.status !== 'open') throw new Reject('already_paid');", ''],
    ['ingest-seq-reuse-ok', "throw new RejectUnrecorded('seq_reused');", 'void 0;'],
    ['ingest-unknown-type-ok', "throw new RejectUnrecorded('unknown_event_type');", 'void 0;'],
    ['ingest-future-schema-ok', "if (typeof version !== 'number' || !KNOWN[type]!.includes(version)) throw new RejectUnrecorded('unsupported_schema_version');", ''],
    ['ingest-event-id-other-device', "if (seen.device_id !== p.deviceId) return", 'if (false) return'],
    ['ingest-flag-over-cap', "flags.push('over_qty_cap')", 'void 0'],
    ['ingest-flag-settings', "flags.push('settings_differ')", 'void 0'],
    ['ingest-flag-unavailable', "flags.push('sold_unavailable')", 'void 0'],
    ['ingest-flag-clock', "flags.push('clock_ahead')", 'void 0'],
    ['ingest-flag-late-sale', "if (day.closed) flags.push('late_arrival');", ''],
    ['ingest-flag-late-payment', "CASE WHEN $6 AND NOT 'late_arrival' = ANY(flags)", 'CASE WHEN false'],
    ['ingest-business-date-from-sale', 'business_date = $4,', 'business_date = COALESCE(business_date, $4::date),'],
    ['ingest-no-audit-on-revoked', "if (p.revokedAt) {", 'if (false) {'],
  ].map(([id, from, to, all]) => M(id, 'apps/api/src/ingest.ts', from, to, API_TESTS('sync-push.test.ts'), all)),
  M('push-revoked-everywhere', 'apps/api/src/auth.ts', '($2 OR d.revoked_at IS NULL)', 'true', API_TESTS('sync-push.test.ts')),
  M('push-route-body-unstrict', SYNC, '}).strict()).min(1).max(MAX_BATCH),\n}).strict();', '})).min(1).max(MAX_BATCH),\n});', API_TESTS('sync-push.test.ts')),
  M('push-no-batch-cap', SYNC, '.min(1).max(MAX_BATCH)', '.min(1)', API_TESTS('sync-push.test.ts')),
  M('push-ledger-updatable', TRADING, 'REVOKE UPDATE, DELETE, TRUNCATE ON sync_event FROM pos_app;', '', API_TESTS('sync-push.test.ts')),
  M('push-ledger-global-key', TRADING, /PRIMARY KEY \(tenant_id, id\),(\r?\n\s*CHECK \(\(outcome)/, 'PRIMARY KEY (id),$1', API_TESTS('sync-push.test.ts')),
  M('push-ledger-no-rls', TRADING, "SELECT app.enable_tenant_rls('sync_event');", '', DB_TESTS),
  // --- phase 4: the tablet
  ...[
    ['tablet-deletes-rejected', "else if (res.status === 'rejected') { await db.outbox.update(seq, { rejected: res.reason ?? 'rejected' }); summary.parked++; }", "else if (res.status === 'rejected') { await db.outbox.delete(seq); summary.parked++; }"],
    ['tablet-deletes-deferred', "else summary.deferred++;", "else { await db.outbox.delete(seq); summary.deferred++; }"],
    ['tablet-resends-parked', ".orderBy('seq').toArray()).filter((r) => !r.rejected)", ".orderBy('seq').toArray())"],
    ['tablet-deletes-before-answer', "const r = await fetch('/api/sync/push', {", "await db.outbox.clear();\n    const r = await fetch('/api/sync/push', {"],
    ['tablet-ignores-http-error', "if (!r.ok) throw new Error(`push failed: ${r.status}`);", ''],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/sync.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/push.test.ts'], noDb: true })),
  // --- phase 5: receipts and reprints
  ...[
    ['receipt-odd-paisa-lost', 'cgstPaise: tax - Math.floor(tax / 2)', 'cgstPaise: Math.floor(tax / 2)'],
    ['receipt-tax-per-line-not-per-rate', 'byRate.set(l.gstRateBp, (byRate.get(l.gstRateBp) ?? 0) + l.taxPaise)', 'byRate.set(l.gstRateBp, l.taxPaise)'],
    ['receipt-always-tax-invoice', "v.gstEnabled ? 'Tax Invoice' : 'Bill of Supply');", "'Tax Invoice');"],
    ['receipt-gstin-when-not-registered', 'if (v.gstEnabled && v.gstin) centered', 'if (v.gstin) centered'],
    ['receipt-no-reprint-mark', "if (v.reprint) centered('*** RE-PRINT ***');", ''],
    ['receipt-round-off-sign', "v.roundOffPaise < 0 ? '-' : '+'", "'+'"],
    ['receipt-long-word-dropped', 'out.push(line + word.slice(0, room));', 'out.push(line);'],
    ['receipt-fssai-missing', "if (v.fssaiNo) out.push(center(`FSSAI: ${v.fssaiNo}`, width));", ''],
    ['receipt-words-crore', "name === 'Crore' ? wholeInWords(q) : below1000(q)", 'below1000(q)'],
    ['receipt-words-paise', "return rupees === 0 ? `${below1000(ps)} Paise Only` : `${r} and ${below1000(ps)} Paise Only`;", 'return `${r} Only`;'],
    ['receipt-timezone-ignored', 'timeZone, day:', "timeZone: 'UTC', day:"],
  ].map(([id, from, to]) => M(id, 'packages/shared/src/receipt-text.ts', from, to, { cwd: 'packages/shared', cmd: ['node', '--import', 'tsx', '--test', 'test/receipt-text.test.ts'] })),
  ...[
    ['reprint-unpaid-ok', "if (sale.status !== 'paid' && sale.status !== 'refunded') throw new Reject('not_paid');", ''],
    ['reprint-other-device', "(as === 'receipt' ? sale.paid_device_id ?? sale.device_id : sale.device_id)", "(as === 'receipt' ? p.deviceId : sale.device_id)"],
    ['reprint-no-audit-trail', "action: 'sale.reprinted'", "action: 'sale.noop'"],
    ['reprint-unknown-user-ok', "[ev.reprintedBy, p.outletId]);\n  if (!who.rowCount) throw new Reject('unknown_user');", '[ev.reprintedBy, p.outletId]);'],
    ['reprint-type-not-accepted', "'print.reprinted': [1], ", ''],
  ].map(([id, from, to]) => M(id, 'apps/api/src/ingest.ts', from, to, API_TESTS('sync-push.test.ts'))),
  ...[
    ['receipt-info-scope', "const b = receiptInfoBody.safeParse(req.body);\n    if (!ps.success || !b.success) return bad(reply);\n    const p = req.principal!;\n    if (p.kind !== 'user' || !mine(p.outletIds, ps.data.id)) return notFound(reply);", "const b = receiptInfoBody.safeParse(req.body);\n    if (!ps.success || !b.success) return bad(reply);\n    const p = req.principal!;\n    if (p.kind !== 'user') return notFound(reply);"],
    ['receipt-info-control-chars', '.regex(/^[^\\u0000-\\u001f\\u007f]+$/)', ''],
    ['receipt-info-fssai-format', 'fssaiNo: z.string().regex(/^[0-9]{14}$/).nullable()', 'fssaiNo: z.string().nullable()'],
    ['receipt-info-not-trimmed', 'address: z.string().trim().min(1)', 'address: z.string().min(1)'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/outlets.ts', from, to, API_TESTS('outlets.test.ts'))),
  M('receipt-info-fssai-db-check', 'db/migrations/0003_menu.sql', "CHECK (fssai_no IS NULL OR fssai_no ~ '^[0-9]{14}$')", '', API_TESTS('outlets.test.ts')),
  M('receipt-info-not-pulled', SYNC, ", 'address', address, 'fssaiNo', fssai_no,", ',', API_TESTS('sync-push.test.ts')),
  ...[
    ['tablet-waiter-reprints', "if (args.actor.role !== 'cashier') throw new Error('only a cashier reprints a receipt');", ''],
    ['tablet-reprint-unpaid', "if (!sale || sale.status !== 'paid') throw new Error('only a paid sale has a receipt to reprint');", ''],
    ['tablet-recent-includes-open', "where('status').anyOf('paid', 'refunded')", "where('status').anyOf('paid', 'refunded', 'open')"],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/sale.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/receipt.test.ts'], noDb: true })),
  // --- phase 6: day close
  ...[
    ['dayclose-open-shift-ignored', 'if (bl.openShifts.length || bl.openSales || unacked.length)', 'if (bl.openSales || unacked.length)'],
    ['dayclose-open-sale-ignored', 'if (bl.openShifts.length || bl.openSales || unacked.length)', 'if (bl.openShifts.length || unacked.length)'],
    ['dayclose-unsent-ignored', 'if (bl.openShifts.length || bl.openSales || unacked.length)', 'if (bl.openShifts.length || bl.openSales)'],
    ['dayclose-ack-any-device', '!acknowledgedDeviceIds.includes(d.id));\n      if (bl.', 'false);\n      if (bl.'],
    ['dayclose-any-outlet', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);\n    const { date,", "if (p.kind !== 'user') return notFound(reply);\n    const { date,"],
    ['dayclose-preview-any-outlet', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);\n    return withTenant(p.tenantId, async (c) => {\n      const day", "if (p.kind !== 'user') return notFound(reply);\n    return withTenant(p.tenantId, async (c) => {\n      const day"],
    ['dayclose-reclose', 'if (day.closed_at) return reply.code(409)', 'if (false) return reply.code(409)'],
    ['dayclose-future-day', "if (date > (await today(c, ps.data.id)))", 'if (false)'],
    ['dayclose-not-frozen', 'SET closed_at = now(), closed_by = $2, totals = $3 WHERE id = $1 AND closed_at IS NULL', "SET closed_at = now(), closed_by = $2, totals = $3::jsonb - \\'grossPaise\\' WHERE id = $1 AND closed_at IS NULL"],
    ['dayclose-late-seen-twice', 'AND e.received_at > $3)', 'AND e.received_at > $3 - interval \'100 years\')'],
    ['dayclose-gaps-hidden', 'WHERE NOT n = ANY(g.have)', 'WHERE false AND NOT n = ANY(g.have)'],
    ['dayclose-upi-as-cash', "cashPaise: by.cash ?? 0", 'cashPaise: (by.cash ?? 0) + (by.upi ?? 0)'],
    ['forceclose-any-outlet', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);\n    return withTenant(p.tenantId, async (c) => {\n      // Lock", "if (p.kind !== 'user') return notFound(reply);\n    return withTenant(p.tenantId, async (c) => {\n      // Lock"],
    ['forceclose-shift-of-other-outlet', 'AND outlet_id = $2 FOR UPDATE', 'AND $2::uuid IS NOT NULL FOR UPDATE'],
    ['forceclose-twice', 'if (s.closed_at) return reply.code(409).send({ error: \'already closed\' });\n      const pays', 'const pays'],
    ['forceclose-expected-ignores-sales', 'expectedCash(s.opening, [...pays.rows, ...refused],', 'expectedCash(s.opening, [...refused],'],
    ['forceclose-no-audit', "action: 'shift.force_close'", "action: 'shift.noop'"],
    ['forceclose-negative-count', 'countedCashPaise: z.number().int().min(0).max(100_000_000)', 'countedCashPaise: z.number().int().max(100_000_000)'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/dayclose.ts', from, to, API_TESTS('sync-push.test.ts'))),
  // The open-order list behind the blocker (void from the day-close screen): the same rows as the count.
  ...[
    ['dayclose-list-any-outlet', "WHERE s.outlet_id = $1 AND s.status = 'open' AND s.business_date <= $2", "WHERE $1::uuid IS NOT NULL AND s.status = 'open' AND s.business_date <= $2"],
    ['dayclose-list-voided-too', "WHERE s.outlet_id = $1 AND s.status = 'open' AND s.business_date <= $2", "WHERE s.outlet_id = $1 AND s.status IN ('open', 'void') AND s.business_date <= $2"],
    ['dayclose-list-any-date', "WHERE s.outlet_id = $1 AND s.status = 'open' AND s.business_date <= $2", "WHERE s.outlet_id = $1 AND s.status = 'open' AND $2::date IS NOT NULL"],
    ['dayclose-list-removed-lines', 'FROM sale_line l WHERE l.sale_id = s.id AND l.removed_at IS NULL)', 'FROM sale_line l WHERE l.sale_id = s.id)'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/dayclose.ts', from, to, API_TESTS('zz-online-dayclose.test.ts'))),
  // --- phase 7 step 6: settlement import
  ...[
    ['settle-upload-any-outlet', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);\n    const { channel,", "if (p.kind !== 'user') return notFound(reply);\n    const { channel,"],
    ['settle-list-any-outlet', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);\n    return withTenant(p.tenantId, async (c) => (await c.query(", "if (p.kind !== 'user') return notFound(reply);\n    return withTenant(p.tenantId, async (c) => (await c.query("],
    ['settle-read-any-outlet', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);\n    return withTenant(p.tenantId, async (c) => (await report(", "if (p.kind !== 'user') return notFound(reply);\n    return withTenant(p.tenantId, async (c) => (await report("],
    ['settle-report-other-outlet', 'WHERE i.id = $1 AND i.outlet_id = $2', 'WHERE i.id = $1 AND $2::uuid IS NOT NULL'],
    ['settle-match-other-outlet', 'WHERE o.outlet_id = $1 AND o.channel = $2 AND o.external_order_id = ANY', 'WHERE $1::uuid IS NOT NULL AND o.channel = $2 AND o.external_order_id = ANY'],
    ['settle-match-other-channel', 'AND o.channel = $2 AND o.external_order_id = ANY', 'AND $2::text IS NOT NULL AND o.external_order_id = ANY'],
    ['settle-amount-ignored', "o.total === l.grossPaise ? 'matched'", "true ? 'matched'"],
    ['settle-missing-hidden', "AND o.status = 'handed_over' AND s.business_date BETWEEN", "AND false AND s.business_date BETWEEN"],
    ['settle-missing-other-outlet', 'WHERE o.outlet_id = $1 AND o.channel = $2 AND o.status', 'WHERE $1::uuid IS NOT NULL AND o.channel = $2 AND o.status'],
    ['settle-missing-undated', 'AND s.business_date BETWEEN $3 AND $4', 'AND $3::date IS NOT NULL AND $4::date IS NOT NULL'],
    ['settle-period-uncapped', 'days(periodFrom, periodTo) > MAX_PERIOD_DAYS', 'false'],
    ['settle-no-audit', "action: 'settlement.import'", "action: 'settlement.noop'"],
    ['settle-commission-wrong', 'commissionPaise: sum(\'grossPaise\', L) - sum(\'payoutPaise\', L)', 'commissionPaise: sum(\'payoutPaise\', L)'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/settlement.ts', from, to, API_TESTS('settlement.test.ts'))),
  ...[
    ['settle-parse-duplicate-ids', 'if (first) return void errors.push', 'if (false) return void errors.push'],
    ['settle-parse-header-optional', 'if (missing.length) return', 'if (false) return'],
    ['settle-parse-negative-gross', 'if (gross < 0) return void', 'if (false) return void'],
    ['settle-parse-float-money', 'const p = parseRupees(body) as number;', 'const p = Math.round(parseFloat(body) * 100);'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/settlement.ts', from, to, API_TESTS('settlement.test.ts'))),
  // The CSV reader every import uses (settlements, admin catalog, manager menu). Pure code: no database.
  ...[
    ['settle-parse-bom', "text.replace(/^\\u{FEFF}/u, '')", 'text'],
    ['settle-parse-quote-escape', "if (src[i + 1] === '\"') { field += '\"'; i++; } else quoted = false;", 'quoted = false;'],
    ['csv-formula-not-undone', "s.startsWith(\"'\") && FORMULA.test(s.slice(1)) ? s.slice(1) : s", 's'],
  ].map(([id, from, to]) => M(id, 'packages/shared/src/csv.ts', from, to, SHARED_CSV)),
  ...[
    ['void-paid-sale', "if (sale.status !== 'open') throw new Reject(sale.status === 'void' ? 'already_void' : 'not_open');", ''],
    ['void-twice-silent', "throw new Reject(sale.status === 'void' ? 'already_void' : 'not_open')", "throw new Reject('not_open')"],
    ['void-no-audit', "action: 'sale.voided'", "action: 'sale.noop'"],
    ['void-reason-not-stored', "SET status = 'void', void_reason = $2 WHERE id = $1`, [ev.saleId, ev.reason]", "SET status = 'void', void_reason = 'x' WHERE id = $1 AND $2::text IS NOT NULL`, [ev.saleId, ev.reason]"],
    // `all`: the guard now exists twice (applyVoid and the order void), and the mutant weakens both.
  ].map(([id, from, to]) => M(id, 'apps/api/src/ingest.ts', from, to, API_TESTS('sync-push.test.ts'), true)),
  M('void-reason-open-ended', 'packages/shared/src/events.ts', "reason: z.enum(['abandoned_at_shift_close'])", 'reason: z.string()', API_TESTS('sync-push.test.ts')),
  ...[
    ['tablet-abandoned-not-voided', "for (const s of await db.sales.filter((x) => x.status === 'open').toArray())", 'for (const s of [] as LocalSale[])'],
    ['tablet-void-paid-too', "db.sales.filter((x) => x.status === 'open')", "db.sales.filter((x) => x.status !== 'void')"],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/shift.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/sale.test.ts'], noDb: true })),
  // --- tablet learns of a manager's force-close
  ...[
    ['forcepull-any-device', 'AND device_id = $4 AND closed_by IS NOT NULL', 'AND $4::uuid IS NOT NULL AND closed_by IS NOT NULL'],
    ['forcepull-own-closes-too', 'AND device_id = $4 AND closed_by IS NOT NULL', 'AND device_id = $4 AND closed_at IS NOT NULL'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/sync.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/push.test.ts'], noDb: true })),
  M('forceclose-reason-indistinct', 'apps/api/src/ingest.ts', "shift.closed_by ? 'shift_force_closed' : 'shift_already_closed'", "'shift_already_closed'", { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/push.test.ts'] }),
  ...[
    ['tablet-force-reason-parked', "res.status === 'rejected' && res.reason === 'shift_force_closed'", "false"],
    ['tablet-pull-ignores-shift', "if (c.type === 'shift') {", "if (false) {"],
    ['tablet-pull-overwrites-own-close', 'if (s && !s.closedAt) {', 'if (s) {'],
    ['tablet-pull-no-server-figures', '} else if (s && !s.closedByManager) {', '} else if (false) {'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/sync.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/push.test.ts'], noDb: true })),
  M('dayclose-outbox-header-ignored', 'apps/api/src/auth.ts', 'outbox_pending = COALESCE($3, outbox_pending)', 'outbox_pending = outbox_pending', API_TESTS('sync-push.test.ts')),
  // --- phase 7: online orders (schema guards)
  ...[
    ['online-receipt-rule', TRADING, 'ELSE receipt_no IS NULL AND receipt_seq IS NULL END', 'ELSE true END'],
    ['online-lifecycle-any-move', ONLINE, 'IF NOT (\n       (OLD.status = \'received\'', 'IF false AND NOT (\n       (OLD.status = \'received\''],
    ['online-identity-editable', ONLINE, 'IF (NEW.tenant_id, NEW.outlet_id, NEW.sale_id,', 'IF false AND (NEW.tenant_id, NEW.outlet_id, NEW.sale_id,'],
    ['online-id-unique-per-platform', ONLINE, 'UNIQUE (tenant_id, channel, external_order_id),', 'UNIQUE (tenant_id, channel, external_order_id, id),'],
    ['online-reason-optional', ONLINE, "CHECK (status NOT IN ('rejected', 'cancelled') OR reason IS NOT NULL),", 'CHECK (true),'],
    ['online-event-editable', ONLINE, 'REVOKE UPDATE, DELETE, TRUNCATE ON online_order_event FROM pos_app;', 'REVOKE TRUNCATE ON online_order_event FROM pos_app;'],
    ['online-settlement-line-editable', ONLINE, 'REVOKE UPDATE, DELETE, TRUNCATE ON settlement_line FROM pos_app;', 'REVOKE TRUNCATE ON settlement_line FROM pos_app;'],
    ['online-order-deletable', ONLINE, 'REVOKE DELETE, TRUNCATE ON online_order FROM pos_app;', 'REVOKE TRUNCATE ON online_order FROM pos_app;'],
    ['online-outbox-no-dedupe', ONLINE, 'UNIQUE (tenant_id, dedupe_key),', 'UNIQUE (tenant_id, id),'],
  ].map(([id, file, from, to]) => M(id, file, from, to, ONLINE_DB_TESTS)),
  // --- phase 7: the online order API
  ...[
    ['online-api-scope-ignored', "const SCOPE = 'o.outlet_id = ANY($1::uuid[])';", "const SCOPE = '(o.outlet_id = ANY($1::uuid[]) OR true)';"],
    ['online-api-waiter-allowed', "const cfg = { scope: 'outlet', permission: 'till' } as const;", "const cfg = { scope: 'outlet', permission: 'staff' } as const;"],
    ['online-api-any-move', "if (!(NEXT[from] ?? []).includes(to) && !(to === 'expired' && from === 'received')) return", "if (false) return"],
    ['online-api-reason-optional', "&& !extra.reason) return { kind: 'reason_required' as const };", "&& false) return { kind: 'reason_required' as const };"],
    ['online-api-no-void-on-reject', "await c.query(`UPDATE sale SET status = 'void', void_reason = $2 WHERE id = $1`", "await c.query(`SELECT $2::text, $1::uuid`"],
    ['online-api-no-payment', "await c.query(`INSERT INTO payment (tenant_id, sale_id, method, amount_paise) VALUES ($1,$2,'aggregator',$3)`, [a.tenantId, o.sale_id, sale.total_paise]);", ''],
    ['online-api-duplicate-creates', "if (existing) return { kind: 'existing' as const, id: existing.id as string };", ''],
    ['online-api-override-unflagged', 'if (unit !== it.price) overridden = true;', ''],
    ['online-api-tax-dropped', 'tax += amt.tax as number;', 'tax += 0;'],
    ['online-api-no-event-row', "`INSERT INTO online_order_event (tenant_id, online_order_id, from_status, to_status, actor_id, device_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`,\n    [a.tenantId, id, from, to, a.userId, a.deviceId, { reason: extra.reason ?? null }]);", "`SELECT $1::uuid, $2::uuid, $3::text, $4::text, $5::uuid, $6::uuid, $7::text`,\n    [a.tenantId, id, from, to, a.userId, a.deviceId, '']);"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/online.ts', from, to, API_TESTS('online.test.ts'))),
  // --- phase 7: the stream
  M('stream-wakes-every-outlet', 'apps/api/src/hub.ts', 'for (const fn of byOutlet.get(outletId) ?? []) fn();', 'for (const set of byOutlet.values()) for (const fn of set) fn();', API_TESTS('online.test.ts')),
  M('stream-silent-on-create', 'apps/api/src/routes/online.ts', "case 'created': publish(r.order.outletId); return", "case 'created': return", API_TESTS('online.test.ts')),
  // --- phase 7: the expiry job
  M('expiry-ignores-deadline', 'db/migrations/0005_online.sql', 'AND accept_by IS NOT NULL AND accept_by < now());', 'AND accept_by IS NOT NULL);', API_TESTS('online.test.ts')),
  M('expiry-takes-accepted', 'db/migrations/0005_online.sql', "app.job', true) = 'expire_online' AND status = 'received'", "app.job', true) = 'expire_online' AND status IN ('received', 'accepted')", API_TESTS('online.test.ts')),
  M('expiry-scan-open-to-all', 'db/migrations/0005_online.sql', "USING (current_setting('app.job', true) = 'expire_online' AND", 'USING (', API_TESTS('online.test.ts')),
  M('expiry-one-tenant-only', 'apps/api/src/jobs/expireOnline.ts', 'for (const d of due) {', 'for (const d of due.filter((x) => x.tenant_id.endsWith("a"))) {', API_TESTS('online.test.ts')),
  // Outbox: queueing, dedupe, retry, the scan window, the delete revoke.
  M('outbox-not-queued', 'apps/api/src/routes/online.ts', 'if (action) {', 'if (action && false) {', API_TESTS('outbox.test.ts')),
  M('outbox-no-dedupe', 'db/migrations/0005_online.sql', '  UNIQUE (tenant_id, dedupe_key),\n  CHECK ((status', '  CHECK ((status', API_TESTS('outbox.test.ts')),
  M('outbox-failure-forgotten', 'apps/api/src/jobs/outbox.ts', 'const attempts = m.attempts + 1;', 'const attempts = m.attempts;', API_TESTS('outbox.test.ts')),
  M('outbox-no-backoff', 'apps/api/src/jobs/outbox.ts', 'return Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);', 'return 0;', API_TESTS('outbox.test.ts')),
  M('outbox-retries-failed', 'apps/api/src/jobs/outbox.ts', "CASE WHEN $2::int >= $4::int THEN 'failed' ELSE 'pending' END", "'pending'", API_TESTS('outbox.test.ts')),
  M('outbox-done-without-sending', 'apps/api/src/jobs/outbox.ts', 'await send(m);', '', API_TESTS('outbox.test.ts')),
  M('outbox-scan-open-to-all', 'db/migrations/0005_online.sql', "USING (current_setting('app.job', true) = 'outbox' AND", 'USING (', API_TESTS('outbox.test.ts')),
  M('outbox-scan-ignores-due', 'db/migrations/0005_online.sql', "status = 'pending' AND next_attempt_at <= now());", "status = 'pending');", API_TESTS('outbox.test.ts')),
  M('outbox-delete-granted', 'db/migrations/0005_online.sql', 'REVOKE DELETE, TRUNCATE ON integration_outbox FROM pos_app;', '', API_TESTS('outbox.test.ts')),
  // --- phase 9: inbound webhooks and the platform senders
  ...[
    ['webhook-signature-unchecked', 'apps/api/src/routes/webhooks.ts', ' || !provider.verifySignature(integ.secret, ts, raw, sig)', ''],
    ['webhook-signature-any-same-length', 'apps/api/src/providers/index.ts', 'return got.length === want.length && timingSafeEqual(got, want);', 'return got.length === want.length;'],
    ['webhook-replay-window-off', 'apps/api/src/providers/index.ts', 'Math.abs(nowMs - ts * 1000) > MAX_SKEW_MS', 'false'],
    ['webhook-unmapped-dropped', 'apps/api/src/routes/webhooks.ts', '{ provider: ch, rawPayload: raw, unmapped }', '{ provider: ch, rawPayload: raw, unmapped: [] }'],
    ['webhook-raw-not-kept', 'apps/api/src/routes/webhooks.ts', '{ provider: ch, rawPayload: raw, unmapped }', '{ provider: ch, rawPayload: null as unknown as string, unmapped }'],
    ['webhook-platform-price-ignored', 'apps/api/src/routes/webhooks.ts', 'qty: l.qty, unitPaise: l.unitPaise }));', 'qty: l.qty }));'],
    ['webhook-rejection-not-recorded', 'apps/api/src/routes/webhooks.ts', 'await c.query(`INSERT INTO inbound_event', 'await c.query(`SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text -- INSERT INTO inbound_event'],
    ['webhook-sender-pretends-success', 'apps/api/src/jobs/outbox.ts', "async () => { throw new Error(`${provider}: partner API not configured`); }", 'async () => {}'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('webhooks.test.ts'))),
  // --- online orders not completed (PLAN 17 Q16): a separate day-close line
  M('dc-online-not-completed-any-status', 'apps/api/src/routes/dayclose.ts', "AND oo.status IN ('rejected', 'cancelled', 'expired')`, [outletId, date])", '`, [outletId, date])', API_TESTS('zz-reports.test.ts')),
  // --- discounts step 3: reports and day close (zz-reports.test.ts)
  M('disc-dc-discount-all-statuses', 'apps/api/src/routes/dayclose.ts', "sum(discount_paise) FILTER (WHERE status = 'paid')", 'sum(discount_paise)', API_TESTS('zz-reports.test.ts')),
  M('disc-report-discount-dropped', 'apps/api/src/reports.ts', 'sum(b.discount_paise)::bigint AS discount', '0::bigint AS discount', API_TESTS('zz-reports.test.ts')),
  M('disc-report-discounted-bills-all', 'apps/api/src/reports.ts', 'count(*) FILTER (WHERE b.discount_paise > 0)', 'count(*)', API_TESTS('zz-reports.test.ts')),
  M('disc-items-net-before-discount', 'apps/api/src/reports.ts', 'sum(l.line_total_paise - l.discount_paise)::bigint AS net', 'sum(l.line_total_paise)::bigint AS net', API_TESTS('zz-reports.test.ts')),
  M('dc-online-not-completed-any-day', 'apps/api/src/routes/dayclose.ts', 'WHERE s.outlet_id = $1 AND s.business_date = $2::date AND oo.status', 'WHERE s.outlet_id = $1 AND $2::date IS NOT NULL AND oo.status', API_TESTS('zz-reports.test.ts')),
  // --- offline lock (PLAN 7.2, apps/counter/src/lock.ts)
  ...[
    ['lock-never-locks', "if (leftMs <= 0) return { state: 'locked', reason: 'too_long' };", ''],
    ['lock-clock-unchecked', "if (nowMs < at - CLOCK_SLACK_MS) return { state: 'locked', reason: 'clock' };", ''],
    ['lock-no-contact-open', "if (Number.isNaN(at)) return { state: 'locked', reason: 'never' };", "if (Number.isNaN(at)) return { state: 'ok' };"],
    ['lock-contact-earliest', 'Date.parse(b) - Date.parse(a))[0]', 'Date.parse(a) - Date.parse(b))[0]'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/lock.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', 'test/lock.test.ts'], noDb: true })),
  // --- phase 9 UI: manager integration and item-map routes (routes/integrations.ts)
  M('integ-any-outlet', 'apps/api/src/routes/integrations.ts', "if (p.kind !== 'user' || !p.outletIds.includes(ps.data.id)) return notFound(reply);",
    "if (p.kind !== 'user') return notFound(reply);", API_TESTS('integrations.test.ts'), true),
  ...[
    ['integ-device-any-outlet', 'FROM device WHERE id = $2 AND outlet_id = $1 AND revoked_at IS NULL', 'FROM device WHERE id = $2 AND $1::uuid IS NOT NULL AND revoked_at IS NULL'],
    ['integ-user-any-outlet', 'WHERE u.id = $3 AND uo.outlet_id = $1 AND uo.deleted_at IS NULL AND u.active) AS usr', 'WHERE u.id = $3 AND $1::uuid IS NOT NULL AND uo.deleted_at IS NULL AND u.active) AS usr'],
    ['integ-secret-cleared-when-omitted', 'webhook_secret_sealed = COALESCE($6, webhook_secret_sealed)', "webhook_secret_sealed = COALESCE($6, 'v1:' || repeat('A', 40))"],
    ['integ-secret-returned', 'enabled, last_event_at AS "lastEventAt"\n           FROM outlet_integration', 'enabled, last_event_at AS "lastEventAt", webhook_secret_sealed AS "secretSealed"\n           FROM outlet_integration'],
    ['itemmap-delete-any-outlet', 'DELETE FROM item_channel_map WHERE id = $1 AND outlet_id = $2', 'DELETE FROM item_channel_map WHERE id = $1 AND $2::uuid IS NOT NULL'],
    ['itemmap-unmapped-includes-mapped', "m.external_item_id = l->>'externalItemId')", "m.external_item_id = l->>'externalItemId' AND false)"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/integrations.ts', from, to, API_TESTS('integrations.test.ts'))),
  M('webhook-event-editable', 'db/migrations/0006_integrations.sql','REVOKE UPDATE, DELETE, TRUNCATE ON inbound_event FROM pos_app;', '', API_TESTS('webhooks.test.ts')),
  // --- phase 11 step 6: the revoke reason is validated before anything changes
  M('revoke-reason-unchecked', 'apps/api/src/routes/auth.ts', 'if (!params.success || !body.success) return bad(reply);', 'if (!params.success) return bad(reply);', API_TESTS('auth.test.ts')),
  // --- phase 11 step 6: sealed secrets (security/crypto.ts and the two sealed columns)
  ...[
    ['secret-row-binding-off', 'export const webhookSecretContext = (integrationId: string) => `outlet_integration.webhook_secret:${integrationId}`;', "export const webhookSecretContext = (_integrationId: string) => 'outlet_integration.webhook_secret';"],
    ['secret-prod-key-optional', "if (process.env.NODE_ENV === 'production') throw new Error('SECRETS_KEY is not set (base64 of 32 random bytes)');", ''],
    ['secret-key-length-unchecked', "if (k.length !== 32) throw new Error('SECRETS_KEY must be base64 of exactly 32 bytes');", ''],
    ['secret-webhook-short-allowed', '  if (secret.length < WEBHOOK_SECRET_MIN) throw', '  if (false) throw'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/security/crypto.ts', from, to, { cwd: 'apps/api', cmd: ['node', '--import', 'tsx', '--test', 'test/secrets.test.ts'], noDb: true })),
  ...[
    ['secret-plain-webhook-allowed', 'db/migrations/0006_integrations.sql', "webhook_secret_sealed text NOT NULL CHECK (webhook_secret_sealed ~ '^v1:[A-Za-z0-9_-]{40,}$'),", 'webhook_secret_sealed text NOT NULL,'],
    ['secret-plain-totp-allowed', 'db/migrations/0007_platform.sql', "totp_secret_sealed text NOT NULL CHECK (totp_secret_sealed ~ '^v1:[A-Za-z0-9_-]{40,}$'),", 'totp_secret_sealed text NOT NULL,'],
  ].map(([id, file, from, to]) => M(id, file, from, to, { cwd: '.', cmd: ['node', '--test', 'db/test/platform.test.mjs'] })),
  // --- phase 8: reports
  ...[
    ['rep-named-outlet-unchecked', 'apps/api/src/routes/reports.ts', 'if (outletId && !p.outletIds.includes(outletId)) return', 'if (false) return'],
    ['rep-everyone-allowed', 'apps/api/src/routes/reports.ts', "permission: 'manager' } as const;", "permission: 'till' } as const;"],
    ['rep-range-uncapped', 'apps/api/src/routes/reports.ts', '>= MAX_DAYS) return', '>= 1e9) return'],
    ['rep-impossible-date', 'apps/api/src/routes/reports.ts', '&& new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s', ''],
    ['rep-today-final', 'apps/api/src/reports.ts', "$2::date >= (now() AT TIME ZONE timezone)::date", "$2::date > (now() AT TIME ZONE timezone)::date"],
    ['rep-sales-any-outlet', 'apps/api/src/reports.ts', "WHERE s.outlet_id = ANY($1::uuid[]) AND s.business_date BETWEEN $2::date AND $3::date AND s.status = 'paid'", "WHERE $1::uuid[] IS NOT NULL AND s.business_date BETWEEN $2::date AND $3::date AND s.status = 'paid'"],
    ['rep-sales-counts-voids', 'apps/api/src/reports.ts', "AND s.status = 'paid'`;", "AND s.status IN ('paid', 'void')`;"],
    ['rep-sales-undated', 'apps/api/src/reports.ts', "AND s.business_date BETWEEN $2::date AND $3::date AND s.status = 'paid'", "AND $2::date IS NOT NULL AND $3::date IS NOT NULL AND s.status = 'paid'"],
    ['rep-sales-from-only', 'apps/api/src/reports.ts', "AND s.business_date BETWEEN $2::date AND $3::date AND s.status = 'paid'", "AND s.business_date >= $2::date AND s.status = 'paid'"],
    ['rep-sales-to-only', 'apps/api/src/reports.ts', "AND s.business_date BETWEEN $2::date AND $3::date AND s.status = 'paid'", "AND s.business_date <= $3::date AND s.status = 'paid'"],
    ['rep-cash-is-upi', 'apps/api/src/reports.ts', "FILTER (WHERE method = 'cash'), 0) AS cash", "FILTER (WHERE method = 'upi'), 0) AS cash"],
    ['rep-hour-in-server-zone', 'apps/api/src/reports.ts', 'b.created_at_device AT TIME ZONE b.timezone)::int', 'b.created_at_device)::int'],
    ['rep-voids-any-outlet', 'apps/api/src/reports.ts', "WHERE s.outlet_id = ANY($1::uuid[]) AND s.business_date BETWEEN $2::date AND $3::date AND s.status IN", "WHERE $1::uuid[] IS NOT NULL AND s.business_date BETWEEN $2::date AND $3::date AND s.status IN"],
    ['rep-voids-undated', 'apps/api/src/reports.ts', "AND s.business_date BETWEEN $2::date AND $3::date AND s.status IN ('void', 'refunded')", "AND s.status IN ('void', 'refunded')"],
    ['rep-variance-any-outlet', 'apps/api/src/reports.ts', 'WHERE sh.outlet_id = ANY($1::uuid[])', 'WHERE $1::uuid[] IS NOT NULL'],
    ['rep-variance-open-shifts', 'apps/api/src/reports.ts', 'AND sh.closed_at IS NOT NULL\n        AND (sh.opened_at', 'AND (sh.opened_at'],
    ['rep-variance-undated', 'apps/api/src/reports.ts', "AND (sh.opened_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date", ''],
    ['rep-unavailable-any-outlet', 'apps/api/src/reports.ts', "WHERE s.outlet_id = ANY($1::uuid[]) AND s.business_date BETWEEN $2::date AND $3::date\n        AND 'sold_unavailable'", "WHERE $1::uuid[] IS NOT NULL AND s.business_date BETWEEN $2::date AND $3::date\n        AND 'sold_unavailable'"],
    ['rep-unavailable-wrong-flag', 'apps/api/src/reports.ts', "AND 'sold_unavailable' = ANY(s.flags)", "AND 'late_arrival' = ANY(s.flags)"],
    ['rep-online-any-outlet', 'apps/api/src/reports.ts', 'WHERE oo.outlet_id = ANY($1::uuid[])', 'WHERE $1::uuid[] IS NOT NULL'],
    ['rep-online-undated', 'apps/api/src/reports.ts', "AND (oo.received_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date", ''],
    ['rep-online-gross-counts-all', 'apps/api/src/reports.ts', "sum(s.total_paise) FILTER (WHERE oo.status = 'handed_over')", 'sum(s.total_paise)'],
    ['rep-settlement-any-outlet', 'apps/api/src/reports.ts', 'WHERE i.outlet_id = ANY($1::uuid[]) AND l.result', 'WHERE $1::uuid[] IS NOT NULL AND l.result'],
    ['rep-settlement-shows-matched', 'apps/api/src/reports.ts', "AND l.result <> 'matched'", ''],
    ['rep-settlement-period-ignored', 'apps/api/src/reports.ts', 'AND i.period_to >= $2::date AND i.period_from <= $3::date', ''],
    ['rep-sync-any-outlet', 'apps/api/src/reports.ts', 'WHERE d.outlet_id = ANY($1::uuid[])', 'WHERE $1::uuid[] IS NOT NULL'],
    ['rep-sync-rejected-undated', 'apps/api/src/reports.ts', "AND (e.received_at AT TIME ZONE o.timezone)::date BETWEEN $2::date AND $3::date)::int AS rejected", ")::int AS rejected"],
    ['rep-sync-late-undated', 'apps/api/src/reports.ts', "AND s.business_date BETWEEN $2::date AND $3::date)::int AS late", ")::int AS late"],
    // kitchen report (phase 13 step 8)
    ['kds8-report-any-outlet', 'apps/api/src/reports.ts', 'WHERE s.outlet_id = ANY($1::uuid[]) AND s.business_date BETWEEN $2::date AND $3::date)', 'WHERE $1::uuid[] IS NOT NULL AND s.business_date BETWEEN $2::date AND $3::date)'],
    ['kds8-report-undated', 'apps/api/src/reports.ts', 'AND s.business_date BETWEEN $2::date AND $3::date)\n     SELECT outlet', ')\n     SELECT outlet'],
    ['kds8-report-uncooked-as-zero', 'apps/api/src/reports.ts', 'CASE WHEN l.ready_at IS NOT NULL THEN GREATEST(0, extract(epoch FROM l.ready_at - f.fired_at) / 60) END', 'GREATEST(0, extract(epoch FROM l.ready_at - f.fired_at) / 60)'],
    ['kds8-report-late-threshold', 'apps/api/src/reports.ts', 'AND prep_min >= $4', 'AND prep_min > $4'],
    ['kds8-report-void-not-waste', 'apps/api/src/reports.ts', "(l.removed_at IS NOT NULL OR s.status = 'void') AS cancelled", 'l.removed_at IS NOT NULL AS cancelled'],
    ['kds8-report-removed-not-waste', 'apps/api/src/reports.ts', "(l.removed_at IS NOT NULL OR s.status = 'void') AS cancelled", "(s.status = 'void') AS cancelled"],
    ['kds8-report-wrong-round', 'apps/api/src/reports.ts', 'AND f.round = l.fired_round', ''],
    ['rep-csv-formula-live', 'packages/shared/src/csv.ts', "FORMULA.test(s) ? `'${s}` : s", 's'],
    ['rep-csv-float-money', 'apps/api/src/reports.ts', 'return `${n < 0 ?', 'return String(n / 100) || `${n < 0 ?'],
    ['rep-csv-no-total', 'apps/api/src/reports.ts', 'if (r.totals) {', 'if (false) {'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('zz-reports.test.ts'))),
  // --- platform console walls (0007)
  ...[
    ['plat-audit-editable', 'GRANT SELECT, INSERT ON platform_audit TO app_platform;', 'GRANT SELECT, INSERT, UPDATE, DELETE ON platform_audit TO app_platform;'],
    ['plat-pos-app-reads-admins', 'REVOKE ALL ON platform_admin, platform_session, platform_audit FROM pos_app;', ''],
    ['plat-device-writable', 'GRANT SELECT ON outlet, device TO app_platform;', 'GRANT SELECT, UPDATE ON outlet, device TO app_platform;'],
    ['plat-reads-sales', 'GRANT SELECT ON outlet, device TO app_platform;', 'GRANT SELECT ON outlet, device, sale, payment TO app_platform;'],
    ['plat-tenant-deletable', 'GRANT SELECT, INSERT, UPDATE ON tenant TO app_platform;', 'GRANT SELECT, INSERT, UPDATE, DELETE ON tenant TO app_platform;'],
    ['plat-tenant-policy-for-all-roles', 'CREATE POLICY platform_console ON tenant TO app_platform USING', 'CREATE POLICY platform_console ON tenant USING'],
    ['plat-device-policy-for-all-roles', 'CREATE POLICY platform_console ON device FOR SELECT TO app_platform USING', 'CREATE POLICY platform_console ON device FOR SELECT USING'],
  ].map(([id, from, to]) => M(id, 'db/migrations/0007_platform.sql', from, to, { cwd: '.', cmd: ['node', '--test', 'db/test/platform.test.mjs'] })),
  // --- platform console auth, roles, suspension (step 2)
  ...[
    ['plat-login-skips-totp', 'apps/api/src/routes/platform.ts', 'const codeOk = step !== null && step > Number(a.totp_last_step);', 'const codeOk = true;'],
    ['plat-totp-replay-ok', 'apps/api/src/routes/platform.ts', 'step !== null && step > Number(a.totp_last_step)', 'step !== null'],
    ['plat-lockout-ignored', 'apps/api/src/routes/platform.ts', 'if (!a || a.locked) return null;', 'if (!a) return null;'],
    ['plat-lockout-threshold', 'apps/api/src/routes/platform.ts', 'const MAX_FAILED_LOGINS = 5;', 'const MAX_FAILED_LOGINS = 500;'],
    ['plat-owner-routes-open-to-support', 'apps/api/src/routes/platform.ts', "const owner = { scope: 'platform', permission: 'platform-owner' } as const;", "const owner = { scope: 'platform', permission: 'platform-any' } as const;"],
    ['plat-admin-permission-unjudged', 'apps/api/src/auth.ts', "case 'platform-owner': return a.role === 'owner';", "case 'platform-owner': return true;"],
    ['plat-session-secret-unchecked', 'apps/api/src/auth.ts', "if (!row || !safeEqualHex(row.token_hash, sha256(m[2]!))) return null;", "if (!row) return null;"],
    ['plat-session-expiry-ignored', 'apps/api/src/auth.ts', 'AND s.revoked_at IS NULL AND s.expires_at > now()`, [sessionId]', 'AND s.revoked_at IS NULL`, [sessionId]'],
    ['plat-session-revoke-ignored', 'apps/api/src/auth.ts', 'AND s.revoked_at IS NULL AND s.expires_at > now()`, [sessionId]', 'AND s.expires_at > now()`, [sessionId]'],
    ['plat-inactive-admin-session', 'apps/api/src/auth.ts', 'JOIN platform_admin a ON a.id = s.admin_id AND a.active', 'JOIN platform_admin a ON a.id = s.admin_id'],
    ['plat-host-unchecked', 'apps/api/src/auth.ts', 'wrongPlatformHost(req)) return reply', 'false) return reply'],
    ['plat-suspended-bearer-ok', 'apps/api/src/auth.ts', "if (await isSuspended(c, p.tenantId)) return 'suspended' as const;\n      return { kind: 'user'", "return { kind: 'user'"],
    ['plat-suspended-device-ok', 'apps/api/src/auth.ts', "if (await isSuspended(c, p.tenantId)) return 'suspended' as const;\n    // The tablet", "// The tablet"],
    ['plat-suspended-login-ok', 'apps/api/src/routes/auth.ts', "if ((await c.query('SELECT suspended_at FROM tenant WHERE id = $1', [tenantId])).rows[0]?.suspended_at) return 'suspended' as const;", ''],
    ['plat-suspend-reason-optional', 'apps/api/src/routes/platform.ts', 'reason: z.string().trim().min(3).max(200) })', 'reason: z.string().trim().min(3).max(200).optional() })'],
    ['plat-suspend-state-unchecked', 'apps/api/src/routes/platform.ts', 'WHERE id = $1 AND (suspended_at IS NULL) = $2 RETURNING id', 'WHERE id = $1 AND $2::boolean IS NOT NULL RETURNING id'],
    ['plat-manager-weak-password', 'apps/api/src/routes/platform.ts', 'password: z.string().min(MIN_PASSWORD_LENGTH)', 'password: z.string().min(1)'],
    ['plat-manager-no-tenant-audit', 'apps/api/src/routes/platform.ts', "action: 'platform.manager.create'", "action: 'x.noop'"],
    ['plat-create-unaudited', 'apps/api/src/routes/platform.ts', "action: 'tenant.create'", "action: 'x.noop'"],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('platform.test.ts'))),
  // --- platform health and usage (step 3)
  ...[
    ['plat-health-leaves-stamp', 'db/migrations/0008_platform_metrics.sql', "PERFORM set_config('app.tenant_id', '', true); -- leave the caller's connection unstamped", '', 'db'],
    ['plat-health-executable-by-all', 'db/migrations/0008_platform_metrics.sql', 'REVOKE EXECUTE ON FUNCTION platform.tenant_health(uuid[], int, int), platform.tenant_usage(uuid[], date) FROM PUBLIC;', '', 'db'],
    ['plat-health-no-stamp', 'db/migrations/0008_platform_metrics.sql', "PERFORM set_config('app.tenant_id', t::text, true);\n    RETURN QUERY SELECT\n", "RETURN QUERY SELECT\n", 'api'],
    ['plat-health-rejected-as-applied', 'db/migrations/0008_platform_metrics.sql', "e.outcome = 'rejected' AND e.received_at > now() - interval '24 hours'),\n      (SELECT max(e.received_at)", "e.outcome = 'applied' AND e.received_at > now() - interval '24 hours'),\n      (SELECT max(e.received_at)", 'api'],
    ['plat-health-unsynced', 'db/migrations/0008_platform_metrics.sql', 'AND d.outbox_pending > 0),', 'AND d.outbox_pending < 0),', 'api'],
    ['plat-health-stale-window-fixed', 'db/migrations/0008_platform_metrics.sql', 'make_interval(hours => stale_hours)', 'make_interval(hours => 24)', 'api'],
    ['plat-health-quiet-window-fixed', 'db/migrations/0008_platform_metrics.sql', 'make_interval(hours => quiet_hours)', 'make_interval(hours => 24)', 'api'],
    ['plat-usage-counts-open-sales', 'db/migrations/0008_platform_metrics.sql', "s.status IN ('paid', 'refunded') AND s.business_date", "s.status IN ('paid', 'refunded', 'open', 'void') AND s.business_date", 'api'],
    ['plat-usage-since-ignored', 'db/migrations/0008_platform_metrics.sql', "AND s.business_date >= date_trunc('month', since)::date", '', 'api'],
    ['plat-health-route-open', 'apps/api/src/routes/platform.ts', "app.get('/platform/health', { config: any }", "app.get('/platform/health', { config: { scope: 'public' } }", 'boot'],
    ['plat-warning-severity', 'apps/api/src/platformHealth.ts', "add('sync-rejected', 'alert'", "add('sync-rejected', 'warn'", 'api'],
  ].map(([id, file, from, to, kind]) => M(id, file, from, to, kind === 'db'
    ? { cwd: '.', cmd: ['node', '--test', 'db/test/platform.test.mjs'] }
    // 'boot': the app's startup check (app.ts) refuses the mutant, so the stack cannot start; run the tests in-process, no rebuild.
    : kind === 'boot' ? { ...API_TESTS('platform-health.test.ts'), noDb: true } : API_TESTS('platform-health.test.ts'))),
  // --- support impersonation (step 4)
  ...[
    ['imp-method-gate-removed', 'apps/api/src/auth.ts', "if (req.method !== 'GET' && req.method !== 'HEAD') return reply", "if (false) return reply"],
    ['imp-db-not-readonly', 'apps/api/src/db.ts', "if (requestMode.getStore()?.readOnly) await c.query('SET TRANSACTION READ ONLY');", ''],
    ['imp-readonly-flag-not-set', 'apps/api/src/auth.ts', 'mode.readOnly = true;', 'mode.readOnly = false;'],
    ['imp-expiry-ignored', 'apps/api/src/auth.ts', "WHERE id = $1 AND ended_at IS NULL AND expires_at > now()'", "WHERE id = $1 AND ended_at IS NULL'"],
    ['imp-end-ignored', 'apps/api/src/auth.ts', "WHERE id = $1 AND ended_at IS NULL AND expires_at > now()'", "WHERE id = $1 AND expires_at > now()'"],
    ['imp-limit-not-in-db', 'db/migrations/0009_impersonation.sql', "CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 minutes')", 'CHECK (expires_at > created_at)'],
    ['imp-app-role-can-write', 'db/migrations/0009_impersonation.sql', 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON impersonation FROM pos_app;', ''],
    ['imp-support-role-may-start', 'apps/api/src/routes/platform.ts', "'/platform/tenants/:id/impersonate', { config: { ...owner", "'/platform/tenants/:id/impersonate', { config: { ...any"],
    ['imp-no-tenant-audit', 'db/migrations/0009_impersonation.sql', "'support.access.start'", "'support.access.x'"],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('platform-impersonation.test.ts'))),
  // --- operator onboarding: outlets, manager invite (step 5)
  ...[
    ['onb-invite-reusable', AUTH, 'WHERE id = $1 AND token_hash = $2 AND used_at IS NULL AND expires_at > now()', 'WHERE id = $1 AND token_hash = $2 AND expires_at > now()'],
    ['onb-invite-expiry-ignored', AUTH, 'WHERE id = $1 AND token_hash = $2 AND used_at IS NULL AND expires_at > now()', 'WHERE id = $1 AND token_hash = $2 AND used_at IS NULL'],
    ['onb-invite-secret-unchecked', AUTH, 'WHERE id = $1 AND token_hash = $2 AND used_at IS NULL AND expires_at > now()', 'WHERE id = $1 AND $2::text IS NOT NULL AND used_at IS NULL AND expires_at > now()'],
    ['onb-invite-suspended-consumed', AUTH, /AND NOT EXISTS \(SELECT 1 FROM tenant WHERE id = \$3 AND suspended_at IS NOT NULL\)\r?\n\s+RETURNING user_id/, 'RETURNING user_id'],
    ['onb-invite-weak-password', AUTH, 'token: z.string().max(200), password: z.string().min(MIN_PASSWORD_LENGTH)', 'token: z.string().max(200), password: z.string().min(1)'],
    ['onb-invite-known-password', 'apps/api/src/routes/platform.ts', 'body.data.password ?? newSecret()', "body.data.password ?? 'dev-password-123'"],
    ['onb-outlet-support-may-create', 'apps/api/src/routes/platform.ts', "app.post('/platform/tenants/:id/outlets', { config: { ...owner", "app.post('/platform/tenants/:id/outlets', { config: { ...any"],
    ['onb-manager-foreign-outlet', 'apps/api/src/routes/platform.ts', 'if (n !== outletIds.length) return null;', ''],
    ['onb-reinvite-keeps-old-link', 'apps/api/src/routes/platform.ts', "await c.query('UPDATE manager_invite SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()', [uid]);", ''],
    ['onb-reinvite-after-accept', 'apps/api/src/routes/platform.ts', /\r?\n\s+AND NOT EXISTS \(SELECT 1 FROM manager_invite i WHERE i\.user_id = u\.id AND i\.used_at IS NOT NULL\)`/, '`'],
    ['onb-invite-lifetime-not-in-db', 'db/migrations/0010_manager_invite.sql', "CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),", ''],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('platform-onboarding.test.ts'))),
  // --- login picks the tenant (D12)
  M('login-lookup-any-email', 'db/migrations/0001_tenancy.sql', "AND lower(email) = nullif(lower(current_setting('app.login_email', true)), ''))", ')', API_TESTS('tenancy-host.test.ts')),
  M('email-unique-per-tenant', 'db/migrations/0001_tenancy.sql', 'CREATE UNIQUE INDEX app_user_email_uq ON app_user (lower(email));', 'CREATE UNIQUE INDEX app_user_email_uq ON app_user (tenant_id, lower(email));', API_TESTS('tenancy-host.test.ts')),
  M('device-logo-from-host', 'apps/api/src/routes/branding.ts', "{ config: { scope: 'tenant', permission: 'device', ...limit(120) } }, async (req, reply) =>\n    serveLogo(req, reply, req.principal!.tenantId)", "{ config: { scope: 'tenant', permission: 'device', ...limit(120) } }, async (req, reply) =>\n    serveLogo(req, reply, req.hostTenantId ?? req.principal!.tenantId)", API_TESTS('tenancy-host.test.ts')),
  M('mgr-logo-from-host', 'apps/api/src/routes/branding.ts', "app.get('/settings/logo', { config: cfg }, async (req, reply) => serveLogo(req, reply, req.principal!.tenantId));", "app.get('/settings/logo', { config: cfg }, async (req, reply) => serveLogo(req, reply, req.hostTenantId ?? '00000000-0000-0000-0000-000000000000'));", API_TESTS('tenancy-host.test.ts')),
  M('mgr-logo-open-to-staff', 'apps/api/src/routes/branding.ts', "app.get('/settings/logo', { config: cfg }", "app.get('/settings/logo', { config: { scope: 'tenant', permission: 'staff' } }", API_TESTS('tenancy-host.test.ts')),
  M('outbox-one-tenant-only','apps/api/src/jobs/outbox.ts', 'for (const d of await scanDue()) {', 'for (const d of (await scanDue()).filter((x) => x.tenant_id.endsWith("a"))) {', API_TESTS('outbox.test.ts')),
  // --- tables and quick codes (phase 12 step 1; db/test/tables.test.mjs)
  ...[
    ['tbl-default-not-unique', MENU, 'CREATE UNIQUE INDEX dining_table_default_live_uq ON dining_table (outlet_id) WHERE is_default AND deleted_at IS NULL;', 'CREATE INDEX dining_table_default_live_uq ON dining_table (outlet_id) WHERE is_default AND deleted_at IS NULL;'],
    ['tbl-code-not-unique', MENU, 'CREATE UNIQUE INDEX dining_table_code_live_uq ON dining_table (outlet_id, lower(code))', 'CREATE INDEX dining_table_code_live_uq ON dining_table (outlet_id, lower(code))'],
    ['tbl-default-guard-missing', MENU, 'CREATE TRIGGER dining_table_guard BEFORE UPDATE ON dining_table', 'CREATE TRIGGER dining_table_guard BEFORE DELETE ON dining_table'],
    ['tbl-no-default-on-outlet', MENU, 'CREATE TRIGGER outlet_default_table AFTER INSERT ON outlet', 'CREATE TRIGGER outlet_default_table AFTER DELETE ON outlet'],
    ['tbl-not-versioned-or-protected', MENU, "SELECT app.make_versioned('dining_table');", "SELECT app.enable_tenant_rls('dining_table');"],
    ['tbl-sale-table-any-outlet', TRADING, 'FOREIGN KEY (tenant_id, outlet_id, table_id) REFERENCES dining_table(tenant_id, outlet_id, id)', 'FOREIGN KEY (tenant_id, table_id) REFERENCES dining_table(tenant_id, id)'],
    ['code-category-not-unique', MENU, 'CREATE UNIQUE INDEX category_code_live_uq ON category (tenant_id, code) WHERE deleted_at IS NULL;', 'CREATE INDEX category_code_live_uq ON category (tenant_id, code) WHERE deleted_at IS NULL;'],
    ['code-item-not-unique', MENU, 'CREATE UNIQUE INDEX item_code_live_uq ON item (category_id, code) WHERE deleted_at IS NULL;', 'CREATE INDEX item_code_live_uq ON item (category_id, code) WHERE deleted_at IS NULL;'],
    ['code-category-deleted-keeps-code', MENU, 'WHERE NOT EXISTS (SELECT 1 FROM category c WHERE c.tenant_id = NEW.tenant_id AND c.deleted_at IS NULL AND', 'WHERE NOT EXISTS (SELECT 1 FROM category c WHERE c.tenant_id = NEW.tenant_id AND'],
    ['code-item-move-clash-unhandled', MENU, 'NEW.code := NULL;', 'NULL;'],
    ['code-item-global-not-per-category', MENU, "WHERE NOT EXISTS (SELECT 1 FROM item i WHERE i.category_id = NEW.category_id AND i.deleted_at IS NULL AND i.id <> NEW.id AND", "WHERE NOT EXISTS (SELECT 1 FROM item i WHERE i.deleted_at IS NULL AND i.id <> NEW.id AND"],
  ].map(([id, file, from, to]) => M(id, file, from, to, TABLES_DB)),
  // --- tables and quick codes over the API (phase 12 step 2; apps/api/test/tables.test.ts)
  ...[
    ['tblapi-get-no-scope', OUTLETS, /(app\.get\('\/outlets\/:id\/tables'[\s\S]*?)if \(p\.kind !== 'user' \|\| !mine\(p\.outletIds, ps\.data\.id\)\) return notFound\(reply\);/, '$1'],
    ['tblapi-post-no-scope', OUTLETS, /(app\.post\('\/outlets\/:id\/tables'[\s\S]*?)if \(p\.kind !== 'user' \|\| !mine\(p\.outletIds, ps\.data\.id\)\) return notFound\(reply\);/, '$1'],
    ['tblapi-mode-no-scope', OUTLETS, /(app\.put\('\/outlets\/:id\/table-mode'[\s\S]*?)if \(p\.kind !== 'user' \|\| !mine\(p\.outletIds, ps\.data\.id\)\) return notFound\(reply\);/, '$1'],
    ['tblapi-patch-table-any-outlet', OUTLETS, "WHERE id = $2 AND outlet_id = $1 AND deleted_at IS NULL RETURNING ${TABLE_COLS}", "WHERE id = $2 AND $1::uuid IS NOT NULL AND deleted_at IS NULL RETURNING ${TABLE_COLS}"],
    ['tblapi-delete-table-any-outlet', OUTLETS, "FROM dining_table WHERE id = $2 AND outlet_id = $1 AND deleted_at IS NULL FOR UPDATE", "FROM dining_table WHERE id = $2 AND $1::uuid IS NOT NULL AND deleted_at IS NULL FOR UPDATE"],
    ['tblapi-delete-default', OUTLETS, "if (t.is_default) return 'default' as const;", ''],
    ['tblapi-delete-busy', OUTLETS, "if ((await c.query(\"SELECT 1 FROM sale WHERE table_id = $1 AND status = 'open' LIMIT 1\", [ps.data.tableId])).rowCount) return 'busy' as const;", ''],
    ['tblapi-permission-staff', OUTLETS, "const cfg = { scope: 'outlet', permission: 'manager' } as const;", "const cfg = { scope: 'outlet', permission: 'staff' } as const;"],
    ['tblapi-pull-other-outlets', SYNC, 'FROM dining_table WHERE version > $1 AND outlet_id = $2', 'FROM dining_table WHERE version > $1 AND $2::uuid IS NOT NULL'],
    ['codeapi-conflict-is-500', 'apps/api/src/routes/menu.ts', "return 'code in use';", 'return null;'],
    ['codeapi-full-is-500', 'apps/api/src/routes/menu.ts', "return 'no free code';", 'return null;'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('tables.test.ts'))),
  // --- diet and tags (phase 12 step 2b; db/test/tags.test.mjs, apps/api/test/tags.test.ts)
  ...[
    ['tag-name-not-unique', MENU, 'CREATE UNIQUE INDEX tag_name_live_uq', 'CREATE INDEX tag_name_live_uq'],
    ['tag-link-not-unique', MENU, 'CREATE UNIQUE INDEX item_tag_live_uq', 'CREATE INDEX item_tag_live_uq'],
    ['tag-not-versioned', MENU, "SELECT app.make_versioned('tag');", "SELECT app.enable_tenant_rls('tag');"],
    ['tag-link-not-versioned', MENU, "SELECT app.make_versioned('item_tag');", "SELECT app.enable_tenant_rls('item_tag');"],
    ['tag-diet-unchecked', MENU, "CHECK (diet IN ('veg', 'egg', 'non_veg')),", ','],
    ['tag-link-cross-tenant', MENU, 'FOREIGN KEY (tenant_id, tag_id)  REFERENCES tag(tenant_id, id)', 'FOREIGN KEY (tag_id) REFERENCES tag(id)'],
  ].map(([id, file, from, to]) => M(id, file, from, to, { cwd: '.', cmd: ['node', '--test', 'db/test/tags.test.mjs'] })),
  ...[
    ['tagapi-delete-leaves-links', 'apps/api/src/routes/menu.ts', "await c.query('UPDATE item_tag SET deleted_at = now() WHERE tag_id = $1 AND deleted_at IS NULL', [ids.data.id]);", ''],
    ['tagapi-put-accepts-any-tag', 'apps/api/src/routes/menu.ts', "if (live.rowCount !== want.length) return 'bad-tag' as const;", ''],
    ['tagapi-put-keeps-old-links', 'apps/api/src/routes/menu.ts', "await c.query('UPDATE item_tag SET deleted_at = now() WHERE item_id = $1 AND deleted_at IS NULL AND NOT (tag_id = ANY($2::uuid[]))', [id, want]);", ''],
    ['tagapi-name-conflict-is-500', 'apps/api/src/routes/menu.ts', "=== 'tag_name_live_uq'", "=== 'nope'"],
    ['tagapi-pull-no-diet', SYNC, "'diet', diet, ", ''],
    ['tagapi-pull-no-links', SYNC, 'FROM item_tag WHERE version > $1', 'FROM item_tag WHERE version > $1 AND false'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('tags.test.ts'))),
  // --- manager menu editor Save: POST /menu/apply (docs/manager-menu-editor-plan.md step 3; apps/api/test/menu-apply.test.ts)
  ...[
    ['apply-permission-till', "app.post('/menu/apply', { config: mgr,", "app.post('/menu/apply', { config: { scope: 'tenant', permission: 'till' },"],
    ['apply-failure-commits-earlier-ops', 'if (e instanceof ApplyFailure) throw e;', 'if (e instanceof ApplyFailure) break;'],
    ['apply-update-ignores-missing', "if (out === 'missing') fail(409, 'not found', 'items.update', i);", ''],
    ['apply-price-skips-live-item', "if (!(await liveExists(c, 'item', itemId))) return null;", ''],
    ['apply-price-delete-skips-live-item', "if (!(await liveExists(c, 'item', itemId))) fail(409, 'not found', 'prices.delete', i);", ''],
    ['apply-category-in-use-deleted', "if (used.rowCount) return 'in-use' as const;", ''],
    ['apply-no-op-cap', 'if (n > APPLY_MAX_OPS)', 'if (false)'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/menu.ts', from, to, API_TESTS('menu-apply.test.ts'))),
  // --- running-order fold and v2 events (phase 12 step 3; packages/shared/test/order.test.ts). Pure code: no database.
  ...[
    ['order-arrival-order', ORDER, 'const sorted = [...unique.values()].sort(compareOrderEvents);', 'const sorted = [...unique.values()];'],
    ['order-two-payloads-accepted', ORDER, "else if (canonical(seen.payload) !== canonical(e.payload)) throw new RangeError(`device ${e.deviceId} seq ${e.seq} has two different payloads`);", ''],
    ['order-tie-ignores-device', ORDER, "if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;", ''],
    ['order-first-change-wins', ORDER, 'qty.set(p.lineId, p.qty); // sorted', 'if (!qty.has(p.lineId)) qty.set(p.lineId, p.qty); // sorted'],
    ['order-last-removal-wins', ORDER, 'if (!removed.has(p.lineId)) removed.set(p.lineId, { by: p.by, at: p.at });', 'removed.set(p.lineId, { by: p.by, at: p.at });'],
    ['order-open-beats-move', ORDER, 'tableId: movedTo ?? opened?.tableId ?? null', 'tableId: opened?.tableId ?? movedTo ?? null'],
    ['order-line-conflict-silent', ORDER, "anomalies.push({ kind: 'line_conflict', lineId: p.lineId });", ''],
    ['order-orphans-unreported', ORDER, "for (const lineId of orphans) anomalies.push({ kind: 'orphan', lineId });", ''],
    ['order-totals-count-removed', ORDER, 'return totals(liveLines(f), s, discount);', 'return totals(f.lines, s, discount);'],
    ['order-pay-removal-unrecorded', ORDER, "else if (!live) overridden.push({ lineId: l.lineId, kind: 'removed', foldQty: l.qty });", 'else if (!live) {}'],
    ['order-pay-removed-line-unpaid', ORDER, 'paidLines.map((p) => ({ ...byId.get(p.lineId)!, qty: p.qty, removedBy: null, removedAt: null }))', 'paidLines.map((p) => byId.get(p.lineId)!).filter((l) => l.removedAt === null).map((l) => ({ ...l, qty: want.get(l.lineId)! }))'],
    ['order-pay-fold-qty', ORDER, 'qty: p.qty, removedBy', 'qty: byId.get(p.lineId)!.qty, removedBy'],
    ['order-pay-excess-not-late', ORDER, 'else if (l.qty > paidQty) late.push({ line: l, qty: l.qty - paidQty, partial: true });', ''],
    ['order-pay-unpaid-not-late', ORDER, 'if (live) late.push({ line: l, qty: l.qty, partial: false });', ''],
    ['order-pay-reduce-unrecorded', ORDER, "else if (l.qty < paidQty) overridden.push({ lineId: l.lineId, kind: 'reduced', foldQty: l.qty });", ''],
    ['order-pay-total-unchecked', ORDER, 'if (t.total !== totalPaise || paidLines.some(', 'if (paidLines.some('],
    ['payv2-sum-unchecked', 'packages/shared/src/events.ts', '=== e.totalPaise, { message:', '>= 0, { message:'],
    ['payv2-dup-lines', 'packages/shared/src/events.ts', ".refine((ls) => new Set(ls.map((l) => l.lineId)).size === ls.length, { message: 'lines must be unique' })", ''],
  ].map(([id, file, from, to]) => M(id, file, from, to, SHARED_ORDER)),
  // --- running orders on the server (phase 12 step 4). Schema: db/test/trading.test.mjs; ingest: apps/api/test/running-orders.test.ts
  ...[
    ['order-lines-sum-unchecked', 'IF (net, tax) IS DISTINCT FROM (s.subtotal_paise, s.tax_paise) THEN', 'IF false THEN'],
    ['order-line-delete-unchecked', 'CREATE CONSTRAINT TRIGGER line_order_lines_ck AFTER INSERT OR UPDATE OR DELETE ON sale_line', 'CREATE CONSTRAINT TRIGGER line_order_lines_ck AFTER INSERT OR UPDATE ON sale_line'],
    ['order-empty-paid', "CHECK (total_paise > 0 OR status IN ('open', 'void')),", ''],
    ['order-two-open', 'CREATE UNIQUE INDEX sale_one_open_per_order', 'CREATE INDEX sale_one_open_per_order'],
    ['order-line-identity-mutable', '  IF (NEW.tenant_id, NEW.sale_id, NEW.line_id', '  IF false AND (NEW.tenant_id, NEW.sale_id, NEW.line_id'],
    ['order-table-after-close', 'NEW.business_date, NEW.table_id, NEW.paid_device_id)', 'NEW.business_date, OLD.table_id, NEW.paid_device_id)'],
    ['order-root-mutable', ' OR NEW.order_root_id IS DISTINCT FROM OLD.order_root_id THEN', ' THEN'],
    ['order-no-table', "CHECK (order_root_id IS NULL OR (table_id IS NOT NULL AND channel = 'counter')),", ''],
    ['order-line-money-unchecked', 'CHECK (line_total_paise = unit_price_paise * qty),', ''],
    ['order-round-off-unbounded', 'DEFAULT 0 CHECK (abs(round_off_paise) <= 50),', 'DEFAULT 0,'],
  ].map(([id, from, to]) => M(id, TRADING, from, to, DB_TESTS)),
  ...[
    ['ro-wrong-outlet', "if (t.outlet_id !== p.outletId) throw new Reject('wrong_outlet');", ''],
    ['ro-unknown-user', "if (!(await worksHere(c, p.outletId, ev.by))) throw new Reject('unknown_user');", ''],
    ['ro-open-unknown-user', "if (!(await worksHere(c, p.outletId, ev.createdBy))) throw new Reject('unknown_user');", ''],
    ['ro-unknown-item', "if (!item) throw new Reject('unknown_item');", ''],
    ['ro-unknown-table', "if (!r.rowCount) throw new Reject('unknown_table');", ''],
    ['ro-void-takes-lines', "if (v.rootStatus === 'void') throw new Reject('sale_void');", ''],
    ['ro-line-conflict', "if (fold.anomalies.some((a) => a.kind === 'line_conflict' && a.lineId === ev.lineId)) throw new Reject('line_conflict');", ''],
    ['ro-orphan-applied', 'if (!fold.lines.some((l) => l.lineId === ev.lineId)) {', 'if (false) {'],
    ['ro-refused-line-waits', "if (await lineRefused(c, v.rootId, [ev.lineId])) throw new Reject('line_rejected');", ''],
    ['ro-paid-line-editable', "if (settled.some((r) => r.status === 'paid' || r.status === 'refunded')) throw new Reject('already_paid');", ''],
    ['ro-settled-line-editable', 'const settled = (await closedLines(c, v.rootId)).filter((r) => r.lineId === ev.lineId);', 'const settled: { status: string }[] = [];'],
    ['ro-moved-after-close', "if (!(await c.query(`SELECT 1 FROM sale WHERE order_root_id = $1 AND status = 'open'`, [v.rootId])).rowCount) throw new Reject('not_open');", ''],
    ['ro-no-split', 'if (!lines.length) return;', 'return;'],
    ['ro-split-not-flagged', "ARRAY['late_lines']", "'{}'::text[]"],
    ['ro-sale-exists', "throw new Reject('sale_exists');", 'return;'],
    ['ro-busy-table-unflagged', "if (busy.rowCount) flags.push('table_shared');", ''],
    ['ro-no-root-lock', "'SELECT status FROM sale WHERE id = $1 FOR UPDATE'", "'SELECT status FROM sale WHERE id = $1'"],
    ['ro-settings-unflagged', "if (used !== 0) flags.push('settings_differ');", ''],
    ['ro-other-settings-refused', 'for (let i = 1; check.kind', 'for (let i = 99; check.kind'],
    ['ro-override-unaudited', 'for (const o of check.overridden) {', 'for (const o of [] as typeof check.overridden) {'],
    ['ro-override-unflagged', "if (check.overridden.length) flags.push('payment_overrode');", ''],
    ['ro-pay-keeps-unpaid', "await c.query('DELETE FROM sale_line WHERE sale_id = $1 AND removed_at IS NULL AND NOT (line_id = ANY($2::uuid[]))', [saleId, check.paid.map((l) => l.lineId)]);", ''],
    ['ro-pay-fold-qty', 'UPDATE sale_line SET qty = $3, line_total_paise = $4, discount_paise = $5, tax_paise = $6, removed_by = NULL, removed_at = NULL',
     'UPDATE sale_line SET discount_paise = $5 + 0 * ($3::int + $4::bigint + $6::bigint), removed_by = NULL, removed_at = NULL'],
    ['ro-unseen-paid-line-refused', "throw new Defer('line_not_yet_received');\n  }\n  // The tablet may", "throw new Reject('line_not_on_sale');\n  }\n  // The tablet may"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/order-ingest.ts', from, to, API_TESTS('running-orders.test.ts'))),
  ...[
    ['ro-v1-pay-on-order', "if (sale.order_root_id && ev.schemaVersion !== 2) throw new Reject('order_needs_v2_payment');", ''],
    ['ro-v2-pay-on-sale', "if (!sale.order_root_id && ev.schemaVersion === 2) throw new Reject('not_an_order');", ''],
    ['ro-no-settle', 'if (sale.order_root_id) await settleVisit(c, p, sale.order_root_id, s);', ''],
    ['ro-defer-reason-lost', "status: 'deferred', reason: err.reason }", "status: 'deferred', reason: 'sale_not_yet_received' }"],
    ['ro-order-v1-accepted', "'order.opened': [2, 3]", "'order.opened': [1, 2, 3]"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/ingest.ts', from, to, API_TESTS('running-orders.test.ts'))),
  ...[
    ['ro-remainder-lost', 'else if (l.removedAt === null && l.qty > (taken.get(l.lineId) ?? 0)) out.push({ ...l, qty: l.qty - (taken.get(l.lineId) ?? 0) });', ''],
    ['ro-settled-reopened', 'if (!frozen.has(l.lineId)) out.push(l);', 'if (true) out.push(l);'],
    // Not a mutant: `if (!r.removed)` in openLines is defensive. A removed row on a closed sale comes only from a removal
    // in the fold, which is final, so that fold line is removed and leaves no remainder either way (equivalent mutant).
  ].map(([id, from, to]) => M(id, ORDER, from, to, SHARED_ORDER)),
  // --- phase 12 step 5: running orders on the tablet (fake-indexeddb, no database)
  ...[
    ['tab-ord-clock-backwards', 'const t = Math.max(now.getTime(), last ? Date.parse(last) : 0);', 'const t = now.getTime();'],
    ['tab-ord-merge-foreign', 'const same = sale.lines.find((l) => mine.has(l.lineId!) && folded.has(l.lineId!) && mergesInto(', 'const same = sale.lines.find((l) => folded.has(l.lineId!) && mergesInto('],
    ['tab-ord-never-merge', 'const same = sale.lines.find((l) => mine.has(l.lineId!) && folded.has(l.lineId!) && mergesInto(folded.get(l.lineId!)!, entry.itemId, null));', 'const same = sale.lines.find(() => false);'],
    ['tab-ord-zero-is-change', 'await write(device, qty === 0', 'await write(device, false'],
    ['tab-ord-same-qty-writes', 'if (line.qty === qty) return sale;', ''],
    ['tab-ord-same-table-writes', 'if (sale.tableId === tableId) return sale;', ''],
    ['tab-ord-any-table', "if (!(await db.entities.get(['dining_table', tableId]))) throw", 'if (false) throw'],
    ['tab-ord-closed-editable', "if (sale.status !== 'open') throw new Error('That order is already closed.');", ''],
    ['tab-ord-qty-uncapped', 'if (qty !== 0) checkQty(qty, settings);', ''],
    ['tab-ord-table-not-refolded', 'tableId: fold.tableId ?? base.tableId,', 'tableId: base.tableId,'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/order.ts', from, to, TABLET_ORDER)),
  ...[
    ['tab-pay-v1-for-order', "if (sale.kind === 'order') {", 'if (false) {'],
    ['tab-pay-empty-order', "if (sale.kind === 'order' && sale.lines.length === 0) throw", 'if (false) throw'],
    ['tab-pay-keeps-events', "await db.orderEvents.where('saleId').equals(sale.rootId ?? sale.id).delete();", ''],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/sale.ts', from, to, TABLET_ORDER)),
  M('tab-shift-keeps-events', 'apps/counter/src/shift.ts', "await db.orderEvents.where('saleId').equals(s.rootId ?? s.id).delete();", '', TABLET_ORDER),
  // --- phase 12 step 7 ("12b"): the open-orders pull, server side (orders-pull.test.ts)
  M('ov-no-stamp', TRADING, 'WHEN (NEW.order_root_id IS NOT NULL) EXECUTE FUNCTION app.stamp_order_visit();', 'WHEN (false) EXECUTE FUNCTION app.stamp_order_visit();', PULL_TESTS),
  ...[
    ['ov-any-outlet', 'WHERE v.outlet_id = $1 AND v.version > $2\n       AND (NOT $3 OR EXISTS', 'WHERE $1::uuid IS NOT NULL AND v.version > $2\n       AND (NOT $3 OR EXISTS'],
    ['ov-fresh-ignored', "AND (NOT $3 OR EXISTS (SELECT 1 FROM sale s WHERE s.order_root_id = v.root_id AND s.status = 'open'))", 'AND ($3 OR true)'],
    ['ov-fresh-always', "q.data.fresh === '1'", 'true'],
    ['ov-rejected-events-sent', "AND e.outcome = 'applied' AND e.type = ANY($4::text[])", "AND e.type = ANY($4::text[])"],
    ['ov-open-sale-counted-closed', "WHERE s.order_root_id = p.root_id AND s.status <> 'open'), '[]'::jsonb),", "WHERE s.order_root_id = p.root_id), '[]'::jsonb),"],
    ['ov-page-unordered', 'ORDER BY v.version\n     LIMIT ${ORDER_PAGE + 1}\n  )\n  SELECT p.root_id, p.version,\n', 'ORDER BY v.root_id\n     LIMIT ${ORDER_PAGE + 1}\n  )\n  SELECT p.root_id, p.version,\n'],
    ['ov-no-nudge', "if (results.some((r) => r.status === 'applied')) publish(ordersTopic(p.outletId));", ''],
  ].map(([id, from, to]) => M(id, SYNC, from, to, PULL_TESTS)),
  // --- phase 13 step 1: kitchen events, notes and prep (docs/kitchen-display-plan.md rules 1 to 6).
  // Fold and event shapes: packages/shared/test/order.test.ts, no database.
  ...[
    ['kds-second-fire-wins', ORDER, 'if (!x.fired) x.fired = ', 'x.fired = '],
    ['kds-second-start-wins', ORDER, 'if (!x.startedAt) x.startedAt = p.at;', 'x.startedAt = p.at;'],
    ['kds-second-bump-wins', ORDER, 'if (!x.readyAt) x.readyAt = p.at;', 'x.readyAt = p.at;'],
    ['kds-recall-ignored', ORDER, 'prepOf(p.lineId).readyAt = null;', 'prepOf(p.lineId);'],
    ['kds-second-serve-wins', ORDER, 'if (!x.servedAt) x.servedAt = p.at;', 'x.servedAt = p.at;'],
    ['kds-first-note-wins', ORDER, "notes.set(p.lineId, p.note === '' ? null : p.note); // sorted", "if (!notes.has(p.lineId)) notes.set(p.lineId, p.note === '' ? null : p.note); // sorted"],
    ['kds-empty-note-kept', ORDER, "notes.set(p.lineId, p.note === '' ? null : p.note);", 'notes.set(p.lineId, p.note);'],
    ['kds-add-note-beats-noted', ORDER, 'note: notes.has(a.lineId) ? notes.get(a.lineId)! : a.note ?? null', 'note: a.note ?? notes.get(a.lineId) ?? null'],
    ['kds-prep-orphans-unreported', ORDER, '...removed.keys(), ...notes.keys(), ...prep.keys()]', '...removed.keys()]'],
    ['kds-note-conflict-silent', ORDER, 'canonical({ ...what, note: note ?? null })', 'canonical(what)'],
    ['kds-v2-v3-add-conflict', ORDER, 'schemaVersion: _v, note, ...what', 'note, ...what'],
    ['kds-merge-ignores-note', ORDER, 'l.itemId === itemId && l.note === note && ', 'l.itemId === itemId && '],
    ['kds-merge-into-fired', ORDER, ' && l.prep.fired === null;', ';'],
    ['kds-merge-into-removed', ORDER, 'l.removedAt === null && l.itemId === itemId', 'l.itemId === itemId'],
    ['kds-cancel-unflagged', ORDER, 'cancelled: l.removedAt !== null', 'cancelled: false'],
    ['kds-qty-change-unflagged', ORDER, 'qtyDelta: left - f.qty', 'qtyDelta: 0'],
    ['kds-note-change-unflagged', ORDER, 'noteChanged: l.note !== f.note', 'noteChanged: false'],
    ['kds-recall-window-wide', ORDER, '<= RECALL_WINDOW_MS', '<= 10 * RECALL_WINDOW_MS'],
    ['kds-v2-add-noted', 'packages/shared/src/events.ts', 'e.note === undefined || e.schemaVersion === 3', 'true'],
    ['kds-note-unbounded', 'packages/shared/src/settings.ts', 'export const lineNote = z.string().trim().max(LINE_NOTE_MAX)', 'export const lineNote = z.string().trim()'],
    ['kds-note-control-chars', 'packages/shared/src/settings.ts', ".regex(/^[^\\p{Cc}]*$/u, { message: 'a note is plain text' })", ''],
    ['kds-fire-dup-lines', 'packages/shared/src/events.ts', ".refine((ls) => new Set(ls.map((l) => l.lineId)).size === ls.length, { message: 'a line is sent once per round' })", ''],
    ['kds-kitchen-v2', 'packages/shared/src/events.ts', 'const sinceV3 = z.literal(3);', 'const sinceV3 = orderVersion;'],
  ].map(([id, file, from, to]) => M(id, file, from, to, SHARED_ORDER)),
  // Ingest: apps/api/test/kitchen.test.ts on real Postgres.
  ...[
    ['kds-void-fire-allowed', "if (v.rootStatus === 'void' || dead.rowCount) throw new Reject('sale_void');", ''],
    ['kds-void-split-fire-allowed', "if (v.rootStatus === 'void' || dead.rowCount) throw", "if (v.rootStatus === 'void') throw"],
    ['kds-role-unchecked', "if (!(await worksHere(c, p.outletId, ev.by, kitchen ? KITCHEN : TILL))) throw new Reject(kitchen ? 'not_kitchen' : 'unknown_user');", ''],
    ['kds-till-may-bump', 'const KITCHEN = TABLET_ROLES.kitchen;', "const KITCHEN = [...TABLET_ROLES.kitchen, 'manager', 'cashier', 'waiter'];"],
    ['kds-unfired-bumped', "if (kitchen && !line.prep.fired) throw new Reject('not_fired');", ''],
    ['kds-step-orphan-applied', 'if (ids.some((id) => !byId.has(id))) {', 'if (false) {'],
    ['kds-refire-allowed', "if (!same.rowCount) throw new Reject('already_fired');", ''],
    ['kds-requeued-fire-refused', "if (!same.rowCount) throw new Reject('already_fired');", "throw new Reject('already_fired');"],
    ['kds-fire-unrecorded', '`INSERT INTO order_fire (id, tenant_id, sale_id, round, fired_at, fired_by, device_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`',
     '`SELECT $1::uuid, $2::uuid, $3::uuid, $4::int, $5::timestamptz, $6::uuid, $7::uuid`'],
    ['kds-second-bump-applied', "case 'kitchen.line_ready': duplicate = line.prep.readyAt !== null; break;", "case 'kitchen.line_ready': break;"],
    ['kds-late-recall', "if (line.prep.readyAt && !inRecallWindow(line.prep.readyAt, ev.at)) throw new Reject('recall_too_late');", ''],
    ['kds-columns-unwritten', "if (await writeLineState(c, v.rootId, after)) await c.query('UPDATE sale SET flags = flags WHERE id = $1', [v.rootId]);", ''],
    ['kds-visit-unstamped', "if (await writeLineState(c, v.rootId, after)) await c.query('UPDATE sale SET flags = flags WHERE id = $1', [v.rootId]);", 'await writeLineState(c, v.rootId, after);'],
    ['kds-add-note-unwritten', 'await writeOpen(c, p, v.rootId, fold, s, flags);\n  await writeLineState(c, v.rootId, fold);', 'await writeOpen(c, p, v.rootId, fold, s, flags);'],
    ['kds-split-note-lost', "await writeLineState(c, rootId, fold); // a split's", "// a split's"],
    ['kds-fold-takes-voided', "type = ANY($2::text[])`, [rootId, ORDER_EVENT_TYPES]", "type LIKE 'order.%'`, [rootId]"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/order-ingest.ts', from, to, API_TESTS('kitchen.test.ts'))),
  M('kds-duplicate-reported-applied', 'apps/api/src/ingest.ts', "status: duplicate ? 'duplicate' : 'applied'", "status: 'applied'", API_TESTS('kitchen.test.ts')),
  M('kds-kitchen-v2-ingested', 'apps/api/src/ingest.ts', "'order.fired': [3]", "'order.fired': [2, 3]", API_TESTS('kitchen.test.ts')),
  // Phase 13 step 2: the kitchen tablet, its staff and its pull (kitchen.test.ts, permissions.test.ts, sync-push.test.ts).
  ...[
    ['kds2-kitchen-device-sells', 'apps/api/src/ingest.ts', "if ((p.counterKind === 'kitchen') !== ev.type.startsWith('kitchen.')) throw", 'if (false) throw'],
    ['kds2-till-bumps', 'apps/api/src/ingest.ts', "if ((p.counterKind === 'kitchen') !== ev.type.startsWith('kitchen.')) throw",
     "if (p.counterKind === 'kitchen' && !ev.type.startsWith('kitchen.')) throw"],
    ['kds2-kitchen-pin-session', AUTH, "AND u.role = ANY($3::text[]) AND $4 = 'till'`", 'AND u.role = ANY($3::text[]) AND $4::text IS NOT NULL`'],
    ['kds2-kitchen-pulls-till-staff', SYNC, 'p.deviceId, TABLET_ROLES[p.counterKind]]', 'p.deviceId, TABLET_ROLES.till]'],
    ['kds2-kitchen-gets-till-pull', SYNC, 'kitchen ? KITCHEN_ORDERS_SQL : ORDERS_SQL', 'ORDERS_SQL'],
    ['kds2-board-keeps-ready', SYNC, 'l.fired_round IS NOT NULL AND l.ready_at IS NULL AND l.served_at IS NULL)', 'l.fired_round IS NOT NULL AND l.served_at IS NULL)'],
    ['kds2-board-drops-paid', SYNC, 'WHERE s.order_root_id = v.root_id AND l.fired_round', "WHERE s.order_root_id = v.root_id AND s.status = 'open' AND l.fired_round"],
    ['kds2-board-other-outlet', SYNC, 'WHERE v.outlet_id = $1 AND v.version > $2 AND (NOT $3 OR ${ON_BOARD})', 'WHERE $1::uuid IS NOT NULL AND v.version > $2 AND (NOT $3 OR ${ON_BOARD})'],
    ['kds2-board-fresh-unfiltered', SYNC, 'AND (NOT $3 OR ${ON_BOARD})', 'AND (NOT $3 OR true)'],  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('kitchen.test.ts'))),
  M('kds2-staff-holds-kitchen', 'apps/api/src/auth.ts', "case 'staff': return p.kind === 'user' && p.role !== 'kitchen';", "case 'staff': return p.kind === 'user';", API_TESTS('permissions.test.ts')),
  M('kds2-kitchen-blocks-day-close', 'apps/api/src/routes/dayclose.ts', "COALESCE(d.outbox_pending, 0) > 0 AND c.kind = 'till' AS blocking", 'COALESCE(d.outbox_pending, 0) > 0 AS blocking', API_TESTS('sync-push.test.ts')),
  // Schema: db/test/trading.test.mjs and rls.test.mjs.
  ...[
    ['kds-closed-line-any-column', "                          = to_jsonb(OLD) - ARRAY['note'", "                          = to_jsonb(NEW) - ARRAY['note'"],
    ['kds-closed-line-prep-frozen', "IF TG_OP = 'UPDATE' AND to_jsonb(NEW)", 'IF false AND to_jsonb(NEW)'],
    ['kds-note-unchecked', "note             text CHECK (note IS NULL OR (length(note) BETWEEN 1 AND 80 AND note !~ '[[:cntrl:]]')),", 'note             text,'],
    ['kds-prep-without-fire', 'CONSTRAINT sale_line_prep_fired CHECK (fired_round IS NOT NULL OR (started_at IS NULL AND ready_at IS NULL)),', ''],
    ['kds-fire-mutable', 'REVOKE UPDATE, DELETE, TRUNCATE ON order_fire FROM pos_app;', ''],
    ['kds-fire-no-rls', "SELECT app.enable_tenant_rls('order_fire');", ''],
  ].map(([id, from, to]) => M(id, TRADING, from, to, DB_TESTS)),
  // --- phase 12 step 7: other devices' orders on the tablet (visits.test.ts, fake-indexeddb, no database)
  ...[
    ['vis-all-mine', 'const mine = (visit?.ownerDeviceId ?? device.deviceId) === device.deviceId;', 'const mine = true;'],
    ['vis-own-unsent-dropped', 'return [...(visit?.events ?? []), ...own].map(', 'return [...(visit?.events ?? []), ...(visit ? [] : own)].map('],
    ['vis-pending-close-undone', "if (own && own.status !== 'open') return undefined;", ''],
    ['vis-paid-view-reopens', "if (own && own.status !== 'open') return undefined;", "if (mine && own && own.status !== 'open') return undefined;"],
    ['vis-paid-elsewhere-kept', "else if (s.status === 'paid' || s.status === 'refunded') await db.sales.delete(s.id);", ''],
    ['vis-closed-lines-ignored', 'const live = liveLines({ ...fold, lines: openLines(fold, visit?.closed ?? []) });', 'const live = liveLines(fold);'],
    ['vis-online-void-ignored', "if (s.status === 'void') await db.sales.put({ ...local, status: 'void' });", ''],
    ['vis-foreign-anomaly-throws', 'if (fold.anomalies.length && !foreign) throw', 'if (fold.anomalies.length) throw'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/order.ts', from, to, TABLET_VISITS)),
  ...[
    ['vis-pay-keeps-root-events', "await db.orderEvents.where('saleId').equals(sale.rootId ?? sale.id).delete();", "await db.orderEvents.where('saleId').equals(sale.id).delete();"],
    // step 7b: paying another device's order here
    ['vis-view-not-payable', 'if (!own && visit?.view) {', 'if (false) {'],
    ['vis-view-left-open', '      await db.visits.put(kept);', ''],
    ['vis-view-keeps-owner', '      sale = rest;', '      sale = visit.view;'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/sale.ts', from, to, TABLET_VISITS)),
  // --- phase 12 step 7b: a table order paid on another device of its outlet (running-orders.test.ts, trading.test.mjs)
  ...[
    ['pd-opener-only', "if ((as === 'pay' || as === 'void') && sale.order_root_id) {", "if (as === 'void' && sale.order_root_id) {"],
    ['pd-any-outlet', "if (sale.outlet_id !== p.outletId) throw new Reject('wrong_outlet');", ''],
    ['pd-void-anywhere', "const sale = await saleOf(c, p, ev.saleId, 'opener');", "const sale = await saleOf(c, p, ev.saleId, 'pay');"],
    ['pd-reprint-opener', "const sale = await saleOf(c, p, ev.saleId, 'receipt');", "const sale = await saleOf(c, p, ev.saleId, 'opener');"],
    ['pd-payer-not-recorded', 'orderFlags, p.deviceId]);', 'orderFlags, null]);'],
  ].map(([id, from, to]) => M(id, 'apps/api/src/ingest.ts', from, to, API_TESTS('running-orders.test.ts'))),
  // --- phase 12 step 7c: an open table order voided from any device of its outlet (`order.voided`)
  ...[
    ['vo-opener-only', "const sale = await saleOf(c, p, ev.saleId, 'void');", "const sale = await saleOf(c, p, ev.saleId, 'opener');"],
    ['vo-any-outlet-user', "AND uo.outlet_id = $2 AND u.role IN ('cashier', 'waiter')`, [ev.voidedBy", "AND $2::uuid IS NOT NULL AND u.role IN ('cashier', 'waiter')`, [ev.voidedBy"],
    ['vo-waiter-any', "if (who.role === 'waiter' && sale.created_by !== ev.voidedBy && !(await isEmpty(c, ev.saleId))) throw new Reject('not_own_order');", ''],
    ['vo-empty-refused', ' && !(await isEmpty(c, ev.saleId))) throw', ') throw'],
    ['vo-empty-counts-removed', "FROM sale_line WHERE sale_id = $1 AND removed_at IS NULL LIMIT 1", 'FROM sale_line WHERE sale_id = $1 LIMIT 1'],
    ['vo-void-after-paid', "if (sale.status !== 'open') throw new Reject(sale.status === 'void' ? 'already_void' : 'not_open'); // the payment wins", ''],
    ['vo-pay-after-void', /if \(sale\.status === 'void'\) throw new Reject\('sale_void'\);(?=\r?\n  if \(sale\.status !== 'open'\) throw new Reject\('already_paid'\);)/, ''],
    ['vo-not-audited', "action: 'order.voided', entity: 'sale'", "action: 'order.voided.x', entity: 'sale'"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/ingest.ts', from, to, API_TESTS('running-orders.test.ts'))),
  ...[
    ['tab-void-no-reason', "if (!reason) throw new Error('Give a reason for voiding this order.');", ''],
    ['tab-void-waiter-any', "if (args.actor.role !== 'cashier' && sale.createdBy !== args.actor.id && sale.lines.length > 0) throw", 'if (false) throw'],
    ['tab-void-empty-refused', "sale.createdBy !== args.actor.id && sale.lines.length > 0) throw", 'sale.createdBy !== args.actor.id) throw'],
    ['tab-void-no-row', '    await db.sales.put(voided);', ''],
    ['tab-void-keeps-events', "    await db.orderEvents.where('saleId').equals(rootOf(sale)).delete();\n    if (ownerDeviceId) {", '    if (ownerDeviceId) {'],
    ['tab-void-view-left', '        await db.visits.put(kept);', ''],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/order.ts', from, to, TABLET_VISITS)),
  M('pd-gaps-by-opener', 'apps/api/src/routes/dayclose.ts', 'COALESCE(paid_device_id, device_id)', 'device_id', API_TESTS('running-orders.test.ts'), true),
  M('pd-report-by-opener', 'apps/api/src/reports.ts', 'COALESCE(s.paid_device_id, s.device_id) AS device_id', 's.device_id', API_TESTS('running-orders.test.ts')),
  ...[
    ['pd-receipt-uq-by-opener', 'ON sale ((COALESCE(paid_device_id, device_id)), business_date, receipt_seq)', 'ON sale (device_id, business_date, receipt_seq)'],
    ['pd-payer-mutable', 'NEW.table_id, NEW.paid_device_id)', 'NEW.table_id, OLD.paid_device_id)'],
    ['pd-payer-any-outlet', 'FOREIGN KEY (tenant_id, outlet_id, paid_device_id) REFERENCES device(tenant_id, outlet_id, id),', 'FOREIGN KEY (tenant_id, paid_device_id) REFERENCES device(tenant_id, id),'],
  ].map(([id, from, to]) => M(id, TRADING, from, to, DB_TESTS)),
  // --- phase 12 step 7d: a payment the server refused (already_paid / sale_void) on the tablet that took it
  ...[
    ['rf-close-ignores-refused', 'apps/api/src/ingest.ts', 'const expected = expectedCash(shift.opening, [...pays.rows, ...refused],', 'const expected = expectedCash(shift.opening, pays.rows,'],
    ['rf-close-refused-unrecorded', 'apps/api/src/ingest.ts', '[ev.shiftId, ev.at, ev.countedCashPaise, expected, cashOf(refused)]', '[ev.shiftId, ev.at, ev.countedCashPaise, expected, 0]'],
    ['rf-force-close-ignores-refused', 'apps/api/src/routes/dayclose.ts', 'const expected = expectedCash(s.opening, [...pays.rows, ...refused],', 'const expected = expectedCash(s.opening, pays.rows,'],
    ['rf-cash-any-reason', 'apps/api/src/refused.ts', /AND e\.reason = ANY\(\$3::text\[\]\)(?=\r?\n\s+AND e\.payload->>'shiftId' = \$1)/, 'AND $3::text[] IS NOT NULL'],
    ['rf-cash-any-shift', 'apps/api/src/refused.ts', "AND e.payload->>'shiftId' = $1`", "AND $1::text IS NOT NULL`"],
    ['rf-cash-any-device', 'apps/api/src/refused.ts', "WHERE e.device_id = $2 AND e.type = 'payment.taken'", "WHERE $2::uuid IS NOT NULL AND e.type = 'payment.taken'"],
    ['rf-list-any-outlet', 'apps/api/src/refused.ts', "WHERE d.outlet_id = $1 AND e.type = 'payment.taken'", "WHERE $1::uuid IS NOT NULL AND e.type = 'payment.taken'"],
    ['rf-gap-not-used', 'apps/api/src/routes/dayclose.ts', "AND e.payload->>'businessDate' = $2::text) used", 'AND false) used'],
    ['rf-gap-any-reason', 'apps/api/src/routes/dayclose.ts', /AND e\.reason = ANY\(\$3::text\[\]\)(?=\r?\n\s+AND e\.payload->>'businessDate' = \$2::text\) used)/, 'AND $3::text[] IS NOT NULL'],
    ['rf-ack-any-outlet', 'apps/api/src/routes/dayclose.ts', "WHERE e.id = $1 AND d.outlet_id = $2 AND", 'WHERE e.id = $1 AND $2::uuid IS NOT NULL AND'],
    ['rf-ack-any-event', 'apps/api/src/routes/dayclose.ts', /AND e\.type = 'payment\.taken' AND e\.outcome = 'rejected' AND e\.reason = ANY\(\$3::text\[\]\)`,(?=\r?\n\s+\[ps\.data\.eventId)/, 'AND $3::text[] IS NOT NULL`,'],
    ['rf-ack-twice', 'apps/api/src/routes/dayclose.ts', 'if (seen.rowCount) return { ok: true, already: true };', ''],
    ['rf-late-never-flagged', 'apps/api/src/refused.ts', '(sh.closed_by IS NOT NULL AND sh.closed_at < e.received_at) AS "afterDrawerClosed"', 'false AS "afterDrawerClosed"'],
    ['rf-late-any-closed', 'apps/api/src/refused.ts', '(sh.closed_by IS NOT NULL AND sh.closed_at < e.received_at) AS "afterDrawerClosed"', '(sh.closed_at IS NOT NULL) AS "afterDrawerClosed"'],
    ['rf-late-any-force-closed', 'apps/api/src/refused.ts', '(sh.closed_by IS NOT NULL AND sh.closed_at < e.received_at) AS "afterDrawerClosed"', '(sh.closed_by IS NOT NULL) AS "afterDrawerClosed"'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('running-orders.test.ts'))),
  ...[
    ['tab-rf-not-marked', 'apps/counter/src/sync.ts', "if (res.status === 'rejected' && res.reason) await markRefused(byId.get(res.eventId)!, res.reason);", ''],
    ['tab-rf-any-reason', 'apps/counter/src/refused.ts', " || !REFUSED_REASONS.includes(reason)) return false;", ') return false;'],
    ['tab-rf-slip-ignores-refused', 'apps/counter/src/shift.ts', 'expectedCash(shift.openingCashPaise, [...payments, ...refusedPays], refunds)', 'expectedCash(shift.openingCashPaise, payments, refunds)'],
    ['tab-rf-counted-as-sale', 'apps/counter/src/shift.ts', "const sales = mine.filter((s) => s.status === 'paid' || s.status === 'refunded');", "const sales = mine.filter((s) => s.status === 'paid' || s.status === 'refunded' || s.status === 'refused');"],
    ['tab-rf-ack-without-server', 'apps/counter/src/refused.ts', "if (!r.ok) throw new Error(r.status === 404", "if (false) throw new Error(r.status === 404"],
    ['tab-rf-ack-keeps-parked', 'apps/counter/src/refused.ts', '    await db.outbox.where(\'eventId\').equals(now.refused.eventId).delete();', ''],
    ['tab-rf-pull-deletes', 'apps/counter/src/order.ts', "if (local?.status !== 'open') continue;", "if (!local || local.status === 'paid' || local.status === 'void') continue;"],
  ].map(([id, file, from, to]) => M(id, file, from, to, TABLET_REFUSED)),
  M('vis-shift-keeps-root-events', 'apps/counter/src/shift.ts', "await db.orderEvents.where('saleId').equals(s.rootId ?? s.id).delete();", "await db.orderEvents.where('saleId').equals(s.id).delete();", TABLET_VISITS),
  // --- refunds step 1 (docs/refunds-plan.md): the cashier of the open shift, re-PIN, audited (apps/api/test/refunds.test.ts)
  ...[
    ['refund-any-device', 'sh.device_id = $2 AND sh.user_id = $3', '$2::uuid IS NOT NULL AND sh.user_id = $3'],
    ['refund-any-cashier', 'sh.device_id = $2 AND sh.user_id = $3', 'sh.device_id = $2 AND $3::uuid IS NOT NULL'],
    ['refund-closed-shift', 'AND sh.user_id = $3 AND sh.closed_at IS NULL', 'AND sh.user_id = $3'],
    ['refund-web-session', "if (p.kind !== 'user' || !p.deviceId)", "if (p.kind !== 'user')"],
    ['refund-pin-skipped', 'if (!ok) {', 'if (false) {'],
    ['refund-pin-lock-ignored', "if (state.locked) return { kind: 'locked' as const, until: state.lockedUntil };", ''],
    ['refund-pin-uncounted', "const lock = await recordFailure(c, p.userId, 'pin', state, PIN_MAX_FAILED, PIN_LOCK_MINUTES);", 'const lock = false;'],
    ['refund-not-paid', "if (sale.status !== 'paid') return { kind: 'conflict' as const, error: 'only a paid sale can be refunded' };", ''],
    ['refund-twice', "if (sale.status === 'refunded') return { kind: 'conflict' as const, error: 'already refunded' };", ''],
    ['refund-unaudited', "action: 'sale.refund'", "action: 'sale.refunded_untracked'"],
  ].map(([id, from, to]) => M(id, 'apps/api/src/routes/refunds.ts', from, to, API_TESTS('refunds.test.ts'))),
  ...[
    ['refund-schema-partial', 'WHERE p.a IS DISTINCT FROM r.a) THEN', 'WHERE false) THEN'],
    ['refund-schema-without-status', "IF s.status <> 'refunded' AND EXISTS (SELECT 1 FROM refund WHERE sale_id = s.id) THEN", 'IF false THEN'],
    ['refund-schema-trigger-missing', 'CREATE CONSTRAINT TRIGGER refund_sale_ck AFTER INSERT ON refund', 'CREATE CONSTRAINT TRIGGER refund_sale_ck AFTER DELETE ON refund'],
    ['refund-schema-cash-no-drawer', "CHECK (method <> 'cash' OR (shift_id IS NOT NULL AND device_id IS NOT NULL)),", ''],
    ['refund-schema-editable', 'REVOKE UPDATE, DELETE, TRUNCATE ON refund FROM pos_app;', ''],
  ].map(([id, from, to]) => M(id, TRADING, from, to, DB_TESTS)),
  // --- refunds step 2: expected cash less cash refunds, on both sides; the tablet store and its pull repair
  M('refund-cash-kept-in-drawer', 'packages/shared/src/shift.ts', 'return openingCashPaise + cashIn(payments) - cashIn(refunds);', 'return openingCashPaise + cashIn(payments);',
    { cwd: 'packages/shared', cmd: ['node', '--import', 'tsx', '--test', 'test/shift.test.ts'], noDb: true }),
  ...[
    ['refund-force-close-ignored', 'apps/api/src/routes/dayclose.ts', 'await refundsOf(c, ps.data.shiftId)', '[]'],
    ['refund-of-any-shift', 'apps/api/src/refunds.ts', 'FROM refund WHERE shift_id = $1', 'FROM refund WHERE $1::uuid IS NOT NULL'],
    ['refund-pull-any-device', 'apps/api/src/routes/sync.ts', 'FROM refund WHERE version > $1 AND device_id = $4', 'FROM refund WHERE version > $1 AND $4::uuid IS NOT NULL'],
    // step 3: day close's drawer row names the cash paid back out of that drawer, cash only
    ['refund-dayclose-upi-as-cash', 'apps/api/src/routes/dayclose.ts', "WHERE r.shift_id = s.id AND r.method = 'cash'", 'WHERE r.shift_id = s.id'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('refunds.test.ts'))),
  M('refund-slip-total-wrong', 'packages/shared/src/shift.ts', "row('Total refunded', money(v.refunds.reduce((a, r) => a + r.amountPaise, 0)), width)", "row('Total refunded', money(v.refunds[0]?.amountPaise ?? 0), width)",
    { cwd: 'packages/shared', cmd: ['node', '--import', 'tsx', '--test', 'test/shift.test.ts'], noDb: true }),
  ...[
    ['refund-close-ignored', 'apps/api/src/ingest.ts', 'await refundsOf(c, ev.shiftId)', '[]'],
    ['tab-refund-slip-ignored', 'apps/counter/src/shift.ts', '[...payments, ...refusedPays], refunds);', '[...payments, ...refusedPays], []);'],
    ['tab-refund-sale-dropped', 'apps/counter/src/shift.ts', "const sales = mine.filter((s) => s.status === 'paid' || s.status === 'refunded');", "const sales = mine.filter((s) => s.status === 'paid');"],
    ['tab-refund-answer-unstored', 'apps/counter/src/refund.ts', "  await db.transaction('rw', db.sales, () => applyRefund(sale.id, rows));\n", ''],
    ['tab-refund-pull-ignored', 'apps/counter/src/sync.ts', "if (c.type === 'refund') await applyRefund(", "if (c.type === 'refund') void ("],
    ['tab-refund-any-shift', 'apps/counter/src/refund.ts', 'if (!shift || sale.shiftId !== shift.id)', 'if (!shift)'],
    ['tab-refund-any-cashier', 'apps/counter/src/refund.ts', 'if (shift.userId !== actor.id) return', "if (shift.userId === '') return"],
    ['tab-refund-unsent', 'apps/counter/src/refund.ts', 'if (unsent.has(sale.id)) return', "if (unsent.has('')) return"],
    ['tab-refund-list-ignores-drawer', 'apps/counter/src/refund.ts', 'sales.map((s) => [s.id, whyNot(s, actor, state)])', 'sales.map((s) => [s.id, null])'],
    ['tab-refund-unsent-rejected', 'apps/counter/src/refund.ts', 'if (!r.rejected && id) unsent.add(id)', 'if (id) unsent.add(id)'],
  ].map(([id, file, from, to]) => M(id, file, from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/refund.test.ts'] })),
  // --- discounts step 1 (docs/discounts-plan.md): the shared rule, ingest, and the schema
  ...[
    ['discount-split-remainder-dropped', 'packages/shared/src/money.ts', '    x.share += 1;\n', ''],
    ['discount-gst-on-gross', 'packages/shared/src/cart.ts', 'const tax = taxOn(paise(nets[i]! - shares[i]!), l.gstRateBp, s.gstRounding);', 'const tax = taxOn(nets[i]!, l.gstRateBp, s.gstRounding);'],
    ['discount-roundoff-before', 'packages/shared/src/cart.ts', 'roundOffFor(paise(subtotal - off + tax), s.billRoundTo)', 'roundOffFor(paise(subtotal + tax), s.billRoundTo)'],
    ['discount-omitted-from-checkpayment', 'packages/shared/src/order.ts', 't = totals(paid, s, discount);', 't = totals(paid, s);'],
    ['discount-v2-share-unchecked', 'packages/shared/src/order.ts', ' || paidLines.some((p, i) => (p.discountPaise ?? 0) !== t.lines[i]!.discount)', ''],
  ].map(([id, file, from, to]) => M(id, file, from, to, { cwd: 'packages/shared', cmd: ['node', '--import', 'tsx', '--test', 'test/discount.test.ts'], noDb: true })),
  ...[
    ['discount-cap-not-flagged', 'apps/api/src/ingest.ts', "if (ev.discount && discountOverCap(paise(ev.subtotalPaise), ev.discount, s.discountMaxBp)) flags.push('over_discount_cap');", ''],
    ['discount-order-cap-not-flagged', 'apps/api/src/order-ingest.ts', "if (ev.discount && discountOverCap(t.subtotal, ev.discount, s.discountMaxBp)) flags.push('over_discount_cap');", ''],
    ['discount-line-share-unchecked', 'apps/api/src/ingest.ts', "if (l.discountPaise !== shares[i]) throw new Reject('line_discount_mismatch');", ''],
    ['discount-ingest-gst-on-gross', 'apps/api/src/ingest.ts', 'taxOn(paise(l.netPaise - l.discountPaise), l.gstRateBp, m)', 'taxOn(paise(l.netPaise), l.gstRateBp, m)'],
    ['discount-amount-unchecked', 'apps/api/src/ingest.ts', "if (off !== ev.discountPaise) throw new Reject('discount_mismatch');", ''],
    ['discount-order-not-stored', 'apps/api/src/order-ingest.ts', 'line_total_paise = $4, discount_paise = $5, tax_paise = $6,', 'line_total_paise = $4, discount_paise = 0 * $5, tax_paise = $6,'],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('discounts.test.ts'))),
  ...[
    ['discount-db-sum-unchecked', "  IF off <> s.discount_paise THEN", '  IF false THEN'],
    ['discount-db-editable', 'NEW.subtotal_paise, NEW.discount_paise, NEW.discount_bp, NEW.discount_reason,', 'NEW.subtotal_paise, OLD.discount_paise, OLD.discount_bp, OLD.discount_reason,'],
    ['discount-db-total', 'CHECK (total_paise = subtotal_paise - discount_paise + tax_paise + round_off_paise),', 'CHECK (total_paise = subtotal_paise + tax_paise + round_off_paise OR discount_paise > 0),'],
    ['discount-db-free-meal', 'CHECK (discount_paise = 0 OR discount_paise < subtotal_paise),', ''],
    ['discount-db-no-reason', 'CHECK ((discount_paise > 0) = (discount_reason IS NOT NULL)),', ''],
  ].map(([id, from, to]) => M(id, TRADING, from, to, DB_TESTS)),
  // --- discounts step 2: the tablet store, receipt and shift slip (apps/counter/test/discount.test.ts)
  ...[
    ['tab-discount-cap-unchecked', 'apps/counter/src/sale.ts', 'if (discountOverCap(paise(subtotal), d, s.discountMaxBp)) return', 'if (false) return'],
    ['tab-discount-off-allowed', 'apps/counter/src/sale.ts', "if (s.discountMaxBp === 0) return 'Discounts are off.", "if (false) return 'Discounts are off."],
    ['tab-discount-unpaid-allowed', 'apps/counter/src/sale.ts', 'if (args.discount && !tenders) throw', 'if (false) throw'],
    ['tab-discount-not-on-event', 'apps/counter/src/sale.ts', 'discount: s.discount ?? null, discountPaise: s.discountPaise ?? 0,', 'discount: null, discountPaise: 0,'],
    ['tab-discount-v2-shares-dropped', 'apps/counter/src/sale.ts', 'qty: l.qty, discountPaise: l.discountPaise ?? 0 })', 'qty: l.qty, discountPaise: 0 })'],
    ['tab-discount-order-not-repriced', 'apps/counter/src/sale.ts', 'sale = { ...sale, ...priced(sale.lines, settings!, discount) };', ''],
    ['tab-discount-not-on-receipt', 'packages/shared/src/receipt-text.ts', 'if (v.discount && v.discount.paise > 0) {', 'if (false) {'],
    ['tab-discount-not-on-slip', 'packages/shared/src/shift.ts', 'if (v.discounts && v.discounts.count > 0) out.push', 'if (false) out.push'],
    // --- discounts step 4: a discount saved on an order (tablet store)
    ['tab-saved-disc-waiter', 'apps/counter/src/order.ts', "if (actor.role !== 'cashier') throw new Error('Only a cashier may give a discount.');", ''],
    ['tab-saved-disc-cap-unchecked', 'apps/counter/src/order.ts', 'discountProblem(sale.subtotalPaise, discount, settings)', 'null'],
    ['tab-saved-disc-draft-dropped', 'apps/counter/src/order.ts', "    if (discount) await write(device, { type: 'order.discount_set'", "    if (false) await write(device, { type: 'order.discount_set'"],
    ['tab-saved-disc-unfit-applied', 'apps/counter/src/order.ts', '  if (problem) {\n    const t = totals(live, s);', '  if (false) {\n    const t = totals(live, s);'],
  ].map(([id, file, from, to]) => M(id, file, from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/discount.test.ts'], noDb: true })),
  // --- kitchen step 4: the counter side on the tablet (apps/counter/test/kitchen.test.ts)
  ...[
    ['kds4-noted-line-merged', 'mergesInto(folded.get(l.lineId!)!, entry.itemId, null)', 'mergesInto(folded.get(l.lineId!)!, entry.itemId, folded.get(l.lineId!)!.note)'],
    ['kds4-note-unchecked', 'if (!checked.success) throw new Error(`Keep the note', 'if (false) throw new Error(`Keep the note'],
    ['kds4-same-note-written', "if ((line.note ?? '') === note) return sale;", ''],
    ['kds4-send-resends', '.filter((l) => !l.prep?.fired);', '.filter(() => true);'],
    ['kds4-round-stuck', 'const round = 1 + Math.max(0, ', 'const round = 1 + 0 * Math.max(0, '],
    ['kds4-fire-qty-stale', "lines.map((l) => ({ lineId: l.lineId!, qty: l.qty, note:", "lines.map((l) => ({ lineId: l.lineId!, qty: 1, note:"],
    ['kds4-ready-while-cooking', "sent.every((s) => s === 'ready' || s === 'served')", 'true'],
    ['kds4-serves-unready', "o.lines.filter((l) => l.prep && lineStage(l.prep) === 'ready')", 'o.lines.filter((l) => l.prep?.fired)'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/order.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/kitchen.test.ts'], noDb: true })),
  // --- kitchen step 5: the board's store on a kitchen tablet (apps/counter/test/kitchen-board.test.ts)
  ...[
    ['kds5-change-never-flashes', '(c.cancelled || seen?.[l.lineId] !== changeKey(c, l.note))', 'c.cancelled'],
    ['kds5-ack-ignored', 'seen?.[l.lineId] !== changeKey(c, l.note)', 'true'],
    ['kds5-ack-lost-on-pull', '...(held?.seen ? { seen: held.seen } : {}),', ''],
    ['kds5-cancel-not-cleared', "if (l.flashing && l.cancelled) return step(device, actor, rootId, lineId, 'kitchen.line_ready', at);", ''],
    ['kds5-bump-rereadies', 'const waiting = ticket.lines.filter((l) => l.waiting);', 'const waiting = ticket.lines;'],
    ['kds5-void-ignored', 'for (const x of row.voided) voidQty.set(', 'for (const x of [] as typeof row.voided) voidQty.set('],
    ['kds5-recall-no-window', '!l.prep.servedAt && inRecallWindow(l.prep.readyAt, at)', '!l.prep.servedAt'],
    ['kds5-cleared-cancel-recallable', 'recallable: !c.cancelled && recallable(l, at),', 'recallable: recallable(l, at),'],
    ['kds5-pruned-early', 'if (fold.lines.some((l) => recallable(l, at))) continue;', ''],
    ['kds5-ticket-per-round', 'const key = `${rootId}|${f.round}|${f.at}|${f.by}`;', 'const key = `${rootId}|${f.round}`;'],
    ['kds5-anyone-bumps', "if (actor.role !== 'kitchen') throw new Error('Only kitchen staff", "if (false) throw new Error('Only kitchen staff"],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/kitchen.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/kitchen-board.test.ts'], noDb: true })),
  M('kds5-ready-on-board', 'packages/shared/src/order.ts', 'p.fired !== null && p.readyAt === null && p.servedAt === null', 'p.fired !== null && p.servedAt === null', SHARED_ORDER),
  M('kds5-void-not-cancelled', 'packages/shared/src/order.ts', 'cancelled: l.removedAt !== null || left <= 0,', 'cancelled: l.removedAt !== null,', SHARED_ORDER),
  M('kds5-voided-not-sent', 'apps/api/src/routes/sync.ts', "WHERE s.order_root_id = p.root_id AND s.status = 'void' AND l.removed_at IS NULL", "WHERE s.order_root_id = p.root_id AND s.status = 'nothing' AND l.removed_at IS NULL", API_TESTS('kitchen.test.ts')),
  M('kds4-no-kitchen-flag', 'apps/api/src/routes/sync.ts', "'hasKitchen', EXISTS (", "'hasKitchen', false AND EXISTS (", API_TESTS('kitchen.test.ts')),
  M('kds4-kitchen-counter-unannounced', 'apps/api/src/routes/admin.ts', "if (b.data.kind === 'kitchen') await c.query('UPDATE outlet SET table_mode = table_mode", "if (false) await c.query('UPDATE outlet SET table_mode = table_mode", API_TESTS('kitchen.test.ts')),
  // --- kitchen step 6: online orders on the board (apps/api/test/kitchen.test.ts, apps/counter/test/kitchen-board.test.ts)
  ...[
    ['kds6-accept-fires-nothing', 'apps/api/src/routes/online.ts', "} else if (to === 'accepted') {", '} else if (false) {'],
    ['kds6-accept-no-fire-row', 'apps/api/src/routes/online.ts', '`INSERT INTO order_fire (id, tenant_id, sale_id, round, fired_at, fired_by, device_id)\n       SELECT', '`SELECT $1::uuid, $2::uuid, $3::uuid WHERE false AND EXISTS (SELECT'],
    ['kds6-start-not-preparing', 'apps/api/src/order-ingest.ts', "ev.type === 'kitchen.line_started' && o.status === 'accepted' ? 'preparing'", "false ? 'preparing'"],
    ['kds6-ready-early', 'apps/api/src/order-ingest.ts', '&& !after.lines.some((l) => onBoard(l.prep)) ?', '?'],
    ['kds6-ready-when-cancelled', 'apps/api/src/order-ingest.ts', "ev.type === 'kitchen.line_ready' && ONLINE_COOKING.includes(o.status) &&", "ev.type === 'kitchen.line_ready' &&"],
    ['kds6-recall-after-ready', 'apps/api/src/order-ingest.ts', "if (online && ev.type === 'kitchen.line_recalled' && !ONLINE_COOKING.includes(online.status)) throw new Reject('online_moved_on');", ''],
    ['kds6-online-any-outlet', 'apps/api/src/order-ingest.ts', "if (o.outlet_id !== p.outletId) throw new Reject('wrong_outlet');", ''],
    ['kds6-online-columns-unwritten', 'apps/api/src/order-ingest.ts', 'WHERE order_root_id = $1 OR id = $1)', 'WHERE order_root_id = $1)'],
    ['kds6-board-any-status', 'apps/api/src/online-kitchen.ts', "o.status IN ('accepted', 'preparing', 'cancelled')", 'o.status IS NOT NULL'],
    ['kds6-board-hides-cancelled', 'apps/api/src/online-kitchen.ts', "o.status IN ('accepted', 'preparing', 'cancelled')", "o.status IN ('accepted', 'preparing')"],
    ['kds6-online-voided-unsent', 'apps/api/src/online-kitchen.ts', 'voided: r.void ? r.lines.map(', 'voided: false ? r.lines.map('],
  ].map(([id, file, from, to]) => M(id, file, from, to, API_TESTS('kitchen.test.ts'))),
  ...[
    ['kds6-tab-online-recallable', "if (online && !(ONLINE_COOKING.includes(online.status) && lines.some((l) => l.waiting))) lines =", 'if (false) lines ='],
    ['kds6-tab-online-kept', "filter((r) => !!r.online && !keep.has(r.rootId))", 'filter((r) => !!r.online && false)'],
    ['kds6-tab-online-drops-visits', "filter((r) => !!r.online && !keep.has(r.rootId))", 'filter((r) => !keep.has(r.rootId))'],
  ].map(([id, from, to]) => M(id, 'apps/counter/src/kitchen.ts', from, to, { cwd: 'apps/counter', cmd: ['node', '--import', 'tsx', '--test', '--test-concurrency=1', 'test/kitchen-board.test.ts'], noDb: true })),
  M('kds4-line-notes-repeat', 'packages/shared/src/settings.ts', ".refine((xs) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length, 'each note once')", '', API_TESTS('settings.test.ts')),
  // --- discounts step 4: the fold and the server
  M('saved-disc-split-inherits', 'packages/shared/src/order.ts', 'f.discount && f.discount.onSaleId === openSaleId ? f.discount.rule : null', 'f.discount ? f.discount.rule : null', SHARED_ORDER),
  M('saved-disc-not-latest', 'packages/shared/src/order.ts', "        discount = { rule: p.discount, onSaleId: p.onSaleId, by: p.by, at: p.at };", "        if (!discount) discount = { rule: p.discount, onSaleId: p.onSaleId, by: p.by, at: p.at };", SHARED_ORDER),
  ...[
    ['saved-disc-waiter-allowed', "if (role !== 'cashier') throw new Reject('not_a_cashier');", ''],
    ['saved-disc-not-open-unchecked', "if (open !== ev.onSaleId) throw new Reject('not_open');", ''],
  ].map(([id, from, to]) => M(id, 'apps/api/src/order-ingest.ts', from, to, API_TESTS('discounts.test.ts'))),
];

const run =(cmd, cwd = '.') => spawnSync(cmd[0], cmd.slice(1), { cwd, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
// `--check`: only confirm every pattern still matches its file once; run no tests.
const checkOnly = process.argv.includes('--check');
const want = new Set(process.argv.slice(2).filter((a) => a !== '--check' && a !== '--slow'));
const todo = MUTANTS.filter((m) => !want.size || want.has(m.id));
let original = null;
let current = null;
const restore = () => { if (current && original !== null) writeFileSync(current, original); };
process.on('SIGINT', () => { restore(); process.exit(130); });

// --- Fast reset (docs/mutation-speedup-plan.md, steps 1-2). The stack is built ONCE on the unmutated source and its
// seeded database is kept as `pos_template`. Per mutant, `pos` is dropped and cloned from it (about a second) instead of
// `docker compose down -v` + image rebuilds (about 25 s). Tests run in-process / against localhost:55432, never the
// containers, so the containers are stopped. A schema mutant (db/migrations/*) instead gets an empty `pos`, then
// migrate.mjs + seed.ts on the host. Mutants whose tests read item pictures (Garage) keep the old full start, because
// the picture tests delete objects that a database clone would still point at. `--slow` forces the old path everywhere.
const slow = process.argv.includes('--slow');
// The tests run against their own fixture seed (scripts/seed-test.ts), not the demo seed, so restyling the demo data
// cannot silently turn the suites red. Same steps as up-fresh.mjs, except the seed runs on the host.
const SEED_FILE = 'scripts/seed-test.ts';
const freshStart = () => {
  const steps = [
    ['docker', 'compose', '--profile', 'seed', 'down', '-v'],
    ['docker', 'compose', 'up', '-d', '--build', '--wait'],
    ['node', 'scripts/garage-init.mjs'],
    ['node', '--import', 'tsx', SEED_FILE],
  ];
  for (const s of steps) { const r = run(s); if (r.status !== 0) return r; }
  return { status: 0, stdout: '', stderr: '' };
};
const ADMIN_URL = process.env.MUTATION_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:55432/postgres';
const isSchema = (m) => m.file.startsWith('db/migrations/');
const usesObjects = (m) => m.tests.cmd.some((a) => /item-images|tenancy-host/.test(a)) || /itemImages|objects\.ts|platform\.ts/.test(m.file);
const fast = (m) => !slow && !m.tests.noDb && !usesObjects(m);
const secs = (t0) => ((Date.now() - t0) / 1000).toFixed(1);
const admin = async (...sql) => {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try { for (const s of sql) await c.query(s); } finally { await c.end(); }
};
const dropPos = 'DROP DATABASE IF EXISTS pos WITH (FORCE)';
const clonePos = () => admin(dropPos, 'CREATE DATABASE pos TEMPLATE pos_template OWNER pos_owner');
let templateReady = false;
const buildTemplate = async () => {
  const r = freshStart();
  if (r.status !== 0) throw new Error(`fresh start failed before the first mutant:\n${r.stderr}`);
  run(['docker', 'compose', 'stop', 'api', 'counter', 'admin']); // they hold connections to pos
  await admin('DROP DATABASE IF EXISTS pos_template WITH (FORCE)', 'CREATE DATABASE pos_template TEMPLATE pos OWNER pos_owner');
  templateReady = true;
};
// Returns null when ready, or the failure text (the mutant's schema or seed did not load).
const resetDb = async (m) => {
  if (!isSchema(m)) { await clonePos(); return null; }
  await admin(dropPos, 'CREATE DATABASE pos OWNER pos_owner', 'GRANT CONNECT ON DATABASE pos TO pos_app, app_platform');
  for (const cmd of [['node', 'scripts/migrate.mjs'], ['node', '--import', 'tsx', SEED_FILE]]) {
    const r = run(cmd);
    if (r.status !== 0) return `${r.stderr}\n${r.stdout}`;
  }
  return null;
};

const TIMEOUT_MS = Number(process.env.MUTATION_TEST_TIMEOUT_S ?? 300) * 1000; // a hung suite is not a result
const tap = (cmd) => cmd.flatMap((a) => (a === '--test' ? [a, '--test-reporter=tap'] : [a]));
const testRun = (t) => spawnSync(tap(t.cmd)[0], tap(t.cmd).slice(1), { cwd: t.cwd, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024, timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
// Mutants that need the full start run LAST: `down -v` also destroys pos_template.
let templateLost = false;
todo.sort((a, b) => Number(!a.tests.noDb && !fast(a)) - Number(!b.tests.noDb && !fast(b)));
if (!checkOnly && todo.some(fast)) await buildTemplate();
// Baseline: every test command must PASS on the unmutated code first. A suite that already fails (stale seed, broken
// test) would "catch" every mutant and prove nothing. Nothing is mutated yet, so aborting here is safe.
if (!checkOnly && !process.argv.includes('--no-baseline')) {
  const seen = new Set(), red = [];
  for (const m of todo.filter((x) => !x.tests.noDb)) {
    const key = JSON.stringify(m.tests);
    if (seen.has(key)) continue;
    seen.add(key);
    if (templateReady) { const e = await resetDb({ file: '' }); if (e) throw new Error(e); } else freshStart();
    const out = (() => { const r = testRun(m.tests); return `${r.stdout}\n${r.stderr}`; })();
    const fail = Number(/^# fail (\d+)/m.exec(out)?.[1] ?? NaN);
    if (fail !== 0) red.push(`${m.tests.cmd.slice(-2).join(' ')} (${Number.isNaN(fail) ? 'no report / timeout' : fail + ' failing'}) e.g. ${m.id}`);
  }
  if (red.length) {
    console.log(`BASELINE RED: these suites fail with NO mutation, so mutants of them would all look "caught":\n  ${red.join('\n  ')}\nNothing was mutated. Fix them first (or pass --no-baseline).`);
    if (templateReady) { await clonePos(); run(['docker', 'compose', 'start', 'api', 'counter', 'admin']); }
    process.exit(2);
  }
}
const results = [];
for (const m of todo) {
  original = readFileSync(m.file, 'utf8');
  current = m.file;
  // Patterns are matched against LF text, so a multi-line `from` works whether the file is checked out with LF or CRLF.
  // `restore` writes the untouched original back, so line endings are never changed on disk after a run.
  const text = original.replace(/\r\n/g, '\n');
  const isRe = m.from instanceof RegExp;
  const count = isRe ? (text.match(new RegExp(m.from.source, 'g'))?.length ?? 0) : text.split(m.from).length - 1;
  if (count === 0 || (count > 1 && !m.all)) { results.push([m.id, 'INVALID', `pattern found ${count}x`]); console.log(results.at(-1).join(' | ')); continue; }
  if (checkOnly) { results.push([m.id, 'caught', 'pattern ok (--check)']); continue; }
  try {
    writeFileSync(m.file, isRe ? text.replace(m.from, m.to) : m.all ? text.split(m.from).join(m.to) : text.replace(m.from, () => m.to));
    const tUp = Date.now();
    if (!m.tests.noDb) {
      let err = null;
      if (fast(m)) err = await resetDb(m);
      else {
        const up = freshStart();
        if (up.status !== 0) err = `${up.stderr}\n${up.stdout}`;
        else { templateLost = true; if (templateReady) run(['docker', 'compose', 'stop', 'api', 'counter', 'admin']); }
      }
      if (err !== null) {
        // The mutant most likely does not build or load; the full output is kept so the cause can be read.
        const log = `.validation/broken-${m.id}.log`;
        writeFileSync(log, err);
        results.push([m.id, 'BROKEN', `fresh start failed under the mutation; see ${log}`]); console.log(results.at(-1).join(' | ')); continue;
      }
    }
    const upS = secs(tUp), tTest = Date.now();
    const t = testRun(m.tests);
    const out = `${t.stdout}\n${t.stderr}`;
    const failed = [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map((x) => x[1]);
    const fail = Number(/^# fail (\d+)/m.exec(out)?.[1] ?? NaN);
    const timing = ` [up ${upS}s, test ${secs(tTest)}s]`;
    if (Number.isNaN(fail)) results.push([m.id, 'BROKEN', 'tests did not report' + timing]);
    else if (fail > 0) results.push([m.id, 'caught', (failed[0] ?? '(failure)') + timing]);
    else results.push([m.id, 'SURVIVED', 'all tests passed with the guard removed' + timing]);
  } finally {
    restore();
  }
  console.log(results.at(-1).join(' | '));
}
// Leave the database matching the restored source.
// Not under --check: it ran nothing, and a rebuild here would wipe the database under any suite running beside it.
if (!checkOnly && templateReady && !templateLost) {
  await clonePos(); // the unmutated template, then the containers come back
  run(['docker', 'compose', 'start', 'api', 'counter', 'admin']);
} else if (!checkOnly && todo.some((m) => !m.tests.noDb)) freshStart();
console.log('\n' + results.map((r) => r.join(' | ')).join('\n'));
const bad = results.filter((r) => r[1] !== 'caught');
console.log(`\n${results.length - bad.length}/${results.length} caught`);
process.exit(bad.length ? 1 : 0);

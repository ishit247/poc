// Kitchen prep and line notes through push and ingest (phase 13 step 1, docs/kitchen-display-plan.md rules 1 to 6),
// against a real Postgres. The properties under test: prep never touches money; a line is fired once; two kitchens
// bumping one line both succeed and the first wins; the kitchen's word is recorded on a removed line, a void order and a
// paid one; the sale_line prep columns are the fold of the ledger, whatever order the events came in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldOrder, OrderEvent, sinceFired, type OrderEnvelope } from '@pos/shared';
import { hostFor } from './hosts.js';
import { buildApp } from '../src/app.js';
import { pool, withTenant } from '../src/db.js';

const A = '00000000-0000-4000-8000-00000000000a';
test.after(() => pool.end());

type App = ReturnType<typeof buildApp>;
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
interface Env { eventId: string; seq: number; createdAt: string; payload: any }
interface Res { eventId: string; status: string; reason?: string }
const statuses = (r: Res[]) => r.map((x) => (x.reason ? `${x.status}:${x.reason}` : x.status));
const DATE = '2026-06-11'; // a day no other suite closes

let clock = Date.now() - 3_600_000;
const tick = () => new Date((clock += 1000)).toISOString();
const ids = (n: number) => Array.from({ length: n }, () => crypto.randomUUID());

class Tab {
  seq = 0;
  receipt = 0;
  constructor(readonly app: App, readonly cred: string, readonly deviceId: string, readonly outletId: string,
              readonly cashierId: string, readonly waiterId: string, readonly managerId: string, readonly teaId: string) {}

  static async enrol(app: App, email = 'a1@example.test', outletName = 'School 1 Canteen'): Promise<Tab> {
    const mgr = (await app.inject({ method: 'POST', url: '/login', headers: { host: hostFor(A) }, payload: { email, password: 'dev-password-123' } })).json().token as string;
    const o = await withTenant(A, async (c) =>
      (await c.query(`SELECT o.id, (SELECT id FROM counter WHERE outlet_id = o.id AND code = 'C1') AS counter_id FROM outlet o WHERE o.name = $1`, [outletName])).rows[0]);
    const code = (await app.inject({ method: 'POST', url: '/enrolment-codes', headers: bearer(mgr), payload: { outletId: o.id, counterId: o.counter_id } })).json().code;
    const cred = (await app.inject({ method: 'POST', url: '/enrol', payload: { code } })).json().credential as string;
    const id = (sql: string, args: unknown[]) => withTenant(A, async (c) => (await c.query(sql, args)).rows[0].id as string);
    return new Tab(app, cred, cred.split('.')[1]!, o.id,
      await id('SELECT id FROM app_user WHERE name = $1', [`${outletName} cashier`]),
      await id('SELECT id FROM app_user WHERE name = $1', [`${outletName} waiter`]),
      await id('SELECT id FROM app_user WHERE name = $1', [`${outletName} manager`]),
      await id("SELECT id FROM item WHERE name = 'Tea'", []));
  }

  async newTable(): Promise<string> {
    return withTenant(A, async (c) => (await c.query(
      'INSERT INTO dining_table (tenant_id, outlet_id, code) VALUES ($1, $2, $3) RETURNING id', [A, this.outletId, `K${Math.random().toString(36).slice(2, 8)}`])).rows[0].id);
  }

  ev(payload: unknown): Env { return { eventId: crypto.randomUUID(), seq: ++this.seq, createdAt: new Date().toISOString(), payload }; }
  /** A copy of an event under a new event id and seq, as a tablet that re-queued it would send. */
  again(e: Env): Env { return this.ev(e.payload); }
  open(saleId: string, tableId: string) {
    return this.ev({ type: 'order.opened', schemaVersion: 2, saleId, tableId, createdBy: this.waiterId, businessDate: DATE, createdAtDevice: tick(), menuVersion: 1 });
  }
  add(saleId: string, lineId: string, qty: number, note?: string) {
    return this.ev({ type: 'order.line_added', schemaVersion: 3, saleId, lineId, itemId: this.teaId, name: 'Tea', unitPaise: 1000, gstRateBp: 500, qty,
      ...(note === undefined ? {} : { note }), by: this.waiterId, at: tick() });
  }
  change(saleId: string, lineId: string, qty: number) {
    return this.ev({ type: 'order.line_changed', schemaVersion: 3, saleId, lineId, qty, by: this.waiterId, at: tick() });
  }
  remove(saleId: string, lineId: string) {
    return this.ev({ type: 'order.line_removed', schemaVersion: 2, saleId, lineId, by: this.waiterId, at: tick() });
  }
  fire(saleId: string, round: number, lines: [string, number, string | null][], by = this.waiterId) {
    return this.ev({ type: 'order.fired', schemaVersion: 3, saleId, round, lines: lines.map(([lineId, qty, note]) => ({ lineId, qty, note })), by, at: tick() });
  }
  step(type: string, saleId: string, lineId: string, o: { by?: string; at?: string } = {}) {
    return this.ev({ type, schemaVersion: 3, saleId, lineId, by: o.by ?? this.managerId, at: o.at ?? tick() });
  }
  served(saleId: string, lineId: string) { return this.step('order.line_served', saleId, lineId, { by: this.waiterId }); }
  noted(saleId: string, lineId: string, note: string) {
    return this.ev({ type: 'order.line_noted', schemaVersion: 3, saleId, lineId, note, by: this.waiterId, at: tick() });
  }
  pay(saleId: string, lines: [string, number][], totalPaise: number) {
    const n = ++this.receipt;
    return this.ev({ type: 'payment.taken', schemaVersion: 2, saleId, businessDate: DATE, receiptNo: `C1-${DATE.replaceAll('-', '')}-${n}`, receiptSeq: n,
      payments: [{ method: 'cash', amountPaise: totalPaise, tenderedPaise: totalPaise, changePaise: 0, upiRef: null }],
      lines: lines.map(([lineId, qty]) => ({ lineId, qty })), totalPaise });
  }
  voided(saleId: string) {
    return this.ev({ type: 'order.voided', schemaVersion: 3, saleId, voidedBy: this.cashierId, reason: 'guest left', at: tick() });
  }

  async push(events: Env[]): Promise<Res[]> {
    const r = await this.app.inject({ method: 'POST', url: '/sync/push', headers: { authorization: `Device ${this.cred}` }, payload: { events } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().results;
  }
}

/** A line's rows across the visit: [sale status, note, fired round, started?, ready?, served?]. */
async function rows(rootId: string, lineId: string) {
  return withTenant(A, async (c) => (await c.query(
    `SELECT s.status, l.note, l.fired_round AS round, l.started_at IS NOT NULL AS started, l.ready_at IS NOT NULL AS ready, l.served_at IS NOT NULL AS served
       FROM sale_line l JOIN sale s ON s.id = l.sale_id WHERE s.order_root_id = $1 AND l.line_id = $2 ORDER BY s.received_at`, [rootId, lineId])).rows);
}
async function money(id: string) {
  return withTenant(A, async (c) => (await c.query('SELECT status, total_paise::int AS total, flags FROM sale WHERE id = $1', [id])).rows[0]);
}
/** The fold of what the ledger holds for a visit: what any tablet pulling it would compute. */
async function ledgerFold(rootId: string) {
  const r = await withTenant(A, async (c) => (await c.query(
    `SELECT device_id, seq::int AS seq, payload FROM sync_event WHERE entity_id IN (SELECT id FROM sale WHERE order_root_id = $1) AND outcome = 'applied'
        AND type NOT IN ('payment.taken', 'order.voided')`, [rootId])).rows);
  return foldOrder(rootId, r.map((x): OrderEnvelope => ({ deviceId: x.device_id, seq: x.seq, payload: { ...OrderEvent.parse(x.payload), saleId: rootId } })));
}

test('kitchen: a noted line is fired, started, readied and served; the columns follow and the money does not move', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1] = ids(2);
  assert.deepEqual(statuses(await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 2, 'No onion')])), ['applied', 'applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'open', note: 'No onion', round: null, started: false, ready: false, served: false }], 'the add writes the note');
  const before = await money(s!);
  const r = await t.push([t.fire(s!, 1, [[l1!, 2, 'No onion']]), t.step('kitchen.line_started', s!, l1!), t.step('kitchen.line_ready', s!, l1!), t.served(s!, l1!)]);
  assert.deepEqual(statuses(r), Array(4).fill('applied'));
  assert.deepEqual(await rows(s!, l1!), [{ status: 'open', note: 'No onion', round: 1, started: true, ready: true, served: true }]);
  assert.deepEqual(await money(s!), before, 'prep changes no money and no flags');
  const fire = await withTenant(A, async (c) => (await c.query('SELECT round, fired_by, device_id FROM order_fire WHERE sale_id = $1', [s])).rows);
  assert.deepEqual(fire, [{ round: 1, fired_by: t.waiterId, device_id: t.deviceId }]);
});

test('kitchen: a retried event is a duplicate; a re-queued copy of a fire is a duplicate; a second fire of a line is refused', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.add(s!, l2!, 1)]);
  const f = t.fire(s!, 1, [[l1!, 1, null]]);
  assert.deepEqual(statuses(await t.push([f])), ['applied']);
  assert.deepEqual(statuses(await t.push([f])), ['duplicate'], 'the same event again (a lost response)');
  assert.deepEqual(statuses(await t.push([t.again(f)])), ['duplicate'], 'a re-queued copy');
  assert.deepEqual(statuses(await t.push([t.fire(s!, 2, [[l2!, 1, null], [l1!, 1, null]])])), ['rejected:already_fired']);
  assert.deepEqual(statuses(await t.push([t.fire(s!, 2, [[l2!, 1, null]])])), ['applied']);
  const fires = await withTenant(A, async (c) => (await c.query('SELECT round FROM order_fire WHERE sale_id = $1 ORDER BY round', [s])).rows.map((x) => x.round));
  assert.deepEqual(fires, [1, 2]);
});

test('kitchen: reordered events wait for their line and land the same as in order (rule 3: they block nothing else)', async () => {
  const app = buildApp();
  const waiter = await Tab.enrol(app);
  const kitchen = await Tab.enrol(app);
  const [s, l1, s2, l9] = ids(4);
  const table = await waiter.newTable();
  const opened = waiter.open(s!, table), added = waiter.add(s!, l1!, 2, 'Less oil');
  const fired = waiter.fire(s!, 1, [[l1!, 2, 'Less oil']]);
  const ready = kitchen.step('kitchen.line_ready', s!, l1!);
  // The kitchen's bump reaches the server before the waiter's events; the same device's next event is not held up.
  const other = kitchen.step('kitchen.line_started', s2!, l9!);
  assert.deepEqual(statuses(await kitchen.push([ready, other])), ['deferred:sale_not_yet_received', 'deferred:sale_not_yet_received']);
  assert.deepEqual(statuses(await waiter.push([opened, fired])), ['applied', 'deferred:line_not_yet_received']);
  assert.deepEqual(statuses(await waiter.push([added, fired])), ['applied', 'applied']);
  assert.deepEqual(statuses(await kitchen.push([ready])), ['applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'open', note: 'Less oil', round: 1, started: false, ready: true, served: false }]);
  const f = await ledgerFold(s!);
  assert.equal(f.lines[0]!.prep.readyAt, ready.payload.at, 'the columns are the fold of the ledger');
});

test('kitchen rule 2: a bump after the order is void, or of a removed line, is recorded; sending, serving or noting a void order is refused', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.add(s!, l2!, 1), t.fire(s!, 1, [[l1!, 1, null], [l2!, 1, null]])]);
  assert.deepEqual(statuses(await t.push([t.remove(s!, l2!), t.step('kitchen.line_ready', s!, l2!)])), ['applied', 'applied']);
  assert.deepEqual(statuses(await t.push([t.voided(s!)])), ['applied']);
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_started', s!, l1!), t.step('kitchen.line_ready', s!, l1!)])), ['applied', 'applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'void', note: null, round: 1, started: true, ready: true, served: false }]);
  assert.deepEqual(await rows(s!, l2!), [{ status: 'void', note: null, round: 1, started: false, ready: true, served: false }]);
  assert.deepEqual(statuses(await t.push([t.served(s!, l1!), t.noted(s!, l1!, 'x'), t.fire(s!, 2, [[l1!, 1, null]])])),
    ['rejected:sale_void', 'rejected:sale_void', 'rejected:sale_void']);
  assert.equal((await money(s!)).status, 'void');
});

test('kitchen rule 4: two kitchen tablets bump the same line; the first wins, the second is a duplicate', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k1 = await Tab.enrol(app);
  const k2 = await Tab.enrol(app);
  const [s, l1] = ids(2);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.fire(s!, 1, [[l1!, 1, null]])]);
  const first = k1.step('kitchen.line_ready', s!, l1!);
  assert.deepEqual(statuses(await k1.push([first])), ['applied']);
  assert.deepEqual(statuses(await k2.push([k2.step('kitchen.line_ready', s!, l1!)])), ['duplicate']);
  assert.equal((await ledgerFold(s!)).lines[0]!.prep.readyAt, first.payload.at);
  const at = await withTenant(A, async (c) => (await c.query('SELECT ready_at FROM sale_line WHERE line_id = $1', [l1])).rows[0].ready_at as Date);
  assert.equal(at.toISOString(), first.payload.at);
});

test('kitchen rule 6: a note changed after the fire is applied and shows as changed; the noted line never merged into another', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1, 'No onion'), t.add(s!, l2!, 1), t.fire(s!, 1, [[l1!, 1, 'No onion'], [l2!, 1, null]])]);
  assert.deepEqual(statuses(await t.push([t.noted(s!, l1!, 'No onion, extra spicy'), t.noted(s!, l2!, '')])), ['applied', 'duplicate']);
  assert.deepEqual((await rows(s!, l1!)).map((r) => [r.note, r.round]), [['No onion, extra spicy', 1]]);
  const f = await ledgerFold(s!);
  assert.deepEqual(f.lines.map((l) => sinceFired(l)?.noteChanged), [true, false]);
  assert.equal(f.lines.length, 2, 'the noted and the unnoted Tea are two lines');
  assert.deepEqual(statuses(await t.push([t.noted(s!, l1!, '')])), ['applied']);
  assert.deepEqual((await rows(s!, l1!)).map((r) => r.note), [null], 'an empty note clears');
});

test('kitchen rule 5: a paid line is still cooked; its prep moves, its money does not; a late line on the split keeps its note', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1, 'No sugar'), t.fire(s!, 1, [[l1!, 1, 'No sugar']])]);
  const total = (await money(s!)).total;
  // Another tablet adds a noted line the payment did not see: it goes to a split, note included.
  assert.deepEqual(statuses(await t.push([t.add(s!, l2!, 1, 'Hot'), t.pay(s!, [[l1!, 1]], total)])), ['applied', 'applied']);
  const paid = await money(s!);
  assert.equal(paid.status, 'paid');
  assert.deepEqual((await rows(s!, l2!)).map((r) => [r.status, r.note]), [['open', 'Hot']], 'the split row carries the note');
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_ready', s!, l1!), t.served(s!, l1!), t.noted(s!, l1!, 'No sugar, hot')])), ['applied', 'applied', 'applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'paid', note: 'No sugar, hot', round: 1, started: false, ready: true, served: true }]);
  assert.deepEqual(await money(s!), paid, 'the paid sale\'s money and flags are as they were');
});

test('kitchen: who may bump, what may be bumped, and the two-minute recall', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.add(s!, l2!, 1), t.fire(s!, 1, [[l1!, 1, null]])]);
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_ready', s!, l1!, { by: t.waiterId }), t.step('kitchen.line_ready', s!, l1!, { by: t.cashierId })])),
    ['rejected:not_kitchen', 'rejected:not_kitchen'], 'a waiter or cashier does not bump');
  assert.deepEqual(statuses(await t.push([t.fire(s!, 2, [[l2!, 1, null]], t.managerId)])), ['rejected:unknown_user'], 'nobody signs a manager in on a till');
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_ready', s!, l2!)])), ['rejected:not_fired']);
  const readyAt = tick();
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_ready', s!, l1!, { at: readyAt })])), ['applied']);
  const late = new Date(Date.parse(readyAt) + 121_000).toISOString();
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_recalled', s!, l1!, { at: late })])), ['rejected:recall_too_late']);
  const inTime = new Date(Date.parse(readyAt) + 60_000).toISOString();
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_recalled', s!, l1!, { at: inTime })])), ['applied']);
  assert.deepEqual((await rows(s!, l1!)).map((r) => r.ready), [false]);
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_recalled', s!, l1!, { at: inTime })])), ['duplicate'], 'a recall of a line not ready');
  const far = await Tab.enrol(app, 'a2@example.test', 'School 2 Canteen');
  assert.deepEqual(statuses(await far.push([far.step('kitchen.line_ready', s!, l1!, { by: far.managerId })])), ['rejected:wrong_outlet']);
});

test('kitchen: a bump stamps the visit, so other tablets pull it', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1] = ids(2);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.fire(s!, 1, [[l1!, 1, null]])]);
  const version = () => withTenant(A, async (c) => Number((await c.query('SELECT version FROM order_visit WHERE root_id = $1', [s])).rows[0].version));
  const v0 = await version();
  await t.push([t.step('kitchen.line_ready', s!, l1!)]);
  assert.ok((await version()) > v0);
});

test('N-1: order events of v2 and v3 fold as one order; a kitchen event in v2 is refused as an unsupported version', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1] = ids(2);
  const opened = t.open(s!, await t.newTable());
  const v2add = t.ev({ type: 'order.line_added', schemaVersion: 2, saleId: s, lineId: l1, itemId: t.teaId, name: 'Tea', unitPaise: 1000, gstRateBp: 500, qty: 1, by: t.waiterId, at: tick() });
  assert.deepEqual(statuses(await t.push([opened, v2add, t.change(s!, l1!, 2)])), ['applied', 'applied', 'applied']);
  const v2fire = { ...t.fire(s!, 1, [[l1!, 2, null]]) };
  v2fire.payload = { ...v2fire.payload, schemaVersion: 2 };
  assert.deepEqual(statuses(await t.push([v2fire])), ['rejected:unsupported_schema_version']);
  const v2noted = t.ev({ type: 'order.line_added', schemaVersion: 2, saleId: s, lineId: crypto.randomUUID(), itemId: t.teaId, name: 'Tea', unitPaise: 1000, gstRateBp: 500, qty: 1, note: 'x', by: t.waiterId, at: tick() });
  assert.deepEqual(statuses(await t.push([v2noted])), ['rejected:invalid_payload'], 'a v2 add cannot carry a note');
});

test('a visit with a voided split folds and pulls without choking on order.voided (it is not an order event of the fold)', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const [s, l1, l2, l3] = ids(4);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1)]);
  const total = (await money(s!)).total;
  await t.push([t.add(s!, l2!, 1), t.pay(s!, [[l1!, 1]], total)]);
  const split = await withTenant(A, async (c) => (await c.query(`SELECT id FROM sale WHERE order_root_id = $1 AND status = 'open'`, [s])).rows[0].id as string);
  assert.deepEqual(statuses(await t.push([t.voided(split)])), ['applied']);
  assert.deepEqual(statuses(await t.push([t.noted(s!, l2!, 'x'), t.fire(s!, 1, [[l2!, 1, null]])])), ['rejected:sale_void', 'rejected:sale_void'],
    'a line whose only row is on a voided split');
  // Before phase 13 the fold selected `type LIKE 'order.%'`, took order.voided in, and the next event of the visit failed to parse.
  assert.deepEqual(statuses(await t.push([t.add(s!, l3!, 1)])), ['applied']);
  const r = await app.inject({ method: 'GET', url: '/sync/orders?cursor=0', headers: { authorization: `Device ${t.cred}` } });
  assert.equal(r.statusCode, 200, r.body);
  const visit = r.json().visits.find((v: { rootId: string }) => v.rootId === s);
  assert.ok(visit?.open, 'the visit has an open sale again');
  assert.ok(visit.open.events.every((e: { payload: { type: string } }) => e.payload.type !== 'order.voided'));
});

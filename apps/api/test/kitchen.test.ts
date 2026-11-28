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
              readonly cashierId: string, readonly waiterId: string, readonly kitchenId: string, readonly managerId: string, readonly teaId: string) {}

  /** A tablet enrolled to counter `counter`: C1 is a till, K1 the outlet's kitchen counter (seed-test.ts). */
  static async enrol(app: App, counter: 'C1' | 'K1' = 'C1', email = 'a1@example.test', outletName = 'School 1 Canteen'): Promise<Tab> {
    const mgr = (await app.inject({ method: 'POST', url: '/login', headers: { host: hostFor(A) }, payload: { email, password: 'dev-password-123' } })).json().token as string;
    const o = await withTenant(A, async (c) =>
      (await c.query(`SELECT o.id, (SELECT id FROM counter WHERE outlet_id = o.id AND code = $2) AS counter_id FROM outlet o WHERE o.name = $1`, [outletName, counter])).rows[0]);
    const code = (await app.inject({ method: 'POST', url: '/enrolment-codes', headers: bearer(mgr), payload: { outletId: o.id, counterId: o.counter_id } })).json().code;
    const cred = (await app.inject({ method: 'POST', url: '/enrol', payload: { code } })).json().credential as string;
    const id = (sql: string, args: unknown[]) => withTenant(A, async (c) => (await c.query(sql, args)).rows[0].id as string);
    const user = (role: string) => id('SELECT id FROM app_user WHERE name = $1', [`${outletName} ${role}`]);
    return new Tab(app, cred, cred.split('.')[1]!, o.id, await user('cashier'), await user('waiter'), await user('kitchen'), await user('manager'),
      await id("SELECT id FROM item WHERE name = 'Tea'", []));
  }
  static kitchen(app: App): Promise<Tab> { return Tab.enrol(app, 'K1'); }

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
    return this.ev({ type, schemaVersion: 3, saleId, lineId, by: o.by ?? this.kitchenId, at: o.at ?? tick() });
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
  const k = await Tab.kitchen(app);
  const [s, l1] = ids(2);
  assert.deepEqual(statuses(await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 2, 'No onion')])), ['applied', 'applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'open', note: 'No onion', round: null, started: false, ready: false, served: false }], 'the add writes the note');
  const before = await money(s!);
  assert.deepEqual(statuses(await t.push([t.fire(s!, 1, [[l1!, 2, 'No onion']])])), ['applied']);
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_started', s!, l1!), k.step('kitchen.line_ready', s!, l1!)])), ['applied', 'applied']);
  assert.deepEqual(statuses(await t.push([t.served(s!, l1!)])), ['applied']);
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
  const kitchen = await Tab.kitchen(app);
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
  const k = await Tab.kitchen(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.add(s!, l2!, 1), t.fire(s!, 1, [[l1!, 1, null], [l2!, 1, null]])]);
  assert.deepEqual(statuses(await t.push([t.remove(s!, l2!)])), ['applied']);
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', s!, l2!)])), ['applied']);
  assert.deepEqual(statuses(await t.push([t.voided(s!)])), ['applied']);
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_started', s!, l1!), k.step('kitchen.line_ready', s!, l1!)])), ['applied', 'applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'void', note: null, round: 1, started: true, ready: true, served: false }]);
  assert.deepEqual(await rows(s!, l2!), [{ status: 'void', note: null, round: 1, started: false, ready: true, served: false }]);
  assert.deepEqual(statuses(await t.push([t.served(s!, l1!), t.noted(s!, l1!, 'x'), t.fire(s!, 2, [[l1!, 1, null]])])),
    ['rejected:sale_void', 'rejected:sale_void', 'rejected:sale_void']);
  assert.equal((await money(s!)).status, 'void');
});

test('kitchen rule 4: two kitchen tablets bump the same line; the first wins, the second is a duplicate', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k1 = await Tab.kitchen(app);
  const k2 = await Tab.kitchen(app);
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
  const k = await Tab.kitchen(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1, 'No sugar'), t.fire(s!, 1, [[l1!, 1, 'No sugar']])]);
  const total = (await money(s!)).total;
  // Another tablet adds a noted line the payment did not see: it goes to a split, note included.
  assert.deepEqual(statuses(await t.push([t.add(s!, l2!, 1, 'Hot'), t.pay(s!, [[l1!, 1]], total)])), ['applied', 'applied']);
  const paid = await money(s!);
  assert.equal(paid.status, 'paid');
  assert.deepEqual((await rows(s!, l2!)).map((r) => [r.status, r.note]), [['open', 'Hot']], 'the split row carries the note');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', s!, l1!)])), ['applied']);
  assert.deepEqual(statuses(await t.push([t.served(s!, l1!), t.noted(s!, l1!, 'No sugar, hot')])), ['applied', 'applied']);
  assert.deepEqual(await rows(s!, l1!), [{ status: 'paid', note: 'No sugar, hot', round: 1, started: false, ready: true, served: true }]);
  assert.deepEqual(await money(s!), paid, 'the paid sale\'s money and flags are as they were');
});

test('kitchen: who may bump, what may be bumped, and the two-minute recall', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.add(s!, l2!, 1), t.fire(s!, 1, [[l1!, 1, null]])]);
  assert.deepEqual(statuses(await t.push([t.step('kitchen.line_ready', s!, l1!), t.step('kitchen.line_ready', s!, l1!, { by: t.cashierId })])),
    ['rejected:wrong_device_kind', 'rejected:wrong_device_kind'], 'a till does not bump, whoever it names');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', s!, l1!, { by: t.waiterId }), k.step('kitchen.line_ready', s!, l1!, { by: t.managerId })])),
    ['rejected:not_kitchen', 'rejected:not_kitchen'], 'a kitchen tablet naming a waiter or a manager (neither signs in there)');
  assert.deepEqual(statuses(await t.push([t.fire(s!, 2, [[l2!, 1, null]], t.managerId)])), ['rejected:unknown_user'], 'nobody signs a manager in on a till');
  assert.deepEqual(statuses(await t.push([t.fire(s!, 2, [[l2!, 1, null]], t.kitchenId)])), ['rejected:unknown_user'], 'nor the kitchen');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', s!, l2!)])), ['rejected:not_fired']);
  const readyAt = tick();
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', s!, l1!, { at: readyAt })])), ['applied']);
  const late = new Date(Date.parse(readyAt) + 121_000).toISOString();
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_recalled', s!, l1!, { at: late })])), ['rejected:recall_too_late']);
  const inTime = new Date(Date.parse(readyAt) + 60_000).toISOString();
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_recalled', s!, l1!, { at: inTime })])), ['applied']);
  assert.deepEqual((await rows(s!, l1!)).map((r) => r.ready), [false]);
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_recalled', s!, l1!, { at: inTime })])), ['duplicate'], 'a recall of a line not ready');
  const far = await Tab.enrol(app, 'K1', 'a2@example.test', 'School 2 Canteen');
  assert.deepEqual(statuses(await far.push([far.step('kitchen.line_ready', s!, l1!)])), ['rejected:wrong_outlet']);
});

test('kitchen step 2: a kitchen tablet cannot sell, take payment, open a shift, fire, serve or note', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  const [s, l1, whole, shift] = ids(4);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.fire(s!, 1, [[l1!, 1, null]])]);
  const total = (await money(s!)).total;
  const sale = k.ev({ type: 'sale.created', schemaVersion: 1, saleId: whole, channel: 'counter', createdBy: k.cashierId, businessDate: DATE,
    createdAtDevice: tick(), menuVersion: 1, lines: [{ itemId: k.teaId, name: 'Tea', unitPaise: 1000, gstRateBp: 500, qty: 1, netPaise: 1000, taxPaise: 50 }],
    subtotalPaise: 1000, taxPaise: 50, roundOffPaise: 0, totalPaise: 1050 });
  const opened = k.ev({ type: 'shift.opened', schemaVersion: 1, shiftId: shift, userId: k.cashierId, openingCashPaise: 0, at: tick() });
  const r = await k.push([sale, opened, k.open(crypto.randomUUID(), await t.newTable()), k.add(s!, crypto.randomUUID(), 1), k.fire(s!, 2, [[l1!, 1, null]]),
    k.served(s!, l1!), k.noted(s!, l1!, 'x'), k.pay(s!, [[l1!, 1]], total)]);
  assert.deepEqual(statuses(r), Array(8).fill('rejected:wrong_device_kind'));
  const made = await withTenant(A, async (c) => (await c.query(
    `SELECT (SELECT count(*)::int FROM sale WHERE id = $1) AS sales, (SELECT count(*)::int FROM shift WHERE id = $2) AS shifts`, [whole, shift])).rows[0]);
  assert.deepEqual(made, { sales: 0, shifts: 0 });
  assert.equal((await money(s!)).status, 'open', 'the order was not paid from the kitchen');
});

test('kitchen step 2: PIN sign-in and the staff pull follow the tablet kind; the manager creates kitchen staff and counters', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  // The seed's PIN for every staff member (seed-test.ts DEV_PIN), so a 401 below is the kind rule, not a wrong PIN.
  const signIn = (tab: Tab, userId: string) => app.inject({ method: 'POST', url: '/device/pin-signin', headers: { authorization: `Device ${tab.cred}` }, payload: { userId, pin: '482913' } });
  assert.equal((await signIn(t, t.cashierId)).statusCode, 200, 'control: the cashier signs in on the till');
  assert.equal((await signIn(t, t.kitchenId)).statusCode, 401, 'the kitchen does not sign in on a till');
  assert.equal((await signIn(k, k.kitchenId)).statusCode, 401, 'a kitchen tablet hands out no server session');
  assert.equal((await signIn(k, k.cashierId)).statusCode, 401, 'nor signs a cashier in');
  const staff = async (tab: Tab) => {
    const r = await app.inject({ method: 'GET', url: '/sync/pull?cursor=0', headers: { authorization: `Device ${tab.cred}` } });
    // Live rows only: a tombstone (a user another suite deactivated) carries no role.
    return new Set((r.json().changes as { type: string; deleted: boolean; data: { role?: string } }[])
      .filter((x) => x.type === 'user' && !x.deleted).map((x) => x.data.role));
  };
  assert.deepEqual(await staff(t), new Set(['cashier', 'waiter']));
  assert.deepEqual(await staff(k), new Set(['kitchen']));
  const who = (await app.inject({ method: 'GET', url: '/device/whoami', headers: { authorization: `Device ${k.cred}` } })).json();
  assert.equal(who.counterKind, 'kitchen');

  const mgr = (await app.inject({ method: 'POST', url: '/login', headers: { host: hostFor(A) }, payload: { email: 'a1@example.test', password: 'dev-password-123' } })).json().token as string;
  const cook = await app.inject({ method: 'POST', url: '/users', headers: bearer(mgr), payload: { name: `Cook ${crypto.randomUUID().slice(0, 6)}`, role: 'kitchen', pin: '735196', outletIds: [k.outletId] } });
  assert.equal(cook.statusCode, 201, cook.body);
  assert.equal(cook.json().role, 'kitchen');
  const code = `KX${crypto.randomUUID().slice(0, 6)}`;
  const counter = await app.inject({ method: 'POST', url: `/outlets/${k.outletId}/counters`, headers: bearer(mgr), payload: { code, kind: 'kitchen' } });
  assert.equal(counter.statusCode, 201, counter.body);
  assert.equal(counter.json().kind, 'kitchen');
  assert.equal((await app.inject({ method: 'PATCH', url: `/counters/${counter.json().id}`, headers: bearer(mgr), payload: { code, kind: 'till' } })).statusCode, 400,
    'a rename cannot change the kind');
});

test('kitchen step 4: a till learns its outlet has a kitchen from the outlet row, and of a new kitchen counter on its next pull', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const pull = async (cursor: number) => (await app.inject({ method: 'GET', url: `/sync/pull?cursor=${cursor}`, headers: { authorization: `Device ${t.cred}` } })).json() as
    { cursor: number; changes: { type: string; data: { hasKitchen?: boolean } }[] };
  let page = await pull(0);
  const outlet = page.changes.filter((x) => x.type === 'outlet');
  assert.deepEqual(outlet.map((x) => x.data.hasKitchen), [true], 'the seed gives the outlet a kitchen counter, K1');
  while (page.changes.length) page = await pull(page.cursor);
  const mgr = (await app.inject({ method: 'POST', url: '/login', headers: { host: hostFor(A) }, payload: { email: 'a1@example.test', password: 'dev-password-123' } })).json().token as string;
  const made = await app.inject({ method: 'POST', url: `/outlets/${t.outletId}/counters`, headers: bearer(mgr), payload: { code: `KY${crypto.randomUUID().slice(0, 6)}`, kind: 'kitchen' } });
  assert.equal(made.statusCode, 201, made.body);
  const after = await pull(page.cursor);
  assert.deepEqual(after.changes.filter((x) => x.type === 'outlet').map((x) => x.data.hasKitchen), [true], 'creating a kitchen counter restamps the outlet');
});

test('kitchen step 2: the kitchen pull holds a visit while a fired line is not ready, paid or not, and drops it after the bump', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  const pull = async (tab: Tab, cursor = 0, fresh = false) => {
    const r = await app.inject({ method: 'GET', url: `/sync/orders?cursor=${cursor}${fresh ? '&fresh=1' : ''}`, headers: { authorization: `Device ${tab.cred}` } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { cursor: number; hasMore: boolean; visits: { rootId: string; events?: { payload: { type: string } }[] | null; voided?: { lineId: string; qty: number }[] | null; open?: unknown }[] };
  };
  /** Every page from `cursor` on, as a tablet would read them: the latest word on each visit. */
  const pullAll = async (tab: Tab, fresh = false, cursor = 0) => {
    const seen = new Map<string, Awaited<ReturnType<typeof pull>>['visits'][number]>();
    for (let more = true; more;) {
      const page = await pull(tab, cursor, fresh);
      for (const x of page.visits) seen.set(x.rootId, x);
      ({ cursor, hasMore: more } = page);
    }
    return { cursor, visits: [...seen.values()] };
  };
  const visit = async (rootId: string) => (await pullAll(k)).visits.find((v) => v.rootId === rootId);
  const [s, l1, l2] = ids(3);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.add(s!, l2!, 1)]);
  assert.equal((await visit(s!))?.events, null, 'nothing fired: not on the board');
  assert.ok(!(await pullAll(k, true)).visits.some((v) => v.rootId === s), 'and a fresh kitchen pass skips it');
  await t.push([t.fire(s!, 1, [[l1!, 1, null]])]);
  const on = await visit(s!);
  assert.ok(on?.events?.some((e) => e.payload.type === 'order.fired'), 'fired: on the board with its events');
  assert.ok(!('open' in on!) && !('sales' in on!), 'the kitchen gets events only');
  assert.ok((await pullAll(k, true)).visits.some((v) => v.rootId === s));
  // Rule 5: paid in full, the visit closes, and the fired line is still cooked.
  const total = (await money(s!)).total;
  assert.deepEqual(statuses(await t.push([t.pay(s!, [[l1!, 1], [l2!, 1]], total)])), ['applied']);
  assert.equal((await pullAll(t)).visits.find((v) => v.rootId === s)?.open, null, 'the till drops the paid visit');
  assert.ok((await visit(s!))?.events?.length, 'the kitchen keeps it');
  const before = (await pullAll(k)).cursor;
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', s!, l1!)])), ['applied']);
  const after = (await pullAll(k, false, before)).visits.filter((x) => x.rootId === s);
  assert.deepEqual(after.map((x) => x.events), [null], 'the bump sends the visit once more, as off the board');
  // Rule 1: a fired line voided with its order stays on the board until the kitchen bumps it.
  const [v, lv] = ids(2);
  await t.push([t.open(v!, await t.newTable()), t.add(v!, lv!, 1), t.fire(v!, 1, [[lv!, 1, null]]), t.voided(v!)]);
  const voidedOn = await visit(v!);
  assert.ok(voidedOn?.events?.some((e) => e.payload.type === 'order.fired'), 'void after the fire: still on the board');
  assert.deepEqual(voidedOn?.voided, [{ lineId: lv, qty: 1 }], 'with the voided quantity, so the board shows it cancelled');
  assert.deepEqual(on?.voided, [], 'nothing voided on the first visit');
  await k.push([k.step('kitchen.line_ready', v!, lv!)]);
  assert.equal((await visit(v!))?.events, null);
  // Scope: a kitchen tablet of another outlet never sees this outlet's visits.
  const [u, lu] = ids(2);
  await t.push([t.open(u!, await t.newTable()), t.add(u!, lu!, 1), t.fire(u!, 1, [[lu!, 1, null]])]);
  assert.ok((await visit(u!))?.events, 'on this outlet\'s board');
  const far = await Tab.enrol(app, 'K1', 'a2@example.test', 'School 2 Canteen');
  assert.ok(!(await pullAll(far)).visits.some((x) => x.rootId === u), 'not on another outlet\'s');
});

test('kitchen: a bump stamps the visit, so other tablets pull it', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  const [s, l1] = ids(2);
  await t.push([t.open(s!, await t.newTable()), t.add(s!, l1!, 1), t.fire(s!, 1, [[l1!, 1, null]])]);
  const version = () => withTenant(A, async (c) => Number((await c.query('SELECT version FROM order_visit WHERE root_id = $1', [s])).rows[0].version));
  const v0 = await version();
  await k.push([k.step('kitchen.line_ready', s!, l1!)]);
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

// --- Step 6: online (Zomato / Swiggy) orders on the board. Accepting fires them; the kitchen's first start and last ready
// drive the existing lifecycle (routes/online.ts moveOrder), and the guard trigger stays the floor under it.

/** A cashier's session on till `t`, for the online-order routes. */
async function cashierToken(t: Tab): Promise<string> {
  const r = await t.app.inject({ method: 'POST', url: '/device/pin-signin', headers: { authorization: `Device ${t.cred}` }, payload: { userId: t.cashierId, pin: '482913' } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().token as string;
}
/** A Zomato order of two lines (2 + 1) of the fixture's one Zomato-priced item, keyed at till `t`; its lines in the board's order. */
async function onlineOrder(t: Tab, token: string) {
  const item = await withTenant(A, async (c) => (await c.query(
    `SELECT i.id FROM item i JOIN item_price ip ON ip.item_id = i.id AND ip.channel = 'zomato' AND ip.deleted_at IS NULL
      WHERE i.deleted_at IS NULL ORDER BY i.name LIMIT 1`)).rows[0].id as string);
  const r = await t.app.inject({ method: 'POST', url: '/online-orders', headers: bearer(token),
    payload: { channel: 'zomato', externalOrderId: `K-${crypto.randomUUID().slice(0, 8)}`, lines: [{ itemId: item, qty: 2 }, { itemId: item, qty: 1 }] } });
  assert.equal(r.statusCode, 201, r.body);
  const o = r.json();
  const rows = await withTenant(A, async (c) => (await c.query(
    'SELECT line_id, qty FROM sale_line WHERE sale_id = $1 ORDER BY name_snapshot, line_id', [o.saleId])).rows as { line_id: string; qty: number }[]);
  return { id: o.id as string, saleId: o.saleId as string, total: Number(o.totalPaise), lines: rows.map((x) => x.line_id), qtys: rows.map((x) => x.qty) };
}
const transition = async (t: Tab, token: string, id: string, body: object) => {
  const r = await t.app.inject({ method: 'POST', url: `/online-orders/${id}/transition`, headers: bearer(token), payload: body });
  assert.equal(r.statusCode, 200, r.body);
};
/** The order's status, its moves with who made them, and the platform messages queued. */
async function onlineState(id: string) {
  return withTenant(A, async (c) => ({
    status: (await c.query('SELECT status FROM online_order WHERE id = $1', [id])).rows[0].status as string,
    moves: (await c.query('SELECT to_status, actor_id, device_id FROM online_order_event WHERE online_order_id = $1 ORDER BY at, id', [id])).rows,
    outbox: (await c.query('SELECT action FROM integration_outbox WHERE online_order_id = $1 ORDER BY created_at, action', [id])).rows.map((r) => r.action as string),
  }));
}
type OnlinePulled = { rootId: string; events: OrderEnvelope[]; voided: { lineId: string; qty: number }[]; online: { channel: string; status: string; readyBy: string | null } };
async function onlineBoard(k: Tab): Promise<OnlinePulled[]> {
  const r = await k.app.inject({ method: 'GET', url: '/sync/orders?cursor=0', headers: { authorization: `Device ${k.cred}` } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().online;
}
const foldOf = (x: OnlinePulled) => foldOrder(x.rootId, x.events.map((e) => ({ ...e, payload: OrderEvent.parse(e.payload) })));

test('kitchen step 6: an accepted online order is on the board; the first start moves it to preparing, the last ready to ready, and it leaves', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  const token = await cashierToken(t);
  const o = await onlineOrder(t, token);
  const [a, b] = o.lines;
  assert.ok(!(await onlineBoard(k)).some((x) => x.rootId === o.saleId), 'not accepted: not on the board');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_started', o.saleId, a!)])), ['rejected:not_fired'], 'and nothing of it can be cooked');
  const tillPull = await app.inject({ method: 'GET', url: '/sync/orders?cursor=0', headers: { authorization: `Device ${t.cred}` } });
  assert.ok(!('online' in tillPull.json()), 'a till gets no online list');

  await transition(t, token, o.id, { to: 'accepted', prepMinutes: 15 });
  const fire = await withTenant(A, async (c) => (await c.query('SELECT round, fired_by, device_id, fired_at FROM order_fire WHERE sale_id = $1', [o.saleId])).rows);
  assert.deepEqual(fire.map((f) => [f.round, f.fired_by, f.device_id]), [[1, t.cashierId, t.deviceId]], 'the accept is one send, by who accepted, from where');
  const on = (await onlineBoard(k)).find((x) => x.rootId === o.saleId)!;
  assert.ok(on, 'accepted: on the board');
  assert.deepEqual(on.events.map((e) => e.payload.type), ['order.line_added', 'order.line_added', 'order.fired']);
  assert.deepEqual([on.online.channel, on.online.status], ['zomato', 'accepted']);
  assert.equal(Date.parse(on.online.readyBy!), fire[0].fired_at.getTime() + 15 * 60_000, 'due 15 minutes after the accept');
  assert.deepEqual(on.voided, []);
  assert.deepEqual(foldOf(on).lines.map((l) => [l.lineId, l.qty, l.prep.fired?.round, l.prep.fired?.qty]), [[a, o.qtys[0], 1, o.qtys[0]], [b, o.qtys[1], 1, o.qtys[1]]],
    'the shared fold sees every line sent, at its quantity, as round 1');

  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_started', o.saleId, a!)])), ['applied']);
  let st = await onlineState(o.id);
  assert.equal(st.status, 'preparing', 'the first start');
  assert.deepEqual([st.moves.at(-1).actor_id, st.moves.at(-1).device_id], [k.kitchenId, k.deviceId], 'moved by the cook, from the kitchen tablet');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_started', o.saleId, b!)])), ['applied']);
  assert.equal((await onlineState(o.id)).moves.filter((m) => m.to_status === 'preparing').length, 1, 'a second start moves nothing');
  // A wrong bump of one line is taken back while the rest is cooking.
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', o.saleId, a!), k.step('kitchen.line_recalled', o.saleId, a!), k.step('kitchen.line_ready', o.saleId, a!)])),
    ['applied', 'applied', 'applied']);
  assert.equal((await onlineState(o.id)).status, 'preparing', 'one line ready is not the order ready');

  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', o.saleId, b!)])), ['applied']);
  st = await onlineState(o.id);
  assert.equal(st.status, 'ready', 'the last ready');
  assert.deepEqual(st.outbox, ['accept', 'ready'], 'the platform is told, once');
  assert.deepEqual(await withTenant(A, async (c) => (await c.query(
    'SELECT fired_round, started_at IS NOT NULL AS s, ready_at IS NOT NULL AS r FROM sale_line WHERE sale_id = $1 ORDER BY name_snapshot, line_id', [o.saleId])).rows),
    [{ fired_round: 1, s: true, r: true }, { fired_round: 1, s: true, r: true }], 'the columns follow the fold');
  assert.ok(!(await onlineBoard(k)).some((x) => x.rootId === o.saleId), 'ready: off the board');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_recalled', o.saleId, b!)])), ['rejected:online_moved_on'], 'the platform was told: no recall');

  // The guard trigger is still the floor: nothing goes back, whoever writes.
  await assert.rejects(withTenant(A, (c) => c.query(`UPDATE online_order SET status = 'preparing' WHERE id = $1`, [o.id])), /cannot go from ready to preparing/);
  await transition(t, token, o.id, { to: 'handed_over' });
  const m = await money(o.saleId);
  assert.deepEqual([m.status, m.total], ['paid', o.total], 'prep never moved the money');
});

test('kitchen step 6: a cancel after the accept stays CANCELLED until cleared; a counter ready takes it off; two kitchens; whose', async () => {
  const app = buildApp();
  const t = await Tab.enrol(app);
  const k = await Tab.kitchen(app);
  const token = await cashierToken(t);

  // Cancelled while cooking: the food exists, so the board shows it cancelled (rules 1 and 2) and the clearing moves nothing.
  const c1 = await onlineOrder(t, token);
  await transition(t, token, c1.id, { to: 'accepted', prepMinutes: 15 });
  await k.push([k.step('kitchen.line_started', c1.saleId, c1.lines[0]!)]);
  await transition(t, token, c1.id, { to: 'cancelled', reason: 'customer cancelled' });
  const shown = (await onlineBoard(k)).find((x) => x.rootId === c1.saleId)!;
  assert.ok(shown, 'cancelled after the accept: still on the board');
  assert.deepEqual(shown.voided, [{ lineId: c1.lines[0], qty: c1.qtys[0] }, { lineId: c1.lines[1], qty: c1.qtys[1] }]);
  assert.ok(foldOf(shown).lines.every((l) => sinceFired(l, shown.voided.find((v) => v.lineId === l.lineId)!.qty)!.cancelled), 'every line shows CANCELLED');
  assert.deepEqual(statuses(await k.push(c1.lines.map((l) => k.step('kitchen.line_ready', c1.saleId, l)))), ['applied', 'applied'], 'the clearing is recorded (waste)');
  const s1 = await onlineState(c1.id);
  assert.equal(s1.status, 'cancelled');
  assert.ok(!s1.outbox.includes('ready'), 'a cancelled order is never reported ready');
  assert.ok(!(await onlineBoard(k)).some((x) => x.rootId === c1.saleId), 'cleared: off the board');

  // The counter marks it ready first: off the board, and a late bump is recorded without moving it again.
  const c2 = await onlineOrder(t, token);
  await transition(t, token, c2.id, { to: 'accepted', prepMinutes: 15 });
  await transition(t, token, c2.id, { to: 'ready' });
  assert.ok(!(await onlineBoard(k)).some((x) => x.rootId === c2.saleId), 'the counter said ready: off the board');
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', c2.saleId, c2.lines[0]!)])), ['applied']);
  assert.equal((await onlineState(c2.id)).moves.filter((m) => m.to_status === 'ready').length, 1);

  // Two kitchen tablets bump the same lines: the first wins (rule 4), and the order moves once.
  const c3 = await onlineOrder(t, token);
  await transition(t, token, c3.id, { to: 'accepted', prepMinutes: 15 });
  const k2 = await Tab.kitchen(app);
  assert.deepEqual(statuses(await k.push(c3.lines.map((l) => k.step('kitchen.line_ready', c3.saleId, l)))), ['applied', 'applied']);
  assert.deepEqual(statuses(await k2.push(c3.lines.map((l) => k2.step('kitchen.line_ready', c3.saleId, l)))), ['duplicate', 'duplicate']);
  assert.equal((await onlineState(c3.id)).moves.filter((m) => m.to_status === 'ready').length, 1);

  // Whose: another outlet's kitchen neither sees nor bumps it; a till's serve or note on it is not an order event.
  const c4 = await onlineOrder(t, token);
  await transition(t, token, c4.id, { to: 'accepted', prepMinutes: 15 });
  const far = await Tab.enrol(app, 'K1', 'a2@example.test', 'School 2 Canteen');
  assert.ok(!(await onlineBoard(far)).some((x) => x.rootId === c4.saleId), "not on another outlet's board");
  assert.deepEqual(statuses(await far.push([far.step('kitchen.line_ready', c4.saleId, c4.lines[0]!)])), ['rejected:wrong_outlet']);
  assert.deepEqual(statuses(await t.push([t.served(c4.saleId, c4.lines[0]!), t.noted(c4.saleId, c4.lines[0]!, 'x')])), ['rejected:not_an_order', 'rejected:not_an_order']);
  assert.deepEqual(statuses(await k.push([k.step('kitchen.line_ready', c4.saleId, crypto.randomUUID())])), ['rejected:unknown_line']);
  assert.equal((await onlineState(c4.id)).status, 'accepted', 'none of that moved it');
});

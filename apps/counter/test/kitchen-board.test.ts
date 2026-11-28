// The kitchen board's store on a kitchen tablet (phase 13 step 5, docs/kitchen-display-plan.md), against IndexedDB
// semantics (fake-indexeddb). Visits arrive as `/sync/orders` sends them to a kitchen device; the server's rules for the
// same events are in apps/api/test/kitchen.test.ts.
import 'fake-indexeddb/auto';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { RECALL_WINDOW_MS } from '@pos/shared';
import { db, type DeviceInfo } from '../src/db.ts';
import type { Actor } from '../src/sale.ts';
import { applyKitchenVisits, applyOnlineOrders, board, bumpTicket, recallTicket, tapLine, type PulledKitchenVisit, type PulledOnlineOrder } from '../src/kitchen.ts';

const device: DeviceInfo = { credential: 'x.y.z', deviceId: 'kit-dev', tenantId: 't', outletId: 'o', counterId: 'k', counterCode: 'K1', outletName: 'Test', timezone: 'Asia/Kolkata', counterKind: 'kitchen' };
const cook: Actor = { id: '33333333-3333-4333-8333-333333333333', name: 'Cook', role: 'kitchen' };
const waiter = '22222222-2222-4222-8222-222222222222';
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROOT = uid(1);
const TEA = uid(11);
const DOSA = uid(12);
const T1 = uid(50);
const t0 = Date.parse('2026-11-28T10:00:00Z');
const at = (s: number) => new Date(t0 + s * 1000).toISOString();
const payloads = async () => (await db.outbox.orderBy('seq').toArray()).map((r) => r.payload as any);

/** The till's events for one visit: tea x2 and dosa x1, sent as round 1 at 10s. */
function tillEvents(extra: { seq: number; payload: object }[] = []) {
  const base = [
    { seq: 1, payload: { type: 'order.opened', schemaVersion: 3, saleId: ROOT, tableId: T1, createdBy: waiter, businessDate: '2026-11-28', createdAtDevice: at(0), menuVersion: 1 } },
    { seq: 2, payload: { type: 'order.line_added', schemaVersion: 3, saleId: ROOT, lineId: TEA, itemId: uid(31), name: 'Tea', unitPaise: 1000, gstRateBp: 500, qty: 2, by: waiter, at: at(1) } },
    { seq: 3, payload: { type: 'order.line_added', schemaVersion: 3, saleId: ROOT, lineId: DOSA, itemId: uid(32), name: 'Dosa', unitPaise: 6000, gstRateBp: 500, qty: 1, by: waiter, at: at(2) } },
    { seq: 4, payload: { type: 'order.fired', schemaVersion: 3, saleId: ROOT, round: 1, lines: [{ lineId: TEA, qty: 2, note: null }, { lineId: DOSA, qty: 1, note: null }], by: waiter, at: at(10) } },
  ];
  return [...base, ...extra].map((e) => ({ deviceId: 'till', ...e }));
}
const visit = (events: PulledKitchenVisit['events'], voided: PulledKitchenVisit['voided'] = []): PulledKitchenVisit => ({ rootId: ROOT, version: 1, events, voided });
const apply = (v: PulledKitchenVisit, now = new Date(t0 + 20_000)) => db.transaction('rw', [db.kitchenVisits, db.orderEvents, db.meta], () => applyKitchenVisits(device, [v], now));
const nowAt = (s: number) => new Date(t0 + s * 1000);
const only = async (s = 20) => {
  const b = await board(device, nowAt(s));
  assert.equal(b.tickets.length, 1);
  return b.tickets[0]!;
};
const line = async (lineId: string, s = 20) => (await only(s)).lines.find((l) => l.lineId === lineId)!;

beforeEach(async () => {
  await Promise.all([db.kitchenVisits.clear(), db.outbox.clear(), db.meta.clear(), db.orderEvents.clear(), db.entities.clear()]);
});

test('a sent round is a ticket; a tap starts a line, the next tap readies it, Bump readies the rest', async () => {
  await apply(visit(tillEvents()));
  const ticket = await only();
  assert.equal(ticket.round, 1);
  assert.equal(ticket.firedAt, at(10));
  assert.deepEqual(ticket.lines.map((l) => [l.name, l.qty, l.stage, l.flashing]), [['Tea', 2, 'sent', false], ['Dosa', 1, 'sent', false]]);

  await tapLine({ device, actor: cook, rootId: ROOT, ticket: ticket.key, lineId: TEA, now: nowAt(30) });
  assert.equal((await line(TEA, 31)).stage, 'cooking');
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: ticket.key, lineId: TEA, now: nowAt(40) });
  assert.equal((await line(TEA, 41)).stage, 'ready');
  assert.equal((await only(41)).lines.find((l) => l.lineId === TEA)!.waiting, false, 'ready: no longer waiting, still on its ticket');

  await bumpTicket({ device, actor: cook, rootId: ROOT, ticket: ticket.key, now: nowAt(50) });
  assert.deepEqual((await payloads()).map((p) => [p.type, p.lineId, p.by]), [
    ['kitchen.line_started', TEA, cook.id], ['kitchen.line_ready', TEA, cook.id], ['kitchen.line_ready', DOSA, cook.id],
  ], 'the ready tea is not readied twice');
  const b = await board(device, nowAt(51));
  assert.deepEqual(b.tickets, [], 'bumped: off the board');
  assert.deepEqual(b.recall.map((x) => x.key), [ticket.key], 'and in the Recall strip');
});

test('Recall takes a bumped ticket back within the window, and not after', async () => {
  await apply(visit(tillEvents()));
  const { key } = await only();
  await bumpTicket({ device, actor: cook, rootId: ROOT, ticket: key, now: nowAt(30) });
  await recallTicket({ device, actor: cook, rootId: ROOT, ticket: key, now: nowAt(60) });
  assert.deepEqual((await payloads()).slice(2).map((p) => [p.type, p.lineId]), [['kitchen.line_recalled', TEA], ['kitchen.line_recalled', DOSA]]);
  assert.deepEqual((await only(61)).lines.map((l) => l.stage), ['sent', 'sent'], 'back on the board');

  await bumpTicket({ device, actor: cook, rootId: ROOT, ticket: key, now: nowAt(70) });
  const late = new Date(t0 + 70_000 + RECALL_WINDOW_MS + 1000);
  assert.deepEqual((await board(device, late)).recall, [], 'out of the strip once the window has passed');
  await assert.rejects(recallTicket({ device, actor: cook, rootId: ROOT, ticket: key, now: late }), /too old/);
});

test('a ready line on a ticket still waiting: a tap takes it back within the window, and is refused after', async () => {
  await apply(visit(tillEvents()));
  const { key } = await only();
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: TEA, now: nowAt(20) });
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: TEA, now: nowAt(21) });
  assert.equal((await line(TEA, 30)).recallable, true);
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: TEA, now: nowAt(30) });
  assert.equal((await line(TEA, 31)).stage, 'cooking', 'recalled: back to cooking');
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: TEA, now: nowAt(32) });
  const late = new Date(t0 + 32_000 + RECALL_WINDOW_MS + 1000);
  await assert.rejects(tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: TEA, now: late }), /too old to take back/);
});

test('a line changed after the send flashes until tapped; the tap writes nothing; a later change flashes again', async () => {
  await apply(visit(tillEvents([
    { seq: 5, payload: { type: 'order.line_changed', schemaVersion: 3, saleId: ROOT, lineId: TEA, qty: 1, by: waiter, at: at(15) } },
  ])));
  const tea = await line(TEA);
  assert.deepEqual([tea.qty, tea.qtyDelta, tea.flashing, tea.stage], [1, -1, true, 'sent']);
  assert.equal((await line(DOSA)).flashing, false);

  const { key } = await only();
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: TEA, now: nowAt(30) });
  assert.deepEqual(await payloads(), [], 'acknowledging is local to this tablet');
  assert.deepEqual([(await line(TEA, 31)).flashing, (await line(TEA, 31)).stage], [false, 'sent']);
  await apply(visit(tillEvents([
    { seq: 5, payload: { type: 'order.line_changed', schemaVersion: 3, saleId: ROOT, lineId: TEA, qty: 1, by: waiter, at: at(15) } },
  ])));
  assert.equal((await line(TEA, 32)).flashing, false, 'the same visit pulled again keeps the acknowledgement');

  await apply(visit(tillEvents([
    { seq: 5, payload: { type: 'order.line_changed', schemaVersion: 3, saleId: ROOT, lineId: TEA, qty: 1, by: waiter, at: at(15) } },
    { seq: 6, payload: { type: 'order.line_noted', schemaVersion: 3, saleId: ROOT, lineId: TEA, note: 'No sugar', by: waiter, at: at(40) } },
  ])));
  const again = await line(TEA, 41);
  assert.deepEqual([again.noteChanged, again.note, again.flashing], [true, 'No sugar', true], 'the pull keeps the acknowledgement, and a new change flashes');
});

test('a line removed, or voided with its order, after the send is CANCELLED; its tap clears it with a ready (waste)', async () => {
  await apply(visit(tillEvents([
    { seq: 5, payload: { type: 'order.line_removed', schemaVersion: 3, saleId: ROOT, lineId: DOSA, by: waiter, at: at(15) } },
  ])));
  const dosa = await line(DOSA);
  assert.deepEqual([dosa.cancelled, dosa.flashing, dosa.waiting], [true, true, true]);
  const { key } = await only();
  await tapLine({ device, actor: cook, rootId: ROOT, ticket: key, lineId: DOSA, now: nowAt(30) });
  assert.deepEqual((await payloads()).map((p) => [p.type, p.lineId]), [['kitchen.line_ready', DOSA]]);
  assert.equal((await line(DOSA, 31)).waiting, false);

  // Voided: the pull says how much of each line sits on void sales.
  await db.outbox.clear();
  await db.orderEvents.clear();
  await apply(visit(tillEvents(), [{ lineId: TEA, qty: 2 }, { lineId: DOSA, qty: 1 }]));
  const voided = await only();
  assert.deepEqual(voided.lines.map((l) => [l.name, l.cancelled, l.qty, l.flashing]), [['Tea', true, 0, true], ['Dosa', true, 0, true]]);
  await bumpTicket({ device, actor: cook, rootId: ROOT, ticket: voided.key, now: nowAt(30) });
  assert.deepEqual(await board(device, nowAt(31)), { tickets: [], recall: [] }, 'Bump clears a cancelled ticket, and nothing cleared is offered back');
});

test('two sends numbered round 2 by two tablets are two tickets, oldest first', async () => {
  const MORE = uid(13);
  await apply(visit(tillEvents([
    { seq: 5, payload: { type: 'order.line_added', schemaVersion: 3, saleId: ROOT, lineId: MORE, itemId: uid(31), name: 'Tea', unitPaise: 1000, gstRateBp: 500, qty: 1, by: waiter, at: at(11) } },
    { seq: 6, payload: { type: 'order.fired', schemaVersion: 3, saleId: ROOT, round: 2, lines: [{ lineId: MORE, qty: 1, note: null }], by: waiter, at: at(14) } },
  ]).concat([{ deviceId: 'till2', seq: 1, payload: { type: 'order.fired', schemaVersion: 3, saleId: ROOT, round: 2, lines: [{ lineId: DOSA, qty: 1, note: null }], by: uid(77), at: at(5) } }])));
  // The dosa's first fire (round 2 from till2, at 5s) wins; round 1 then holds the tea alone.
  const { tickets } = await board(device, nowAt(20));
  assert.deepEqual(tickets.map((x) => [x.round, x.lines.map((l) => l.lineId)]), [[2, [DOSA]], [1, [TEA]], [2, [MORE]]]);
});

test('off the board on the server: kept while a ready can be recalled, then dropped with this tablet\'s kept events', async () => {
  await apply(visit(tillEvents()));
  const { key } = await only();
  await bumpTicket({ device, actor: cook, rootId: ROOT, ticket: key, now: nowAt(30) });
  await apply({ rootId: ROOT, version: 2, events: null, voided: null }, nowAt(40));
  assert.equal((await db.kitchenVisits.get(ROOT))?.offBoard, true);
  assert.equal((await board(device, nowAt(41))).recall.length, 1, 'still recallable');
  await apply({ rootId: ROOT, version: 3, events: null, voided: null }, new Date(t0 + 30_000 + RECALL_WINDOW_MS + 1000));
  assert.equal(await db.kitchenVisits.get(ROOT), undefined);
  assert.equal(await db.orderEvents.count(), 0);
  assert.equal(await db.outbox.count(), 2, 'the outbox keeps what is still to be sent');
});

test('only kitchen staff work the board; a served line is not waiting', async () => {
  await apply(visit(tillEvents([
    { seq: 5, payload: { type: 'order.line_served', schemaVersion: 3, saleId: ROOT, lineId: DOSA, by: waiter, at: at(15) } },
  ])));
  const ticket = await only();
  assert.deepEqual(ticket.lines.map((l) => [l.name, l.waiting]), [['Tea', true], ['Dosa', false]]);
  await assert.rejects(tapLine({ device, actor: { ...cook, role: 'waiter' }, rootId: ROOT, ticket: ticket.key, lineId: TEA }), /Only kitchen staff/);
  await assert.rejects(tapLine({ device, actor: cook, rootId: ROOT, ticket: ticket.key, lineId: DOSA }), /already handed over/);
});

// --- Step 6: online orders, as the server sends them (apps/api/src/online-kitchen.ts): a base of adds and the accept's fire.
const ONLINE = uid(2);
const BASE = '00000000-0000-0000-0000-000000000000';
const cashier = uid(78);
function onlineOrder(status = 'accepted', extra: { deviceId: string; seq: number; payload: object }[] = []): PulledOnlineOrder {
  const add = (seq: number, lineId: string, name: string, qty: number) =>
    ({ deviceId: BASE, seq, payload: { type: 'order.line_added', schemaVersion: 3, saleId: ONLINE, lineId, itemId: uid(30 + seq), name, unitPaise: 1000, gstRateBp: 500, qty, by: cashier, at: at(0) } });
  return {
    rootId: ONLINE,
    events: [add(1, TEA, 'Tea', 2), add(2, DOSA, 'Dosa', 1),
      { deviceId: BASE, seq: 3, payload: { type: 'order.fired', schemaVersion: 3, saleId: ONLINE, round: 1, lines: [{ lineId: TEA, qty: 2, note: null }, { lineId: DOSA, qty: 1, note: null }], by: cashier, at: at(10) } },
      ...extra],
    voided: [],
    online: { channel: 'zomato', externalOrderId: 'ZOM-1001', status, readyBy: at(10 + 15 * 60) },
  };
}
const applyOnline = (list: PulledOnlineOrder[]) => db.transaction('rw', [db.kitchenVisits, db.orderEvents, db.meta], () => applyOnlineOrders(list));

test('an online order is a ticket with its platform; its last ready cannot be recalled, and it leaves when the server drops it', async () => {
  await applyOnline([onlineOrder()]);
  const ticket = await only();
  assert.deepEqual([ticket.online?.channel, ticket.online?.externalOrderId, ticket.tableId, ticket.round], ['zomato', 'ZOM-1001', null, 1]);
  assert.deepEqual(ticket.lines.map((l) => [l.name, l.qty, l.stage]), [['Tea', 2, 'sent'], ['Dosa', 1, 'sent']]);

  // One line ready while the other cooks: a wrong tap can still be taken back.
  await tapLine({ device, actor: cook, rootId: ONLINE, ticket: ticket.key, lineId: TEA, now: nowAt(20) });
  await tapLine({ device, actor: cook, rootId: ONLINE, ticket: ticket.key, lineId: TEA, now: nowAt(21) });
  assert.equal((await line(TEA, 22)).recallable, true);
  // The last ready moves the order on and tells the platform: nothing of it is offered back, here or in the strip.
  await bumpTicket({ device, actor: cook, rootId: ONLINE, ticket: ticket.key, now: nowAt(30) });
  assert.deepEqual(await board(device, nowAt(31)), { tickets: [], recall: [] });
  await assert.rejects(recallTicket({ device, actor: cook, rootId: ONLINE, ticket: ticket.key, now: nowAt(32) }), /too old/);
  assert.deepEqual((await payloads()).map((p) => [p.type, p.saleId, p.lineId]),
    [['kitchen.line_started', ONLINE, TEA], ['kitchen.line_ready', ONLINE, TEA], ['kitchen.line_ready', ONLINE, DOSA]]);

  // The server's list no longer has it: dropped with this tablet's kept events; the outbox still sends them.
  await applyOnline([]);
  assert.equal(await db.kitchenVisits.get(ONLINE), undefined);
  assert.equal(await db.orderEvents.count(), 0);
  assert.equal(await db.outbox.count(), 3);
});

test('an online order the counter moved on offers no recall; a cancelled one is CANCELLED; the list leaves table visits alone', async () => {
  await applyOnline([onlineOrder('ready', [{ deviceId: 'kit-2', seq: 1, payload: { type: 'kitchen.line_ready', schemaVersion: 3, saleId: ONLINE, lineId: TEA, by: cook.id, at: at(20) } }])]);
  assert.equal((await line(TEA, 21)).recallable, false, 'the counter said ready: the platform was told');

  const cancelled = { ...onlineOrder('cancelled'), voided: [{ lineId: TEA, qty: 2 }, { lineId: DOSA, qty: 1 }] };
  await applyOnline([cancelled]);
  assert.deepEqual((await only()).lines.map((l) => [l.cancelled, l.flashing]), [[true, true], [true, true]]);

  // A visit pulled by cursor and an online list side by side: one does not drop the other.
  await apply(visit(tillEvents()));
  assert.equal((await board(device, nowAt(20))).tickets.length, 2);
  await applyOnline([]);
  assert.deepEqual((await board(device, nowAt(20))).tickets.map((x) => x.rootId), [ROOT]);
});

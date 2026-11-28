// The counter side of the kitchen screen (phase 13 step 4, docs/kitchen-display-plan.md): notes, Send, Ready and Served
// on the tablet, against IndexedDB semantics (fake-indexeddb). The server's rules for the same events are in
// apps/api/test/kitchen.test.ts.
import 'fake-indexeddb/auto';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { paise, DEFAULT_SETTINGS, type MenuEntry } from '@pos/shared';
import { db, type DeviceInfo } from '../src/db.ts';
import type { Actor } from '../src/sale.ts';
import { addToOrder, applyVisits, hasKitchen, noteLine, openOrder, orderReady, sendOrder, serveOrder, setLineQty, unsentLines } from '../src/order.ts';
import { seedShift } from './helpers.ts';

const device: DeviceInfo = { credential: 'x.y.z', deviceId: 'dev-a', tenantId: 't', outletId: 'o', counterId: 'c', counterCode: 'C1', outletName: 'Test', timezone: 'Asia/Kolkata' };
const cashier: Actor = { id: '11111111-1111-4111-8111-111111111111', name: 'Cash', role: 'cashier' };
const waiter: Actor = { id: '22222222-2222-4222-8222-222222222222', name: 'Wait', role: 'waiter' };
const cook = '33333333-3333-4333-8333-333333333333';
const item = (n: number, name: string, price: number): MenuEntry =>
  ({ itemId: `4444444${n}-4444-4444-8444-444444444444`, categoryId: 'c', name, sortOrder: n, hsnCode: null, pricePaise: paise(price), gstRateBp: 500, available: true });
const tea = item(1, 'Tea', 1000);
const dosa = item(2, 'Dosa', 6000);
const T1 = 'aaaaaaa1-0000-4000-8000-000000000001';
const settings = DEFAULT_SETTINGS;
const base = { device, settings };
const payloads = async () => (await db.outbox.orderBy('seq').toArray()).map((r) => r.payload as any);

beforeEach(async () => {
  await Promise.all([db.sales.clear(), db.outbox.clear(), db.meta.clear(), db.orderEvents.clear(), db.entities.clear(), db.visits.clear()]);
  await db.entities.bulkPut([{ type: 'dining_table', id: T1, data: { code: 'T1', sortOrder: 0, isDefault: true } }]);
  await seedShift(cashier);
});

/** An order of one tea, opened by the waiter. */
async function teaOrder() {
  const s = await openOrder({ ...base, actor: waiter, menuVersion: 1 });
  return addToOrder({ ...base, actor: waiter, saleId: s.id, entry: tea });
}

/** The server sends the visit back with the kitchen's events on it, as `/sync/orders` would. */
async function kitchenSays(rootId: string, steps: { type: string; lineId: string }[]) {
  const own = await db.orderEvents.where('saleId').equals(rootId).toArray();
  const at = new Date(Date.now() + 60_000).toISOString();
  await applyVisits(device, [{
    rootId, version: 9, sales: [{ id: rootId, status: 'open', deviceId: device.deviceId }],
    open: {
      saleId: rootId, deviceId: device.deviceId, closed: [],
      events: [
        ...own.map((e) => ({ deviceId: e.deviceId, seq: e.seq, payload: e.payload })),
        ...steps.map((s, i) => ({ deviceId: 'kit', seq: i + 1, payload: { type: s.type, schemaVersion: 3, saleId: rootId, lineId: s.lineId, by: cook, at } })),
      ],
    },
  }], settings);
}

test('a noted line stays apart: the next add of the same item is a new line, and the note is on the line', async () => {
  const s = await teaOrder();
  const lineId = s.lines[0]!.lineId!;
  const noted = await noteLine({ ...base, actor: waiter, saleId: s.id, lineId, note: '  No sugar ' });
  assert.equal(noted.lines[0]!.note, 'No sugar');
  const more = await addToOrder({ ...base, actor: waiter, saleId: s.id, entry: tea });
  assert.deepEqual(more.lines.map((l) => [l.name, l.qty, l.note]), [['Tea', 1, 'No sugar'], ['Tea', 1, null]]);
  // An unnoted line still takes the next one.
  const again = await addToOrder({ ...base, actor: waiter, saleId: s.id, entry: tea });
  assert.deepEqual(again.lines.map((l) => [l.qty, l.note]), [[1, 'No sugar'], [2, null]]);
});

test('a note: the same note writes nothing, empty clears it, a long or multi-line note is refused and writes nothing', async () => {
  const s = await teaOrder();
  const lineId = s.lines[0]!.lineId!;
  await noteLine({ ...base, actor: waiter, saleId: s.id, lineId, note: 'Less oil' });
  const n = (await payloads()).length;
  await noteLine({ ...base, actor: waiter, saleId: s.id, lineId, note: 'Less oil ' });
  assert.equal((await payloads()).length, n);
  await assert.rejects(noteLine({ ...base, actor: waiter, saleId: s.id, lineId, note: 'x'.repeat(81) }), /80 characters/);
  await assert.rejects(noteLine({ ...base, actor: waiter, saleId: s.id, lineId, note: 'two\nlines' }), /plain text/);
  assert.equal((await payloads()).length, n);
  const cleared = await noteLine({ ...base, actor: waiter, saleId: s.id, lineId, note: '' });
  assert.equal(cleared.lines[0]!.note, null);
  assert.deepEqual((await payloads()).slice(-1).map((p) => [p.type, p.note]), [['order.line_noted', '']]);
});

test('Send fires the unsent lines as round 1 with what is shown; more of a sent dish is a new line for round 2', async () => {
  const s = await teaOrder();
  await noteLine({ ...base, actor: waiter, saleId: s.id, lineId: s.lines[0]!.lineId!, note: 'No sugar' });
  await addToOrder({ ...base, actor: waiter, saleId: s.id, entry: dosa });
  const sent = await sendOrder({ ...base, actor: waiter, saleId: s.id });
  const fire = (await payloads()).at(-1);
  assert.equal(fire.type, 'order.fired');
  assert.equal(fire.round, 1);
  assert.deepEqual(fire.lines.map((l: any) => [l.qty, l.note]), [[1, 'No sugar'], [1, null]]);
  assert.equal(unsentLines(sent).length, 0);
  await assert.rejects(sendOrder({ ...base, actor: waiter, saleId: s.id }), /Nothing new/);

  const more = await addToOrder({ ...base, actor: cashier, saleId: s.id, entry: dosa });
  assert.equal(more.lines.length, 3, 'a sent line is never merged into');
  await setLineQty({ ...base, actor: cashier, saleId: s.id, lineId: more.lines[2]!.lineId!, qty: 2 });
  await sendOrder({ ...base, actor: cashier, saleId: s.id });
  const second = (await payloads()).at(-1);
  assert.equal(second.round, 2);
  assert.deepEqual(second.lines.map((l: any) => [l.lineId, l.qty]), [[more.lines[2]!.lineId, 2]]);
});

test('Ready: only when every sent line is ready or served; Served hands over the ready lines only', async () => {
  const s = await teaOrder();
  const withDosa = await addToOrder({ ...base, actor: waiter, saleId: s.id, entry: dosa });
  const [teaLine, dosaLine] = withDosa.lines.map((l) => l.lineId!);
  await sendOrder({ ...base, actor: waiter, saleId: s.id });
  await assert.rejects(serveOrder({ ...base, actor: waiter, saleId: s.id }), /Nothing on this order is ready/);

  await kitchenSays(s.id, [{ type: 'kitchen.line_ready', lineId: teaLine! }]);
  let row = (await db.sales.get(s.id))!;
  assert.equal(orderReady(row), false, 'the dosa is still cooking');
  await serveOrder({ ...base, actor: waiter, saleId: s.id });
  const served = (await payloads()).filter((p) => p.type === 'order.line_served');
  assert.deepEqual(served.map((p) => p.lineId), [teaLine]);

  await kitchenSays(s.id, [{ type: 'kitchen.line_ready', lineId: teaLine! }, { type: 'kitchen.line_ready', lineId: dosaLine! }]);
  row = (await db.sales.get(s.id))!;
  assert.equal(orderReady(row), true);
  // A new unsent line does not hold back what is ready.
  row = await addToOrder({ ...base, actor: waiter, saleId: s.id, entry: tea });
  assert.equal(orderReady(row), true);
});

test('Send is offered only where the outlet has a kitchen tablet', async () => {
  assert.equal(await hasKitchen(), false);
  await db.entities.put({ type: 'outlet', id: 'o', data: { tableMode: 'default', hasKitchen: true } });
  assert.equal(await hasKitchen(), true);
});

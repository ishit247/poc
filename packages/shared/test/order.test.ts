import test from 'node:test';
import assert from 'node:assert/strict';
import {
  foldOrder, orderTotals, checkPayment, liveLines, openLines, exclusiveLine, savedDiscount, OutboxEvent, OrderEvent as OrderEventSchema, UNFIRED,
  ORDER_EVENT_TYPES, inRecallWindow, mergesInto, onBoard, sinceFired,
  type OrderEnvelope, type OrderEvent, type OrderFold, type FoldedLine,
} from '../src/index.ts';

// --- fixtures
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const SALE = uid(1);
const T0 = Date.parse('2026-11-06T10:00:00+05:30');
const iso = (ms: number) => new Date(ms).toISOString();
const sec = (s: number) => iso(T0 + s * 1000);
const env = (deviceId: string, seq: number, payload: OrderEvent): OrderEnvelope => ({ deviceId, seq, payload });
const V = { schemaVersion: 2 as const, saleId: SALE };
const open = (tableId: string, s = 0): OrderEvent =>
  ({ ...V, type: 'order.opened', tableId, createdBy: uid(90), businessDate: '2026-11-06', createdAtDevice: sec(s), menuVersion: 3 });
const add = (line: number, qty: number, s: number, price = 1000, by = uid(90)): OrderEvent =>
  ({ ...V, type: 'order.line_added', lineId: uid(100 + line), itemId: uid(200 + line), name: `item ${line}`, unitPaise: price, gstRateBp: 500, qty, by, at: sec(s) });
const change = (line: number, qty: number, s: number, by = uid(91)): OrderEvent => ({ ...V, type: 'order.line_changed', lineId: uid(100 + line), qty, by, at: sec(s) });
const remove = (line: number, s: number, by = uid(91)): OrderEvent => ({ ...V, type: 'order.line_removed', lineId: uid(100 + line), by, at: sec(s) });
const move = (tableId: string, s: number): OrderEvent => ({ ...V, type: 'order.moved', tableId, by: uid(91), at: sec(s) });
const line = (f: ReturnType<typeof foldOrder>, n: number) => f.lines.find((l) => l.lineId === uid(100 + n));

// --- rules, one test each

test('order fold: a change overrides its add even from a device whose clock is behind', () => {
  // A adds at 10:00:30; B saw it through sync and changes it, but B's clock says 10:00:05.
  const f = foldOrder(SALE, [env('A', 1, open(uid(50))), env('A', 2, add(1, 1, 30)), env('B', 1, change(1, 4, 5))]);
  assert.equal(line(f, 1)!.qty, 4);
});

test('order fold: between two changes the later wins, whatever order they arrive in; equal times fall back to device id', () => {
  const a = env('A', 2, change(1, 2, 20));
  const b = env('B', 1, change(1, 3, 10));
  const base = [env('A', 1, add(1, 1, 0))];
  assert.equal(line(foldOrder(SALE, [...base, a, b]), 1)!.qty, 2);
  assert.equal(line(foldOrder(SALE, [b, ...base, a]), 1)!.qty, 2);
  const tieA = env('A', 3, change(1, 7, 30));
  const tieB = env('B', 2, change(1, 8, 30));
  assert.equal(line(foldOrder(SALE, [...base, tieB, tieA]), 1)!.qty, 8); // 'B' > 'A'
});

test('order fold: a removal is final and leaves the money; the line stays visible as removed', () => {
  const f = foldOrder(SALE, [env('A', 1, add(1, 1, 0)), env('A', 2, add(2, 1, 1, 500)), env('B', 1, remove(1, 5)), env('A', 3, change(1, 9, 50)), env('A', 4, remove(1, 60))]);
  const l = line(f, 1)!;
  assert.equal(l.removedAt, sec(5)); // the first removal is the one recorded
  assert.equal(l.removedBy, uid(91));
  assert.equal(f.lines.length, 2);
  assert.deepEqual(liveLines(f).map((x) => x.lineId), [uid(102)]);
  assert.equal(orderTotals(f).total, 525);
});

test('order fold: a change before its add is an orphan until the add arrives, then applies', () => {
  const early = foldOrder(SALE, [env('B', 1, change(1, 3, 10)), env('B', 2, remove(2, 11))]);
  assert.deepEqual(early.lines, []);
  assert.deepEqual(early.anomalies, [{ kind: 'orphan', lineId: uid(101) }, { kind: 'orphan', lineId: uid(102) }]);
  const later = foldOrder(SALE, [env('B', 1, change(1, 3, 10)), env('A', 1, add(1, 1, 0))]);
  assert.equal(line(later, 1)!.qty, 3);
  assert.deepEqual(later.anomalies, []);
});

test('order fold: one lineId added twice: same content is one line; different content keeps the earliest and is reported', () => {
  const again = foldOrder(SALE, [env('A', 1, add(1, 2, 0)), env('A', 7, add(1, 2, 40, 1000, uid(92)))]);
  assert.equal(again.lines.length, 1);
  assert.deepEqual(again.anomalies, []);
  const clash = foldOrder(SALE, [env('B', 1, add(1, 5, 9, 700)), env('A', 1, add(1, 2, 3)), env('C', 1, add(1, 6, 20, 800))]);
  assert.equal(clash.lines.length, 1);
  assert.equal(line(clash, 1)!.qty, 2);
  assert.equal(line(clash, 1)!.unitPaise, 1000);
  assert.deepEqual(clash.anomalies, [{ kind: 'line_conflict', lineId: uid(101) }]);
});

test('order fold: table comes from the open, a move overrides it whatever the clocks, the latest move wins', () => {
  assert.equal(foldOrder(SALE, [env('A', 1, add(1, 1, 0))]).tableId, null);
  assert.equal(foldOrder(SALE, [env('A', 1, open(uid(50), 100))]).tableId, uid(50));
  assert.equal(foldOrder(SALE, [env('A', 1, open(uid(50), 100)), env('B', 1, move(uid(51), 2))]).tableId, uid(51));
  assert.equal(foldOrder(SALE, [env('B', 2, move(uid(52), 9)), env('A', 1, open(uid(50), 100)), env('B', 1, move(uid(51), 2))]).tableId, uid(52));
  const twice = foldOrder(SALE, [env('A', 1, open(uid(50), 0)), env('B', 1, open(uid(51), 1))]);
  assert.equal(twice.opened!.tableId, uid(50));
  assert.deepEqual(twice.anomalies, [{ kind: 'open_conflict' }]);
});

test('order fold: refuses another sale\'s event and one (device, seq) with two payloads; key order does not matter', () => {
  assert.throws(() => foldOrder(uid(2), [env('A', 1, add(1, 1, 0))]), RangeError);
  assert.throws(() => foldOrder(SALE, [env('A', 1, add(1, 1, 0)), env('A', 1, add(1, 2, 0))]), RangeError);
  const p = add(1, 1, 0);
  const reordered = Object.fromEntries(Object.entries(p).reverse()) as OrderEvent;
  assert.equal(foldOrder(SALE, [env('A', 1, p), env('A', 1, reordered)]).lines.length, 1);
});

const paidLine = (n: number, qty: number) => ({ lineId: uid(100 + n), qty });

test('order payment: defer on unseen lines, refuse a total wrong at the paid quantities, split off unpaid lines', () => {
  const evs = [env('A', 1, open(uid(50))), env('A', 2, add(1, 2, 1)), env('B', 1, add(2, 1, 2, 500)), env('B', 2, add(3, 1, 3, 300)), env('B', 3, remove(3, 4))];
  const f = foldOrder(SALE, evs);
  assert.deepEqual(checkPayment(f, [paidLine(1, 2), paidLine(9, 1)], 2100), { kind: 'defer', missing: [uid(109)] });
  assert.deepEqual(checkPayment(f, [paidLine(1, 2)], 2000), { kind: 'mismatch', expectedPaise: 2100 });
  assert.deepEqual(checkPayment(f, [paidLine(1, 1)], 2100), { kind: 'mismatch', expectedPaise: 1050 }); // priced at the PAID qty
  const ok = checkPayment(f, [paidLine(1, 2)], 2100);
  assert.equal(ok.kind, 'ok');
  if (ok.kind !== 'ok') return;
  assert.deepEqual(ok.paid.map((l) => l.lineId), [uid(101)]);
  assert.deepEqual(ok.late.map((l) => [l.line.lineId, l.qty, l.partial]), [[uid(102), 1, false]]); // removed line 3: neither
  assert.deepEqual(ok.overridden, []);
  assert.equal(ok.totals.total, 2100);
  assert.throws(() => checkPayment(f, [paidLine(1, 2), paidLine(1, 2)], 4200), RangeError);
});

test('order payment: the payment wins over a removal or a change that reached the server first', () => {
  // The cashier paid for line 1 x2, line 2 x1, line 3 x3. Before the payment arrived: line 1 was removed elsewhere,
  // line 2 raised to 4, line 3 lowered to 1.
  const f = foldOrder(SALE, [
    env('A', 1, add(1, 2, 0)), env('A', 2, add(2, 1, 1, 500)), env('A', 3, add(3, 3, 2, 300)),
    env('B', 1, remove(1, 10)), env('B', 2, change(2, 4, 11)), env('B', 3, change(3, 1, 12)),
  ]);
  const ok = checkPayment(f, [paidLine(1, 2), paidLine(2, 1), paidLine(3, 3)], 2100 + 525 + 945);
  assert.equal(ok.kind, 'ok');
  if (ok.kind !== 'ok') return;
  assert.deepEqual(ok.paid.map((l) => [l.lineId, l.qty, l.removedAt]), [[uid(101), 2, null], [uid(102), 1, null], [uid(103), 3, null]]);
  assert.deepEqual(ok.late.map((l) => [l.line.lineId, l.qty, l.partial]), [[uid(102), 3, true]]); // the extra 3 of line 2
  assert.deepEqual(ok.overridden, [{ lineId: uid(101), kind: 'removed', foldQty: 2 }, { lineId: uid(103), kind: 'reduced', foldQty: 1 }]);
});

test('open lines: settled lines stay settled; only unpaid lines and the excess of a raised line stay open', () => {
  // Lines: 1 x2 (paid at 2), 2 raised to 4 (paid at 1), 3 removed before payment (kept on the paid sale), 4 x1 unpaid,
  // 5 removed and never paid, 6 lowered to 1 but paid at 3 (the payment won), 7 on a voided split.
  const f = foldOrder(SALE, [
    env('A', 1, add(1, 2, 0)), env('A', 2, add(2, 1, 1, 500)), env('A', 3, add(3, 1, 2)), env('A', 4, add(4, 1, 3)),
    env('A', 5, add(5, 1, 4)), env('A', 6, add(6, 3, 5)), env('A', 7, add(7, 2, 6)),
    env('B', 1, change(2, 4, 10)), env('B', 2, remove(3, 11)), env('B', 3, remove(5, 12)), env('B', 4, change(6, 1, 13)),
  ]);
  const closed = [
    { lineId: uid(101), qty: 2, removed: false }, { lineId: uid(102), qty: 1, removed: false }, { lineId: uid(103), qty: 1, removed: true },
    { lineId: uid(106), qty: 3, removed: false }, { lineId: uid(107), qty: 2, removed: false },
  ];
  const open = openLines(f, closed);
  assert.deepEqual(open.map((l) => [l.lineId, l.qty, l.removedAt !== null]), [[uid(102), 3, false], [uid(104), 1, false], [uid(105), 1, true]]);
  // Nothing settled yet: everything is open exactly as folded.
  assert.deepEqual(openLines(f, []), f.lines);
  // A remainder split, later paid too: the line is fully taken and nothing of it stays open.
  assert.deepEqual(openLines(f, [...closed, { lineId: uid(102), qty: 3, removed: false }]).map((l) => l.lineId), [uid(104), uid(105)]);
});

test('order events: v2 shapes parse; payment v1 and v2 both accepted; v2 must add up and name its lines', () => {
  for (const e of [open(uid(50)), add(1, 1, 0), change(1, 2, 0), remove(1, 0), move(uid(51), 0)]) {
    assert.ok(OutboxEvent.safeParse(e).success, e.type);
    assert.ok(OrderEventSchema.safeParse(e).success, e.type);
    assert.ok(!OutboxEvent.safeParse({ ...e, schemaVersion: 1 }).success, `${e.type} at v1`);
  }
  assert.ok(!OutboxEvent.safeParse(change(1, 0, 0)).success, 'qty 0 is a removal, not a change');
  assert.ok(!OutboxEvent.safeParse({ ...add(1, 1, 0), lineId: 'x' }).success);
  const pay = { type: 'payment.taken', saleId: SALE, businessDate: '2026-11-06', receiptNo: 'C1-20261106-1', receiptSeq: 1,
    payments: [{ method: 'cash', amountPaise: 1500, tenderedPaise: 2000, changePaise: 500, upiRef: null }, { method: 'upi', amountPaise: 600, tenderedPaise: null, changePaise: 0, upiRef: null }] };
  assert.ok(OutboxEvent.safeParse({ ...pay, schemaVersion: 1 }).success);
  const v2 = { ...pay, schemaVersion: 2, lines: [paidLine(1, 2), paidLine(2, 1)], totalPaise: 2100 };
  assert.ok(OutboxEvent.safeParse(v2).success);
  assert.ok(!OutboxEvent.safeParse({ ...v2, totalPaise: 2000 }).success, 'payments must add up to the total');
  assert.ok(!OutboxEvent.safeParse({ ...v2, lines: [] }).success);
  assert.ok(!OutboxEvent.safeParse({ ...v2, lines: [paidLine(1, 2), paidLine(1, 1)] }).success);
  assert.ok(!OutboxEvent.safeParse({ ...v2, lines: [paidLine(1, 0)] }).success);
  assert.ok(!OutboxEvent.safeParse({ ...pay, schemaVersion: 2 }).success, 'v2 without lines');
  assert.ok(!OutboxEvent.safeParse({ ...v2, schemaVersion: 3 }).success);
});

// --- properties over generated histories

/** mulberry32: small, seeded, good enough to explore histories reproducibly. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

/**
 * A plausible history: one device opens, up to three add, change, remove and move. Every device sees every earlier
 * line (it only ever changes lines that exist). With `skewed`, each device's clock runs on its own offset and pace;
 * without, all share one strictly increasing clock, so event order equals generation order.
 */
function history(seed: number, skewed: boolean): OrderEnvelope[] {
  const r = rng(seed);
  const devices = Array.from({ length: 1 + r.int(3) }, (_, i) => ({ id: `dev-${i}`, seq: 0, clock: T0 + (skewed ? r.int(120_000) - 60_000 : 0) }));
  let shared = T0;
  const tick = (d: (typeof devices)[number]) => {
    if (skewed) d.clock += 1 + r.int(5_000);
    else d.clock = shared += 1 + r.int(5_000);
    return iso(d.clock);
  };
  const out: OrderEnvelope[] = [];
  const emit = (d: (typeof devices)[number], p: OrderEvent) => out.push({ deviceId: d.id, seq: ++d.seq, payload: p });
  const lines: string[] = [];
  const opener = devices[0]!;
  emit(opener, { ...V, type: 'order.opened', tableId: uid(50), createdBy: uid(90), businessDate: '2026-11-06', createdAtDevice: tick(opener), menuVersion: 1 });
  const steps = 1 + r.int(40);
  for (let i = 0; i < steps; i++) {
    const d = r.pick(devices);
    const by = uid(90 + r.int(3));
    const roll = r.next();
    if (!lines.length || roll < 0.4) {
      const lineId = uid(1000 + lines.length);
      lines.push(lineId);
      emit(d, { ...V, type: 'order.line_added', lineId, itemId: uid(200 + r.int(5)), name: 'x', unitPaise: 1 + r.int(50_000), gstRateBp: r.pick([0, 500, 1200, 1800]), qty: 1 + r.int(5), by, at: tick(d) });
    } else if (roll < 0.7) emit(d, { ...V, type: 'order.line_changed', lineId: r.pick(lines), qty: 1 + r.int(9), by, at: tick(d) });
    else if (roll < 0.9) emit(d, { ...V, type: 'order.line_removed', lineId: r.pick(lines), by, at: tick(d) });
    else if (roll < 0.95) emit(d, { ...V, type: 'order.moved', tableId: uid(50 + r.int(4)), by, at: tick(d) });
    else {
      // A saved discount (docs/discounts-plan.md step 4): set, changed or cleared; latest wins like a move.
      const k = r.int(3);
      const discount = k === 0 ? null : k === 1 ? { kind: 'percent' as const, value: 1 + r.int(2000), reason: 'Staff meal' } : { kind: 'amount' as const, value: 1 + r.int(500), reason: 'Regular' };
      emit(d, { ...V, type: 'order.discount_set', onSaleId: SALE, discount, by, at: tick(d) });
    }
  }
  return out;
}

/** The obvious fold: apply events one by one in the order they happened. Only valid when that order is unambiguous. */
function replay(events: OrderEnvelope[]): { tableId: string | null; lines: FoldedLine[]; discount: OrderFold['discount'] } {
  let tableId: string | null = null;
  let discount: OrderFold['discount'] = null;
  const lines = new Map<string, FoldedLine>();
  for (const { payload: p } of events) {
    if (p.type === 'order.opened') tableId = p.tableId;
    else if (p.type === 'order.moved') tableId = p.tableId;
    else if (p.type === 'order.discount_set') discount = { rule: p.discount, onSaleId: p.onSaleId, by: p.by, at: p.at };
    else if (p.type === 'order.line_added') lines.set(p.lineId, { lineId: p.lineId, itemId: p.itemId, name: p.name, unitPaise: p.unitPaise as FoldedLine['unitPaise'], gstRateBp: p.gstRateBp, qty: p.qty, addedBy: p.by, addedAt: p.at, removedBy: null, removedAt: null, note: null, prep: UNFIRED });
    else if (p.type === 'order.line_changed') lines.get(p.lineId)!.qty = p.qty;
    else if (p.type === 'order.line_removed') { const l = lines.get(p.lineId)!; if (!l.removedAt) { l.removedAt = p.at; l.removedBy = p.by; } }
  }
  return { tableId, lines: [...lines.values()], discount };
}

test('saved discount: latest wins, null clears, and a split after a payment does not inherit it', () => {
  const ten = { kind: 'percent' as const, value: 1000, reason: 'Staff meal' };
  const at = (s: number) => new Date(Date.UTC(2026, 10, 6, 10, 0, s)).toISOString();
  const set = (seq: number, s: number, discount: typeof ten | null, onSaleId = SALE): OrderEnvelope =>
    ({ deviceId: 'd1', seq, payload: { ...V, type: 'order.discount_set', onSaleId, discount, by: uid(90), at: at(s) } });
  const opened: OrderEnvelope = { deviceId: 'd1', seq: 1, payload: { ...V, type: 'order.opened', tableId: uid(50), createdBy: uid(90), businessDate: '2026-11-06', createdAtDevice: at(0), menuVersion: 1 } };
  assert.equal(savedDiscount(foldOrder(SALE, [opened]), SALE), null, 'none saved');
  assert.deepEqual(savedDiscount(foldOrder(SALE, [opened, set(2, 1, ten)]), SALE), ten);
  // Delivered out of order: the later one (by device time) still wins.
  assert.equal(savedDiscount(foldOrder(SALE, [set(3, 2, null), opened, set(2, 1, ten)]), SALE), null, 'cleared');
  const f = foldOrder(SALE, [opened, set(2, 1, ten)]);
  assert.equal(savedDiscount(f, uid(2)), null, 'the split (another open sale of the visit) has no discount');
  assert.deepEqual(savedDiscount(foldOrder(SALE, [opened, set(2, 1, ten, uid(2))]), uid(2)), ten, 'one set on the split applies to it');
  assert.ok(OutboxEvent.safeParse({ ...V, type: 'order.discount_set', onSaleId: SALE, discount: { ...ten, value: 0 }, by: uid(90), at: at(1) }).success === false, 'a 0% discount is not one');
});

function shuffle<T>(xs: T[], r: ReturnType<typeof rng>): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = r.int(i + 1); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}

const SEEDS = 400;

test('order fold property: with one shared clock, the fold equals replaying events as they happened', () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const h = history(seed, false);
    const f = foldOrder(SALE, h);
    const want = replay(h);
    assert.deepEqual({ tableId: f.tableId, lines: f.lines, discount: f.discount }, want, `seed ${seed}`);
    assert.deepEqual(f.anomalies, [], `seed ${seed}`);
  }
});

test('order fold property: any delivery order, any retries, any clock skew: the same fold', () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const h = history(seed, true);
    const r = rng(seed * 7919);
    const want = foldOrder(SALE, h);
    for (let k = 0; k < 5; k++) {
      const retried = h.filter(() => r.next() < 0.3).map((e) => ({ ...e, payload: Object.fromEntries(Object.entries(e.payload).reverse()) as OrderEvent }));
      assert.deepEqual(foldOrder(SALE, shuffle([...h, ...retried], r)), want, `seed ${seed} shuffle ${k}`);
    }
    // Union: every line any device added is in the fold, exactly once.
    const added = new Set(h.flatMap((e) => (e.payload.type === 'order.line_added' ? [e.payload.lineId] : [])));
    assert.deepEqual(new Set(want.lines.map((l) => l.lineId)), added, `seed ${seed} union`);
    assert.equal(want.lines.length, added.size, `seed ${seed} no duplicate lines`);
  }
});

test('order fold property: the total is the sum of the live lines, removed lines count for nothing', () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const f = foldOrder(SALE, history(seed, true));
    const t = orderTotals(f, { gstRounding: 'half_up', billRoundTo: 0 });
    const live = f.lines.filter((l) => l.removedAt === null);
    assert.equal(t.total, live.reduce((s, l) => s + exclusiveLine(l.unitPaise, l.qty, l.gstRateBp).total, 0), `seed ${seed}`);
    assert.equal(t.lines.length, live.length, `seed ${seed}`);
    // Paying for every live line is always accepted at the fold's own total, with nothing late.
    if (live.length) {
      const c = checkPayment(f, live.map((l) => ({ lineId: l.lineId, qty: l.qty })), t.total, { gstRounding: 'half_up', billRoundTo: 0 });
      assert.equal(c.kind, 'ok', `seed ${seed}`);
      if (c.kind === 'ok') assert.deepEqual([c.late.length, c.overridden.length], [0, 0], `seed ${seed}`);
    }
  }
});

// --- kitchen (phase 13, docs/kitchen-display-plan.md): v3 events, notes and prep in the fold

const V3 = { schemaVersion: 3 as const, saleId: SALE };
const noted = (line: number, note: string, s: number, by = uid(91)): OrderEvent => ({ ...V3, type: 'order.line_noted', lineId: uid(100 + line), note, by, at: sec(s) });
const fire = (round: number, lines: [number, number, string | null][], s: number, by = uid(90)): OrderEvent =>
  ({ ...V3, type: 'order.fired', round, lines: lines.map(([n, qty, note]) => ({ lineId: uid(100 + n), qty, note })), by, at: sec(s) });
type StepType = 'kitchen.line_started' | 'kitchen.line_ready' | 'kitchen.line_recalled' | 'order.line_served';
const step = (type: StepType, line: number, s: number, by = uid(95)): OrderEvent => ({ ...V3, type, lineId: uid(100 + line), by, at: sec(s) });
const addNoted = (line: number, qty: number, s: number, note: string): OrderEvent => ({ ...(add(line, qty, s) as object), schemaVersion: 3, note } as OrderEvent);

test('kitchen events: v3 only; a note is plain text of 1 to 80 characters, trimmed; a v2 add may not carry one', () => {
  const ok = (p: unknown) => OutboxEvent.safeParse(p).success;
  assert.ok(ok(addNoted(1, 1, 0, 'No onion')));
  assert.equal((OutboxEvent.parse(addNoted(1, 1, 0, '  No onion ')) as { note?: string }).note, 'No onion');
  assert.ok(!ok({ ...addNoted(1, 1, 0, 'No onion'), schemaVersion: 2 }), 'v2 add with a note');
  assert.ok(ok(add(1, 1, 0)), 'v2 add without a note still parses (N-1)');
  assert.ok(ok({ ...add(1, 1, 0), schemaVersion: 3 }), 'v3 add without a note');
  assert.ok(!ok(addNoted(1, 1, 0, '   ')), 'a blank note on an add');
  assert.ok(ok(addNoted(1, 1, 0, 'x'.repeat(80))));
  assert.ok(!ok(addNoted(1, 1, 0, 'x'.repeat(81))), 'an 81-character note');
  assert.ok(!ok(addNoted(1, 1, 0, 'No\nonion')), 'a control character');
  assert.ok(ok(noted(1, '', 5)), 'an empty line_noted clears');
  for (const e of [noted(1, 'Less oil', 5), fire(1, [[1, 1, null]], 5), step('kitchen.line_ready', 1, 5), step('order.line_served', 1, 5)]) {
    assert.ok(ok(e), e.type);
    assert.ok(!ok({ ...e, schemaVersion: 2 }), `${e.type} v2`);
  }
  assert.ok(!ok(fire(1, [[1, 1, null], [1, 2, null]], 5)), 'a line twice in one fire');
  assert.ok(!ok(fire(0, [[1, 1, null]], 5)), 'round 0');
  for (const e of [open(uid(50)), change(1, 2, 1), remove(1, 2), move(uid(51), 3)]) assert.ok(ok({ ...e, schemaVersion: 3 }), `${e.type} v3`);
});

test('kitchen: the fold selects order events by name, and order.voided is not one of them', () => {
  assert.ok(ORDER_EVENT_TYPES.includes('kitchen.line_ready') && ORDER_EVENT_TYPES.includes('order.fired') && ORDER_EVENT_TYPES.includes('order.line_added'));
  assert.ok(!ORDER_EVENT_TYPES.includes('order.voided'));
});

test('kitchen fold: a note is the add\'s, overridden by line_noted whatever the clocks say; the latest wins; empty clears', () => {
  const base = [env('A', 1, addNoted(1, 1, 30, 'No onion'))];
  assert.equal(line(foldOrder(SALE, base), 1)!.note, 'No onion');
  assert.equal(line(foldOrder(SALE, [...base, env('B', 1, noted(1, 'Extra spicy', 5))]), 1)!.note, 'Extra spicy', 'B saw the add; its clock is behind');
  const two = [env('B', 1, noted(1, 'Less oil', 40)), env('C', 1, noted(1, 'Extra spicy', 50))];
  assert.equal(line(foldOrder(SALE, [...base, ...two]), 1)!.note, 'Extra spicy');
  assert.equal(line(foldOrder(SALE, [two[1]!, ...base, two[0]!]), 1)!.note, 'Extra spicy');
  assert.equal(line(foldOrder(SALE, [...base, env('B', 1, noted(1, '', 40))]), 1)!.note, null);
  assert.equal(line(foldOrder(SALE, [env('A', 1, add(1, 1, 0))]), 1)!.note, null);
});

test('kitchen fold: a v2 add and a v3 add without a note are the same line; a different note is a conflict', () => {
  const v3 = { ...(add(1, 1, 0) as object), schemaVersion: 3 } as OrderEvent;
  assert.deepEqual(foldOrder(SALE, [env('A', 1, add(1, 1, 0)), env('A', 2, v3)]).anomalies, []);
  assert.deepEqual(foldOrder(SALE, [env('A', 1, addNoted(1, 1, 0, 'No onion')), env('A', 2, addNoted(1, 1, 0, 'Less oil'))]).anomalies,
    [{ kind: 'line_conflict', lineId: uid(101) }]);
});

test('kitchen fold: a line\'s first fire is its round, with the quantity and note the sender saw', () => {
  const f = foldOrder(SALE, [env('A', 1, add(1, 2, 0)), env('A', 2, fire(1, [[1, 2, null]], 10)), env('B', 1, fire(2, [[1, 3, 'x']], 20))]);
  assert.deepEqual(line(f, 1)!.prep.fired, { round: 1, at: sec(10), by: uid(90), qty: 2, note: null });
  // Sorted by time, so the arrival order does not matter.
  const g = foldOrder(SALE, [env('B', 1, fire(2, [[1, 3, 'x']], 20)), env('A', 2, fire(1, [[1, 2, null]], 10)), env('A', 1, add(1, 2, 0))]);
  assert.deepEqual(line(g, 1)!.prep, line(f, 1)!.prep);
  assert.equal(line(foldOrder(SALE, [env('A', 1, add(1, 2, 0))]), 1)!.prep.fired, null);
});

test('kitchen rules 1 and 6: what changed since the fire is a cancel, a quantity change, or a note change', () => {
  const base = [env('A', 1, add(1, 3, 0)), env('A', 2, add(2, 1, 1)), env('A', 3, fire(1, [[1, 3, null], [2, 1, null]], 10))];
  const f = foldOrder(SALE, [...base, env('B', 1, change(1, 2, 20)), env('B', 2, remove(2, 21))]);
  assert.deepEqual(sinceFired(line(f, 1)!), { cancelled: false, qtyDelta: -1, noteChanged: false });
  assert.deepEqual(sinceFired(line(f, 2)!), { cancelled: true, qtyDelta: 0, noteChanged: false });
  const n = foldOrder(SALE, [...base, env('B', 1, noted(1, 'No onion', 30))]);
  assert.deepEqual(sinceFired(line(n, 1)!), { cancelled: false, qtyDelta: 0, noteChanged: true });
  assert.deepEqual(sinceFired(line(foldOrder(SALE, base), 1)!), { cancelled: false, qtyDelta: 0, noteChanged: false });
  assert.equal(sinceFired(line(foldOrder(SALE, [env('A', 1, add(1, 3, 0))]), 1)!), null);
  // Rule 2: what sits on a voided sale is gone too, which the fold alone cannot see (`order.voided` is not folded).
  const b = foldOrder(SALE, base);
  assert.deepEqual(sinceFired(line(b, 1)!, 3), { cancelled: true, qtyDelta: -3, noteChanged: false });
  assert.deepEqual(sinceFired(line(b, 1)!, 1), { cancelled: false, qtyDelta: -1, noteChanged: false }, 'part of it voided');
});

test('kitchen board: a line is on it from the fire until ready or served, cancelled or not', () => {
  const fired = { round: 1, at: sec(10), by: uid(90), qty: 1, note: null };
  assert.equal(onBoard({ fired: null, startedAt: null, readyAt: null, servedAt: null }), false);
  assert.equal(onBoard({ fired, startedAt: null, readyAt: null, servedAt: null }), true);
  assert.equal(onBoard({ fired, startedAt: sec(11), readyAt: null, servedAt: null }), true, 'cooking');
  assert.equal(onBoard({ fired, startedAt: null, readyAt: sec(12), servedAt: null }), false);
  assert.equal(onBoard({ fired, startedAt: null, readyAt: null, servedAt: sec(12) }), false, 'served before the kitchen bumped');
});

test('kitchen fold: start and serve are first-wins; ready and recall toggle in time order; a second bump keeps the first', () => {
  const base = [env('A', 1, add(1, 1, 0)), env('A', 2, fire(1, [[1, 1, null]], 10))];
  const p = (xs: OrderEnvelope[]) => line(foldOrder(SALE, [...base, ...xs]), 1)!.prep;
  assert.equal(p([env('K', 1, step('kitchen.line_started', 1, 20)), env('K', 2, step('kitchen.line_started', 1, 25))]).startedAt, sec(20));
  assert.equal(p([env('K', 1, step('kitchen.line_ready', 1, 30)), env('L', 1, step('kitchen.line_ready', 1, 31))]).readyAt, sec(30), 'rule 4');
  assert.equal(p([env('K', 1, step('kitchen.line_ready', 1, 30)), env('K', 2, step('kitchen.line_recalled', 1, 40))]).readyAt, null);
  const again = [env('K', 1, step('kitchen.line_ready', 1, 30)), env('K', 2, step('kitchen.line_recalled', 1, 40)), env('K', 3, step('kitchen.line_ready', 1, 50))];
  assert.equal(p(again).readyAt, sec(50));
  assert.equal(p([again[2]!, again[0]!, again[1]!]).readyAt, sec(50), 'arrival order does not matter');
  assert.equal(p([env('K', 1, step('kitchen.line_recalled', 1, 25))]).readyAt, null, 'a recall of a line not ready changes nothing');
  assert.equal(p([env('W', 1, step('order.line_served', 1, 60)), env('C', 1, step('order.line_served', 1, 70))]).servedAt, sec(60));
});

test('kitchen rule 2: prep on a removed line still folds (the food exists); prep for a line never added is an orphan', () => {
  const f = foldOrder(SALE, [env('A', 1, add(1, 1, 0)), env('A', 2, fire(1, [[1, 1, null]], 10)), env('B', 1, remove(1, 20)), env('K', 1, step('kitchen.line_ready', 1, 30))]);
  assert.equal(line(f, 1)!.prep.readyAt, sec(30));
  assert.equal(orderTotals(f).total, 0, 'prep never makes money');
  assert.deepEqual(foldOrder(SALE, [env('K', 1, step('kitchen.line_ready', 9, 30))]).anomalies, [{ kind: 'orphan', lineId: uid(109) }]);
});

test('add-merge rule: only into a live, unfired line of the same item with the same note', () => {
  const f = foldOrder(SALE, [env('A', 1, add(1, 1, 0)), env('A', 2, addNoted(2, 1, 1, 'No onion')), env('A', 3, add(3, 1, 2)),
    env('A', 4, fire(1, [[3, 1, null]], 5)), env('A', 5, add(4, 1, 3)), env('A', 6, remove(4, 6))]);
  const [l1, l2, l3, l4] = [1, 2, 3, 4].map((n) => line(f, n)!);
  assert.ok(mergesInto(l1!, uid(201), null));
  assert.ok(!mergesInto(l1!, uid(202), null), 'another item');
  assert.ok(!mergesInto(l1!, uid(201), 'No onion'), 'a noted add into an unnoted line');
  assert.ok(!mergesInto(l2!, uid(202), null), 'an unnoted add into a noted line');
  assert.ok(!mergesInto(l2!, uid(202), 'Less oil'), 'a different note');
  assert.ok(mergesInto(l2!, uid(202), 'No onion'));
  assert.ok(!mergesInto(l3!, uid(203), null), 'a fired line');
  assert.ok(!mergesInto(l4!, uid(204), null), 'a removed line');
});

test('recall window: two minutes after the ready, by device time', () => {
  assert.ok(inRecallWindow(sec(0), sec(120)));
  assert.ok(!inRecallWindow(sec(0), sec(121)));
});

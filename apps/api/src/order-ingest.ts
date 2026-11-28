// Running orders on the server (phase 12, PLAN D15 and D18; docs/phase12-plan.md "Step 4 notes").
//
// One table visit is a ROOT sale (opened by `order.opened`) plus any sales split off it for lines that arrived after a
// payment; all share `sale.order_root_id`. The server never edits lines event by event: after every order event it
// folds ALL the visit's applied order events with the shared `foldOrder` and rewrites the visit's one open sale to
// match (`openLines`). So the server's rows are the fold by construction, whatever order the events arrived in.
//
// A line with a row on a paid (or void) sale is settled: changing or removing it afterwards is refused `already_paid`
// (or `sale_void`). Every change to one visit happens under a lock on its root row, whichever device sends it.
//
// Kitchen prep (phase 13, docs/kitchen-display-plan.md rules 1 to 6) is `applyLineStep`: fire, start, ready, recall,
// serve and note. It never touches money; the sale_line prep columns are the fold's, written by `writeLineState`.
import type pg from 'pg';
import {
  checkPayment, discountOverCap, exclusiveLine, foldOrder, inRecallWindow, onBoard, ONLINE_COOKING, openLines, orderTotals, OrderEvent, ORDER_EVENT_TYPES, paise, UNFIRED,
  type ClosedLine, type FoldedLine, type GstRounding, type OrderEnvelope, type OrderFold, type OrderOpened, type PaymentTaken, type TradingSettings,
} from '@pos/shared';
import { audit } from './audit.js';
import type { DevicePrincipal, Envelope } from './ingest.js';
import { Defer, Reject } from './sync-outcome.js';
import { TABLET_ROLES } from './scope.js';
import { KITCHEN_EVENT_TYPES, ONLINE_ORDER_SQL, onlineEnvelopes, type OnlineRow } from './online-kitchen.js';
import { moveOrder } from './routes/online.js';

const SKEW_MS = 5 * 60_000;
const MODES: GstRounding[] = ['half_up', 'up', 'down'];
const STEPS = [0, 10, 50, 100] as const;

/** The prep events of `applyLineStep`; every other order event but the opening is `applyOrderChange`'s. */
const STEP_TYPES = ['order.fired', 'kitchen.line_started', 'kitchen.line_ready', 'kitchen.line_recalled', 'order.line_served', 'order.line_noted'] as const;
export type LineStep = Extract<OrderEvent, { type: (typeof STEP_TYPES)[number] }>;
type LineEvent = Exclude<OrderEvent, OrderOpened | LineStep>;
export const isLineStep = (ev: { type: string }): ev is LineStep => (STEP_TYPES as readonly string[]).includes(ev.type);
type PaymentV2 = Extract<PaymentTaken, { schemaVersion: 2 }>;

// Whose name an event may carry: who signs in on a tablet of the kind that may send it (ingest.ts lets start, ready and
// recall come only from a kitchen tablet). A manager does not sign in on a tablet, so a manager fixing a stuck ticket
// needs a route of its own, later.
const TILL = TABLET_ROLES.till;
const KITCHEN = TABLET_ROLES.kitchen;

/** D18: anyone who signs in on a tablet here (cashier or waiter) may change an open order, on any of its devices. */
async function worksHere(c: pg.PoolClient, outletId: string, userId: string, roles: readonly string[] = TILL): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM app_user u JOIN user_outlet uo ON uo.user_id = u.id
      WHERE u.id = $1 AND uo.outlet_id = $2 AND u.role = ANY($3::text[])`, [userId, outletId, roles]);
  return !!r.rowCount;
}

async function checkTable(c: pg.PoolClient, outletId: string, tableId: string): Promise<void> {
  const r = await c.query('SELECT 1 FROM dining_table WHERE id = $1 AND outlet_id = $2 AND deleted_at IS NULL', [tableId, outletId]);
  if (!r.rowCount) throw new Reject('unknown_table');
}

export async function applyOrderOpened(
  c: pg.PoolClient, p: DevicePrincipal, e: Envelope, ev: OrderOpened,
  businessDay: (date: string) => Promise<{ id: string; closed: boolean }>,
): Promise<void> {
  if (!(await worksHere(c, p.outletId, ev.createdBy))) throw new Reject('unknown_user');
  if ((await c.query('SELECT 1 FROM sale WHERE id = $1', [ev.saleId])).rowCount) {
    // A re-queued copy (new seq, same payload) opens the same order: nothing to do. Anything else claiming the id is refused.
    const same = await c.query(
      `SELECT 1 FROM sync_event WHERE entity_id = $1 AND type = 'order.opened' AND outcome = 'applied' AND payload = $2::jsonb`,
      [ev.saleId, JSON.stringify(e.payload)]);
    if (same.rowCount) return;
    throw new Reject('sale_exists');
  }
  await checkTable(c, p.outletId, ev.tableId);

  const flags: string[] = [];
  if (new Date(ev.createdAtDevice).getTime() > Date.now() + SKEW_MS) flags.push('clock_ahead');
  const day = await businessDay(ev.businessDate);
  if (day.closed) flags.push('late_arrival');
  // Two open orders on one table (two devices, both offline) are allowed and flagged, never refused (phase 12 invariant).
  const busy = await c.query(`SELECT 1 FROM sale WHERE table_id = $1 AND status = 'open' AND outlet_id = $2`, [ev.tableId, p.outletId]);
  if (busy.rowCount) flags.push('table_shared');

  await c.query(
    `INSERT INTO sale (id, tenant_id, outlet_id, business_day_id, business_date, device_id, created_by, table_id, order_root_id, channel, status,
                       device_seq, menu_version, subtotal_paise, tax_paise, round_off_paise, total_paise, created_at_device, flags)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$1,'counter','open',$9,$10,0,0,0,0,$11,$12)`,
    [ev.saleId, p.tenantId, p.outletId, day.id, ev.businessDate, p.deviceId, ev.createdBy, ev.tableId, e.seq, ev.menuVersion, ev.createdAtDevice, flags]);
}

interface Visit { rootId: string; rootStatus: string }

/**
 * The visit an event names (by its root or by a split), with the root locked. Not here yet: wait, unless its opening was
 * turned away. Any device of the sale's outlet may send order events (D18); another outlet's may not.
 */
async function visitOf(c: pg.PoolClient, p: DevicePrincipal, saleId: string): Promise<Visit> {
  const t = (await c.query('SELECT outlet_id, order_root_id FROM sale WHERE id = $1', [saleId])).rows[0];
  if (!t) {
    const refused = await c.query(`SELECT 1 FROM sync_event WHERE entity_id = $1 AND type = 'order.opened' AND outcome = 'rejected'`, [saleId]);
    if (refused.rowCount) throw new Reject('sale_rejected');
    throw new Defer();
  }
  if (!t.order_root_id) throw new Reject('not_an_order');
  if (t.outlet_id !== p.outletId) throw new Reject('wrong_outlet');
  const root = (await c.query('SELECT status FROM sale WHERE id = $1 FOR UPDATE', [t.order_root_id])).rows[0];
  return { rootId: t.order_root_id, rootStatus: root.status };
}

/** Every applied order event of the visit, renamed to the root so they fold as one order. */
async function visitEvents(c: pg.PoolClient, rootId: string): Promise<OrderEnvelope[]> {
  const r = await c.query(
    `SELECT device_id, seq::text AS seq, payload FROM sync_event
      WHERE entity_id IN (SELECT id FROM sale WHERE order_root_id = $1) AND outcome = 'applied' AND type = ANY($2::text[])`, [rootId, ORDER_EVENT_TYPES]);
  return r.rows.map((x) => ({ deviceId: x.device_id, seq: Number(x.seq), payload: { ...OrderEvent.parse(x.payload), saleId: rootId } }));
}

async function closedLines(c: pg.PoolClient, rootId: string): Promise<(ClosedLine & { status: string })[]> {
  const r = await c.query(
    `SELECT l.line_id AS "lineId", l.qty, l.removed_at IS NOT NULL AS removed, s.status
       FROM sale_line l JOIN sale s ON s.id = l.sale_id WHERE s.order_root_id = $1 AND s.status <> 'open'`, [rootId]);
  return r.rows;
}

/** A line whose add was turned away will never arrive: an event that needs it is refused rather than left waiting forever. */
async function lineRefused(c: pg.PoolClient, rootId: string, lineIds: readonly string[]): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM sync_event WHERE entity_id IN (SELECT id FROM sale WHERE order_root_id = $1)
        AND type = 'order.line_added' AND outcome = 'rejected' AND payload->>'lineId' = ANY($2::text[]) LIMIT 1`, [rootId, lineIds]);
  return !!r.rowCount;
}

const appendFlags = `flags || ARRAY(SELECT unnest($2::text[]) EXCEPT SELECT unnest(flags))`;

/**
 * Rewrites the visit's one open sale to hold exactly `openLines(fold, closed)`, with money from the same totals() the
 * tablet uses. No open sale and something to hold: a split is created on the order's table, flagged `late_lines`.
 */
async function writeOpen(c: pg.PoolClient, p: DevicePrincipal, rootId: string, fold: OrderFold, s: TradingSettings, flags: string[]): Promise<void> {
  const lines = openLines(fold, await closedLines(c, rootId));
  let openId = (await c.query(`SELECT id FROM sale WHERE order_root_id = $1 AND status = 'open'`, [rootId])).rows[0]?.id as string | undefined;
  if (!openId) {
    if (!lines.length) return;
    openId = crypto.randomUUID();
    await c.query(
      `INSERT INTO sale (id, tenant_id, outlet_id, business_day_id, business_date, device_id, created_by, table_id, order_root_id, channel, status,
                         menu_version, subtotal_paise, tax_paise, round_off_paise, total_paise, created_at_device, flags)
       SELECT $1, tenant_id, outlet_id, business_day_id, business_date, device_id, created_by, $3, id, 'counter', 'open',
              menu_version, 0, 0, 0, 0, created_at_device, ARRAY['late_lines'] FROM sale WHERE id = $2`,
      [openId, rootId, fold.tableId]);
    await audit(c, { tenantId: p.tenantId, actorKind: 'device', actorId: p.deviceId, action: 'order.split', entity: 'sale', entityId: openId,
      detail: { root: rootId, lines: lines.map((l) => ({ lineId: l.lineId, qty: l.qty })) } });
  }

  await c.query('DELETE FROM sale_line WHERE sale_id = $1 AND NOT (line_id = ANY($2::uuid[]))', [openId, lines.map((l) => l.lineId)]);
  for (const l of lines) {
    const a = exclusiveLine(l.unitPaise, l.qty, l.gstRateBp, s.gstRounding);
    await c.query(
      `INSERT INTO sale_line (tenant_id, sale_id, line_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, line_total_paise, tax_paise,
                              added_by, added_at, removed_by, removed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (sale_id, line_id) DO UPDATE SET qty = EXCLUDED.qty, line_total_paise = EXCLUDED.line_total_paise, tax_paise = EXCLUDED.tax_paise,
              removed_by = EXCLUDED.removed_by, removed_at = EXCLUDED.removed_at
        WHERE (sale_line.qty, sale_line.tax_paise, sale_line.removed_by, sale_line.removed_at)
              IS DISTINCT FROM (EXCLUDED.qty, EXCLUDED.tax_paise, EXCLUDED.removed_by, EXCLUDED.removed_at)`,
      [p.tenantId, openId, l.lineId, l.itemId, l.name, l.unitPaise, l.gstRateBp, l.qty, a.net, a.tax, l.addedBy, l.addedAt, l.removedBy, l.removedAt]);
  }
  const t = orderTotals({ ...fold, lines }, s);
  await c.query(
    `UPDATE sale SET subtotal_paise = $3, tax_paise = $4, round_off_paise = $5, total_paise = $6, table_id = $7, flags = ${appendFlags} WHERE id = $1`,
    [openId, flags, t.subtotal, t.tax, t.roundOff, t.total, fold.tableId]);
}

/**
 * `order.line_added`, `order.line_changed`, `order.line_removed`, `order.moved`, `order.discount_set`. A saved discount is
 * stored as its event only (docs/discounts-plan.md step 4): the open sale's money stays before it, since the payment fixes
 * the discount. Rewriting the open sale still bumps the visit, so other tablets pull the event.
 */
export async function applyOrderChange(c: pg.PoolClient, p: DevicePrincipal, e: Envelope, ev: LineEvent, s: TradingSettings): Promise<void> {
  const v = await visitOf(c, p, ev.saleId);
  if (v.rootStatus === 'void') throw new Reject('sale_void');
  if (!(await worksHere(c, p.outletId, ev.by))) throw new Reject('unknown_user');
  if (ev.type === 'order.discount_set') {
    // Whoever may take the payment may give the discount: a cashier (the tablet shows Pay to cashiers only).
    const role = (await c.query('SELECT role FROM app_user WHERE id = $1', [ev.by])).rows[0]?.role;
    if (role !== 'cashier') throw new Reject('not_a_cashier');
    // Set on a sale that is no longer the visit's open one (paid, or voided, first): nothing left to discount.
    const open = (await c.query(`SELECT id FROM sale WHERE order_root_id = $1 AND status = 'open'`, [v.rootId])).rows[0]?.id;
    if (open !== ev.onSaleId) throw new Reject('not_open');
  }

  const flags: string[] = [];
  if (Date.parse(ev.at) > Date.now() + SKEW_MS) flags.push('clock_ahead');
  if (ev.type === 'order.line_added') {
    const item = (await c.query(
      `SELECT i.deleted_at IS NOT NULL OR COALESCE(NOT oi.available, false) AS unavailable
         FROM item i LEFT JOIN outlet_item oi ON oi.item_id = i.id AND oi.outlet_id = $2 WHERE i.id = $1`, [ev.itemId, p.outletId])).rows[0];
    if (!item) throw new Reject('unknown_item');
    if (item.unavailable) flags.push('sold_unavailable'); // accepted: the food may already be on the table
    if (ev.qty > s.maxLineQty) flags.push('over_qty_cap');
  }
  if (ev.type === 'order.moved') {
    await checkTable(c, p.outletId, ev.tableId);
    if (!(await c.query(`SELECT 1 FROM sale WHERE order_root_id = $1 AND status = 'open'`, [v.rootId])).rowCount) throw new Reject('not_open');
  }

  const fold = foldOrder(v.rootId, [...(await visitEvents(c, v.rootId)), { deviceId: p.deviceId, seq: e.seq, payload: { ...ev, saleId: v.rootId } }]);
  if (ev.type === 'order.line_added') {
    // Two different lines under one id: keep the first, refuse the second (the fold would otherwise pick by clock).
    if (fold.anomalies.some((a) => a.kind === 'line_conflict' && a.lineId === ev.lineId)) throw new Reject('line_conflict');
  } else if (ev.type !== 'order.moved' && ev.type !== 'order.discount_set') {
    if (!fold.lines.some((l) => l.lineId === ev.lineId)) {
      if (await lineRefused(c, v.rootId, [ev.lineId])) throw new Reject('line_rejected');
      throw new Defer('line_not_yet_received');
    }
    const settled = (await closedLines(c, v.rootId)).filter((r) => r.lineId === ev.lineId);
    if (settled.some((r) => r.status === 'paid' || r.status === 'refunded')) throw new Reject('already_paid');
    if (settled.length) throw new Reject('sale_void');
  }
  await writeOpen(c, p, v.rootId, fold, s, flags);
  await writeLineState(c, v.rootId, fold);
}

/**
 * Copies each line's note and prep from the fold onto every row of it in the visit (a line may have a row on a paid sale
 * and one for its excess on a split). The fold stays the truth; the columns serve queries and reports. Writes only the
 * rows that differ, and returns how many it wrote. The 0004 line guard lets these columns move on a closed sale's lines.
 * `rootId` may also be an online sale (step 6), which is its own visit: no sale has it as its root.
 */
async function writeLineState(c: pg.PoolClient, rootId: string, fold: OrderFold): Promise<number> {
  const ls = fold.lines;
  const r = await c.query(
    `UPDATE sale_line l SET note = x.note, fired_round = x.round, started_at = x.started, ready_at = x.ready, served_at = x.served
       FROM unnest($2::uuid[], $3::text[], $4::int[], $5::timestamptz[], $6::timestamptz[], $7::timestamptz[]) AS x(line_id, note, round, started, ready, served)
      WHERE l.line_id = x.line_id AND l.sale_id IN (SELECT id FROM sale WHERE order_root_id = $1 OR id = $1)
        AND (l.note, l.fired_round, l.started_at, l.ready_at, l.served_at) IS DISTINCT FROM (x.note, x.round, x.started, x.ready, x.served)`,
    [rootId, ls.map((l) => l.lineId), ls.map((l) => l.note), ls.map((l) => l.prep.fired?.round ?? null),
     ls.map((l) => l.prep.startedAt), ls.map((l) => l.prep.readyAt), ls.map((l) => l.prep.servedAt)]);
  return r.rowCount ?? 0;
}

/**
 * Fire, start, ready, recall, serve and note (docs/kitchen-display-plan.md, rules 1 to 6). None of them changes money,
 * totals or receipt numbers. Returns 'duplicate' for an event that finds the line already so (a second bump of a ready
 * line, rule 4; a re-queued copy of a fire): success for its sender, and recorded like any applied event.
 */
export async function applyLineStep(c: pg.PoolClient, p: DevicePrincipal, e: Envelope, ev: LineStep): Promise<'duplicate' | undefined> {
  const kitchen = ev.type.startsWith('kitchen.');
  // Step 6: an online order has no order events and no visit; the kitchen works it as a visit of its own whose events are
  // its base plus the kitchen's (online-kitchen.ts). A till's fire, serve or note on it stays `not_an_order`.
  const online = kitchen ? await onlineOrderOf(c, p, ev.saleId) : null;
  const v: Visit = online ? { rootId: ev.saleId, rootStatus: online.void ? 'void' : 'open' } : await visitOf(c, p, ev.saleId);
  const ids = ev.type === 'order.fired' ? ev.lines.map((l) => l.lineId) : [ev.lineId];
  if (!kitchen) {
    // Rule 2 is for the kitchen's word on food that exists. Nobody sends, serves or notes a line of a voided sale.
    const dead = await c.query(
      `SELECT 1 FROM sale_line l JOIN sale s ON s.id = l.sale_id WHERE s.order_root_id = $1 AND l.line_id = ANY($2::uuid[])
        GROUP BY l.line_id HAVING bool_and(s.status = 'void') LIMIT 1`, [v.rootId, ids]);
    if (v.rootStatus === 'void' || dead.rowCount) throw new Reject('sale_void');
  }
  if (!(await worksHere(c, p.outletId, ev.by, kitchen ? KITCHEN : TILL))) throw new Reject(kitchen ? 'not_kitchen' : 'unknown_user');

  const events = online ? onlineEnvelopes(online) : await visitEvents(c, v.rootId);
  const before = foldOrder(v.rootId, events);
  const byId = new Map(before.lines.map((l) => [l.lineId, l]));
  if (ids.some((id) => !byId.has(id))) {
    if (online) throw new Reject('unknown_line'); // an online order's lines all exist from its creation
    if (await lineRefused(c, v.rootId, ids)) throw new Reject('line_rejected');
    throw new Defer('line_not_yet_received');
  }
  const line = byId.get(ids[0]!)!;
  if (kitchen && !line.prep.fired) throw new Reject('not_fired'); // the kitchen is only ever shown fired lines
  // The platform has been told the order is ready (or it is closed): the kitchen cannot take a ready back any more.
  if (online && ev.type === 'kitchen.line_recalled' && !ONLINE_COOKING.includes(online.status)) throw new Reject('online_moved_on');

  let duplicate = false;
  switch (ev.type) {
    case 'order.fired':
      if (ids.some((id) => byId.get(id)!.prep.fired)) {
        // A line is fired once. A re-queued copy of this very send (new seq, same payload) is the same send.
        const same = await c.query(
          `SELECT 1 FROM sync_event WHERE entity_id = $1 AND type = 'order.fired' AND outcome = 'applied' AND payload = $2::jsonb`,
          [ev.saleId, JSON.stringify(e.payload)]);
        if (!same.rowCount) throw new Reject('already_fired');
        duplicate = true;
      } else {
        await c.query(
          `INSERT INTO order_fire (id, tenant_id, sale_id, round, fired_at, fired_by, device_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [e.eventId, p.tenantId, v.rootId, ev.round, ev.at, ev.by, p.deviceId]);
      }
      break;
    case 'kitchen.line_started': duplicate = line.prep.startedAt !== null; break;
    case 'kitchen.line_ready': duplicate = line.prep.readyAt !== null; break; // rule 4: first bump wins
    case 'kitchen.line_recalled':
      duplicate = line.prep.readyAt === null;
      if (line.prep.readyAt && !inRecallWindow(line.prep.readyAt, ev.at)) throw new Reject('recall_too_late');
      break;
    case 'order.line_served': duplicate = line.prep.servedAt !== null; break;
    case 'order.line_noted': duplicate = (ev.note === '' ? null : ev.note) === line.note; break;
  }

  const after = foldOrder(v.rootId, [...events, { deviceId: p.deviceId, seq: e.seq, payload: { ...ev, saleId: v.rootId } }]);
  // A line write comes with a sale write (0004, order_visit): touch the root so other tablets pull the change.
  if (await writeLineState(c, v.rootId, after)) await c.query('UPDATE sale SET flags = flags WHERE id = $1', [v.rootId]);
  if (online && !duplicate) await moveOnline(c, p, online, ev, after);
  return duplicate ? 'duplicate' : undefined;
}

/** The online order of sale `saleId`, locked, or null when the sale is not one. Another outlet's is refused. */
async function onlineOrderOf(c: pg.PoolClient, p: DevicePrincipal, saleId: string): Promise<OnlineRow | null> {
  const o = (await c.query('SELECT outlet_id FROM online_order WHERE sale_id = $1 FOR UPDATE', [saleId])).rows[0];
  if (!o) return null;
  if (o.outlet_id !== p.outletId) throw new Reject('wrong_outlet');
  return (await c.query(ONLINE_ORDER_SQL, [saleId, KITCHEN_EVENT_TYPES])).rows[0];
}

/**
 * What the kitchen's step means for the platform (step 6), through the existing lifecycle (moveOrder: the guard table,
 * the event row, the audit row, the outbox message). The first start: accepted to preparing. The last ready, when nothing
 * of the order is waiting any more: on to ready. A step on an order the counter already moved on, or cancelled, moves nothing.
 */
async function moveOnline(c: pg.PoolClient, p: DevicePrincipal, o: OnlineRow, ev: LineStep, after: OrderFold): Promise<void> {
  const to = ev.type === 'kitchen.line_started' && o.status === 'accepted' ? 'preparing'
    : ev.type === 'kitchen.line_ready' && ONLINE_COOKING.includes(o.status) && !after.lines.some((l) => onBoard(l.prep)) ? 'ready'
    : null;
  if (!to) return;
  const m = await moveOrder(c, { tenantId: p.tenantId, userId: ev.by, deviceId: p.deviceId }, [p.outletId], o.id, to, {});
  // The status was read under the row lock (onlineOrderOf), so the move cannot be refused here.
  if (m.kind !== 'ok') throw new Error(`online order ${o.id}: ${to} refused (${m.kind})`);
}

/** Locks the root of an order sale before the sale itself, so a payment and a line event never wait on each other in turn. */
export async function lockVisit(c: pg.PoolClient, rootId: string): Promise<void> {
  await c.query('SELECT 1 FROM sale WHERE id = $1 FOR UPDATE', [rootId]);
}

const variants = (s: TradingSettings): TradingSettings[] =>
  [s, ...MODES.flatMap((m) => STEPS.map((b) => ({ ...s, gstRounding: m, billRoundTo: b })))];

const toFolded = (r: Record<string, any>): FoldedLine => ({
  lineId: r.line_id, itemId: r.item_id, name: r.name_snapshot, unitPaise: paise(Number(r.unit_price_paise)), gstRateBp: r.gst_rate_bp,
  qty: r.qty, addedBy: r.added_by, addedAt: r.added_at?.toISOString?.() ?? r.added_at,
  removedBy: r.removed_by, removedAt: r.removed_at ? (r.removed_at.toISOString?.() ?? r.removed_at) : null,
  note: r.note, prep: UNFIRED, // a payment is checked on money only; prep never takes part
});

/**
 * A v2 payment against the open sale it names: the payment wins (docs/phase12-plan.md). The sale's lines become exactly the
 * paid lines at the paid quantities (a line another device removed or lowered first is paid as listed, and audited); lines
 * the payment did not cover leave this sale, and `settleVisit` puts them on a split. Returns the flags for the sale.
 */
export async function payOrder(c: pg.PoolClient, p: DevicePrincipal, saleId: string, rootId: string, ev: PaymentV2, s: TradingSettings): Promise<string[]> {
  const rows = (await c.query(
    `SELECT line_id, item_id, name_snapshot, unit_price_paise, gst_rate_bp, qty, added_by, added_at, removed_by, removed_at, note
       FROM sale_line WHERE sale_id = $1`, [saleId])).rows;
  const view: OrderFold = { saleId, opened: null, tableId: null, lines: rows.map(toFolded), discount: null, anomalies: [] };

  const tries = variants(s);
  let check = checkPayment(view, ev.lines, ev.totalPaise, tries[0], ev.discount);
  if (check.kind === 'defer') {
    // Not on this sale. Settled on another sale of the visit, or turned away: never payable here. Otherwise not arrived yet.
    const fold = foldOrder(rootId, await visitEvents(c, rootId));
    for (const id of check.missing) {
      if (fold.lines.some((l) => l.lineId === id)) throw new Reject('line_not_on_sale');
      if (await lineRefused(c, rootId, [id])) throw new Reject('line_rejected');
    }
    throw new Defer('line_not_yet_received');
  }
  // The tablet may have totalled under settings the manager has since changed: accept any consistent rounding, and flag it.
  let used = 0;
  for (let i = 1; check.kind === 'mismatch' && i < tries.length; i++) {
    const next = checkPayment(view, ev.lines, ev.totalPaise, tries[i], ev.discount);
    if (next.kind === 'ok') { check = next; used = i; }
  }
  if (check.kind === 'bad_discount') throw new Reject('discount_invalid');
  if (check.kind !== 'ok') throw new Reject('payment_total_mismatch');

  for (const [i, l] of check.paid.entries()) {
    const a = check.totals.lines[i]!;
    await c.query(
      `UPDATE sale_line SET qty = $3, line_total_paise = $4, discount_paise = $5, tax_paise = $6, removed_by = NULL, removed_at = NULL
        WHERE sale_id = $1 AND line_id = $2`,
      [saleId, l.lineId, l.qty, a.net, a.discount, a.tax]);
  }
  // Live lines the payment did not name leave this sale (removed ones stay, as the history of what was taken off).
  await c.query('DELETE FROM sale_line WHERE sale_id = $1 AND removed_at IS NULL AND NOT (line_id = ANY($2::uuid[]))', [saleId, check.paid.map((l) => l.lineId)]);
  const t = check.totals;
  await c.query(
    `UPDATE sale SET subtotal_paise = $2, discount_paise = $3, discount_bp = $4, discount_reason = $5, tax_paise = $6, round_off_paise = $7, total_paise = $8
      WHERE id = $1`,
    [saleId, t.subtotal, t.discount, ev.discount?.kind === 'percent' ? ev.discount.value : null, ev.discount?.reason ?? null, t.tax, t.roundOff, t.total]);

  for (const o of check.overridden) {
    await audit(c, { tenantId: p.tenantId, actorKind: 'device', actorId: p.deviceId, action: 'order.payment_overrode', entity: 'sale', entityId: saleId,
      detail: { lineId: o.lineId, kind: o.kind, foldQty: o.foldQty, paidQty: ev.lines.find((l) => l.lineId === o.lineId)!.qty } });
  }
  const flags: string[] = [];
  if (used !== 0) flags.push('settings_differ');
  if (check.overridden.length) flags.push('payment_overrode');
  // The cap in force now; the tablet may have paid offline under an older one. The payment stands (docs/discounts-plan.md).
  if (ev.discount && discountOverCap(t.subtotal, ev.discount, s.discountMaxBp)) flags.push('over_discount_cap');
  return flags;
}

/** After a payment: whatever the visit holds that no closed sale took goes on its open sale (a new `late_lines` split). */
export async function settleVisit(c: pg.PoolClient, p: DevicePrincipal, rootId: string, s: TradingSettings): Promise<void> {
  const fold = foldOrder(rootId, await visitEvents(c, rootId));
  await writeOpen(c, p, rootId, fold, s, []);
  await writeLineState(c, rootId, fold); // a split's new rows carry their line's note and prep
}

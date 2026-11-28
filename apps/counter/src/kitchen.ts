// The kitchen board's store, on a tablet enrolled to a kitchen counter (phase 13 step 5, docs/kitchen-display-plan.md).
// What the board shows is the shared fold of the events the server sent (`kitchenVisits`) plus this tablet's own kept
// events (`orderEvents`, written with the outbox row in one transaction by `write`), the same construction as a till's
// orders (order.ts). The kitchen only ever writes `kitchen.line_started|ready|recalled`; the server refuses anything else
// from a kitchen tablet (ingest `wrong_device_kind`) and checks the signer is kitchen staff of the outlet.
//
// A ticket is one round of one visit. It is on the board while one of its lines is (`onBoard`, mirror of the server's
// ON_BOARD). A line changed since it was sent (cancelled, quantity, note: `sinceFired`) flashes until the kitchen taps it;
// a cancelled line's tap clears it with a ready, which the server records as waste (rules 1 and 2).
//
// A Zomato or Swiggy order (step 6) is a row of the same table with `online` set, replaced wholesale on every pull
// (`applyOnlineOrders`); the server's last-ready move tells the platform, so its readies cannot be recalled after that.
import { foldOrder, inRecallWindow, lineStage, onBoard, ONLINE_COOKING, sinceFired, OrderEvent, ORDER_SCHEMA_VERSION, type FoldedLine, type LineStage, type OrderEnvelope } from '@pos/shared';
import { db, type DeviceInfo, type KitchenVisitRow, type OnlineTicket } from './db.ts';
import { stamp, write } from './order.ts';
import type { Actor } from './sale.ts';

/** A visit as `/sync/orders` sends it to a kitchen tablet. `events` null: nothing of it is waiting in the kitchen. */
export interface PulledKitchenVisit {
  rootId: string;
  version: number;
  events: { deviceId: string; seq: number; payload: unknown }[] | null;
  voided: { lineId: string; qty: number }[] | null;
}

/**
 * A Zomato or Swiggy order on the board (step 6), as the kitchen pull sends it: the whole list on every pull, not by cursor.
 * `events` are the server's base for the order (its lines and the fire of its accept) and the kitchen's applied events.
 */
export interface PulledOnlineOrder {
  rootId: string;
  events: NonNullable<PulledKitchenVisit['events']>;
  voided: { lineId: string; qty: number }[];
  online: OnlineTicket;
}

/** How many bumped tickets the Recall strip offers (each only while its readies are within RECALL_WINDOW_MS). */
export const RECALL_STRIP = 5;

const ROWS = () => [db.kitchenVisits, db.orderEvents, db.outbox, db.meta];

const parsed = (rootId: string, events: NonNullable<PulledKitchenVisit['events']>) =>
  events.map((e) => ({ deviceId: e.deviceId, seq: e.seq, payload: OrderEvent.parse({ ...(e.payload as object), saleId: rootId }) }));

/**
 * Applies one page of pulled visits. Call inside the transaction that also stores the cursor (sync.ts). A visit off the
 * board is kept, marked, while a recall is still possible, so a wrong bump can be undone after the server heard of it.
 */
export async function applyKitchenVisits(device: DeviceInfo, visits: readonly PulledKitchenVisit[], now = new Date()): Promise<void> {
  for (const v of visits) {
    const held = await db.kitchenVisits.get(v.rootId);
    if (!v.events) {
      if (held) await db.kitchenVisits.put({ ...held, offBoard: true });
      continue;
    }
    await db.kitchenVisits.put({
      rootId: v.rootId,
      events: parsed(v.rootId, v.events),
      voided: v.voided ?? [],
      ...(held?.seen ? { seen: held.seen } : {}),
    });
  }
  await prune(device, now);
}

/**
 * Replaces the online orders on the board with the server's list. One that is not on it any more is dropped at once, with
 * this tablet's kept events: it left because its last ready told the platform, or the counter moved it on, and neither can
 * be taken back from here (ONLINE_COOKING). Call inside a transaction, as for `applyKitchenVisits`.
 */
export async function applyOnlineOrders(list: readonly PulledOnlineOrder[]): Promise<void> {
  const keep = new Set(list.map((o) => o.rootId));
  for (const o of list) {
    const held = await db.kitchenVisits.get(o.rootId);
    await db.kitchenVisits.put({ rootId: o.rootId, events: parsed(o.rootId, o.events), voided: o.voided, online: o.online, ...(held?.seen ? { seen: held.seen } : {}) });
  }
  for (const row of await db.kitchenVisits.filter((r) => !!r.online && !keep.has(r.rootId)).toArray()) {
    await db.kitchenVisits.delete(row.rootId);
    await db.orderEvents.where('saleId').equals(row.rootId).delete();
  }
}

/** Drops visits the server took off the board once nothing on them can be recalled from here. Call inside a transaction. */
async function prune(device: DeviceInfo, now: Date): Promise<void> {
  const at = now.toISOString();
  for (const row of await db.kitchenVisits.filter((r) => !!r.offBoard).toArray()) {
    const { fold } = await folded(device, row);
    if (fold.lines.some((l) => recallable(l, at))) continue;
    await db.kitchenVisits.delete(row.rootId);
    await db.orderEvents.where('saleId').equals(row.rootId).delete();
  }
}

const recallable = (l: FoldedLine, at: string): boolean => !!l.prep.readyAt && !l.prep.servedAt && inRecallWindow(l.prep.readyAt, at);

async function folded(device: DeviceInfo, row: KitchenVisitRow) {
  const own = await db.orderEvents.where('saleId').equals(row.rootId).toArray();
  const events: OrderEnvelope[] = [...row.events, ...own.filter((e) => e.deviceId === device.deviceId)]
    .map((e) => ({ deviceId: e.deviceId, seq: e.seq, payload: { ...e.payload, saleId: row.rootId } }));
  const voidQty = new Map<string, number>();
  for (const x of row.voided) voidQty.set(x.lineId, (voidQty.get(x.lineId) ?? 0) + x.qty);
  return { fold: foldOrder(row.rootId, events), voidQty };
}

export interface BoardLine {
  lineId: string;
  itemId: string;
  name: string;
  /** What to cook now: the live quantity less any on a voided sale. */
  qty: number;
  note: string | null;
  stage: LineStage;
  /** Still waiting in the kitchen (`onBoard`). */
  waiting: boolean;
  cancelled: boolean;
  qtyDelta: number;
  noteChanged: boolean;
  /** Changed since it was sent and not yet acknowledged here: the board flashes it. A cancelled line flashes until cleared. */
  flashing: boolean;
  /** A ready the kitchen may still take back (RECALL_WINDOW_MS). */
  recallable: boolean;
}
/**
 * One send of one visit. `key` names the send (round, time, sender), not the round alone: two tablets sending offline may
 * both number theirs round 2, and those are two tickets (order.ts `sendOrder`).
 */
export interface Ticket {
  key: string; rootId: string; round: number; tableId: string | null; firedAt: string; lastReadyAt: string | null; lines: BoardLine[];
  /** A Zomato or Swiggy order (step 6); its ticket shows the platform and order number, and counts down to `readyBy`. */
  online: OnlineTicket | null;
}

/** What a change looks like, so one tap acknowledges exactly the change on screen; a later change flashes again. */
const changeKey = (c: { cancelled: boolean; qtyDelta: number; noteChanged: boolean }, note: string | null) =>
  `${c.cancelled ? 'x' : ''}|${c.qtyDelta}|${c.noteChanged ? note ?? '' : ''}`;

function boardLine(l: FoldedLine, voidQty: number, seen: Record<string, string> | undefined, at: string): BoardLine {
  const c = sinceFired(l, voidQty)!;
  const changed = c.cancelled || c.qtyDelta !== 0 || c.noteChanged;
  const waiting = onBoard(l.prep);
  return {
    lineId: l.lineId, itemId: l.itemId, name: l.name, qty: Math.max(0, l.qty - voidQty), note: l.note, stage: lineStage(l.prep), waiting,
    // A cancelled line's ready is the kitchen clearing it, not food made: nothing to take back, so not offered.
    ...c, flashing: waiting && changed && (c.cancelled || seen?.[l.lineId] !== changeKey(c, l.note)), recallable: !c.cancelled && recallable(l, at),
  };
}

function ticketsOf(row: KitchenVisitRow, fold: ReturnType<typeof foldOrder>, voidQty: Map<string, number>, at: string): Ticket[] {
  const { rootId, seen } = row;
  const online = row.online ?? null;
  const sends = new Map<string, FoldedLine[]>();
  for (const l of fold.lines) {
    const f = l.prep.fired;
    if (!f) continue;
    const key = `${rootId}|${f.round}|${f.at}|${f.by}`;
    sends.set(key, [...(sends.get(key) ?? []), l]);
  }
  return [...sends].map(([key, ls]) => {
    let lines = ls.map((l) => boardLine(l, voidQty.get(l.lineId) ?? 0, seen, at));
    // An online order's last ready moves it on and tells the platform (the server refuses a recall from then on): once
    // nothing is waiting here, or the counter moved it on, its readies are final, whatever the pull last said.
    if (online && !(ONLINE_COOKING.includes(online.status) && lines.some((l) => l.waiting))) lines = lines.map((l) => ({ ...l, recallable: false }));
    return {
      key, rootId, round: ls[0]!.prep.fired!.round, tableId: fold.tableId,
      firedAt: ls[0]!.prep.fired!.at,
      lastReadyAt: ls.map((l) => l.prep.readyAt).filter((x): x is string => !!x).sort().pop() ?? null,
      lines, online,
    };
  });
}

/**
 * The board: tickets with something waiting, oldest sent first, and the Recall strip: bumped tickets whose readies can
 * still be taken back, latest first, at most RECALL_STRIP.
 */
export async function board(device: DeviceInfo, now = new Date()): Promise<{ tickets: Ticket[]; recall: Ticket[] }> {
  const at = now.toISOString();
  const all: Ticket[] = [];
  for (const row of await db.kitchenVisits.toArray()) {
    const { fold, voidQty } = await folded(device, row);
    all.push(...ticketsOf(row, fold, voidQty, at));
  }
  const tickets = all.filter((t) => t.lines.some((l) => l.waiting)).sort((a, b) => a.firedAt.localeCompare(b.firedAt) || a.round - b.round);
  const recall = all.filter((t) => !t.lines.some((l) => l.waiting) && t.lines.some((l) => l.recallable))
    .sort((a, b) => b.lastReadyAt!.localeCompare(a.lastReadyAt!)).slice(0, RECALL_STRIP);
  return { tickets, recall };
}

function checkKitchen(actor: Actor): void {
  if (actor.role !== 'kitchen') throw new Error('Only kitchen staff work the kitchen board.');
}

/** The ticket's lines as they are now, read inside the transaction (never from what the screen last drew). */
async function ticketNow(device: DeviceInfo, rootId: string, key: string, at: string) {
  const row = await db.kitchenVisits.get(rootId);
  if (!row) throw new Error('That ticket is no longer on the board.');
  const { fold, voidQty } = await folded(device, row);
  const ticket = ticketsOf(row, fold, voidQty, at).find((t) => t.key === key);
  if (!ticket) throw new Error('That ticket is no longer on the board.');
  return { row, ticket };
}

type Step = 'kitchen.line_started' | 'kitchen.line_ready' | 'kitchen.line_recalled';
const step = (device: DeviceInfo, actor: Actor, rootId: string, lineId: string, type: Step, at: string) =>
  write(device, { type, schemaVersion: ORDER_SCHEMA_VERSION, saleId: rootId, lineId, by: actor.id, at });

/**
 * One tap on a line. A changed line that is still flashing: the tap acknowledges the change (and clears a cancelled line,
 * with a ready). Otherwise it moves the line on: sent → cooking → ready, and a ready line within the recall window back.
 */
export async function tapLine(args: { device: DeviceInfo; actor: Actor; rootId: string; ticket: string; lineId: string; now?: Date }): Promise<void> {
  const { device, actor, rootId, lineId } = args;
  checkKitchen(actor);
  return db.transaction('rw', ROWS(), async () => {
    const at = await stamp(args.now ?? new Date());
    const { row, ticket } = await ticketNow(device, rootId, args.ticket, at);
    const l = ticket.lines.find((x) => x.lineId === lineId);
    if (!l) throw new Error('That line is not on this ticket.');
    if (l.flashing && l.cancelled) return step(device, actor, rootId, lineId, 'kitchen.line_ready', at);
    if (l.flashing) {
      await db.kitchenVisits.put({ ...row, seen: { ...row.seen, [lineId]: changeKey(l, l.note) } });
      return;
    }
    if (l.stage === 'sent') return step(device, actor, rootId, lineId, 'kitchen.line_started', at);
    if (l.stage === 'cooking') return step(device, actor, rootId, lineId, 'kitchen.line_ready', at);
    if (l.recallable) return step(device, actor, rootId, lineId, 'kitchen.line_recalled', at);
    throw new Error(l.stage === 'served' ? 'That line was already handed over.' : 'That ready is too old to take back.');
  });
}

/** Bump: every line of the ticket still waiting is ready (cancelled ones too: the bump is the acknowledgement). */
export async function bumpTicket(args: { device: DeviceInfo; actor: Actor; rootId: string; ticket: string; now?: Date }): Promise<void> {
  const { device, actor, rootId } = args;
  checkKitchen(actor);
  return db.transaction('rw', ROWS(), async () => {
    const at = await stamp(args.now ?? new Date());
    const { ticket } = await ticketNow(device, rootId, args.ticket, at);
    const waiting = ticket.lines.filter((l) => l.waiting);
    if (waiting.length === 0) throw new Error('Nothing on this ticket is waiting.');
    for (const l of waiting) await step(device, actor, rootId, l.lineId, 'kitchen.line_ready', at);
  });
}

/** Takes back a bumped ticket: a recall for each of its readies still within the window. */
export async function recallTicket(args: { device: DeviceInfo; actor: Actor; rootId: string; ticket: string; now?: Date }): Promise<void> {
  const { device, actor, rootId } = args;
  checkKitchen(actor);
  return db.transaction('rw', ROWS(), async () => {
    const at = await stamp(args.now ?? new Date());
    const { ticket } = await ticketNow(device, rootId, args.ticket, at);
    const back = ticket.lines.filter((l) => l.recallable);
    if (back.length === 0) throw new Error('That ticket is too old to take back.');
    for (const l of back) await step(device, actor, rootId, l.lineId, 'kitchen.line_recalled', at);
  });
}

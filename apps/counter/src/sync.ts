// Pull: the server's changes since our cursor, applied page by page. A page and the new
// cursor are written in ONE transaction, so a crash can never leave a cursor that is
// ahead of the data (which would skip rows for good).
import { db, getMeta, type DeviceInfo } from './db.ts';
import { syncLogo } from './logo.ts';
import { syncItemImages } from './itemImages.ts';
import { applyVisits, localSettings, type PulledVisit } from './order.ts';
import { applyKitchenVisits, applyOnlineOrders, type PulledKitchenVisit, type PulledOnlineOrder } from './kitchen.ts';
import { watchStream } from './stream.ts';
import { markRefused } from './refused.ts';
import { applyRefund } from './refund.ts';

// The server refused this tablet's credential (401): it was revoked, or the server no longer knows it. The app registers
// one handler that sends the user back to the set-up screen.
let rejectedHandler: (() => void) | null = null;
export function onDeviceRejected(fn: () => void): () => void {
  rejectedHandler = fn;
  return () => { if (rejectedHandler === fn) rejectedHandler = null; };
}
export function deviceRejected(): void { rejectedHandler?.(); }
function checkAuth(r: Response): void { if (r.status === 401) deviceRejected(); }

interface Change { type: string; id: string; version: number; deleted: boolean; data: Record<string, any> }

/** Events still waiting to be sent (parked rejections are not coming back, so they are not "waiting"). Day close shows it. */
export async function unsentCount(): Promise<number> {
  return db.outbox.filter((r) => !r.rejected).count();
}
async function waiting(): Promise<string> {
  return String(await unsentCount());
}

export async function pull(device: DeviceInfo): Promise<number> {
  let cursor = (await getMeta('cursor')) ?? 0;
  let applied = 0;
  for (let page = 0; page < 200; page++) {
    const r = await fetch(`/api/sync/pull?cursor=${cursor}`, {
      headers: { authorization: `Device ${device.credential}`, 'x-app-version': __APP_VERSION__, 'x-outbox-pending': await waiting() },
    });
    checkAuth(r);
    if (!r.ok) throw new Error(`pull failed: ${r.status}`);
    const j = (await r.json()) as { cursor: number; hasMore: boolean; changes: Change[] };
    await db.transaction('rw', [db.entities, db.meta, db.shifts, db.sales], async () => {
      for (const c of j.changes) {
        // This tablet's own refund, in case the route's answer never arrived (refund.ts). Not kept as an entity.
        if (c.type === 'refund') await applyRefund(c.data.saleId, [{ method: c.data.method, amountPaise: c.data.amountPaise }]);
        else if (c.type === 'shift') {
          // A manager closed this tablet's drawer. If we still think it is open, close it with their count.
          const s = await db.shifts.get(c.id);
          if (s && !s.closedAt) {
            await db.shifts.put({ ...s, closedAt: c.data.closedAt, countedCashPaise: c.data.countedCashPaise,
              closedByManager: { expectedCashPaise: c.data.expectedCashPaise, variancePaise: c.data.variancePaise } });
          } else if (s && !s.closedByManager) {
            await db.shifts.put({ ...s, closedByManager: { expectedCashPaise: c.data.expectedCashPaise, variancePaise: c.data.variancePaise } });
          }
        } else if (c.deleted) await db.entities.delete([c.type, c.id]);
        else await db.entities.put({ type: c.type, id: c.id, data: c.data });
      }
      await db.meta.put({ key: 'cursor', value: j.cursor });
      await db.meta.put({ key: 'lastPull', value: new Date().toISOString() });
    });
    applied += j.changes.length;
    cursor = j.cursor;
    if (!j.hasMore) {
      await syncLogo().catch(() => {}); // the logo is cosmetic: never let it fail a pull
      void syncItemImages(device.credential).catch(() => {}); // pictures are too, and are fetched in the background
      return applied;
    }
  }
  throw new Error('pull did not terminate');
}

/**
 * The open-orders pull (phase 12 step 7): the outlet's table visits that changed since our cursor, applied page by
 * page with the cursor in the same transaction (see `pull`). Runs one at a time: a nudge arriving during a pull
 * waits for it, so an older page can never be written over a newer one.
 */
let ordersRun: Promise<number> = Promise.resolve(0);
export function pullOrders(device: DeviceInfo): Promise<number> {
  const run = ordersRun.catch(() => 0).then(() => pullOrdersNow(device));
  ordersRun = run;
  return run;
}

async function pullOrdersNow(device: DeviceInfo): Promise<number> {
  let cursor = (await getMeta('orderCursor')) ?? 0;
  // Until a first full pass ends, this tablet holds no visits, so closed ones are of no use to it (the server skips them).
  const fresh = !(await getMeta('ordersPrimed'));
  let applied = 0;
  for (let page = 0; page < 200; page++) {
    const r = await fetch(`/api/sync/orders?cursor=${cursor}${fresh ? '&fresh=1' : ''}`, {
      headers: { authorization: `Device ${device.credential}`, 'x-app-version': __APP_VERSION__ },
    });
    checkAuth(r);
    if (!r.ok) throw new Error(`orders pull failed: ${r.status}`);
    const j = (await r.json()) as { cursor: number; hasMore: boolean; visits: PulledVisit[] | PulledKitchenVisit[]; online?: PulledOnlineOrder[] };
    const settings = await localSettings();
    // A kitchen tablet gets its board's visits, in a shape of their own (kitchen.ts), and the online orders on its board;
    // a till its outlet's open orders.
    await db.transaction('rw', [db.visits, db.kitchenVisits, db.sales, db.orderEvents, db.entities, db.meta], async () => {
      if (device.counterKind === 'kitchen') {
        await applyKitchenVisits(device, j.visits as PulledKitchenVisit[]);
        if (j.online) await applyOnlineOrders(j.online);
      } else await applyVisits(device, j.visits as PulledVisit[], settings);
      await db.meta.put({ key: 'orderCursor', value: j.cursor });
      if (!j.hasMore) await db.meta.put({ key: 'ordersPrimed', value: true });
    });
    applied += j.visits.length;
    cursor = j.cursor;
    if (!j.hasMore) return applied;
  }
  throw new Error('orders pull did not terminate');
}

/** Pulls open orders whenever the server says one at this outlet changed. Returns a function that stops it. */
export function watchOrders(device: DeviceInfo, onLive?: (live: boolean) => void): () => void {
  return watchStream('/sync/orders/stream', `Device ${device.credential}`, () => { void pullOrders(device).catch(() => {}); }, onLive, deviceRejected);
}

export interface PushSummary { sent: number; done: number; parked: number; deferred: number }
const BATCH = 50;

/**
 * Push: send the outbox in device order. An event leaves the outbox ONLY when the server says it is
 * applied or a duplicate; a lost response, a crash or a 500 therefore just means "send it again".
 * A rejected event is parked (kept, marked, not resent) and a deferred one is simply tried next time.
 */
export async function push(device: DeviceInfo): Promise<PushSummary> {
  const summary: PushSummary = { sent: 0, done: 0, parked: 0, deferred: 0 };
  const rows = (await db.outbox.orderBy('seq').toArray()).filter((r) => !r.rejected);
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const r = await fetch('/api/sync/push', {
      method: 'POST',
      headers: { authorization: `Device ${device.credential}`, 'content-type': 'application/json', 'x-app-version': __APP_VERSION__, 'x-outbox-pending': await waiting() },
      body: JSON.stringify({ events: batch.map((b) => ({ eventId: b.eventId, seq: b.seq, createdAt: b.createdAt, payload: b.payload })) }),
    });
    checkAuth(r);
    if (!r.ok) throw new Error(`push failed: ${r.status}`);
    const { results } = (await r.json()) as { results: { eventId: string; status: string; reason?: string }[] };
    const bySeq = new Map(batch.map((b) => [b.eventId, b.seq!]));
    const byId = new Map(batch.map((b) => [b.eventId, b]));
    await db.transaction('rw', db.outbox, db.meta, db.sales, async () => {
      for (const res of results) {
        const seq = bySeq.get(res.eventId);
        if (seq === undefined) continue;
        // Step 7d: another device's closing of this order won. The row stops counting as paid in the same transaction.
        if (res.status === 'rejected' && res.reason) await markRefused(byId.get(res.eventId)!, res.reason);
        if (res.status === 'applied' || res.status === 'duplicate') { await db.outbox.delete(seq); summary.done++; }
        // A manager already closed this drawer: nothing is wrong, and pull brings their figures. Not a parked failure.
        else if (res.status === 'rejected' && res.reason === 'shift_force_closed') { await db.outbox.delete(seq); summary.done++; }
        else if (res.status === 'rejected') { await db.outbox.update(seq, { rejected: res.reason ?? 'rejected' }); summary.parked++; }
        else summary.deferred++;
      }
      await db.meta.put({ key: 'lastPush', value: new Date().toISOString() });
    });
    summary.sent += batch.length;
  }
  return summary;
}

export async function enrol(code: string): Promise<DeviceInfo> {
  const r = await fetch('/api/enrol', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: code.trim() }) });
  if (!r.ok) throw new Error('That code was not accepted. It may be used, expired or mistyped.');
  const { credential, deviceId } = (await r.json()) as { credential: string; deviceId: string };
  const who = await fetch('/api/device/whoami', { headers: { authorization: `Device ${credential}` } });
  if (!who.ok) throw new Error('Enrolled, but could not read this counter.');
  const w = await who.json();
  const device: DeviceInfo = { credential, deviceId, tenantId: credential.split('.')[0]!, outletId: w.outletId, counterId: w.counterId, counterCode: w.counterCode, outletName: w.outletName, timezone: w.timezone, counterKind: w.counterKind === 'kitchen' ? 'kitchen' : 'till' };
  await db.meta.put({ key: 'device', value: device });
  return device;
}

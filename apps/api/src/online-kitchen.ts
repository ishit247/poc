// Online orders on the kitchen board (phase 13 step 6, docs/kitchen-display-plan.md). An online order is a sale the server
// made (routes/online.ts) with no order events, and accepting it fires every line as round 1 (moveOrder writes `order_fire`
// and `fired_round`). The kitchen pull and ingest both see it as the fold of a BASE made here from its rows (one
// `order.line_added` per line, and the `order.fired` of the accept) plus the kitchen's applied events on that sale. So the
// same foldOrder, kitchen rules and board serve both kinds of order, and the base is made in this one place.
import { ORDER_EVENT_TYPES, ORDER_SCHEMA_VERSION, OrderEvent, type OrderEnvelope } from '@pos/shared';

/** The base events' device: none. The nil id cannot collide with an enrolled device's (deviceId, seq). */
export const ONLINE_BASE_DEVICE = '00000000-0000-0000-0000-000000000000';
/** The events of an online sale that fold onto its base: the kitchen's (a till sends none for it: ingest `not_an_order`). */
export const KITCHEN_EVENT_TYPES = ORDER_EVENT_TYPES.filter((t) => t.startsWith('kitchen.'));

export interface OnlineRow {
  id: string;
  sale_id: string;
  channel: 'zomato' | 'swiggy';
  external_order_id: string;
  status: string;
  prep_minutes: number | null;
  void: boolean;
  created_by: string;
  received_at: Date;
  fired_at: Date | null;
  fired_by: string | null;
  lines: { lineId: string; itemId: string; name: string; unitPaise: number; gstRateBp: number; qty: number }[];
  events: { deviceId: string; seq: number; payload: unknown }[];
}

/** One online order with what its base and fold need, `where` naming which; $1 is used by `where`, $2 is KITCHEN_EVENT_TYPES. */
const ONLINE_SQL = (where: string) => `
  SELECT o.id, o.sale_id, o.channel, o.external_order_id, o.status, o.prep_minutes, s.status = 'void' AS void, s.created_by, o.received_at,
         f.fired_at, f.fired_by,
         (SELECT jsonb_agg(jsonb_build_object('lineId', l.line_id, 'itemId', l.item_id, 'name', l.name_snapshot, 'unitPaise', l.unit_price_paise,
                                              'gstRateBp', l.gst_rate_bp, 'qty', l.qty) ORDER BY l.name_snapshot, l.line_id)
            FROM sale_line l WHERE l.sale_id = o.sale_id) AS lines,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('deviceId', e.device_id, 'seq', e.seq, 'payload', e.payload) ORDER BY e.device_id, e.seq)
                     FROM sync_event e WHERE e.entity_id = o.sale_id AND e.outcome = 'applied' AND e.type = ANY($2::text[])), '[]'::jsonb) AS events
    FROM online_order o JOIN sale s ON s.id = o.sale_id LEFT JOIN order_fire f ON f.sale_id = o.sale_id
   WHERE ${where}`;

/** The online order of sale $1, whatever its state (ingest). */
export const ONLINE_ORDER_SQL = ONLINE_SQL('o.sale_id = $1');
/**
 * The online orders on outlet $1's kitchen board: one of its lines is fired and neither ready nor served (ON_BOARD in
 * routes/sync.ts, `onBoard` in shared), and the kitchen is cooking it (ONLINE_COOKING) or it was cancelled after the accept,
 * in which case it shows CANCELLED until the kitchen clears it (rules 1 and 2). An order the counter marked ready or handed
 * over is off the board whatever its lines say: the platform was told. Sent whole on every pull: there are a handful.
 */
export const ONLINE_BOARD_SQL = ONLINE_SQL(`o.outlet_id = $1 AND o.status IN ('accepted', 'preparing', 'cancelled')
     AND EXISTS (SELECT 1 FROM sale_line l WHERE l.sale_id = o.sale_id AND l.fired_round IS NOT NULL AND l.ready_at IS NULL AND l.served_at IS NULL)`);

/** The base, then the kitchen's applied events: what foldOrder takes, on the server and (sent as is) on the kitchen tablet. */
export function onlineEnvelopes(r: OnlineRow): OrderEnvelope[] {
  const saleId = r.sale_id;
  const base: OrderEnvelope[] = r.lines.map((l, i) => ({
    deviceId: ONLINE_BASE_DEVICE, seq: i + 1,
    payload: OrderEvent.parse({ type: 'order.line_added', schemaVersion: ORDER_SCHEMA_VERSION, saleId, ...l, by: r.created_by, at: r.received_at.toISOString() }),
  }));
  if (r.fired_at && r.fired_by) {
    base.push({
      deviceId: ONLINE_BASE_DEVICE, seq: r.lines.length + 1,
      payload: OrderEvent.parse({ type: 'order.fired', schemaVersion: ORDER_SCHEMA_VERSION, saleId, round: 1,
        lines: r.lines.map((l) => ({ lineId: l.lineId, qty: l.qty, note: null })), by: r.fired_by, at: r.fired_at.toISOString() }),
    });
  }
  return [...base, ...r.events.map((e) => ({ deviceId: e.deviceId, seq: Number(e.seq), payload: OrderEvent.parse(e.payload) }))];
}

/** As the kitchen pull sends it (apps/counter/src/kitchen.ts `PulledOnlineOrder`). A void order's lines are all voided. */
export function onlinePulled(r: OnlineRow) {
  return {
    rootId: r.sale_id,
    events: onlineEnvelopes(r),
    voided: r.void ? r.lines.map((l) => ({ lineId: l.lineId, qty: l.qty })) : [],
    online: {
      channel: r.channel, externalOrderId: r.external_order_id, status: r.status,
      // The promised time: the accept (the fire, server clock) plus the prep minutes given with it.
      readyBy: r.fired_at && r.prep_minutes ? new Date(r.fired_at.getTime() + r.prep_minutes * 60_000).toISOString() : null,
    },
  };
}

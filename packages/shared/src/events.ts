// Outbox event payloads. Each carries a schema version so an old tablet's queued
// events stay readable after the server learns a new shape (phase 4 ingests them).
import { z } from 'zod';
import { QTY_CAP_MAX } from './settings.ts';

export const EVENT_SCHEMA_VERSION = 1;

const paiseInt = z.number().int().nonnegative();
const uuid = z.string().uuid();

// A bill discount, given at Pay on a counter sale (docs/discounts-plan.md). `value` is basis points for a percentage
// (1..10000) and paise for a flat amount; what it comes to in paise is `discountOn` (money.ts). The reason is required:
// picked from the manager's list or typed. Absent on the wire (older fixtures, no discount) reads as null.
export const DISCOUNT_REASON_MAX = 200; // the CHECK on sale.discount_reason in 0004
export const BillDiscount = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('percent'), value: z.number().int().min(1).max(10000), reason: z.string().trim().min(1).max(DISCOUNT_REASON_MAX) }),
  z.object({ kind: z.literal('amount'), value: z.number().int().positive(), reason: z.string().trim().min(1).max(DISCOUNT_REASON_MAX) }),
]);
export type BillDiscount = z.infer<typeof BillDiscount>;
const discountField = BillDiscount.nullable().default(null);
const lineDiscount = paiseInt.default(0); // the line's share of the bill discount (discountLines)

export const SaleLine = z.object({
  itemId: uuid,
  name: z.string().min(1),
  unitPaise: paiseInt,
  gstRateBp: z.number().int().min(0).max(10000),
  qty: z.number().int().min(1).max(QTY_CAP_MAX),
  netPaise: paiseInt,
  discountPaise: lineDiscount,
  taxPaise: paiseInt, // on netPaise - discountPaise
});

export const SaleCreated = z.object({
  type: z.literal('sale.created'),
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  saleId: uuid,
  channel: z.enum(['counter', 'zomato', 'swiggy']),
  createdBy: uuid,
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  createdAtDevice: z.string().datetime({ offset: true }),
  menuVersion: z.number().int().nonnegative(),
  lines: z.array(SaleLine).min(1),
  subtotalPaise: paiseInt,
  discount: discountField,
  discountPaise: paiseInt.default(0),
  taxPaise: paiseInt,
  roundOffPaise: z.number().int(), // signed bill round-off
  totalPaise: paiseInt.positive(),
})
  .refine((e) => e.totalPaise === e.subtotalPaise - e.discountPaise + e.taxPaise + e.roundOffPaise, { message: 'total must equal subtotal - discount + tax + round-off' })
  .refine((e) => (e.discount === null) === (e.discountPaise === 0), { message: 'a discount and its amount go together' });

// Schema versions: types that never changed stay at 1 and `payment.taken` exists as 1 and 2. The running-order events
// are versioned as one family: they started at 2 (phase 12) and are 3 since the kitchen screen (phase 13,
// docs/kitchen-display-plan.md), which added an optional `note` to `order.line_added` and the kitchen events below.
// Every other order event kept its v2 shape, so each order event type accepts 2 and 3 (PLAN 7.8, N-1: an offline tablet
// on the old build still pushes its outbox); the events new in 3 exist only as 3. EVENT_SCHEMA_VERSION is what today's
// tablet writes for the unchanged non-order types, ORDER_SCHEMA_VERSION for order events, ORDER_PAYMENT_VERSION for the
// payment of a running order (its shape did not change in 3).
export const ORDER_SCHEMA_VERSION = 3;
export const ORDER_PAYMENT_VERSION = 2;
const orderVersion = z.union([z.literal(2), z.literal(ORDER_SCHEMA_VERSION)]);
const sinceV3 = z.literal(3);
const businessDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const deviceTime = z.string().datetime({ offset: true });

// A line's kitchen note ("no onion"), rule 6 of the kitchen plan: plain text, no control characters (a newline or an
// escape would break a ticket's layout), at most LINE_NOTE_MAX characters. No effect on price, GST or totals.
export const LINE_NOTE_MAX = 80; // the CHECK on sale_line.note in 0004
const noteText = z.string().trim().max(LINE_NOTE_MAX).regex(/^[^\p{Cc}]*$/u, { message: 'a note is plain text' });

const paymentFields = {
  type: z.literal('payment.taken'),
  saleId: uuid,
  // The cashier's open shift, whose drawer this money went into. Absent only on events from before shifts existed.
  shiftId: uuid.optional(),
  // The date the receipt number was issued on. The sale takes this as its business date at payment,
  // so (device, business date, receipt seq) stays unique even if the order was saved the day before.
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  receiptNo: z.string().min(1),
  receiptSeq: z.number().int().positive(),
  payments: z
    .array(
      z.object({
        method: z.enum(['cash', 'upi']),
        amountPaise: paiseInt.positive(),
        tenderedPaise: paiseInt.nullable(),
        changePaise: paiseInt,
        upiRef: z.string().nullable(),
      }),
    )
    .min(1),
};

const PaymentTakenV1 = z.object({ ...paymentFields, schemaVersion: z.literal(EVENT_SCHEMA_VERSION) });

// v2 pays for a running order (D15): exactly the lines the cashier saw, at the quantities the cashier saw, for the
// total the cashier charged. The payment wins (decided 2026-11-06): the sale is paid as listed even if another device
// changed or removed one of those lines first; what it held beyond the payment is split off as late lines.
const PaymentTakenV2 = z
  .object({
    ...paymentFields,
    schemaVersion: z.literal(ORDER_PAYMENT_VERSION),
    // In the order the cashier saw them: the discount is split in this order (checkPayment), so ties land alike everywhere.
    lines: z
      .array(z.object({ lineId: uuid, qty: z.number().int().min(1).max(QTY_CAP_MAX), discountPaise: lineDiscount }))
      .min(1)
      .refine((ls) => new Set(ls.map((l) => l.lineId)).size === ls.length, { message: 'lines must be unique' }),
    discount: discountField,
    totalPaise: paiseInt.positive(),
  })
  .refine((e) => e.payments.reduce((s, p) => s + p.amountPaise, 0) === e.totalPaise, { message: 'payments must add up to totalPaise' });

export const PaymentTaken = z.discriminatedUnion('schemaVersion', [PaymentTakenV1, PaymentTakenV2]);

// --- Running orders (phase 12, D15): an open sale is the fold of these events, see order.ts.
// Every line event says who did it and when (device clock, kept non-decreasing per device by the tablet): any staff
// member at the outlet may change an open order (D18), and the fold breaks ties between devices by that time.

/** Opens an empty order on a table. Lines arrive as `order.line_added`. */
export const OrderOpened = z.object({
  type: z.literal('order.opened'),
  schemaVersion: orderVersion,
  saleId: uuid,
  tableId: uuid,
  createdBy: uuid,
  businessDate,
  createdAtDevice: deviceTime,
  menuVersion: z.number().int().nonnegative(),
});

/**
 * `lineId` is a client uuid: a second add with the same lineId is the same line, never a new one. `note` (v3 only) is
 * the line's kitchen note; absent means none. A v2 tablet cannot write one, so a v2 add carrying a note is refused.
 */
export const OrderLineAdded = z.object({
  type: z.literal('order.line_added'),
  schemaVersion: orderVersion,
  saleId: uuid,
  lineId: uuid,
  itemId: uuid,
  name: z.string().min(1),
  unitPaise: paiseInt,
  gstRateBp: z.number().int().min(0).max(10000),
  qty: z.number().int().min(1).max(QTY_CAP_MAX),
  note: noteText.min(1).optional(),
  by: uuid,
  at: deviceTime,
}).refine((e) => e.note === undefined || e.schemaVersion === 3, { message: 'a note needs schema version 3' });

/** Sets a line's quantity (absolute, not a delta). Removing a line is `order.line_removed`, never qty 0. */
export const OrderLineChanged = z.object({
  type: z.literal('order.line_changed'),
  schemaVersion: orderVersion,
  saleId: uuid,
  lineId: uuid,
  qty: z.number().int().min(1).max(QTY_CAP_MAX),
  by: uuid,
  at: deviceTime,
});

/** Soft removal: the line is kept with who removed it and when, so reports can show it. Final. */
export const OrderLineRemoved = z.object({
  type: z.literal('order.line_removed'),
  schemaVersion: orderVersion,
  saleId: uuid,
  lineId: uuid,
  by: uuid,
  at: deviceTime,
});

/** Moves the order to another table of the same outlet. Informational; the latest move wins. */
export const OrderMoved = z.object({
  type: z.literal('order.moved'),
  schemaVersion: orderVersion,
  saleId: uuid,
  tableId: uuid,
  by: uuid,
  at: deviceTime,
});

/**
 * A cashier puts a bill discount on an open order to be paid later, or clears it (`discount: null`); docs/discounts-plan.md
 * step 4. Folds like `order.moved`: the latest wins. `saleId` is the root, as for line events; `onSaleId` is the open sale
 * it was set on, so a split made after a payment does not inherit it. The payment still fixes the discount (it carries its own).
 */
export const OrderDiscountSet = z.object({
  type: z.literal('order.discount_set'),
  schemaVersion: orderVersion,
  saleId: uuid,
  onSaleId: uuid,
  discount: BillDiscount.nullable(),
  by: uuid,
  at: deviceTime,
});

/**
 * Someone at the counter cancels an unpaid order, on any device of its outlet (step 7c): a cashier any open order, a
 * waiter only one they opened (the same rule as `POST /orders/:id/void`). `saleId` is the open sale (the root, or a split
 * the server made after a payment), as a payment names it. Not a line event: like a payment it closes a sale, so it is
 * not folded. A payment that reached the server first wins (the void is refused); a payment arriving after is refused.
 */
export const OrderVoided = z.object({
  type: z.literal('order.voided'),
  schemaVersion: orderVersion,
  saleId: uuid,
  voidedBy: uuid,
  reason: z.string().trim().min(1).max(200),
  at: deviceTime,
});

// --- The kitchen (phase 13, docs/kitchen-display-plan.md). New in v3. These never touch money, totals or receipt
// numbers: they are prep state on lines the order events made, folded with them (order.ts) and idempotent like them.

/**
 * The counter or a waiter sends lines to the kitchen as round `round` of the order (numbered by the sender). Each line
 * says the quantity and note the sender saw, which is what the kitchen was told: a later change, removal or note shows
 * against it (rules 1 and 6), whatever the device clocks say. A line is fired once; the server refuses a second fire.
 */
export const OrderFired = z.object({
  type: z.literal('order.fired'),
  schemaVersion: sinceV3,
  saleId: uuid,
  round: z.number().int().min(1),
  lines: z
    .array(z.object({ lineId: uuid, qty: z.number().int().min(1).max(QTY_CAP_MAX), note: noteText.min(1).nullable() }))
    .min(1)
    .refine((ls) => new Set(ls.map((l) => l.lineId)).size === ls.length, { message: 'a line is sent once per round' }),
  by: uuid,
  at: deviceTime,
});

/** One step of one line's prep. `saleId` is the visit's root, as for line events. */
const lineStep = <T extends string>(type: T) =>
  z.object({ type: z.literal(type), schemaVersion: sinceV3, saleId: uuid, lineId: uuid, by: uuid, at: deviceTime });

/** The kitchen began cooking a fired line (optional: a station may go straight to ready). */
export const KitchenLineStarted = lineStep('kitchen.line_started');
/** The kitchen finished a fired line. A ticket's "bump" is one of these per line. */
export const KitchenLineReady = lineStep('kitchen.line_ready');
/** Undoes a ready within RECALL_WINDOW_MS (order.ts): a wrong bump is the commonest kitchen mistake. */
export const KitchenLineRecalled = lineStep('kitchen.line_recalled');
/** The counter or a waiter handed the line to the customer. */
export const OrderLineServed = lineStep('order.line_served');

/** Sets a line's note, absolute like `order.line_changed`; an empty note clears it. */
export const OrderLineNoted = z.object({
  type: z.literal('order.line_noted'),
  schemaVersion: sinceV3,
  saleId: uuid,
  lineId: uuid,
  note: noteText,
  by: uuid,
  at: deviceTime,
});

// A copy of a paid receipt was printed again. Reprints are a classic way to hide a cash sale or
// to hand out duplicate bills, so each one is recorded with who and when.
export const PrintReprinted = z.object({
  type: z.literal('print.reprinted'),
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  saleId: uuid,
  reprintedBy: uuid,
  at: z.string().datetime({ offset: true }),
});

// A cashier starts a till session on this device with a counted float.
export const ShiftOpened = z.object({
  type: z.literal('shift.opened'),
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  shiftId: uuid,
  userId: uuid,
  openingCashPaise: paiseInt,
  at: z.string().datetime({ offset: true }),
});

// The cashier's blind count of the drawer. Expected cash and variance are the SERVER's to work out
// from the payments it holds, so the tablet never sends (or shows beforehand) the figure to match.
export const ShiftClosed = z.object({
  type: z.literal('shift.closed'),
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  shiftId: uuid,
  countedCashPaise: paiseInt,
  at: z.string().datetime({ offset: true }),
});

// An order that was never paid, cancelled by the tablet that holds it. Only unpaid orders can be voided
// this way; a paid sale is never undone by a tablet (refunds and manager voids are a separate matter).
export const SaleVoided = z.object({
  type: z.literal('sale.voided'),
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  saleId: uuid,
  reason: z.enum(['abandoned_at_shift_close']),
  at: z.string().datetime({ offset: true }),
});

export const OutboxEvent = z.discriminatedUnion('type', [
  SaleCreated, PaymentTaken, PrintReprinted, ShiftOpened, ShiftClosed, SaleVoided,
  OrderOpened, OrderLineAdded, OrderLineChanged, OrderLineRemoved, OrderMoved, OrderDiscountSet, OrderVoided,
  OrderFired, KitchenLineStarted, KitchenLineReady, KitchenLineRecalled, OrderLineServed, OrderLineNoted,
]);
/** The events a running order is folded from (order.ts). Not `order.voided`: like a payment it closes a sale. */
export const OrderEvent = z.discriminatedUnion('type', [
  OrderOpened, OrderLineAdded, OrderLineChanged, OrderLineRemoved, OrderMoved, OrderDiscountSet,
  OrderFired, KitchenLineStarted, KitchenLineReady, KitchenLineRecalled, OrderLineServed, OrderLineNoted,
]);
/** Their type names, for selecting a visit's events from the ledger (a `LIKE 'order.%'` would take `order.voided` too). */
export const ORDER_EVENT_TYPES: readonly string[] = OrderEvent.options.map((o) => o.shape.type.value);
export type OrderOpened = z.infer<typeof OrderOpened>;
export type OrderLineAdded = z.infer<typeof OrderLineAdded>;
export type OrderLineChanged = z.infer<typeof OrderLineChanged>;
export type OrderLineRemoved = z.infer<typeof OrderLineRemoved>;
export type OrderMoved = z.infer<typeof OrderMoved>;
export type OrderDiscountSet = z.infer<typeof OrderDiscountSet>;
export type OrderFired = z.infer<typeof OrderFired>;
export type OrderLineNoted = z.infer<typeof OrderLineNoted>;
export type OrderEvent = z.infer<typeof OrderEvent>;
export type SaleVoided = z.infer<typeof SaleVoided>;
export type OrderVoided = z.infer<typeof OrderVoided>;
export type ShiftOpened = z.infer<typeof ShiftOpened>;
export type ShiftClosed = z.infer<typeof ShiftClosed>;
export type SaleCreated = z.infer<typeof SaleCreated>;
export type PaymentTaken = z.infer<typeof PaymentTaken>;
export type PrintReprinted = z.infer<typeof PrintReprinted>;
export type OutboxEvent = z.infer<typeof OutboxEvent>;
/** What a tablet hands to `OutboxEvent.parse`: fields with a default (no discount) may be left out. */
export type OutboxEventInput = z.input<typeof OutboxEvent>;

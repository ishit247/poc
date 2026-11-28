// Per-tenant trading settings, set by a manager and delivered to tablets by pull
// (type 'tenant_setting'). One zod schema serves the API body and the tablet.
import { z } from 'zod';
import type { GstRounding } from './money.ts';

export const QTY_CAP_MAX = 999;
export const ROUND_OFF_STEPS = [0, 10, 50, 100] as const; // paise; 0 = no bill round-off
export const REFUND_REASONS_MAX = 10; // the CHECK on tenant_setting.refund_reasons in 0004
export const REFUND_REASON_MAX = 60;

// A line's kitchen note ("no onion"), rule 6 of the kitchen plan: plain text, no control characters (a newline or an
// escape would break a ticket's layout), at most LINE_NOTE_MAX characters. No effect on price, GST or totals. The order
// events (events.ts) and the manager's quick-pick list below both use it.
export const LINE_NOTE_MAX = 80; // the CHECK on sale_line.note in 0004
export const LINE_NOTES_MAX = 20; // the CHECK on tenant_setting.line_notes in 0004
export const lineNote = z.string().trim().max(LINE_NOTE_MAX).regex(/^[^\p{Cc}]*$/u, { message: 'a note is plain text' });

// A manager-kept list of reasons (refunds, discounts): short, each one once. Its length limit is the CHECK in 0004.
const reasonList = z.array(z.string().trim().min(1).max(REFUND_REASON_MAX)).max(REFUND_REASONS_MAX)
  .refine((xs) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length, 'each reason once');

export const TradingSettings = z
  .object({
    maxLineQty: z.number().int().min(1).max(QTY_CAP_MAX),
    gstRounding: z.enum(['half_up', 'up', 'down']),
    billRoundTo: z.union([z.literal(0), z.literal(10), z.literal(50), z.literal(100)]),
    offlineDays: z.number().int().min(1).max(60),
    /** Offered when a cashier refunds (RefundDialog.tsx); a typed reason is still allowed. Not a selling rule: ingest ignores it. */
    refundReasons: reasonList,
    /** The largest bill discount a tablet offers, in basis points (0 = discounts off). Ingest flags a sale over it, never refuses it. */
    discountMaxBp: z.number().int().min(0).max(10000),
    /** Offered when a cashier gives a discount; a typed reason is still allowed. Same limits as refund reasons. */
    discountReasons: reasonList,
    /** Kitchen notes offered on an order line (NoteDialog.tsx); a typed note is still allowed. Each one a valid line note. */
    lineNotes: z.array(lineNote.min(1)).max(LINE_NOTES_MAX)
      .refine((xs) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length, 'each note once'),
  })
  .strict();

export type TradingSettings = Omit<z.infer<typeof TradingSettings>, 'gstRounding'> & { gstRounding: GstRounding };

/** Used until a tenant has saved settings; matches the column defaults in 0004. */
export const DEFAULT_SETTINGS: TradingSettings = {
  maxLineQty: 99, gstRounding: 'half_up', billRoundTo: 0, offlineDays: 7,
  refundReasons: ['Wrong item served', 'Customer changed mind', 'Food quality', 'Item ran out', 'Charged by mistake'],
  discountMaxBp: 0,
  discountReasons: ['Staff meal', 'Regular customer', 'Complaint', 'Late order'],
  lineNotes: ['No onion', 'No garlic', 'Less spicy', 'Extra spicy', 'Less oil', 'Parcel'],
};

export const LOGO_MAX_BYTES = 256 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type LogoType = (typeof LOGO_TYPES)[number];

// Item pictures (0003 item_image, 0011 catalog_image). The browser shrinks to ITEM_IMAGE_EDGE px before upload, so
// the server needs no image library: it checks the real type, the byte cap, and a per-tenant count.
export const ITEM_IMAGE_MAX_BYTES = 64 * 1024;
export const ITEM_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const ITEM_IMAGE_EDGE = 320;
export const ITEM_IMAGE_MAX_PER_TENANT = 500;
export const ITEM_DESCRIPTION_MAX = 300;
export const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The image's real type from its first bytes, or null. A declared Content-Type is never trusted on its own. */
export function sniffLogo(b: Uint8Array): LogoType | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  if (b.length > 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (b.length > 3 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (b.length > 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

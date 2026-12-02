import { z } from 'zod';

export const Intent = z.enum(['refund', 'return', 'where_is_order', 'complaint', 'other']);
export const Issue = z.enum(['damaged', 'not_received', 'wrong_item', 'changed_mind', 'late', 'none']);
export const Sentiment = z.enum(['calm', 'frustrated', 'angry']);
export const OrderStatus = z.enum(['delivered', 'in_transit', 'lost']);
export const Resolution = z.enum([
  'full_refund', 'replacement', 'store_credit_110', 'return_label', 'store_credit',
  'decline', 'goodwill_credit', 'tracking_update', 'human_review',
]);

export const Ticket = z.object({
  id: z.string(),
  customerName: z.string(),
  text: z.string(),
  receivedAt: z.iso.datetime(),
  orderId: z.string().nullable().default(null),
});

export const Order = z.object({
  id: z.string(),
  amountUsd: z.number().nonnegative(),
  purchasedAt: z.iso.date(),
  status: OrderStatus,
  refundsLast90d: z.number().int().min(0),
});

/** What the model reads out of a ticket. Every field is closed (an enum or a number) except the order id. */
export const Extraction = z.object({
  intent: Intent,
  issue: Issue,
  orderId: z.string().nullable(),
  sentiment: Sentiment,
  confidence: z.number().min(0).max(1),
});

export type Issue = z.infer<typeof Issue>;
export type Resolution = z.infer<typeof Resolution>;
export type Ticket = z.input<typeof Ticket>;
export type Order = z.infer<typeof Order>;
export type Extraction = z.infer<typeof Extraction>;

export type Decision = {
  resolution: Resolution;
  refundUsd: number;
  creditUsd: number;
  needsHuman: boolean;
  /** Rule ids, in the order they applied (the matching rule first, then guards). */
  firedRules: string[];
  allowed: Resolution[];
  default: Resolution;
};

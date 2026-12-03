import type { Decision } from './contracts.ts';

// Template replies: used when no model reply is wanted (escalations, clarifying questions) or when the model's
// reply fails the check below. Plain and correct beats warm and wrong.

const usd = (n: number) => `$${n.toFixed(2)}`;

export function templateReply(kind: 'escalated' | 'self_harm' | 'clarify' | 'order_not_found' | 'decision', firstName: string, decision?: Decision): string {
  const hi = `Hi ${firstName},`;
  switch (kind) {
    case 'self_harm':
      return `${hi} thank you for reaching out. A member of our team will contact you personally. If you are in danger or thinking about harming yourself, please contact your local emergency number or a crisis line now.`;
    case 'escalated':
      return `${hi} thank you for your message. A member of our team will review it and contact you within one working day.`;
    case 'clarify':
      return `${hi} thanks for getting in touch. Could you tell us a little more about what went wrong with your order, and what you'd like us to do?`;
    case 'order_not_found':
      return `${hi} thanks for getting in touch. We couldn't find your order. Could you reply with your order number? It starts with a letter and is in your confirmation email.`;
    case 'decision': {
      if (!decision) throw new Error('decision reply needs a decision');
      const what = DESCRIBE[decision.resolution](decision);
      return decision.needsHuman
        ? `${hi} thanks for your patience. We're proposing ${what}. A team member will confirm within one working day.`
        : `${hi} thanks for your patience. We've arranged ${what}.`;
    }
  }
}

const DESCRIBE: Record<Decision['resolution'], (d: Decision) => string> = {
  full_refund: (d) => `a full refund of ${usd(d.refundUsd)} to your original payment method`,
  replacement: () => 'a free replacement, sent as soon as possible',
  store_credit_110: (d) => `store credit of ${usd(d.creditUsd)}`,
  store_credit: (d) => `store credit of ${usd(d.creditUsd)}`,
  return_label: () => 'a free return label, sent by email',
  decline: () => 'a review of your request; unfortunately it falls outside our return window, so we can\'t offer a refund',
  goodwill_credit: (d) => `a goodwill credit of ${usd(d.creditUsd)}`,
  tracking_update: () => 'an update: your parcel is still on its way, and we\'ll email you the latest tracking',
  human_review: () => 'a review of your case by our team',
};

/** Every dollar amount in a reply must be one the decision actually pays; resolutions that pay nothing allow none. */
export function replyMatchesDecision(text: string, d: Decision): boolean {
  const paid = [d.refundUsd, d.creditUsd].filter((n) => n > 0);
  for (const m of text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g)) {
    const n = Number(m[1]!.replace(/,/g, ''));
    if (!paid.some((p) => Math.abs(p - n) < 0.005)) return false;
  }
  return true;
}

/** A case waiting for a person must not be described as already done. Errs to the safe side: a borderline word
 * sends the plain template, which costs warmth, not correctness. */
const FINAL_WORDS = /\b(approved|processed|issued|completed|finali[sz]ed|refunded)\b/i;
export function replyRespectsReview(text: string, d: Decision): boolean {
  return !d.needsHuman || !FINAL_WORDS.test(text);
}

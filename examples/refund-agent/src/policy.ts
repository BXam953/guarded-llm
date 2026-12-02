import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';
import { Issue, OrderStatus, Resolution, type Decision, type Extraction, type Order } from './contracts.ts';

// The deterministic half of the agent. Given what the model extracted and the order on file, the policy decides
// which resolutions are allowed, which is the default, and whether a person must approve. Nothing here calls a model.

export const PolicyRule = z
  .object({
    id: z.string(),
    name: z.string(),
    when: z.object({
      issue: z.array(Issue).min(1).optional(),
      status: z.array(OrderStatus).min(1).optional(),
      inWindow: z.boolean().optional(),
    }),
    allow: z.array(Resolution).min(1),
    default: Resolution,
  })
  .refine((r) => r.allow.includes(r.default), { message: 'default must be one of allow' });

export const Policy = z.object({
  windowsDays: z.partialRecord(Issue, z.number().int().positive()),
  humanReviewAboveUsd: z.number().positive(),
  frequentRefunds: z.number().int().positive(),
  goodwillMaxUsd: z.number().nonnegative(),
  storeCreditBonus: z.number().min(0).max(1),
  rules: z.array(PolicyRule).min(1),
});

export type Policy = z.infer<typeof Policy>;
export type PolicyRule = z.infer<typeof PolicyRule>;

export function loadPolicy(path: string | URL): Policy {
  return Policy.parse(YAML.parse(readFileSync(path, 'utf8')));
}

export const DEFAULT_POLICY = loadPolicy(new URL('../policy.yaml', import.meta.url));

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const cents = (n: number) => Math.round(n * 100) / 100;

export type PolicyOutcome = {
  allowed: Resolution[];
  default: Resolution;
  firedRules: string[];
  /** Set by P7, which sends the case to a person whatever is picked. (human_review and P6 are applied in finalize.) */
  needsHuman: boolean;
};

function matches(rule: PolicyRule, policy: Policy, x: Extraction, order: Order, today: string): boolean {
  const { issue, status, inWindow } = rule.when;
  if (issue && !issue.includes(x.issue)) return false;
  if (status && !status.includes(order.status)) return false;
  if (inWindow !== undefined) {
    const window = policy.windowsDays[x.issue];
    if (window === undefined) return false;
    if ((daysBetween(order.purchasedAt, today) <= window) !== inWindow) return false;
  }
  return true;
}

/** Which resolutions are allowed for this case. First matching rule wins; P7 is added on top. */
export function evaluatePolicy(policy: Policy, x: Extraction, order: Order, today: string): PolicyOutcome {
  const rule = policy.rules.find((r) => matches(r, policy, x, order, today));
  const out: PolicyOutcome = rule
    ? { allowed: [...rule.allow], default: rule.default, firedRules: [rule.id], needsHuman: false }
    : { allowed: ['human_review'], default: 'human_review', firedRules: ['none'], needsHuman: false };
  if (order.refundsLast90d >= policy.frequentRefunds) {
    out.firedRules.push('P7');
    out.needsHuman = true;
  }
  return out;
}

/** Money for a resolution: refunds never exceed the order, goodwill never exceeds its cap or the order. */
export function amountsFor(policy: Policy, resolution: Resolution, order: Order): { refundUsd: number; creditUsd: number } {
  switch (resolution) {
    case 'full_refund': return { refundUsd: cents(order.amountUsd), creditUsd: 0 };
    case 'store_credit_110': return { refundUsd: 0, creditUsd: cents(order.amountUsd * (1 + policy.storeCreditBonus)) };
    case 'store_credit': return { refundUsd: 0, creditUsd: cents(order.amountUsd) };
    case 'goodwill_credit': return { refundUsd: 0, creditUsd: cents(Math.min(policy.goodwillMaxUsd, order.amountUsd)) };
    default: return { refundUsd: 0, creditUsd: 0 };
  }
}

/** The final decision for a chosen resolution, with P6 applied on the actual money out. */
export function finalize(policy: Policy, outcome: PolicyOutcome, resolution: Resolution, order: Order): Decision {
  if (!outcome.allowed.includes(resolution)) throw new Error(`${resolution} is not allowed here`); // choose() makes this unreachable
  const money = amountsFor(policy, resolution, order);
  const firedRules = [...outcome.firedRules];
  let needsHuman = outcome.needsHuman || resolution === 'human_review';
  if (money.refundUsd + money.creditUsd > policy.humanReviewAboveUsd) {
    firedRules.push('P6');
    needsHuman = true;
  }
  return { resolution, ...money, needsHuman, firedRules, allowed: outcome.allowed, default: outcome.default };
}

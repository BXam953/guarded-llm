import { createLlm, type Provider, type TaskConfig } from 'guarded-llm';
import { z } from 'zod';
import { createRefundAgent, type Outcome, type RefundTask } from '../src/agent.ts';
import type { Order } from '../src/contracts.ts';

// The demo's request handler, kept free of HTTP so the same code runs behind the local server and (later) a Lambda.
// Three limits protect the API key: input size, requests per visitor per hour, and a daily spend cap. The cap is
// enforced by the library's own budget check, the same one that guards production tasks; when it's reached the
// agent runs without a model and shows its safe fallback instead of failing.

export const DemoRequest = z.object({
  text: z.string().trim().min(1).max(1000),
  customerName: z.string().trim().min(1).max(40).default('Alex Morgan'),
  order: z.object({
    amountUsd: z.number().min(1).max(2000),
    daysAgo: z.number().int().min(0).max(365),
    status: z.enum(['delivered', 'in_transit', 'lost']),
    refundsLast90d: z.number().int().min(0).max(10),
  }),
});
export type DemoRequest = z.input<typeof DemoRequest>;

export type DemoResponse =
  | { ok: true; live: boolean; order: Order; outcome: Outcome; spentTodayUsd: number; dailyCapUsd: number }
  | { ok: false; error: 'bad_request' | 'rate_limited'; detail?: string };

/** Where the day's spend lives: memory locally, a shared table when hosted (many instances, one cap). */
export interface SpendStore {
  today(): number | Promise<number>;
  add(usd: number): void | Promise<void>;
}

/** Requests per visitor in a rolling hour. Returns false when the visitor is over the limit. */
export interface RateLimiter {
  allow(visitor: string): boolean | Promise<boolean>;
}

export const ORDER_ID = 'D4410';

export function memorySpend(clock: () => number = Date.now): SpendStore {
  let day = '';
  let spent = 0;
  const roll = () => { const d = new Date(clock()).toISOString().slice(0, 10); if (d !== day) { day = d; spent = 0; } };
  return { today: () => { roll(); return spent; }, add: (usd) => { roll(); spent += usd; } };
}

export function memoryRateLimiter(perHour: number, clock: () => number = Date.now): RateLimiter {
  const hits = new Map<string, number[]>();
  return {
    allow(visitor) {
      const now = clock();
      const recent = (hits.get(visitor) ?? []).filter((t) => now - t < 3_600_000);
      if (recent.length >= perHour) { hits.set(visitor, recent); return false; }
      recent.push(now);
      hits.set(visitor, recent);
      return true;
    },
  };
}

export type DemoOptions = {
  /** Null or empty: no API key; the agent runs with no model and shows its fallback path. */
  providers: readonly Provider[] | null;
  dailyCapUsd: number;
  spend: SpendStore;
  limiter: RateLimiter;
  clock?: () => number;
  /** Provider id the routes use: 'anthropic' locally, 'bedrock' when hosted. */
  providerId?: string;
  /** Counts only. Ticket text and names are never logged. */
  log?: (row: Record<string, unknown>) => void;
};

export function createDemo(opts: DemoOptions) {
  const clock = opts.clock ?? Date.now;
  const route = { provider: opts.providerId ?? 'anthropic', model: 'claude-haiku-5-5' };
  const task = (maxInputChars: number, maxOutputTokens: number): TaskConfig => ({ route, dataClass: 'personal', maxInputChars, maxOutputTokens, monthlyBudgetUsd: opts.dailyCapUsd });
  const tasks: Record<RefundTask, TaskConfig> = { extract: task(4000, 1024), choose: task(2000, 512), reply: task(2000, 1024) };
  const live = Boolean(opts.providers?.length);
  // "This month" is the day here: the library's budget check is reused as a daily cap.
  const llm = createLlm<RefundTask>({
    providers: () => opts.providers ?? [],
    tasks,
    globalMonthlyBudgetUsd: opts.dailyCapUsd,
    spendThisMonth: () => opts.spend.today(),
    record: (row) => opts.spend.add(row.costUsd),
  });

  return async function handle(body: unknown, visitor: string): Promise<DemoResponse> {
    const parsed = DemoRequest.safeParse(body);
    if (!parsed.success) return { ok: false, error: 'bad_request', detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
    if (!(await opts.limiter.allow(visitor))) return { ok: false, error: 'rate_limited' };
    const r = parsed.data;
    const today = new Date(clock()).toISOString().slice(0, 10);
    const purchased = new Date(Date.parse(`${today}T00:00:00Z`) - r.order.daysAgo * 86_400_000).toISOString().slice(0, 10);
    const order: Order = { id: ORDER_ID, amountUsd: r.order.amountUsd, purchasedAt: purchased, status: r.order.status, refundsLast90d: r.order.refundsLast90d };
    const agent = createRefundAgent({ llm, lookupOrder: (id) => (id.toUpperCase() === ORDER_ID ? order : null), today: () => today });
    // The order comes from the form, as it would from a logged-in customer's order page.
    const outcome = await agent({ id: `demo-${clock()}`, customerName: r.customerName, text: r.text, receivedAt: new Date(clock()).toISOString(), orderId: ORDER_ID });
    opts.log?.({ status: outcome.status, reasons: outcome.reasons, llmCalls: outcome.llmCalls, costUsd: outcome.costUsd, live });
    return { ok: true, live, order, outcome, spentTodayUsd: await opts.spend.today(), dailyCapUsd: opts.dailyCapUsd };
  };
}

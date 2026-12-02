import { z, type ZodType } from 'zod';
import { costUsd, DEFAULT_POLICY_LIMITS, policyAllows, type DataClass, type PolicyLimits, type Provider } from './types.js';

// The client. Every call is a named task with its own route, fallback, data class, size limit and monthly budget.
// Output is always structured: the reply must parse as JSON and pass the caller's zod schema. An invalid reply gets
// one retry with a hint built from the failed checks; a provider error or a second invalid reply moves to the
// fallback route. Errors come back as values, never throws, so callers must decide what happens without the model.

export type Route = { provider: string; model: string };

export type TaskConfig = {
  route: Route;
  fallback?: Route;
  dataClass: DataClass;
  maxInputChars: number;
  maxOutputTokens: number;
  monthlyBudgetUsd: number;
};

/** One row per provider attempt. Counts and cost only: prompt and reply text never leave the client. */
export type UsageRecord = {
  task: string;
  provider: string;
  model: string;
  attempt: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  outcome: 'ok' | 'invalid' | 'provider_error';
};

export type LlmError = 'not_configured' | 'policy' | 'too_long' | 'budget' | 'invalid' | 'provider';

/** Totals across every attempt of one run, including failed ones. */
export type Usage = { inputTokens: number; outputTokens: number; costUsd: number; latencyMs: number; attempts: number; provider: string; model: string };

export type LlmResult<T> =
  | { ok: true; data: T; usage: Usage }
  | { ok: false; error: LlmError; usage: Usage | null; issues?: string[] };

export type RunArgs<Task extends string, T> = {
  task: Task;
  system: string;
  /** A string is sent as is; anything else is sent as JSON. */
  input: unknown;
  schema: ZodType<T>;
  /** JSON Schema sent to the provider. Defaults to the zod schema's; override to guide the model more tightly than you validate. */
  jsonSchema?: Record<string, unknown>;
  /** Builds the text appended to the input on the retry, from the failed checks. Never sees the failed reply. */
  retryHint?: (issues: string[]) => string;
};

export interface Llm<Task extends string> {
  run<T>(args: RunArgs<Task, T>): Promise<LlmResult<T>>;
}

export type ClientDeps<Task extends string> = {
  /** Called on every run, so providers configured after start-up are picked up. */
  providers: () => readonly Provider[];
  tasks: Record<Task, TaskConfig>;
  globalMonthlyBudgetUsd: number;
  /** USD spent this calendar month, for one task or (null) for all tasks. */
  spendThisMonth: (task: Task | null) => number | Promise<number>;
  record?: (row: UsageRecord) => void | Promise<void>;
  clock?: () => number;
  policyLimits?: PolicyLimits;
};

export type RouteProblem = 'missing' | 'policy' | 'price';

/** Why a route can't serve a task, or null if it can. */
export function routeProblem(provider: Provider | undefined, route: Route, cfg: TaskConfig, limits: PolicyLimits = DEFAULT_POLICY_LIMITS): RouteProblem | null {
  if (!provider) return 'missing';
  if (!policyAllows(provider.dataPolicy, cfg.dataClass, limits)) return 'policy';
  if (!provider.prices[route.model]) return 'price';
  return null;
}

export const defaultRetryHint = (issues: string[]) =>
  `Your previous answer did not match the required schema:\n- ${issues.join('\n- ')}\nAnswer again with JSON that matches the schema exactly.`;

function check<T>(schema: ZodType<T>, text: string): { ok: true; data: T } | { ok: false; issues: string[] } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, issues: ['the reply was not valid JSON'] };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`) };
}

export function createLlm<Task extends string>(deps: ClientDeps<Task>): Llm<Task> {
  const clock = deps.clock ?? Date.now;
  const limits = deps.policyLimits ?? DEFAULT_POLICY_LIMITS;

  return {
    async run<T>(args: RunArgs<Task, T>): Promise<LlmResult<T>> {
      const cfg = deps.tasks[args.task];
      if (!cfg) throw new Error(`unknown task: ${args.task}`);

      const providers = deps.providers();
      const routes: { route: Route; provider: Provider }[] = [];
      let refused = false; // a configured provider that may not take this task
      for (const route of [cfg.route, cfg.fallback]) {
        if (!route) continue;
        const provider = providers.find((p) => p.id === route.provider);
        const problem = routeProblem(provider, route, cfg, limits);
        if (provider && !problem) routes.push({ route, provider });
        else if (problem !== 'missing') refused = true;
      }
      if (routes.length === 0) return { ok: false, error: refused ? 'policy' : 'not_configured', usage: null };

      const text = typeof args.input === 'string' ? args.input : JSON.stringify(args.input);
      if (text.length > cfg.maxInputChars) return { ok: false, error: 'too_long', usage: null };

      const [taskSpend, allSpend] = await Promise.all([deps.spendThisMonth(args.task), deps.spendThisMonth(null)]);
      if (taskSpend >= cfg.monthlyBudgetUsd || allSpend >= deps.globalMonthlyBudgetUsd) return { ok: false, error: 'budget', usage: null };

      const jsonSchema = args.jsonSchema ?? (z.toJSONSchema(args.schema) as Record<string, unknown>);
      const hint = args.retryHint ?? defaultRetryHint;
      const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: 0, attempts: 0, provider: '', model: '' };
      let lastError: LlmError = 'provider';
      let lastIssues: string[] | undefined;

      for (const { route, provider } of routes) {
        const price = provider.prices[route.model]!;
        let input = text;
        for (let attempt = 1; attempt <= 2; attempt++) {
          const started = clock();
          usage.attempts++;
          usage.provider = provider.id;
          usage.model = route.model;
          let reply;
          try {
            reply = await provider.generate({ model: route.model, system: args.system, input, jsonSchema, maxOutputTokens: cfg.maxOutputTokens });
          } catch {
            const latencyMs = clock() - started;
            usage.latencyMs += latencyMs;
            await deps.record?.({ task: args.task, provider: provider.id, model: route.model, attempt, inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs, outcome: 'provider_error' });
            lastError = 'provider';
            lastIssues = undefined;
            break; // no retry on the same route after a transport or vendor error
          }
          const latencyMs = clock() - started;
          const cost = costUsd(price, reply.inputTokens, reply.outputTokens);
          usage.inputTokens += reply.inputTokens;
          usage.outputTokens += reply.outputTokens;
          usage.costUsd += cost;
          usage.latencyMs += latencyMs;
          const result = check(args.schema, reply.text);
          await deps.record?.({
            task: args.task, provider: provider.id, model: route.model, attempt, inputTokens: reply.inputTokens,
            outputTokens: reply.outputTokens, costUsd: cost, latencyMs, outcome: result.ok ? 'ok' : 'invalid',
          });
          if (result.ok) return { ok: true, data: result.data, usage };
          lastError = 'invalid';
          lastIssues = result.issues;
          input = `${text}\n\n${hint(result.issues)}`;
        }
      }
      return { ok: false, error: lastError, usage, ...(lastIssues ? { issues: lastIssues } : {}) };
    },
  };
}

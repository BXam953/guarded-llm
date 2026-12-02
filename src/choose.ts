import { z } from 'zod';
import type { Llm, LlmError, Usage } from './client.js';

// Propose, validate, fall back. Deterministic rules decide which options are allowed and which one is the safe
// default; the model only picks among them. Whatever the model returns, the result is always one of the options:
// a pick outside them is ignored (and reported), and any model failure leaves the default in place.

export type Choice<O extends string> = {
  choice: O;
  /** model: the model's pick was used. default: the default stood. only_option: one option, no call made. */
  source: 'model' | 'default' | 'only_option';
  /** The model's short reason, when its pick was used. */
  reason: string | null;
  /** A pick the model made that was not one of the options. */
  rejected: string | null;
  error: LlmError | null;
  usage: Usage | null;
};

/** The pure core of `choose`: the model's pick if it is one of the options, else the default. */
export function pickOrDefault<O extends string>(options: readonly O[], fallback: O, pick: unknown): { choice: O; accepted: boolean } {
  const hit = options.find((o) => o === pick);
  return hit === undefined ? { choice: fallback, accepted: false } : { choice: hit, accepted: true };
}

const Reply = z.object({ choice: z.string(), reason: z.string() });

export type ChooseArgs<Task extends string, O extends string> = {
  task: Task;
  system: string;
  /** Allowed options, in the order shown to the model. */
  options: readonly O[];
  /** The safe default. Must be one of the options. */
  fallback: O;
  /** Facts the model should weigh, sent as JSON with the options. */
  context: unknown;
};

export async function choose<Task extends string, O extends string>(llm: Llm<Task>, args: ChooseArgs<Task, O>): Promise<Choice<O>> {
  if (!args.options.includes(args.fallback)) throw new Error(`fallback "${args.fallback}" is not one of the options`);
  if (args.options.length === 1) {
    return { choice: args.fallback, source: 'only_option', reason: null, rejected: null, error: null, usage: null };
  }

  // The provider sees the options as an enum, which steers the model; validation uses a plain string so an
  // out-of-options pick is visible instead of becoming a schema retry.
  const jsonSchema = {
    type: 'object',
    properties: { choice: { type: 'string', enum: [...args.options] }, reason: { type: 'string' } },
    required: ['choice', 'reason'],
    additionalProperties: false,
  };
  const r = await llm.run({ task: args.task, system: args.system, input: { options: args.options, context: args.context }, schema: Reply, jsonSchema });
  if (!r.ok) return { choice: args.fallback, source: 'default', reason: null, rejected: null, error: r.error, usage: r.usage };

  const { choice, accepted } = pickOrDefault(args.options, args.fallback, r.data.choice);
  return accepted
    ? { choice, source: 'model', reason: r.data.reason, rejected: null, error: null, usage: r.usage }
    : { choice, source: 'default', reason: null, rejected: r.data.choice, error: null, usage: r.usage };
}

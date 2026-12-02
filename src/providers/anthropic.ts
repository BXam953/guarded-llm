import Anthropic from '@anthropic-ai/sdk';
import type { DataPolicy, GenerateReply, GenerateRequest, ModelPrice, Provider } from '../types.js';

// Anthropic adapter: the Messages API with structured outputs (output_config.format = json_schema). The only file
// that imports the Anthropic SDK; no SDK type leaves it.

/** USD per million tokens (prompts up to 100K tokens for Haiku). Check current pricing before relying on cost reports. */
export const ANTHROPIC_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  'claude-sonnet-5-5': { inputPerMTok: 2, outputPerMTok: 10 },
  'claude-opus-5-5': { inputPerMTok: 4, outputPerMTok: 20 },
};

/** A starting declaration for API traffic. Confirm it against Anthropic's current commercial terms and override if needed. */
export const ANTHROPIC_DATA_POLICY: DataPolicy = { trainsOnData: false, retentionDays: 30, region: 'us' };

// Structured outputs reject numeric, length and size constraints and need closed objects. The client still
// validates every reply with the full zod schema, so dropping them here loses nothing.
const UNSUPPORTED = new Set(['$schema', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'pattern', 'format']);

export function toStructuredOutputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toStructuredOutputSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) if (!UNSUPPORTED.has(k)) out[k] = toStructuredOutputSchema(v);
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

type MessagesClient = Pick<Anthropic, 'messages'>;

export type AnthropicProviderOptions = {
  /** Defaults to `new Anthropic()`, which reads ANTHROPIC_API_KEY (or a saved `ant auth login` profile). */
  client?: MessagesClient;
  /** Extraction and picking are small, well-specified jobs: low effort keeps thinking (and cost) short. */
  effort?: 'low' | 'medium' | 'high';
  dataPolicy?: DataPolicy;
  prices?: Readonly<Record<string, ModelPrice>>;
};

export function anthropicProvider(opts: AnthropicProviderOptions = {}): Provider {
  // The client owns retries and fallback, so the SDK retries once at most.
  const client: MessagesClient = opts.client ?? new Anthropic({ maxRetries: 1, timeout: 30_000 });
  const effort = opts.effort ?? 'low';
  return {
    id: 'anthropic',
    dataPolicy: opts.dataPolicy ?? ANTHROPIC_DATA_POLICY,
    prices: opts.prices ?? ANTHROPIC_PRICES,
    async generate(req: GenerateRequest): Promise<GenerateReply> {
      const message = await client.messages.create({
        model: req.model,
        max_tokens: req.maxOutputTokens,
        system: req.system,
        messages: [{ role: 'user', content: req.input }],
        output_config: {
          effort,
          format: { type: 'json_schema', schema: toStructuredOutputSchema(req.jsonSchema) as Record<string, unknown> },
        },
      });
      // A refusal or a max_tokens stop can leave no JSON or partial JSON. Return what there is; the schema check rejects it.
      const text = message.stop_reason === 'refusal' ? '' : message.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
      return { text, inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens };
    },
  };
}

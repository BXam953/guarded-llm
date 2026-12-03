import { BedrockRuntimeClient, ConverseCommand, type ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import type { DataPolicy, GenerateReply, GenerateRequest, ModelPrice, Provider } from '../types.js';
import { toStructuredOutputSchema } from './structured.js';

// Amazon Bedrock adapter: the Converse API with structured output (outputConfig.textFormat = json_schema). The only
// file that imports the Bedrock SDK; no SDK type leaves it. Credentials come from the AWS default chain (an IAM role
// when hosted), so there is no API key to store.

/** A logical model name used in routes, mapped to the Bedrock model or inference-profile id and its price. */
export type BedrockModel = { id: string; price: ModelPrice };

/**
 * Bedrock's stated default for model inference: prompts and completions are not stored or used for training.
 * Confirm against the current Bedrock data-protection terms for your account and region, and override if needed.
 */
export const BEDROCK_DATA_POLICY: DataPolicy = { trainsOnData: false, retentionDays: 0, region: 'us' };

type ConverseClient = { send(command: ConverseCommand): Promise<ConverseCommandOutput> };

export type BedrockProviderOptions = {
  /**
   * Route model names -> Bedrock ids and prices. Required: ids differ by region and change with new releases, so
   * look them up (`aws bedrock list-inference-profiles`) rather than trusting a default.
   */
  models: Readonly<Record<string, BedrockModel>>;
  region?: string;
  /** Defaults to a BedrockRuntimeClient with one retry; the guarded client owns fallback. */
  client?: ConverseClient;
  effort?: 'low' | 'medium' | 'high';
  dataPolicy?: DataPolicy;
  /** Provider id used in routes. Default 'bedrock'. */
  id?: string;
};

export function bedrockProvider(opts: BedrockProviderOptions): Provider {
  const client: ConverseClient = opts.client ?? new BedrockRuntimeClient({ ...(opts.region ? { region: opts.region } : {}), maxAttempts: 2 });
  const effort = opts.effort ?? 'low';
  const prices = Object.fromEntries(Object.entries(opts.models).map(([name, m]) => [name, m.price]));
  return {
    id: opts.id ?? 'bedrock',
    dataPolicy: opts.dataPolicy ?? BEDROCK_DATA_POLICY,
    prices,
    async generate(req: GenerateRequest): Promise<GenerateReply> {
      const model = opts.models[req.model];
      if (!model) throw new Error(`bedrock: no id configured for model "${req.model}"`);
      const out = await client.send(new ConverseCommand({
        modelId: model.id,
        system: [{ text: req.system }],
        messages: [{ role: 'user', content: [{ text: req.input }] }],
        inferenceConfig: { maxTokens: req.maxOutputTokens }, // always explicit: unset reserves the model maximum
        outputConfig: {
          effort,
          textFormat: { type: 'json_schema', structure: { jsonSchema: { name: 'output', schema: JSON.stringify(toStructuredOutputSchema(req.jsonSchema)) } } },
        },
      }));
      // A refusal, guardrail or max_tokens stop can leave no JSON or partial JSON. Return what there is; the schema check rejects it.
      const blocks = out.output?.message?.content ?? [];
      const text = out.stopReason === 'content_filtered' || out.stopReason === 'guardrail_intervened' ? '' : blocks.map((b) => b.text ?? '').join('');
      return { text, inputTokens: out.usage?.inputTokens ?? 0, outputTokens: out.usage?.outputTokens ?? 0 };
    },
  };
}

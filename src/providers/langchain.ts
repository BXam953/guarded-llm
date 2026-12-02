import { ChatAnthropic } from '@langchain/anthropic';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import type { BaseMessage } from '@langchain/core/messages';
import type { DataPolicy, GenerateReply, GenerateRequest, ModelPrice, Provider } from '../types.js';
import { ANTHROPIC_DATA_POLICY, ANTHROPIC_PRICES } from './anthropic.js';

// LangChain adapter. Works with any LangChain chat model that can call tools: the answer comes back as the arguments
// of a `record_output` tool call. Tool choice is "auto" plus an instruction, because some current models reject a
// forced tool choice; a reply with no tool call becomes empty text, which the client's schema check rejects and
// retries. Tracing to LangSmith is refused unless you opt in, because traces would carry request text off-site.

const TOOL = 'record_output';
const INSTRUCTION = `\n\nAlways answer by calling the ${TOOL} tool exactly once. Do not answer in plain text.`;

/** The part of a LangChain chat model this adapter uses. ChatAnthropic and other tool-calling chat models fit it. */
export type ToolCallingModel = {
  bindTools(tools: Record<string, unknown>[], kwargs: { tool_choice: string }): {
    invoke(messages: BaseMessage[]): Promise<{
      tool_calls?: { name: string; args: Record<string, unknown> }[];
      usage_metadata?: { input_tokens: number; output_tokens: number };
    }>;
  };
};

export type LangchainProfile = {
  id: string;
  dataPolicy: DataPolicy;
  prices: Readonly<Record<string, ModelPrice>>;
  makeModel: (args: { model: string; maxOutputTokens: number }) => ToolCallingModel;
  /** Allow LangSmith tracing. Off by default. */
  allowTracing?: boolean;
};

const TRACING_VARS = ['LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGCHAIN_TRACING'];

export function assertNoTracing(env: Record<string, string | undefined> = process.env): void {
  const on = TRACING_VARS.filter((k) => env[k]?.toLowerCase() === 'true');
  if (on.length) throw new Error(`LangChain tracing is on (${on.join(', ')}); set allowTracing: true if request text may leave this service`);
}

// Values go in as template variables, so braces in a prompt or JSON input are never read as placeholders.
const PROMPT = ChatPromptTemplate.fromMessages([['system', '{system}'], ['human', '{input}']]);

function toolParameters(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

export function langchainProvider(profile: LangchainProfile): Provider {
  if (!profile.allowTracing) assertNoTracing();
  return {
    id: profile.id,
    dataPolicy: profile.dataPolicy,
    prices: profile.prices,
    async generate(req: GenerateRequest): Promise<GenerateReply> {
      if (!profile.allowTracing) assertNoTracing(); // env can change after start-up
      const tool = { type: 'function', function: { name: TOOL, description: 'Record the structured answer.', parameters: toolParameters(req.jsonSchema) } };
      const model = profile.makeModel({ model: req.model, maxOutputTokens: req.maxOutputTokens }).bindTools([tool], { tool_choice: 'auto' });
      const reply = await model.invoke(await PROMPT.formatMessages({ system: req.system + INSTRUCTION, input: req.input }));
      const call = reply.tool_calls?.find((c) => c.name === TOOL);
      return {
        text: call ? JSON.stringify(call.args) : '',
        inputTokens: reply.usage_metadata?.input_tokens ?? 0,
        outputTokens: reply.usage_metadata?.output_tokens ?? 0,
      };
    },
  };
}

export type LangchainAnthropicOptions = {
  apiKey?: string;
  allowTracing?: boolean;
  /** For tests: replaces the Anthropic SDK client ChatAnthropic builds. */
  createClient?: (options: unknown) => unknown;
};

/** Claude through LangChain: same terms and prices as the native adapter, different code path. */
export function langchainAnthropic(opts: LangchainAnthropicOptions = {}): Provider {
  return langchainProvider({
    id: 'langchain-anthropic',
    dataPolicy: ANTHROPIC_DATA_POLICY,
    prices: ANTHROPIC_PRICES,
    ...(opts.allowTracing !== undefined ? { allowTracing: opts.allowTracing } : {}),
    makeModel: ({ model, maxOutputTokens }) =>
      new ChatAnthropic({
        model,
        maxTokens: maxOutputTokens,
        maxRetries: 1,
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.createClient ? { createClient: opts.createClient as never } : {}),
      }) as unknown as ToolCallingModel,
  });
}

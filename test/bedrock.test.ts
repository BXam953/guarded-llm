import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createLlm } from '../src/client.js';
import { bedrockProvider } from '../src/providers/bedrock.js';

// A stand-in for BedrockRuntimeClient.send: no network, records the ConverseCommand input it was given.
function stubClient(reply: { text?: string; stopReason?: string } | Error) {
  const send = vi.fn(async (cmd: { input: Record<string, unknown> }) => {
    void cmd;
    if (reply instanceof Error) throw reply;
    return {
      output: { message: { role: 'assistant', content: reply.text === undefined ? [] : [{ text: reply.text }] } },
      stopReason: reply.stopReason ?? 'end_turn',
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
    };
  });
  return { client: { send } as never, send };
}

const models = { 'claude-haiku-5-5': { id: 'us.example.haiku-v1:0', price: { inputPerMTok: 1, outputPerMTok: 5 } } };
const req = {
  model: 'claude-haiku-5-5', system: 'Extract.', input: 'hello', maxOutputTokens: 300,
  jsonSchema: { $schema: 'x', type: 'object', properties: { n: { type: 'number', minimum: 0 } }, required: ['n'] },
};

describe('bedrockProvider', () => {
  it('sends a Converse request with explicit maxTokens and a json_schema output format, mapped to the Bedrock id', async () => {
    const { client, send } = stubClient({ text: '{"n":0.5}' });
    const reply = await bedrockProvider({ models, client }).generate(req);
    expect(reply).toEqual({ text: '{"n":0.5}', inputTokens: 120, outputTokens: 30 });
    const input = send.mock.calls[0]![0].input as Record<string, any>;
    expect(input).toMatchObject({ modelId: 'us.example.haiku-v1:0', system: [{ text: 'Extract.' }], messages: [{ role: 'user', content: [{ text: 'hello' }] }], inferenceConfig: { maxTokens: 300 } });
    expect(input.outputConfig.effort).toBe('low');
    expect(input.outputConfig.textFormat.type).toBe('json_schema');
    // Same cleaning as the Anthropic adapter: unsupported keywords dropped, objects closed.
    expect(JSON.parse(input.outputConfig.textFormat.structure.jsonSchema.schema)).toEqual({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false });
  });

  it('returns empty text when content is filtered, so the schema check rejects it', async () => {
    const { client } = stubClient({ text: 'partial', stopReason: 'guardrail_intervened' });
    expect((await bedrockProvider({ models, client }).generate(req)).text).toBe('');
  });

  it('refuses a model with no configured id instead of guessing one', async () => {
    const { client, send } = stubClient({ text: '{}' });
    await expect(bedrockProvider({ models, client }).generate({ ...req, model: 'claude-opus-5-5' })).rejects.toThrow(/no id configured/);
    expect(send).not.toHaveBeenCalled();
  });

  it('exposes prices per route model, so budgets and usage work as with any provider', () => {
    expect(bedrockProvider({ models, client: stubClient({}).client }).prices).toEqual({ 'claude-haiku-5-5': { inputPerMTok: 1, outputPerMTok: 5 } });
  });

  it('works end to end through the guarded client, and a provider error becomes a value', async () => {
    const tasks = { t: { route: { provider: 'bedrock', model: 'claude-haiku-5-5' }, dataClass: 'personal' as const, maxInputChars: 100, maxOutputTokens: 100, monthlyBudgetUsd: 1 } };
    const ok = createLlm({ providers: () => [bedrockProvider({ models, client: stubClient({ text: '{"n":1}' }).client })], tasks, globalMonthlyBudgetUsd: 1, spendThisMonth: () => 0 });
    expect(await ok.run({ task: 't', system: 's', input: 'x', schema: z.object({ n: z.number() }) })).toMatchObject({ ok: true, data: { n: 1 } });
    const down = createLlm({ providers: () => [bedrockProvider({ models, client: stubClient(new Error('ThrottlingException')).client })], tasks, globalMonthlyBudgetUsd: 1, spendThisMonth: () => 0 });
    expect(await down.run({ task: 't', system: 's', input: 'x', schema: z.object({ n: z.number() }) })).toMatchObject({ ok: false, error: 'provider' });
  });
});

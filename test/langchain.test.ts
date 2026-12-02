import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoTracing, langchainProvider, type ToolCallingModel } from '../src/providers/langchain.js';
import { ANTHROPIC_DATA_POLICY } from '../src/providers/anthropic.js';

type Reply = Awaited<ReturnType<ReturnType<ToolCallingModel['bindTools']>['invoke']>>;

function stubModel(reply: Reply) {
  const bindTools = vi.fn();
  const invoke = vi.fn(async () => reply);
  const model: ToolCallingModel = { bindTools: (tools, kwargs) => { bindTools(tools, kwargs); return { invoke }; } };
  return { model, bindTools, invoke };
}

const profile = (model: ToolCallingModel) => ({
  id: 'lc',
  dataPolicy: ANTHROPIC_DATA_POLICY,
  prices: { m: { inputPerMTok: 1, outputPerMTok: 1 } },
  makeModel: () => model,
});

const req = { model: 'm', system: 'Use {braces} safely.', input: '{"json": true}', maxOutputTokens: 100, jsonSchema: { $schema: 'x', type: 'object' } };

afterEach(() => vi.unstubAllEnvs());

describe('langchainProvider', () => {
  it('returns the record_output tool arguments as JSON text', async () => {
    const { model, bindTools, invoke } = stubModel({ tool_calls: [{ name: 'record_output', args: { a: 1 } }], usage_metadata: { input_tokens: 9, output_tokens: 3 } });
    const reply = await langchainProvider(profile(model)).generate(req);
    expect(reply).toEqual({ text: '{"a":1}', inputTokens: 9, outputTokens: 3 });
    const [tools, kwargs] = bindTools.mock.calls[0]!;
    expect(kwargs).toEqual({ tool_choice: 'auto' }); // forced tool choice is rejected by some current models
    expect(tools[0].function.parameters).toEqual({ type: 'object' }); // $schema dropped
    const messages = (invoke.mock.calls[0] as unknown as [{ content: string }[]])[0];
    expect(messages[0]!.content).toContain('{braces}'); // braces are not template placeholders
    expect(messages[0]!.content).toContain('record_output');
    expect(messages[1]!.content).toBe('{"json": true}');
  });

  it('returns empty text when the model answers without the tool', async () => {
    const { model } = stubModel({ tool_calls: [] });
    expect(await langchainProvider(profile(model)).generate(req)).toEqual({ text: '', inputTokens: 0, outputTokens: 0 });
  });

  it('refuses to run with tracing on unless allowed', async () => {
    const { model } = stubModel({ tool_calls: [] });
    vi.stubEnv('LANGSMITH_TRACING', 'true');
    expect(() => langchainProvider(profile(model))).toThrow('tracing is on');
    expect(() => langchainProvider({ ...profile(model), allowTracing: true })).not.toThrow();
  });

  it('checks tracing again on every call', async () => {
    const { model } = stubModel({ tool_calls: [] });
    const provider = langchainProvider(profile(model));
    vi.stubEnv('LANGCHAIN_TRACING_V2', 'TRUE');
    await expect(provider.generate(req)).rejects.toThrow('tracing is on');
  });

  it('assertNoTracing ignores values other than true', () => {
    expect(() => assertNoTracing({ LANGSMITH_TRACING: 'false' })).not.toThrow();
  });
});

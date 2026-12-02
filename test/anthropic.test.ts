import { describe, expect, it, vi } from 'vitest';
import { anthropicProvider, toStructuredOutputSchema } from '../src/providers/anthropic.js';

// A stand-in for the SDK client's messages.create: no network, records what it was sent.
function stubClient(reply: { text?: string; stop_reason?: string }) {
  const create = vi.fn(async (_params: Record<string, unknown>) => ({
    content: reply.text === undefined ? [] : [{ type: 'text', text: reply.text }],
    stop_reason: reply.stop_reason ?? 'end_turn',
    usage: { input_tokens: 120, output_tokens: 30 },
  }));
  return { client: { messages: { create } } as never, create };
}

const req = {
  model: 'claude-haiku-5-5',
  system: 'Extract.',
  input: 'hello',
  maxOutputTokens: 300,
  jsonSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { n: { type: 'number', minimum: 0, maximum: 1 }, tags: { type: 'array', items: { type: 'string', maxLength: 5 }, maxItems: 3 } }, required: ['n', 'tags'] },
};

describe('anthropicProvider', () => {
  it('sends a structured-output request and maps the reply and usage', async () => {
    const { client, create } = stubClient({ text: '{"n":0.5,"tags":[]}' });
    const reply = await anthropicProvider({ client }).generate(req);
    expect(reply).toEqual({ text: '{"n":0.5,"tags":[]}', inputTokens: 120, outputTokens: 30 });
    const params = create.mock.calls[0]![0];
    expect(params).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 300, system: 'Extract.', messages: [{ role: 'user', content: 'hello' }] });
    expect(params.output_config).toMatchObject({ effort: 'low', format: { type: 'json_schema' } });
  });

  it('returns empty text on a refusal so the schema check rejects it', async () => {
    const { client } = stubClient({ text: 'I cannot help with that.', stop_reason: 'refusal' });
    expect((await anthropicProvider({ client }).generate(req)).text).toBe('');
  });

  it('returns empty text when there is no text block', async () => {
    const { client } = stubClient({});
    expect((await anthropicProvider({ client }).generate(req)).text).toBe('');
  });

  it('declares prices for the models it serves', () => {
    const { client } = stubClient({});
    expect(Object.keys(anthropicProvider({ client }).prices)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
  });
});

describe('toStructuredOutputSchema', () => {
  it('drops unsupported constraints and closes every object', () => {
    expect(toStructuredOutputSchema(req.jsonSchema)).toEqual({
      type: 'object',
      properties: { n: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } } },
      required: ['n', 'tags'],
      additionalProperties: false,
    });
  });
});

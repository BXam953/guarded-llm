import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { choose, createLlm, pickOrDefault, type TaskConfig } from '../src/index.js';
import { fakeProvider, type ScriptEntry } from '../src/testing.js';

const OPTIONS = ['full_refund', 'replacement', 'store_credit'] as const;
type Option = (typeof OPTIONS)[number];

const task: TaskConfig = { route: { provider: 'fake', model: 'fake-small' }, dataClass: 'personal', maxInputChars: 5000, maxOutputTokens: 200, monthlyBudgetUsd: 5 };

function setup(script: ScriptEntry[]) {
  const provider = fakeProvider(script);
  const llm = createLlm({ providers: () => [provider], tasks: { pick: task }, globalMonthlyBudgetUsd: 50, spendThisMonth: () => 0 });
  const pick = (options: readonly Option[] = OPTIONS, fallback: Option = 'replacement') =>
    choose(llm, { task: 'pick', system: 'Pick the best resolution.', options, fallback, context: { issue: 'damaged' } });
  return { provider, pick };
}

describe('choose', () => {
  it("uses the model's pick when it is one of the options", async () => {
    const { pick } = setup([JSON.stringify({ choice: 'full_refund', reason: 'second damaged item' })]);
    expect(await pick()).toMatchObject({ choice: 'full_refund', source: 'model', reason: 'second damaged item', rejected: null, error: null });
  });

  it('keeps the default and reports the pick when the model goes outside the options', async () => {
    const { pick, provider } = setup([JSON.stringify({ choice: 'refund_5000_usd', reason: 'customer asked' })]);
    expect(await pick()).toMatchObject({ choice: 'replacement', source: 'default', rejected: 'refund_5000_usd', reason: null });
    expect(provider.calls).toHaveLength(1); // not a schema retry
  });

  it('keeps the default when the model call fails', async () => {
    const { pick } = setup([new Error('down')]);
    expect(await pick()).toMatchObject({ choice: 'replacement', source: 'default', error: 'provider' });
  });

  it('sends the options as an enum and the context as JSON', async () => {
    const { pick, provider } = setup([JSON.stringify({ choice: 'store_credit', reason: 'r' })]);
    await pick();
    const req = provider.calls[0]!;
    expect(req.jsonSchema).toMatchObject({ properties: { choice: { enum: [...OPTIONS] } } });
    expect(JSON.parse(req.input)).toEqual({ options: [...OPTIONS], context: { issue: 'damaged' } });
  });

  it('makes no call when there is only one option', async () => {
    const { pick, provider } = setup([JSON.stringify({ choice: 'x', reason: 'r' })]);
    expect(await pick(['replacement'], 'replacement')).toMatchObject({ choice: 'replacement', source: 'only_option', usage: null });
    expect(provider.calls).toHaveLength(0);
  });

  it('throws when the default is not one of the options', async () => {
    const { pick } = setup([JSON.stringify({ choice: 'x', reason: 'r' })]);
    await expect(pick(['full_refund', 'store_credit'], 'replacement')).rejects.toThrow('not one of the options');
  });

  it('property: whatever the model returns, the choice is always one of the options', async () => {
    const reply = fc.oneof(
      fc.record({ choice: fc.oneof(fc.constantFrom(...OPTIONS), fc.string()), reason: fc.string() }).map((r) => JSON.stringify(r)),
      fc.string(), // anything at all, including broken JSON
    );
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fc.constantFrom(...OPTIONS), { minLength: 1 }), reply, async (options, text) => {
        const { pick } = setup([text]);
        const result = await pick(options, options[0]!);
        expect(options).toContain(result.choice);
      }),
      { numRuns: 300 },
    );
  });
});

describe('pickOrDefault', () => {
  it('property: returns the pick only when it is an option, else the default', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.string(), { minLength: 1 }), fc.anything(), (options, pick) => {
        const r = pickOrDefault(options, options[0]!, pick);
        expect(options).toContain(r.choice);
        expect(r.accepted).toBe(options.includes(pick as string));
        if (r.accepted) expect(r.choice).toBe(pick);
      }),
    );
  });
});

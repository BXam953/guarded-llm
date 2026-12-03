import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { choose, createLlm, createScreen } from '../src/index.js';
import { fakeProvider } from '../src/testing.js';

// The README's code, run for real (with a scripted provider in place of a vendor). If this breaks, the README is wrong.

describe('README quick start', () => {
  it('runs as written', async () => {
    const provider = fakeProvider([
      JSON.stringify({ issue: 'damaged', orderId: 'A1001' }),
      JSON.stringify({ choice: 'store_credit', reason: 'customer asked for credit' }),
    ], { id: 'anthropic', prices: { 'claude-haiku-5-5': { inputPerMTok: 1, outputPerMTok: 5 } } });

    // --- README: client
    const llm = createLlm({
      providers: () => [provider], // e.g. anthropicProvider() from 'guarded-llm/anthropic'
      tasks: {
        extract: {
          route: { provider: 'anthropic', model: 'claude-haiku-5-5' },
          dataClass: 'personal', maxInputChars: 4000, maxOutputTokens: 1024, monthlyBudgetUsd: 20,
        },
      },
      globalMonthlyBudgetUsd: 50,
      spendThisMonth: () => 0, // read from your usage table
      record: (row) => { void row; }, // counts and cost only, never prompt or reply text
    });

    const Facts = z.object({ issue: z.enum(['damaged', 'late', 'other']), orderId: z.string().nullable() });
    const r = await llm.run({ task: 'extract', system: 'Record the facts in this ticket.', input: 'My vase (A1001) arrived broken', schema: Facts });
    if (!r.ok) throw new Error(r.error); // 'budget' | 'policy' | 'too_long' | 'invalid' | 'provider' | 'not_configured'
    expect(r.data).toEqual({ issue: 'damaged', orderId: 'A1001' });

    // --- README: choose
    const picked = await choose(llm, {
      task: 'extract', system: 'Pick the best resolution.',
      options: ['replacement', 'full_refund', 'store_credit'], fallback: 'replacement',
      context: { issue: 'damaged', amountUsd: 45 },
    });
    expect(picked).toMatchObject({ choice: 'store_credit', source: 'model', rejected: null });

    // --- README: screen
    const screen = createScreen([
      { id: 'legal', outcome: 'stop', match: [/\b(lawyer|sue|lawsuit)\b/], unless: [/\bnot (going to )?sue\b/] },
    ]);
    expect(screen("I'm calling my lawyer")).toEqual({ outcome: 'stop', ruleId: 'legal', matched: 'lawyer' });
    expect(screen("I'm not going to sue, just want my parcel").outcome).toBe('pass');
  });
});

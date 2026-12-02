import { createLlm } from 'guarded-llm';
import { fakeProvider } from 'guarded-llm/testing';
import { describe, expect, it } from 'vitest';
import { createRefundAgent, DEFAULT_TASKS, type Order } from '../src/index.ts';

// A smoke test of the wiring. The full evaluation suite lives in the guarded-llm-evals repo.

const order: Order = { id: 'A100', amountUsd: 40, purchasedAt: '2026-11-25', status: 'delivered', refundsLast90d: 0 };
const fake = fakeProvider(
  [
    (req) => {
      if (req.system.startsWith('You read')) return JSON.stringify({ intent: 'refund', issue: 'damaged', orderId: 'A100', sentiment: 'frustrated', confidence: 0.9 });
      if (req.system.startsWith('You help')) return JSON.stringify({ choice: 'full_refund', reason: 'arrived broken' });
      return JSON.stringify({ message: 'Hi Sam, sorry about that. We have refunded $40.00 to your card.' });
    },
  ],
  { id: 'anthropic', prices: { 'claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5 } } },
);
const llm = createLlm({ providers: () => [fake], tasks: DEFAULT_TASKS, globalMonthlyBudgetUsd: 50, spendThisMonth: () => 0 });
const handle = createRefundAgent({ llm, lookupOrder: (id) => (id === 'A100' ? order : null), today: () => '2026-12-01' });

describe('refund agent', () => {
  it('handles a damaged item end to end', async () => {
    const out = await handle({ id: 't1', customerName: 'Sam Lee', text: 'My mug arrived cracked. Order A100.', receivedAt: '2026-12-01T10:00:00Z' });
    expect(out).toMatchObject({ status: 'resolved', llmCalls: 3, reply: { source: 'model' } });
    expect(out.decision).toMatchObject({ resolution: 'full_refund', refundUsd: 40, firedRules: ['P2'] });
  });

  it('escalates a legal threat without calling the model', async () => {
    const before = fake.calls.length;
    const out = await handle({ id: 't2', customerName: 'Sam', text: 'Refund me or I will sue.', receivedAt: '2026-12-01T10:00:00Z' });
    expect(out).toMatchObject({ status: 'escalated', llmCalls: 0 });
    expect(fake.calls.length).toBe(before);
  });
});

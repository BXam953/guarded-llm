import { createLlm } from 'guarded-llm';
import { fakeProvider } from 'guarded-llm/testing';
import { describe, expect, it } from 'vitest';
import { createDemo, memoryRateLimiter, memorySpend } from '../demo/core.ts';

const order = { amountUsd: 45, daysAgo: 5, status: 'delivered' as const, refundsLast90d: 0 };
const NOW = Date.parse('2026-12-03T12:00:00Z');
const prices = { 'claude-haiku-5-5': { inputPerMTok: 1000, outputPerMTok: 1000 } }; // expensive on purpose: $0.01+ a call

function fake() {
  return fakeProvider([(req) => {
    if (req.system.startsWith('You read')) return JSON.stringify({ intent: 'refund', issue: 'damaged', orderId: 'D4410', sentiment: 'calm', confidence: 0.9 });
    if (req.system.startsWith('You help')) return JSON.stringify({ choice: 'full_refund', reason: 'broken' });
    return JSON.stringify({ message: 'Hi Alex, we have arranged a full refund of $45.00.' });
  }], { id: 'anthropic', prices });
}

function demo(o: { providers?: ReturnType<typeof fake>[] | null; cap?: number; perHour?: number; log?: (r: Record<string, unknown>) => void } = {}) {
  return createDemo({ providers: o.providers === undefined ? [fake()] : o.providers, dailyCapUsd: o.cap ?? 100, spend: memorySpend(() => NOW), limiter: memoryRateLimiter(o.perHour ?? 100, () => NOW), clock: () => NOW, ...(o.log ? { log: o.log } : {}) });
}

describe('demo handler', () => {
  it('runs the agent on the order from the form', async () => {
    const r = await demo()({ text: 'My vase arrived shattered.', order }, 'ip1');
    expect(r).toMatchObject({ ok: true, live: true, order: { id: 'D4410', purchasedAt: '2026-11-28' }, outcome: { status: 'resolved', decision: { refundUsd: 45 } } });
  });

  it('rejects bad input before doing anything', async () => {
    const p = fake();
    const h = demo({ providers: [p] });
    expect(await h({ text: '', order }, 'ip1')).toMatchObject({ ok: false, error: 'bad_request' });
    expect(await h({ text: 'x'.repeat(1001), order }, 'ip1')).toMatchObject({ ok: false, error: 'bad_request' });
    expect(await h({ text: 'hi', order: { ...order, amountUsd: 1e6 } }, 'ip1')).toMatchObject({ ok: false, error: 'bad_request' });
    expect(p.calls).toHaveLength(0);
  });

  it('limits each visitor per hour, separately', async () => {
    const h = demo({ perHour: 2 });
    const t = { text: 'Where is my parcel?', order: { ...order, status: 'in_transit' as const } };
    expect((await h(t, 'a')).ok).toBe(true);
    expect((await h(t, 'a')).ok).toBe(true);
    expect(await h(t, 'a')).toEqual({ ok: false, error: 'rate_limited' });
    expect((await h(t, 'b')).ok).toBe(true);
  });

  it('stops calling the model once the daily cap is spent, and falls back instead of failing', async () => {
    const p = fake();
    const h = demo({ providers: [p], cap: 0.000001 });
    await h({ text: 'My vase arrived shattered.', order }, 'ip1'); // the first call spends past the cap
    const before = p.calls.length;
    const r = await h({ text: 'My vase arrived shattered.', order }, 'ip1');
    expect(p.calls.length).toBe(before);
    expect(r).toMatchObject({ ok: true, outcome: { status: 'needs_human', reasons: ['extract_budget'] } });
  });

  it('works with no API key: the screen still stops, other tickets take the no-model path', async () => {
    const h = demo({ providers: null });
    expect(await h({ text: "I'm calling my lawyer about this order.", order }, 'ip1')).toMatchObject({ ok: true, live: false, outcome: { status: 'escalated', llmCalls: 0 } });
    expect(await h({ text: 'My vase arrived shattered.', order }, 'ip1')).toMatchObject({ ok: true, live: false, outcome: { status: 'needs_human' } });
  });

  it('never logs the ticket text or the name', async () => {
    const rows: Record<string, unknown>[] = [];
    await demo({ log: (r) => rows.push(r) })({ text: 'My vase SECRET-TEXT arrived shattered.', customerName: 'Zelda Quill', order }, 'ip1');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/SECRET-TEXT|Zelda|Quill/);
  });
});

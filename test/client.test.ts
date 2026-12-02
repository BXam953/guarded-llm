import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLlm, routeProblem, type TaskConfig, type UsageRecord } from '../src/index.js';
import { fakeProvider, type FakeProvider } from '../src/testing.js';

const Answer = z.object({ label: z.enum(['yes', 'no']), score: z.number().min(0).max(1) });
const good = JSON.stringify({ label: 'yes', score: 0.9 });
const bad = JSON.stringify({ label: 'maybe', score: 2 });

const base: TaskConfig = {
  route: { provider: 'primary', model: 'fake-small' },
  fallback: { provider: 'backup', model: 'fake-small' },
  dataClass: 'personal',
  maxInputChars: 1000,
  maxOutputTokens: 200,
  monthlyBudgetUsd: 5,
};

function setup(opts: { primary?: FakeProvider; backup?: FakeProvider; task?: Partial<TaskConfig>; spend?: { task?: number; all?: number }; global?: number } = {}) {
  const rows: UsageRecord[] = [];
  const providers = [opts.primary, opts.backup].filter((p): p is FakeProvider => !!p);
  let t = 0;
  const llm = createLlm({
    providers: () => providers,
    tasks: { classify: { ...base, ...opts.task } },
    globalMonthlyBudgetUsd: opts.global ?? 50,
    spendThisMonth: (task) => (task ? opts.spend?.task ?? 0 : opts.spend?.all ?? 0),
    record: (r) => { rows.push(r); },
    clock: () => (t += 10),
  });
  const run = (input: unknown = 'is this spam?') => llm.run({ task: 'classify', system: 'Classify.', input, schema: Answer });
  return { llm, run, rows };
}

describe('createLlm', () => {
  it('returns validated data with usage on a good reply', async () => {
    const primary = fakeProvider([good], { id: 'primary' });
    const { run, rows } = setup({ primary });
    const r = await run();
    expect(r).toMatchObject({ ok: true, data: { label: 'yes', score: 0.9 } });
    if (!r.ok) throw new Error('unreachable');
    // 200 input tokens at $1/M + 40 output at $2/M
    expect(r.usage.costUsd).toBeCloseTo(0.00028, 8);
    expect(r.usage).toMatchObject({ attempts: 1, provider: 'primary', model: 'fake-small', latencyMs: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe('ok');
  });

  it('sends the JSON Schema built from the zod schema', async () => {
    const primary = fakeProvider([good], { id: 'primary' });
    await setup({ primary }).run();
    expect(primary.calls[0]!.jsonSchema).toMatchObject({ type: 'object', properties: { label: { enum: ['yes', 'no'] } } });
  });

  it('sends non-string input as JSON', async () => {
    const primary = fakeProvider([good], { id: 'primary' });
    await setup({ primary }).run({ text: 'hi', n: 1 });
    expect(primary.calls[0]!.input).toBe('{"text":"hi","n":1}');
  });

  it('retries once with a hint built from the failed checks, never from the reply', async () => {
    const primary = fakeProvider([bad, good], { id: 'primary' });
    const { run, rows } = setup({ primary });
    const r = await run();
    expect(r.ok).toBe(true);
    expect(primary.calls).toHaveLength(2);
    const retry = primary.calls[1]!.input;
    expect(retry.startsWith('is this spam?')).toBe(true);
    expect(retry).toContain('label:');
    expect(retry).not.toContain('maybe'); // the bad reply's text is not echoed back
    expect(rows.map((x) => x.outcome)).toEqual(['invalid', 'ok']);
    if (r.ok) expect(r.usage.attempts).toBe(2);
  });

  it('treats non-JSON and empty replies as invalid', async () => {
    const primary = fakeProvider(['not json', ''], { id: 'primary' });
    const r = await setup({ primary }).run();
    expect(r).toMatchObject({ ok: false, error: 'invalid', issues: ['the reply was not valid JSON'] });
  });

  it('moves to the fallback after two invalid replies', async () => {
    const primary = fakeProvider([bad], { id: 'primary' });
    const backup = fakeProvider([good], { id: 'backup' });
    const { run, rows } = setup({ primary, backup });
    const r = await run();
    expect(r.ok).toBe(true);
    expect(primary.calls).toHaveLength(2);
    expect(backup.calls).toHaveLength(1);
    expect(backup.calls[0]!.input).toBe('is this spam?'); // the fallback starts clean
    expect(rows.map((x) => `${x.provider}:${x.outcome}`)).toEqual(['primary:invalid', 'primary:invalid', 'backup:ok']);
    if (r.ok) expect(r.usage).toMatchObject({ attempts: 3, provider: 'backup' });
  });

  it('moves to the fallback straight away on a provider error', async () => {
    const primary = fakeProvider([new Error('503')], { id: 'primary' });
    const backup = fakeProvider([good], { id: 'backup' });
    const { run, rows } = setup({ primary, backup });
    expect((await run()).ok).toBe(true);
    expect(primary.calls).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'provider_error', costUsd: 0 });
  });

  it('reports provider when every route errors, and counts spend on failed runs', async () => {
    const primary = fakeProvider([bad], { id: 'primary' });
    const backup = fakeProvider([new Error('timeout')], { id: 'backup' });
    const r = await setup({ primary, backup }).run();
    expect(r).toMatchObject({ ok: false, error: 'provider' });
    expect(r.ok === false && r.usage?.costUsd).toBeGreaterThan(0); // the two invalid primary replies still cost money
  });

  it('refuses sensitive data for a provider that trains on it, without calling it', async () => {
    const primary = fakeProvider([good], { id: 'primary', dataPolicy: { trainsOnData: true } });
    const r = await setup({ primary, task: { dataClass: 'sensitive', fallback: undefined } }).run();
    expect(r).toMatchObject({ ok: false, error: 'policy' });
    expect(primary.calls).toHaveLength(0);
  });

  it('skips a refused primary and uses an allowed fallback', async () => {
    const primary = fakeProvider([good], { id: 'primary', dataPolicy: { retentionDays: 365 } });
    const backup = fakeProvider([good], { id: 'backup', dataPolicy: { retentionDays: 0 } });
    const r = await setup({ primary, backup, task: { dataClass: 'sensitive' } }).run();
    expect(r.ok).toBe(true);
    expect(primary.calls).toHaveLength(0);
  });

  it('is not_configured when no routed provider exists', async () => {
    expect(await setup().run()).toMatchObject({ ok: false, error: 'not_configured', usage: null });
  });

  it('refuses input over the task limit before any call', async () => {
    const primary = fakeProvider([good], { id: 'primary' });
    expect(await setup({ primary }).run('x'.repeat(1001))).toMatchObject({ ok: false, error: 'too_long' });
    expect(primary.calls).toHaveLength(0);
  });

  it('stops at the task budget and at the global budget', async () => {
    const p1 = fakeProvider([good], { id: 'primary' });
    expect(await setup({ primary: p1, spend: { task: 5 } }).run()).toMatchObject({ ok: false, error: 'budget' });
    const p2 = fakeProvider([good], { id: 'primary' });
    expect(await setup({ primary: p2, spend: { all: 50 } }).run()).toMatchObject({ ok: false, error: 'budget' });
    expect(p1.calls.length + p2.calls.length).toBe(0);
  });

  it('usage rows carry counts only, never text', async () => {
    const primary = fakeProvider([bad, good], { id: 'primary' });
    const { run, rows } = setup({ primary });
    await run('my card number is 4111 1111 1111 1111');
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['attempt', 'costUsd', 'inputTokens', 'latencyMs', 'model', 'outcome', 'outputTokens', 'provider', 'task']);
      expect(JSON.stringify(row)).not.toContain('4111');
    }
  });

  it('uses a custom retry hint and JSON Schema when given', async () => {
    const primary = fakeProvider([bad, good], { id: 'primary' });
    const { llm } = setup({ primary });
    await llm.run({ task: 'classify', system: 's', input: 'q', schema: Answer, jsonSchema: { type: 'object' }, retryHint: (i) => `FIX ${i.length}` });
    expect(primary.calls[0]!.jsonSchema).toEqual({ type: 'object' });
    expect(primary.calls[1]!.input).toBe('q\n\nFIX 2');
  });

  it('throws on an unknown task (a programming error, not a runtime outcome)', async () => {
    const { llm } = setup();
    await expect(llm.run({ task: 'nope' as 'classify', system: '', input: '', schema: Answer })).rejects.toThrow('unknown task');
  });
});

describe('routeProblem', () => {
  const p = fakeProvider([good], { id: 'primary' });
  it('names the reason a route cannot serve a task', () => {
    expect(routeProblem(undefined, base.route, base)).toBe('missing');
    expect(routeProblem(p, { provider: 'primary', model: 'unpriced' }, base)).toBe('price');
    expect(routeProblem(fakeProvider([good], { dataPolicy: { retentionDays: null } }), base.route, { ...base, dataClass: 'sensitive' })).toBe('policy');
    expect(routeProblem(p, base.route, base)).toBeNull();
  });
});

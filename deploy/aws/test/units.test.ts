import type { AddressInfo } from 'node:net';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { fakeProvider } from 'guarded-llm/testing';
import { memoryRateLimiter, memorySpend } from 'refund-agent/demo';
import { describe, expect, it, vi } from 'vitest';
import { dynamoRateLimiter, dynamoSpend, visitorHash } from '../src/dynamo.ts';
import { createGate, visitorOf, type HttpEvent } from '../src/gate.ts';
import { createRuntimeServer } from '../src/runtime.ts';

const order = { amountUsd: 45, daysAgo: 5, status: 'delivered', refundsLast90d: 0 };
const NOW = Date.parse('2026-12-04T10:30:00Z');

describe('dynamo stores', () => {
  it('spend: reads the day item and adds atomically with a ttl', async () => {
    const send = vi.fn(async (cmd: { input: Record<string, any> }) => (cmd.constructor.name === 'GetItemCommand' ? { Item: { usd: { N: '0.25' } } } : {}));
    const s = dynamoSpend({ send } as never, 'T', () => NOW);
    expect(await s.today()).toBe(0.25);
    await s.add(0.01);
    await s.add(0); // nothing spent, nothing written
    expect(send).toHaveBeenCalledTimes(2);
    const upd = send.mock.calls[1]![0].input;
    expect(upd).toMatchObject({ TableName: 'T', Key: { pk: { S: 'spend#2026-12-04' } }, UpdateExpression: 'ADD usd :u SET #ttl = :t' });
  });

  it('rate limit: one conditional update per request; a failed condition means over the limit; never stores the raw IP', async () => {
    let n = 0;
    const send = vi.fn(async () => { if (++n > 2) throw new ConditionalCheckFailedException({ message: 'no', $metadata: {} }); return {}; });
    const l = dynamoRateLimiter({ send } as never, 'T', 2, 'salt', () => NOW);
    expect([await l.allow('1.2.3.4'), await l.allow('1.2.3.4'), await l.allow('1.2.3.4')]).toEqual([true, true, false]);
    const input = (send.mock.calls[0] as unknown as [{ input: Record<string, any> }])[0].input;
    expect(input.ConditionExpression).toBe('attribute_not_exists(n) OR n < :max');
    expect(JSON.stringify(input)).not.toContain('1.2.3.4');
    expect(input.Key.pk.S).toBe(`visitor#${visitorHash('1.2.3.4', 'salt')}#${Math.floor(NOW / 3_600_000)}`);
  });

  it('rate limit: other errors are not swallowed as "over the limit"', async () => {
    const l = dynamoRateLimiter({ send: async () => { throw new Error('boom'); } } as never, 'T', 2, 's');
    await expect(l.allow('x')).rejects.toThrow('boom');
  });
});

const ev = (body: unknown, ip = '9.9.9.9', method = 'POST'): HttpEvent => ({ body: typeof body === 'string' ? body : JSON.stringify(body), requestContext: { http: { method, sourceIp: ip } } });

describe('gate', () => {
  it('rejects bad input and over-limit visitors before calling the agent', async () => {
    const invoke = vi.fn(async () => ({ statusCode: 200, body: '{"ok":true}' }));
    const gate = createGate({ limiter: memoryRateLimiter(1, () => NOW), invoke });
    expect((await gate(ev('not json'))).statusCode).toBe(400);
    expect((await gate(ev({ text: '', order }))).statusCode).toBe(400);
    expect((await gate(ev({ text: 'hi', order }, '1.1.1.1', 'GET'))).statusCode).toBe(405);
    expect(invoke).not.toHaveBeenCalled();
    expect((await gate(ev({ text: 'my vase broke', order }))).statusCode).toBe(200);
    expect((await gate(ev({ text: 'my vase broke', order }))).statusCode).toBe(429);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('forwards only the validated request, and turns an agent failure into a 502', async () => {
    const invoke = vi.fn(async (_p: string) => { throw new Error('AccessDenied'); });
    const gate = createGate({ limiter: memoryRateLimiter(9), invoke });
    const r = await gate(ev({ text: '  my vase broke  ', order, extra: 'dropped' }));
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(invoke.mock.calls[0]![0])).toEqual({ text: 'my vase broke', customerName: 'Alex Morgan', order });
  });
});

describe('visitor address behind CloudFront', () => {
  const via = (headers: Record<string, string>): HttpEvent => ({ headers, requestContext: { http: { method: 'POST', sourceIp: '130.176.0.1' } } });
  it('uses the viewer address CloudFront passes, without the port, only when the origin secret matches', () => {
    expect(visitorOf(via({ 'x-origin-verify': 's3cret', 'cloudfront-viewer-address': '203.0.113.7:51234' }), 's3cret')).toBe('203.0.113.7');
    expect(visitorOf(via({ 'x-origin-verify': 's3cret', 'cloudfront-viewer-address': '2001:db8::1:443' }), 's3cret')).toBe('2001:db8::1');
    expect(visitorOf(via({ 'cloudfront-viewer-address': '203.0.113.7:1' }), 's3cret')).toBeNull();
    expect(visitorOf(via({ 'x-origin-verify': 'guess', 'cloudfront-viewer-address': '203.0.113.7:1' }), 's3cret')).toBeNull();
  });
  it('refuses requests that skipped CloudFront, before validating or invoking', async () => {
    const invoke = vi.fn();
    const gate = createGate({ limiter: memoryRateLimiter(9), invoke: invoke as never, originSecret: 's3cret' });
    expect((await gate({ ...ev({ text: 'hi', order }), headers: { 'cloudfront-viewer-address': '1.1.1.1:1' } })).statusCode).toBe(403);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('runtime server (AgentCore contract)', () => {
  it('answers /ping and runs the agent on /invocations with the daily cap', async () => {
    const provider = fakeProvider([(req) => {
      if (req.system.startsWith('You read')) return JSON.stringify({ intent: 'refund', issue: 'damaged', orderId: 'D4410', sentiment: 'calm', confidence: 0.9 });
      if (req.system.startsWith('You help')) return JSON.stringify({ choice: 'full_refund', reason: 'x' });
      return JSON.stringify({ message: 'Hi Alex, we have arranged a full refund of $45.00.' });
    }], { id: 'bedrock', prices: { 'claude-haiku-5-5': { inputPerMTok: 1, outputPerMTok: 5 } } });
    const server = createRuntimeServer({ providers: [provider], spend: memorySpend(), dailyCapUsd: 1 });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(`${base}/ping`)).json()).toEqual({ status: 'Healthy' });
      const res = await fetch(`${base}/invocations`, { method: 'POST', body: JSON.stringify({ text: 'My vase arrived shattered.', order }) });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, outcome: { status: 'resolved', decision: { refundUsd: 45 } } });
      expect((await fetch(`${base}/invocations`, { method: 'POST', body: '{' })).status).toBe(400);
      expect((await fetch(`${base}/other`)).status).toBe(404);
    } finally { server.close(); }
  });
});

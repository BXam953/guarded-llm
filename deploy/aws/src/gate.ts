import { randomUUID } from 'node:crypto';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DemoRequest, type RateLimiter } from 'refund-agent/demo';
import { dynamoRateLimiter } from './dynamo.ts';

// The public front door (API Gateway HTTP API -> this Lambda). AgentCore Runtime only accepts IAM-signed calls, so an
// anonymous page can't call it directly; this function is the one caller allowed. It rejects bad input and visitors
// over their hourly limit before anything reaches the agent, then calls the runtime with its own IAM role.

export type HttpEvent = { body?: string | null; isBase64Encoded?: boolean; headers?: Record<string, string | undefined>; requestContext?: { http?: { method?: string; sourceIp?: string } } };
export type HttpResult = { statusCode: number; headers: Record<string, string>; body: string };

export type Invoke = (payload: string) => Promise<{ statusCode: number; body: string }>;

const reply = (statusCode: number, body: unknown): HttpResult => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

/**
 * Behind CloudFront, the API sees CloudFront's address, not the visitor's. CloudFront passes the viewer's address in
 * `cloudfront-viewer-address` and a secret `x-origin-verify` header; a request without the secret didn't come through
 * CloudFront (someone calling the API directly), so its address header can't be trusted and it is refused.
 */
export function visitorOf(event: HttpEvent, originSecret: string | null): string | null {
  const h = event.headers ?? {};
  if (originSecret === null) return event.requestContext?.http?.sourceIp ?? 'unknown';
  if (h['x-origin-verify'] !== originSecret) return null;
  const viewer = h['cloudfront-viewer-address'];
  return viewer ? viewer.slice(0, viewer.lastIndexOf(':') > 0 ? viewer.lastIndexOf(':') : viewer.length) : 'unknown';
}

export function createGate(deps: { limiter: RateLimiter; invoke: Invoke; originSecret?: string | null; log?: (row: Record<string, unknown>) => void }) {
  return async (event: HttpEvent): Promise<HttpResult> => {
    const visitor = visitorOf(event, deps.originSecret ?? null);
    if (visitor === null) return reply(403, { ok: false, error: 'forbidden' });
    if (event.requestContext?.http?.method !== 'POST') return reply(405, { ok: false, error: 'bad_request' });
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '';
    if (raw.length > 8_000) return reply(413, { ok: false, error: 'bad_request' });
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return reply(400, { ok: false, error: 'bad_request' }); }
    const parsed = DemoRequest.safeParse(body);
    if (!parsed.success) return reply(400, { ok: false, error: 'bad_request', detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (!(await deps.limiter.allow(visitor))) return reply(429, { ok: false, error: 'rate_limited' });
    try {
      const r = await deps.invoke(JSON.stringify(parsed.data));
      return reply(r.statusCode, r.body);
    } catch (e) {
      deps.log?.({ error: (e as Error).name });
      return reply(502, { ok: false, error: 'server' });
    }
  };
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

let gate: ReturnType<typeof createGate> | null = null;

/** Lambda entry point. Clients are created once per container and reused. */
export async function handler(event: HttpEvent): Promise<HttpResult> {
  if (!gate) {
    const agentcore = new BedrockAgentCoreClient({});
    const runtimeArn = env('RUNTIME_ARN');
    const qualifier = env('RUNTIME_QUALIFIER');
    gate = createGate({
      limiter: dynamoRateLimiter(new DynamoDBClient({}), env('TABLE_NAME'), Number(env('PER_HOUR')), env('VISITOR_SALT')),
      invoke: async (payload) => {
        const out = await agentcore.send(new InvokeAgentRuntimeCommand({
          agentRuntimeArn: runtimeArn, qualifier,
          runtimeSessionId: `demo-${randomUUID()}`, // one stateless session per request (AgentCore wants 33+ chars)
          contentType: 'application/json', accept: 'application/json',
          payload: new TextEncoder().encode(payload),
        }));
        return { statusCode: out.statusCode ?? 200, body: (await out.response?.transformToString()) ?? '' };
      },
      originSecret: env('ORIGIN_SECRET'),
      log: (row) => console.log(JSON.stringify(row)),
    });
  }
  return gate(event);
}

import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Provider } from 'guarded-llm';
import { bedrockProvider } from 'guarded-llm/bedrock';
import { createDemo, type SpendStore } from 'refund-agent/demo';
import { dynamoSpend } from './dynamo.ts';

// The agent, hosted on Amazon Bedrock AgentCore Runtime (HTTP protocol): GET /ping for health, POST /invocations for
// work, port 8080, ARM64. AgentCore only accepts calls signed with IAM, and the only caller allowed is the gate
// Lambda, which has already validated the input and applied the per-visitor limit. The daily spend cap is enforced
// here, by the library's budget check, against a counter shared by every instance.

export type RuntimeDeps = { providers: readonly Provider[]; spend: SpendStore; dailyCapUsd: number; log?: (row: Record<string, unknown>) => void };

const MAX_BODY = 8_000;
const allowAll = { allow: () => true };

export function createRuntimeServer(deps: RuntimeDeps): Server {
  const handle = createDemo({ providers: deps.providers, providerId: 'bedrock', dailyCapUsd: deps.dailyCapUsd, spend: deps.spend, limiter: allowAll, ...(deps.log ? { log: deps.log } : {}) });
  let busy = 0;
  return createServer(async (req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/ping') return json(200, { status: busy > 0 ? 'HealthyBusy' : 'Healthy' });
    if (req.method !== 'POST' || req.url !== '/invocations') return json(404, { ok: false, error: 'not_found' });
    busy++;
    try {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return json(413, { ok: false, error: 'bad_request' }); }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return json(400, { ok: false, error: 'bad_request' }); }
      const r = await handle(body, 'gate');
      return json(r.ok ? 200 : 400, r);
    } catch (e) {
      deps.log?.({ error: (e as Error).name });
      return json(500, { ok: false, error: 'server' });
    } finally { busy--; }
  });
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const region = env('AWS_REGION');
  const server = createRuntimeServer({
    providers: [bedrockProvider({
      region,
      models: { 'claude-haiku-5-5': { id: env('HAIKU_MODEL_ID'), price: { inputPerMTok: Number(env('HAIKU_INPUT_PER_MTOK')), outputPerMTok: Number(env('HAIKU_OUTPUT_PER_MTOK')) } } },
    })],
    spend: dynamoSpend(new DynamoDBClient({ region }), env('TABLE_NAME')),
    dailyCapUsd: Number(env('DAILY_CAP_USD')),
    log: (row) => console.log(JSON.stringify(row)), // counts only: see createDemo
  });
  server.listen(8080, '0.0.0.0', () => console.log('agent runtime listening on 8080'));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

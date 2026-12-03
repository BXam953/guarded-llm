import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createDemo, memoryRateLimiter, memorySpend } from './core.ts';

// Local demo server: `pnpm demo`, then open http://localhost:8787. With ANTHROPIC_API_KEY set (in the environment or
// in guarded-llm/.env.local) the agent calls the model; without one it runs with no model and shows its fallback.

try { process.loadEnvFile(fileURLToPath(new URL('../../../.env.local', import.meta.url))); } catch { /* no file: fine */ }

const PORT = Number(process.env.PORT ?? 8787);
const DAILY_CAP_USD = Number(process.env.DEMO_DAILY_CAP_USD ?? 0.5);
const PER_HOUR = Number(process.env.DEMO_PER_HOUR ?? 20);

const providers = process.env.ANTHROPIC_API_KEY
  ? [(await import('guarded-llm/anthropic')).anthropicProvider()]
  : null;

const handle = createDemo({
  providers, dailyCapUsd: DAILY_CAP_USD, spend: memorySpend(), limiter: memoryRateLimiter(PER_HOUR),
  log: (row) => console.log(JSON.stringify(row)),
});

const file = (name: string) => readFileSync(new URL(name, import.meta.url));
const MAX_BODY = 8_000;

createServer(async (req, res) => {
  const send = (status: number, type: string, body: string | Buffer) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(body);
  };
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) return send(200, 'text/html; charset=utf-8', file('index.html'));
    if (req.method === 'GET' && req.url === '/examples.json') return send(200, 'application/json', file('examples.json'));
    if (req.method === 'POST' && req.url === '/api/ticket') {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return send(413, 'application/json', '{"ok":false,"error":"bad_request"}'); }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return send(400, 'application/json', '{"ok":false,"error":"bad_request"}'); }
      const r = await handle(body, req.socket.remoteAddress ?? 'unknown');
      return send(r.ok ? 200 : r.error === 'rate_limited' ? 429 : 400, 'application/json', JSON.stringify(r));
    }
    send(404, 'text/plain', 'not found');
  } catch (e) {
    console.error('demo error', (e as Error).name);
    send(500, 'application/json', '{"ok":false,"error":"server"}');
  }
}).listen(PORT, () => {
  console.log(`refund agent demo on http://localhost:${PORT} (${providers ? `live, daily cap $${DAILY_CAP_USD}` : 'no API key: model steps fall back'})`);
});

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DataPolicy, GenerateReply, GenerateRequest, ModelPrice, Provider } from './types.js';

// Record/replay for providers. In "record" mode every request goes to the real provider and the reply is saved to a
// JSON file keyed by a hash of the request. In "replay" mode the reply comes from the file and nothing touches the
// network, so live evals can run in CI with no API key, for free, with the exact replies a real model gave.
// A request that changed (a prompt edit, a schema change) has a new hash and fails loudly in replay: re-record.

export type CassetteMode = 'record' | 'replay';

export type CassetteEntry = { model: string; reply: GenerateReply; latencyMs: number; recordedAt: string };

export type CassetteProvider = Provider & {
  /** Entries served or recorded in this process, in call order (for latency and cost reports). */
  readonly used: CassetteEntry[];
  /** Writes recorded entries to the file. A no-op in replay mode. */
  save(): void;
};

export type CassetteOptions = {
  file: string;
  mode: CassetteMode;
  /** Required for record mode. In replay mode, used for id, prices and data policy when given. */
  inner?: Provider;
  id?: string;
  prices?: Readonly<Record<string, ModelPrice>>;
  dataPolicy?: DataPolicy;
  clock?: () => number;
};

export function requestKey(providerId: string, req: GenerateRequest): string {
  const canonical = JSON.stringify([providerId, req.model, req.system, req.input, req.jsonSchema, req.maxOutputTokens]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export function cassetteProvider(opts: CassetteOptions): CassetteProvider {
  const { inner } = opts;
  if (opts.mode === 'record' && !inner) throw new Error('cassette record mode needs an inner provider');
  const id = opts.id ?? inner?.id;
  if (!id) throw new Error('cassette needs an id (or an inner provider)');
  const clock = opts.clock ?? Date.now;
  const entries: Record<string, CassetteEntry> = existsSync(opts.file) ? JSON.parse(readFileSync(opts.file, 'utf8')) : {};
  const used: CassetteEntry[] = [];
  let dirty = false;

  return {
    id,
    prices: opts.prices ?? inner?.prices ?? {},
    dataPolicy: opts.dataPolicy ?? inner?.dataPolicy ?? { trainsOnData: false, retentionDays: 0, region: 'replay' },
    used,
    async generate(req: GenerateRequest): Promise<GenerateReply> {
      const key = requestKey(id, req);
      if (opts.mode === 'replay') {
        const hit = entries[key];
        if (!hit) throw new Error(`cassette ${opts.file}: no recording for this ${req.model} request (key ${key}); re-record`);
        used.push(hit);
        return hit.reply;
      }
      const started = clock();
      const reply = await inner!.generate(req); // errors are not recorded: a replay should never fake an outage
      const entry: CassetteEntry = { model: req.model, reply, latencyMs: clock() - started, recordedAt: new Date().toISOString() };
      entries[key] = entry;
      used.push(entry);
      dirty = true;
      return reply;
    },
    save() {
      if (opts.mode !== 'record' || !dirty) return;
      mkdirSync(dirname(opts.file), { recursive: true });
      const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(opts.file, `${JSON.stringify(sorted, null, 1)}\n`);
      dirty = false;
    },
  };
}

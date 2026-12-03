import type { DataPolicy, GenerateRequest, ModelPrice, Provider } from './types.js';

// A vendor-free provider for tests and offline evals. Replies come from a script, in order (the last entry repeats):
// a string is the reply text, an Error is thrown, and a function builds the reply text from the request.

export type ScriptEntry = string | Error | ((req: GenerateRequest) => string);

export type FakeProvider = Provider & { calls: GenerateRequest[] };

export type FakeOptions = {
  id?: string;
  dataPolicy?: Partial<DataPolicy>;
  prices?: Record<string, ModelPrice>;
  tokens?: { input: number; output: number };
};

export function fakeProvider(script: readonly ScriptEntry[], opts: FakeOptions = {}): FakeProvider {
  if (script.length === 0) throw new Error('fakeProvider needs at least one script entry');
  const calls: GenerateRequest[] = [];
  const tokens = opts.tokens ?? { input: 200, output: 40 };
  let i = 0;
  return {
    id: opts.id ?? 'fake',
    dataPolicy: { trainsOnData: false, retentionDays: 0, region: 'eu', ...opts.dataPolicy },
    prices: opts.prices ?? { 'fake-small': { inputPerMTok: 1, outputPerMTok: 2 } },
    calls,
    async generate(req) {
      calls.push(req);
      const next = script[Math.min(i++, script.length - 1)]!;
      if (next instanceof Error) throw next;
      const text = typeof next === 'function' ? next(req) : next;
      return { text, inputTokens: tokens.input, outputTokens: tokens.output };
    },
  };
}

export { cassetteProvider, requestKey } from './cassette.js';
export type { CassetteEntry, CassetteMode, CassetteOptions, CassetteProvider } from './cassette.js';

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cassetteProvider, fakeProvider } from '../src/testing.js';

const req = { model: 'fake-small', system: 's', input: 'hello', jsonSchema: { type: 'object' }, maxOutputTokens: 10 };
const file = () => join(mkdtempSync(join(tmpdir(), 'cassette-')), 'c.json');

describe('cassetteProvider', () => {
  it('records real replies, then replays them without the inner provider', async () => {
    const f = file();
    const inner = fakeProvider(['{"a":1}']);
    let t = 0;
    const rec = cassetteProvider({ file: f, mode: 'record', inner, clock: () => (t += 250) });
    expect(await rec.generate(req)).toEqual({ text: '{"a":1}', inputTokens: 200, outputTokens: 40 });
    rec.save();
    expect(rec.used[0]!.latencyMs).toBe(250);

    const play = cassetteProvider({ file: f, mode: 'replay', id: 'fake', prices: inner.prices });
    expect(await play.generate(req)).toEqual({ text: '{"a":1}', inputTokens: 200, outputTokens: 40 });
    expect(play.used).toHaveLength(1);
    expect(play.prices).toEqual(inner.prices);
  });

  it('fails loudly in replay when the request changed', async () => {
    const f = file();
    const rec = cassetteProvider({ file: f, mode: 'record', inner: fakeProvider(['{}']) });
    await rec.generate(req);
    rec.save();
    const play = cassetteProvider({ file: f, mode: 'replay', id: 'fake' });
    await expect(play.generate({ ...req, system: 'edited prompt' })).rejects.toThrow('no recording');
  });

  it('never records an error', async () => {
    const f = file();
    const rec = cassetteProvider({ file: f, mode: 'record', inner: fakeProvider([new Error('503')]) });
    await expect(rec.generate(req)).rejects.toThrow('503');
    rec.save();
    expect(() => readFileSync(f)).toThrow(); // nothing written
  });

  it('keys by provider id, so two providers never share a recording', async () => {
    const f = file();
    const a = cassetteProvider({ file: f, mode: 'record', inner: fakeProvider(['{"from":"a"}'], { id: 'a' }) });
    await a.generate(req);
    a.save();
    const b = cassetteProvider({ file: f, mode: 'replay', id: 'b' });
    await expect(b.generate(req)).rejects.toThrow('no recording');
  });

  it('needs an inner provider to record', () => {
    expect(() => cassetteProvider({ file: file(), mode: 'record', id: 'x' })).toThrow('inner provider');
  });
});

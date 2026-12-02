import { describe, expect, it } from 'vitest';
import { createScreen, normalize } from '../src/index.js';

const screen = createScreen([
  { id: 'safety_hazard', outcome: 'ask', match: [/\b(sparks?|smok(e|ing)|burn(t|ed|ing)?)\b/] },
  { id: 'legal_threat', outcome: 'stop', match: [/\b(sue|lawyer|solicitor|legal action)\b/], unless: [/\bnot (going to|gonna) sue\b/] },
  { id: 'chargeback', outcome: 'stop', match: [/\bchargeback\b/, /\bdispute (it|this|the charge) with my bank\b/] },
]);

describe('createScreen', () => {
  it('passes ordinary text', () => {
    expect(screen('Where is my parcel?')).toEqual({ outcome: 'pass', ruleId: null, matched: null });
  });

  it('stops on a stop rule and reports what matched', () => {
    expect(screen('I will SUE you')).toEqual({ outcome: 'stop', ruleId: 'legal_threat', matched: 'sue' });
  });

  it('lets stop win over ask, whatever the rule order', () => {
    expect(screen('The charger was smoking, I want a chargeback')).toMatchObject({ outcome: 'stop', ruleId: 'chargeback' });
  });

  it('asks when only an ask rule matches', () => {
    expect(screen('it gave off sparks')).toMatchObject({ outcome: 'ask', ruleId: 'safety_hazard' });
  });

  it('skips a rule when an unless pattern matches', () => {
    expect(screen("I'm not going to sue, just want a refund").outcome).toBe('pass');
  });

  it('normalizes case, spacing, curly quotes and full-width letters before matching', () => {
    expect(screen('I will\n\n  ＳＵＥ')).toMatchObject({ outcome: 'stop' });
    expect(screen('I’m not   going to sue').outcome).toBe('pass');
    expect(normalize('  A’B  “C” ')).toBe('a\'b "c"');
  });

  it('gives the same answer every time (no stateful regexes)', () => {
    const results = Array.from({ length: 5 }, () => screen('chargeback please').outcome);
    expect(new Set(results)).toEqual(new Set(['stop']));
  });

  it('rejects g and y flags and duplicate ids', () => {
    expect(() => createScreen([{ id: 'a', outcome: 'stop', match: [/x/g] }])).toThrow('g or y flag');
    expect(() => createScreen([{ id: 'a', outcome: 'stop', match: [/x/y] }])).toThrow('g or y flag');
    expect(() => createScreen([{ id: 'a', outcome: 'stop', match: [/x/] }, { id: 'a', outcome: 'ask', match: [/y/] }])).toThrow('duplicate');
  });
});

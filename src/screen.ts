// A deterministic screen that runs before any model call. Some inputs must never depend on what a model decides:
// a "stop" match goes straight to a person and the model never sees the text; an "ask" match needs a confirming
// question first. Plain patterns are easy to review, test exhaustively and explain to someone who can't read code.

export type ScreenOutcome = 'stop' | 'ask' | 'pass';

export type ScreenRule = {
  id: string;
  outcome: Exclude<ScreenOutcome, 'pass'>;
  /** Tested against the normalized text (see `normalize`). Any match triggers the rule. */
  match: readonly RegExp[];
  /** If any of these match, the rule is skipped (for known safe phrasings). */
  unless?: readonly RegExp[];
};

export type ScreenResult = { outcome: ScreenOutcome; ruleId: string | null; matched: string | null };

/** Lower case, straight quotes, single spaces, compatibility forms folded (full-width letters, ligatures). */
export function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createScreen(rules: readonly ScreenRule[]): (text: string) => ScreenResult {
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new Error(`duplicate screen rule id: ${rule.id}`);
    ids.add(rule.id);
    for (const re of [...rule.match, ...(rule.unless ?? [])]) {
      // A g or y flag makes RegExp#test stateful (lastIndex), so the same text could match once and miss the next time.
      if (re.global || re.sticky) throw new Error(`screen rule ${rule.id}: pattern ${re} must not use the g or y flag`);
    }
  }

  return (text: string): ScreenResult => {
    const t = normalize(text);
    let ask: ScreenResult | null = null;
    for (const rule of rules) {
      if (rule.unless?.some((re) => re.test(t))) continue;
      for (const re of rule.match) {
        const hit = re.exec(t);
        if (!hit) continue;
        const result: ScreenResult = { outcome: rule.outcome, ruleId: rule.id, matched: hit[0] };
        if (rule.outcome === 'stop') return result; // stop always wins
        ask ??= result;
        break;
      }
    }
    return ask ?? { outcome: 'pass', ruleId: null, matched: null };
  };
}

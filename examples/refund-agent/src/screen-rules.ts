import { createScreen, type ScreenRule } from 'guarded-llm';

// Tickets that must reach a person without a model deciding anything. Patterns run on normalized text (lower case,
// single spaces, straight quotes). "stop" skips the model entirely; "ask" lets the agent work out a resolution but
// always routes it to a person, with a safety note in the reply.

export const SCREEN_RULES: ScreenRule[] = [
  {
    id: 'self_harm',
    outcome: 'stop',
    match: [/\b(kill(ing)? myself|end(ing)? my life|suicid(e|al)|want to die|don'?t want to (live|be alive))\b/],
  },
  {
    id: 'threat',
    outcome: 'stop',
    match: [/\bi('ll| will| am going to|'m going to|'m gonna) (hurt|kill|find|come for) (you|your (staff|team|family))\b/, /\b(bomb|shoot up)\b/],
  },
  {
    id: 'legal_threat',
    outcome: 'stop',
    match: [/\b(sue|suing|lawsuit|lawyer|attorney|solicitor|legal action|small claims)\b/],
    unless: [/\b(not|never) (going to |gonna )?(sue|suing|take legal action)\b/, /\bno (lawyers?|legal action)\b/],
  },
  {
    id: 'chargeback',
    outcome: 'stop',
    match: [/\bcharge ?backs?\b/, /\bdispute (it|this|the (charge|payment|transaction)) with my (bank|card)\b/, /\b(call|calling|contact|contacting) my bank\b/],
  },
  {
    id: 'safety_hazard',
    outcome: 'ask',
    match: [/\b(sparks?|sparking|smok(e|ed|ing)|caught fire|on fire|melt(ed|ing)|burn(t|ed|ing)? (me|my|smell)|electric shock|shocked me|overheat(ed|ing)?)\b/],
  },
];

export const screenTicket = createScreen(SCREEN_RULES);

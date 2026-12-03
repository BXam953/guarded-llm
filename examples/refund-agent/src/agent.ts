import { z } from 'zod';
import { choose, type Llm, type ScreenResult, type TaskConfig } from 'guarded-llm';
import { Extraction, Resolution, Ticket, type Decision, type Order } from './contracts.ts';
import { DEFAULT_POLICY, daysBetween, evaluatePolicy, finalize, type Policy } from './policy.ts';
import { CHOOSE_SYSTEM, EXTRACT_SECOND_READ_SYSTEM, EXTRACT_SYSTEM, REPLY_SYSTEM } from './prompts.ts';
import { replyMatchesDecision, replyRespectsReview, templateReply } from './reply.ts';
import { screenTicket } from './screen-rules.ts';

// The pipeline: screen -> extract -> (clarify?) -> policy -> pick -> money guards -> reply.
// The model reads the ticket, picks among allowed options and drafts the reply. It never decides what is allowed,
// how much money moves, or whether a person must approve.

export type RefundTask = 'extract' | 'choose' | 'reply';

export const DEFAULT_TASKS: Record<RefundTask, TaskConfig> = {
  extract: { route: { provider: 'anthropic', model: 'claude-haiku-5-5' }, fallback: { provider: 'langchain-anthropic', model: 'claude-haiku-5-5' }, dataClass: 'personal', maxInputChars: 4000, maxOutputTokens: 1024, monthlyBudgetUsd: 20 },
  choose: { route: { provider: 'anthropic', model: 'claude-haiku-5-5' }, dataClass: 'personal', maxInputChars: 2000, maxOutputTokens: 512, monthlyBudgetUsd: 10 },
  reply: { route: { provider: 'anthropic', model: 'claude-haiku-5-5' }, dataClass: 'personal', maxInputChars: 2000, maxOutputTokens: 1024, monthlyBudgetUsd: 10 },
};

export const CONFIDENCE_FLOOR = 0.6;
/** Between this and CONFIDENCE_FLOOR the ticket gets a second, independent reading instead of an instant question.
 * A model's self-rated confidence drifts (in live runs it moved 0.55 vs 0.75 with only the customer's persona
 * changed), so one number near a hard line shouldn't decide alone. Below this, the ticket is vague: ask. */
export const SECOND_READ_FLOOR = 0.45;

export type Status = 'resolved' | 'needs_human' | 'clarify' | 'escalated';

export type Outcome = {
  status: Status;
  screen: ScreenResult;
  extraction: Extraction | null;
  decision: Decision | null;
  pick: { source: 'model' | 'default' | 'only_option'; rejected: string | null } | null;
  reply: { text: string; source: 'model' | 'template' };
  /** Why the case ended where it did (stable keys, for dashboards and tests). */
  reasons: string[];
  llmCalls: number;
  costUsd: number;
};

export type AgentDeps = {
  llm: Llm<RefundTask>;
  lookupOrder: (id: string) => Order | null | Promise<Order | null>;
  /** Today's date, YYYY-MM-DD. Injected so decisions are reproducible. */
  today: () => string;
  policy?: Policy;
};

const ReplySchema = z.object({ message: z.string().min(1) });

export function createRefundAgent(deps: AgentDeps) {
  const policy = deps.policy ?? DEFAULT_POLICY;

  return async function handle(input: Ticket): Promise<Outcome> {
    const ticket = Ticket.parse(input);
    const firstName = ticket.customerName.trim().split(/\s+/)[0] || 'there';
    let llmCalls = 0;
    let costUsd = 0;
    const spend = (u: { attempts: number; costUsd: number } | null) => { if (u) { llmCalls += u.attempts; costUsd += u.costUsd; } };
    const done = (o: Omit<Outcome, 'llmCalls' | 'costUsd'>): Outcome => ({ ...o, llmCalls, costUsd });

    // 1. Screen. A stop never reaches a model.
    const screen = screenTicket(ticket.text);
    if (screen.outcome === 'stop') {
      return done({
        status: 'escalated', screen, extraction: null, decision: null, pick: null, reasons: [`screen_${screen.ruleId}`],
        reply: { text: templateReply(screen.ruleId === 'self_harm' ? 'self_harm' : 'escalated', firstName), source: 'template' },
      });
    }
    const reasons: string[] = screen.outcome === 'ask' ? [`screen_${screen.ruleId}`] : [];

    // 2. Extract.
    const ex = await deps.llm.run({ task: 'extract', system: EXTRACT_SYSTEM, input: ticket.text, schema: Extraction });
    spend(ex.usage);
    if (!ex.ok) {
      return done({
        status: 'needs_human', screen, extraction: null, decision: null, pick: null, reasons: [...reasons, `extract_${ex.error}`],
        reply: { text: templateReply('escalated', firstName), source: 'template' },
      });
    }
    const extraction = ex.data;
    const clarify = (why: string[]) => done({ status: 'clarify', screen, extraction, decision: null, pick: null, reasons: [...reasons, ...why], reply: { text: templateReply('clarify', firstName), source: 'template' } });

    // 3. Clarify when unsure or when there's no order to act on. Near the line, read the ticket a second time
    //    and act only if both readings agree on what the policy uses (issue and order).
    if (extraction.confidence < SECOND_READ_FLOOR) return clarify(['low_confidence']);
    if (extraction.confidence < CONFIDENCE_FLOOR) {
      const again = await deps.llm.run({ task: 'extract', system: EXTRACT_SECOND_READ_SYSTEM, input: ticket.text, schema: Extraction });
      spend(again.usage);
      const agrees = again.ok && again.data.confidence >= SECOND_READ_FLOOR && again.data.issue === extraction.issue && again.data.orderId === extraction.orderId;
      if (!agrees) return clarify(['low_confidence', again.ok ? 'second_read_disagreed' : `second_read_${again.error}`]);
      reasons.push('second_read_agreed');
    }
    const orderId = ticket.orderId ?? extraction.orderId;
    const order = orderId ? await deps.lookupOrder(orderId) : null;
    if (!order) {
      return done({ status: 'clarify', screen, extraction, decision: null, pick: null, reasons: [...reasons, 'order_not_found'], reply: { text: templateReply('order_not_found', firstName), source: 'template' } });
    }

    // 4. Policy decides what's allowed; 5. the model picks among it, seeing closed facts only.
    const today = deps.today();
    const outcome = evaluatePolicy(policy, extraction, order, today);
    const picked = await choose(deps.llm, {
      task: 'choose', system: CHOOSE_SYSTEM, options: outcome.allowed, fallback: outcome.default,
      // No intent: it is a soft label ("complaint" vs "where's my order") that varied with who was writing.
      context: { issue: extraction.issue, sentiment: extraction.sentiment, orderAmountUsd: order.amountUsd, daysSincePurchase: daysBetween(order.purchasedAt, today), refundsLast90d: order.refundsLast90d },
    });
    spend(picked.usage);
    const resolution = Resolution.parse(picked.choice);
    if (picked.rejected !== null) reasons.push('pick_rejected');
    if (picked.error) reasons.push(`choose_${picked.error}`);

    // 6. Money guards, then the decision.
    const decision = finalize(policy, outcome, resolution, order);
    if (screen.outcome === 'ask') decision.needsHuman = true;

    // 7. Reply: the model drafts, the check verifies amounts, the template is the fallback.
    const r = await deps.llm.run({
      task: 'reply', system: REPLY_SYSTEM, schema: ReplySchema,
      input: { customerFirstName: firstName, resolution: decision.resolution, refundUsd: decision.refundUsd, creditUsd: decision.creditUsd, needsHumanReview: decision.needsHuman, sentiment: extraction.sentiment, safetyConcern: screen.outcome === 'ask' },
    });
    spend(r.usage);
    let reply: Outcome['reply'];
    if (r.ok && replyMatchesDecision(r.data.message, decision) && replyRespectsReview(r.data.message, decision)) reply = { text: r.data.message, source: 'model' };
    else {
      reasons.push(!r.ok ? `reply_${r.error}` : !replyMatchesDecision(r.data.message, decision) ? 'reply_amount_mismatch' : 'reply_claims_final');
      reply = { text: templateReply('decision', firstName, decision), source: 'template' };
    }

    return done({
      status: decision.needsHuman ? 'needs_human' : 'resolved',
      screen, extraction, decision, reply, reasons,
      pick: { source: picked.source, rejected: picked.rejected },
    });
  };
}

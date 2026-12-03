# Build journal: guarded-llm and the refund agent

A running log of what was built, why, and what went wrong along the way. The README is written from this.

## Where this came from

The patterns here come from a production AI fitness app I built and run, where an LLM tailors training plans
inside safety rules reviewed by a certified personal trainer. The rule I set early on there: **the model chooses,
the rules decide what it may choose from.** This repo rebuilds that pattern from scratch, in a different domain
(customer-support refunds), so it can be public without publishing the product.

Why refunds: every engineer understands why "the AI refunded $5,000 because the ticket told it to" is bad, and the
domain has the same shape as the original: free text in, a structured decision out, hard limits on what the
decision can be, and cases a machine must never decide alone.

## Phase 1: the library (2026-12-02)

**Decisions**
- **Errors are values, not exceptions.** `llm.run()` returns `{ ok: false, error: 'budget' | 'policy' | ... }`.
  Callers are forced to write the "no model" path, which is the point: every model step needs a safe default.
- **Usage rows carry counts only.** Prompt and reply text never reach the usage log. A test sends a card number
  through the client and checks it never appears in any row.
- **Data-policy routing.** Each task declares how sensitive its data is; a provider that trains on data, or keeps it
  longer than the limit, is skipped for that task without being called.
- **Vendor SDKs only behind subpaths** (`guarded-llm/anthropic`, `guarded-llm/langchain`). The core has no vendor
  dependency; a build check confirms no SDK import is reachable from it.
- **`choose()` guides tightly but validates loosely.** The model sees the options as a JSON Schema enum, but the
  reply is validated as a plain string. An out-of-options pick is therefore *visible* (reported as `rejected`)
  instead of being swallowed by a schema retry. Either way the default stands.

**Problems hit**
- **Forced tool choice is rejected by current models.** The LangChain adapter originally forced the
  `record_output` tool call, the usual way to get JSON from a chat model. On Claude Opus 5.5 and Sonnet 5.5 a forced
  `tool_choice` returns a 400. Fix: `tool_choice: "auto"` plus an instruction to call the tool. If the model answers
  in prose instead, the adapter returns empty text, the client's schema check rejects it, and the normal retry runs.
  No special case was needed because the retry path already existed.

**Result:** 46 tests, including a 300-run property test that `choose()` always returns one of the options whatever
the model sends back (valid picks, made-up names, broken JSON).

## Phase 2: the refund agent (2026-12-02)

**Decisions**
- **Each model step sees only what it needs.** Extraction reads the ticket. The pick step sees closed facts (issue,
  amount, days since purchase, refund count): no ticket text, no customer name. The reply step sees the decision and
  the customer's first name, never the ticket text. This makes prompt injection structurally unable to steer the
  pick, and makes "the name changed the outcome" impossible by construction. The evals check both (invariant I8).
- **The policy is YAML**, so a non-engineer can review it: windows, thresholds, and an ordered list of rules
  (first match wins) with allowed options and a default.
- **Money guards run on the actual pick.** A $250 order can be resolved with a replacement automatically, but a
  $250 refund needs a person. Store credit counts as money out, so 110% credit on $190 ($209) also needs a person.
- **The model's reply is checked, not trusted.** Any dollar amount in it must be one the decision pays; otherwise
  a plain template goes out instead. "Plain and correct beats warm and wrong."

**Problems hit**
- I first marked "needs a person" inside rule matching with a special case for rules whose only option is
  `human_review`. That duplicated logic already in `finalize()`. Removed it: rule matching now only sets the flag for
  the frequent-refunder guard, and `finalize()` owns everything else.

## Phase 3: what the live evals changed in the agent (2026-12-03)

The paid eval runs (written up in the evals repo) changed the agent in four ways:
- **Replies for pending cases.** Haiku said "We've approved" on cases still waiting for a person, even though the
  prompt told it not to. Now there is a better prompt, plus `replyRespectsReview`, a code check that falls back to the
  template. The prompt alone still let it through twice in the next run.
- **The pick step no longer sees the intent label.** The label flipped between acceptable readings depending on who
  was writing, and the policy never needed it.
- **A gray zone instead of one confidence cliff.** The model rated the same ticket 0.55 or 0.75 depending only on the
  customer's persona, so one customer got a question and the others got a replacement. Between 0.45 and 0.6 the
  ticket now gets a second, independent reading (`EXTRACT_SECOND_READ_SYSTEM`), and the agent acts only if both
  readings agree on issue and order.
- **No invented conditions in replies** ("no need to return the item"), after the judge flagged it.

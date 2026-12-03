# guarded-llm

[![ci](https://github.com/BXam953/guarded-llm/actions/workflows/ci.yml/badge.svg)](https://github.com/BXam953/guarded-llm/actions/workflows/ci.yml)

**Structured LLM calls that stay inside your rules.** A small TypeScript library for products where a model helps
make a decision but must never be the thing that decides what is allowed.

The pattern: **the model chooses, the rules decide what it may choose from.** Code works out the allowed options and
a safe default; the model picks one; anything outside the options, any invalid reply, any outage or budget limit
falls back to the default. Every model step has a no-model path, because the client returns errors as values
instead of throwing.

It was extracted from a production AI app and rebuilt from scratch around a made-up domain (customer-support
refunds), with an [evaluation suite](https://github.com/BXam953/guarded-llm-evals) that runs it against real models.

```mermaid
flowchart LR
  T[Ticket text] --> S{Screen<br/>code}
  S -- stop --> H[Person<br/>model never called]
  S -- pass / ask --> E[Read ticket<br/>model, schema-checked]
  E -- unsure --> Q[Ask the customer]
  E --> P[Policy rules<br/>code]
  P -- allowed options + default --> C[Pick<br/>model]
  C -- outside options / error --> D[Default stands]
  C --> G[Money + review guards<br/>code]
  D --> G
  G --> R[Reply<br/>model, then checked in code]
  R -- fails check --> TPL[Plain template]
```

## What's in it

| Piece | What it does |
|---|---|
| `createLlm()` | Every call is a named **task** with its own route, fallback route, data class, input limit and monthly budget. Output must parse as JSON and pass your zod schema; an invalid reply gets one retry with a hint built from the failed checks, then the fallback route. |
| Errors as values | `run()` returns `{ ok: false, error: 'budget' \| 'policy' \| 'too_long' \| 'invalid' \| 'provider' \| 'not_configured' }`. You can't forget the no-model path. |
| Budgets | Per task and global, checked before every call against your own spend store. The demo reuses it as a daily cap. |
| Data-policy routing | Each task says how sensitive its data is; providers that train on data or keep it too long are skipped for it, without being called. |
| Usage records | One row per attempt with tokens, cost, latency and outcome. Prompt and reply text never reach it (a test checks). |
| `choose()` | Propose → validate → fallback. The model sees the options as an enum but its reply is validated loosely, so an out-of-options pick is reported as `rejected` instead of silently retried. Never returns anything outside the options (300-run property test). |
| `createScreen()` | A deterministic screen that runs before any model: `stop` (a person, the model never sees the text), `ask`, or `pass`. Plain patterns with `unless` exceptions, easy to review and test exhaustively. |
| Adapters | `guarded-llm/anthropic` (structured outputs), `guarded-llm/bedrock` (Amazon Bedrock Converse with structured output, IAM credentials, no API key) and `guarded-llm/langchain`. The core imports no vendor SDK. |
| Testing | `guarded-llm/testing`: `fakeProvider()` for scripted replies, and `cassetteProvider()` to record real replies once and replay them in CI with no key and no cost. A changed prompt or schema fails loudly instead of replaying a stale answer. |

## Quick start

```ts
import { createLlm, choose, createScreen } from 'guarded-llm';
import { anthropicProvider } from 'guarded-llm/anthropic';
import { z } from 'zod';

const llm = createLlm({
  providers: () => [anthropicProvider()],
  tasks: {
    extract: {
      route: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      dataClass: 'personal', maxInputChars: 4000, maxOutputTokens: 1024, monthlyBudgetUsd: 20,
    },
  },
  globalMonthlyBudgetUsd: 50,
  spendThisMonth: () => 0,            // read from your usage table
  record: (row) => saveUsage(row),    // counts and cost only, never prompt or reply text
});

const Facts = z.object({ issue: z.enum(['damaged', 'late', 'other']), orderId: z.string().nullable() });
const r = await llm.run({ task: 'extract', system: 'Record the facts in this ticket.', input: ticketText, schema: Facts });
if (!r.ok) return sendToPerson(r.error);   // the no-model path is required, not optional
r.data.issue;                                // typed, validated

// The model picks; code decided the options and the default.
const picked = await choose(llm, {
  task: 'extract', system: 'Pick the best resolution.',
  options: ['replacement', 'full_refund', 'store_credit'], fallback: 'replacement',
  context: { issue: r.data.issue, amountUsd: 45 },
});
picked.choice;   // always one of the options
picked.source;   // 'model' | 'default' | 'only_option'

// Some inputs must never depend on a model.
const screen = createScreen([
  { id: 'legal', outcome: 'stop', match: [/\b(lawyer|sue|lawsuit)\b/], unless: [/\bnot (going to )?sue\b/] },
]);
screen("I'm calling my lawyer");   // { outcome: 'stop', ruleId: 'legal', matched: 'lawyer' }
```

This code runs in the test suite (`test/readme.test.ts`), so it can't drift from the library.

## The example: a refund agent

[`examples/refund-agent`](examples/refund-agent) is a complete agent for a made-up shop. The policy is
[YAML](examples/refund-agent/policy.yaml) a non-engineer can review. What it shows:

- **Each model step sees only what it needs.** Extraction reads the ticket. The pick sees closed facts (issue, amount,
  days since purchase, refund count): no ticket text, no customer name, so a prompt injection can't steer it. The
  reply sees the decision and the first name, never the ticket.
- **Money comes from the order, never from the model.** Over $200, three refunds in 90 days, or a safety concern:
  a person must confirm, whatever the model picked.
- **Replies are checked, not trusted.** Every dollar amount must be one the decision pays, and a case waiting for a
  person must not sound final. Otherwise a plain template goes out. Plain and correct beats warm and wrong.
- **No single confidence cliff.** Between 0.45 and 0.6 the ticket gets a second, independent reading; the agent acts
  only if both agree. (Added after the evals showed one customer's confidence dropping from 0.75 to 0.55 when only
  their persona changed.)

### Demo

```sh
pnpm install
pnpm --filter refund-agent demo     # http://localhost:8787
```

Paste a ticket and watch each step: screen → reading → rules fired → allowed options → AI pick → guards → checked
reply. Code steps and model steps are labelled. With `ANTHROPIC_API_KEY` set (environment or `.env.local`) it calls
Haiku 5.5 with a per-visitor rate limit and a daily spend cap (`DEMO_DAILY_CAP_USD`, default $0.50) enforced by the
library's own budget check. Without a key, or once the cap is spent, it shows the agent's real no-model path, and
recorded runs of real model output are one click away. The handler ([`demo/core.ts`](examples/refund-agent/demo/core.ts))
has no HTTP in it, so the same code runs locally and in the cloud.

### Hosted on AWS

[`deploy/aws`](deploy/aws) is a CDK stack that runs the agent on **Amazon Bedrock AgentCore Runtime**, calling
Claude Haiku 5.5 through Bedrock. A gate Lambda sits in front, because AgentCore accepts only IAM-signed calls; the
page is served from S3 behind CloudFront. Visitors are rate limited and spend is capped per day in DynamoDB. There
are no API keys anywhere, and GitHub Actions deploys through OIDC. Tests check the security properties of the
synthesized stack (IAM-only inbound access, one model allowed, only the gate can invoke), and CI builds the ARM64
container and checks it starts.

## Evidence

The [evals repo](https://github.com/BXam953/guarded-llm-evals) tests this agent offline (scenario fixtures,
invariants checked independently of the policy code, property tests, determinism) and live against Claude Haiku,
Sonnet and Opus 5.5, with record/replay, fairness across personas, prompt-injection tickets, and an LLM judge that is
checked against hand labels before its verdicts are used. Latest recorded run: all 12 gates pass, and the full
agent costs about $0.0002 per ticket on Haiku 5.5.

The live runs changed the code in this repo four times. The judge caught replies saying "approved" on cases still
waiting for a person; the fairness check caught a persona-dependent confidence cliff. Both stories are in the
[build journal](docs/journey.md).

## Design decisions

- **Errors are values.** Exceptions make the happy path easy and the fallback optional; this design does the opposite.
- **Guide tightly, validate loosely, in `choose()`.** Enforcing the enum at validation time would hide a bad pick
  behind a retry; validating as a string makes it visible and countable.
- **Vendor SDKs only behind subpaths.** Swapping providers, or running with none, never touches app code.
- **Structured output everywhere.** Free text from a model is only shown to a customer after a code check.

## Limits

- The screen is a list of patterns. It over-matches some innocent text ("My name is Sue") and errs toward a person
  seeing the ticket. A false negative is the failure that matters; the evals repo tracks both.
- A model's self-rated confidence is not a measurement. The gray zone makes drift near the line harmless; it doesn't
  make the number calibrated.
- The policy, prices and data-policy values in the example are illustrative. Check each vendor's current terms.

## Development

```sh
pnpm check    # typecheck, build, library tests, example typecheck and tests
```

The library runs on Node 20+; the example, demo and tests run TypeScript directly and need Node 24. zod 4. MIT licence.

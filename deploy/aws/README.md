# Hosting the demo on AWS (AgentCore Runtime + Bedrock)

The refund agent runs on **Amazon Bedrock AgentCore Runtime** and calls **Claude Haiku 5.5 through Amazon Bedrock**
(the library's `guarded-llm/bedrock` adapter). There is no API key anywhere: the runtime's IAM role is allowed to
call exactly one model.

```mermaid
flowchart LR
  B[Browser] --> CF[CloudFront]
  CF -->|page, recorded runs| S3[(S3, private)]
  CF -->|/api/*  + viewer address + origin secret| API[API Gateway<br/>HTTP API, throttled]
  API --> G[Gate Lambda<br/>validate, per-visitor limit]
  G -->|IAM-signed InvokeAgentRuntime| R[AgentCore Runtime<br/>ARM64 container, the agent]
  R -->|Converse, structured output| BR[Bedrock: Claude Haiku 5.5]
  G <--> D[(DynamoDB<br/>visitor counters, daily spend)]
  R <--> D
```

| Piece | Why it's there |
|---|---|
| **AgentCore Runtime** | Hosts the agent (`src/runtime.ts`): `GET /ping`, `POST /invocations`, port 8080, ARM64. Inbound auth is IAM only, and only the gate's role may invoke it. |
| **Gate Lambda** | AgentCore can't be called anonymously, so a small function stands in front (`src/gate.ts`). It validates the request and applies the per-visitor hourly limit before anything reaches the agent. |
| **Daily spend cap** | Enforced inside the agent by the library's own budget check, against a DynamoDB counter shared by every instance. When it's spent, the agent takes its no-model path and the page shows recorded runs. |
| **Visitor identity** | Behind CloudFront the API sees CloudFront's address, so CloudFront forwards the viewer's address plus a secret header. Requests without the secret (straight to the API) are refused, so the address can't be faked. Addresses are stored as salted hashes with a 2-hour expiry. |
| **Guards on cost** | API stage throttling (2 req/s, burst 5), the per-visitor limit (20/hour), the daily cap ($0.50 default), an AWS Budgets alert and an alarm on gate errors. |

### Choices and trade-offs

- **PUBLIC network mode** for the runtime. VPC mode is the hardened option, but it needs a NAT gateway (about $30 a
  month) for a demo that only calls AWS APIs. Inbound access is still IAM-only.
- **Logs.** AgentCore writes request payloads to CloudWatch, which includes ticket text. The deploy workflow caps those
  log groups at 3 days, and the agent's own log lines carry counts only. For real customer data, add KMS encryption on
  the log groups.
- **No secrets in the runtime environment.** It has only the table name, the cap, the model id and prices (a test
  enforces the list).

## Deploying

You need: an AWS account with Bedrock model access and AgentCore in your chosen region (default eu-north-1; pass
`-c region=<r>` to change it), the AWS CLI logged in, Docker (the image builds as
`linux/arm64`), and Node 24 with pnpm.

1. **Find the model id and price.** Use the inference profile for Claude Haiku 5.5 (e.g. `eu.anthropic.claude-haiku-5-5`;
   a geographic profile may route to other regions in that geography, so they must be allowed), and check its current
   Bedrock price. Anthropic models also need the one-time use-case form in the Bedrock console.
   ```sh
   aws bedrock list-inference-profiles --region eu-north-1 --query "inferenceProfileSummaries[?contains(inferenceProfileId,'haiku')].inferenceProfileId"
   ```
2. **Bootstrap CDK** once per account and region: `npx cdk bootstrap aws://<account>/eu-north-1`.
3. **Deploy** from this folder:
   ```sh
   pnpm install && (cd ../.. && pnpm build)
   pnpm run deploy GuardedLlmDemo -c haikuModelId=<profile id> -c haikuInputPerMTok=<n> -c haikuOutputPerMTok=<n> -c budgetEmail=<you@example.com>
   ```
   The `SiteUrl` output is the demo.

### From GitHub Actions (OIDC, no stored AWS keys)

1. Deploy the role once: `pnpm exec cdk deploy GuardedLlmGithubDeploy`. It trusts only this repo's `main` branch,
   and it can only assume the CDK bootstrap roles. If the account already has a GitHub OIDC provider, add
   `-c existingOidcProviderArn=<arn>`.
2. In the repo settings, add a `demo` environment with the secret `AWS_DEPLOY_ROLE_ARN` (the stack output) and the
   variables `HAIKU_MODEL_ID`, `HAIKU_INPUT_PER_MTOK`, `HAIKU_OUTPUT_PER_MTOK` and optionally `BUDGET_EMAIL`.
3. Run the **deploy-demo** workflow by hand. It runs every test, builds the ARM64 image on an ARM runner, deploys,
   and caps the AgentCore log retention.

## Testing without AWS

```sh
pnpm test    # bundles, then: stores, gate, the runtime's HTTP contract, and assertions on the synthesized stacks
```

The stack tests check that the runtime has IAM-only inbound access, that the role allows one model and never
`bedrock:*`, that only the gate can invoke the runtime, that there are no secrets in the runtime environment, that
the confused-deputy conditions are present, and that the throttling, retention and expiry settings are in place. CI also
builds the ARM64 image and checks that it starts and answers `/ping`.

`pnpm destroy` isn't defined on purpose. To remove everything: `pnpm exec cdk destroy GuardedLlmDemo`.

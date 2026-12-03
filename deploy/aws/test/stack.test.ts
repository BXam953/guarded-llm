import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DemoStack } from '../lib/demo-stack.ts';
import { GithubDeployStack } from '../lib/github-deploy-stack.ts';

// Synthesises the stacks (no AWS calls) and checks the properties that keep the demo safe and cheap.
const env = { account: '111111111111', region: 'us-east-1' };
const synth = () => {
  const app = new cdk.App();
  const stack = new DemoStack(app, 'Demo', { env, haikuModelId: 'us.anthropic.example-haiku-v1:0', haikuPrice: { inputPerMTok: 1, outputPerMTok: 5 }, budgetEmail: 'alerts@example.com' });
  return Template.fromStack(stack);
};
const t = synth();
const json = JSON.stringify(t.toJSON());

describe('demo stack', () => {
  it('runs the agent on AgentCore Runtime over HTTP, IAM-only inbound, from an ARM64 image', () => {
    t.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      ProtocolConfiguration: 'HTTP',
      NetworkConfiguration: { NetworkMode: 'PUBLIC' },
      AuthorizerConfiguration: Match.absent(), // default inbound auth: IAM SigV4
      AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: Match.anyValue() } },
    });
    t.resourceCountIs('AWS::BedrockAgentCore::RuntimeEndpoint', 1);
  });

  it('keeps secrets out of the runtime environment', () => {
    const env = t.findResources('AWS::BedrockAgentCore::Runtime');
    const vars = Object.values(env)[0]!.Properties.EnvironmentVariables as Record<string, unknown>;
    expect(Object.keys(vars).sort()).toEqual(['DAILY_CAP_USD', 'HAIKU_INPUT_PER_MTOK', 'HAIKU_MODEL_ID', 'HAIKU_OUTPUT_PER_MTOK', 'TABLE_NAME']);
  });

  it('lets AgentCore assume the runtime role only for this account (confused deputy)', () => {
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: { Statement: [Match.objectLike({ Principal: { Service: 'bedrock-agentcore.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '111111111111' }, ArnLike: Match.anyValue() } })] },
    });
  });

  it('allows invoking exactly one model, never bedrock:*', () => {
    expect(json).not.toMatch(/"bedrock:\*"|"bedrock-agentcore:\*"/);
    expect(json).toContain('inference-profile/us.anthropic.example-haiku-v1:0');
    expect(json).toContain('foundation-model/anthropic.example-haiku-v1:0');
  });

  it('only the gate may invoke the runtime', () => {
    const invokers = Object.entries(t.findResources('AWS::IAM::Policy')).filter(([, p]) => JSON.stringify(p).includes('bedrock-agentcore:InvokeAgentRuntime'));
    expect(invokers).toHaveLength(1);
    expect(JSON.stringify(invokers[0]![1].Properties.Roles)).toContain('GateServiceRole');
  });

  it('caps traffic: API stage throttling, short log retention, items expire', () => {
    t.hasResourceProperties('AWS::ApiGatewayV2::Stage', { DefaultRouteSettings: { ThrottlingBurstLimit: 5, ThrottlingRateLimit: 2 } });
    t.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 3 });
    t.hasResourceProperties('AWS::DynamoDB::Table', { BillingMode: 'PAY_PER_REQUEST', TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } });
  });

  it('serves the page privately from S3 through CloudFront and passes the viewer address plus an origin secret to the API', () => {
    t.hasResourceProperties('AWS::S3::Bucket', { PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true } });
    t.hasResourceProperties('AWS::CloudFront::OriginRequestPolicy', { OriginRequestPolicyConfig: { HeadersConfig: { Headers: Match.arrayWith(['CloudFront-Viewer-Address']) } } });
    t.hasResourceProperties('AWS::CloudFront::Distribution', { DistributionConfig: { Origins: Match.arrayWith([Match.objectLike({ OriginCustomHeaders: [Match.objectLike({ HeaderName: 'x-origin-verify' })] })]) } });
  });

  it('alerts on gate errors and on spend', () => {
    t.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    t.hasResourceProperties('AWS::Budgets::Budget', { Budget: { BudgetLimit: { Amount: 10, Unit: 'USD' } } });
  });
});

describe('github deploy stack', () => {
  it('trusts only this repo\'s main branch and can only assume the CDK bootstrap roles', () => {
    const app = new cdk.App();
    const tt = Template.fromStack(new GithubDeployStack(app, 'Gh', { env, repo: 'BXam953/guarded-llm' }));
    tt.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: { Statement: [Match.objectLike({ Condition: { StringEquals: { 'token.actions.githubusercontent.com:sub': 'repo:BXam953/guarded-llm:ref:refs/heads/main', 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' } } })] },
    });
    const s = JSON.stringify(tt.toJSON());
    expect(s).toContain('cdk-hnb659fds-*');
    expect(s).not.toMatch(/AdministratorAccess|"Action":"\*"/);
  });
});

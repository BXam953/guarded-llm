import * as cdk from 'aws-cdk-lib';
import { DemoStack } from '../lib/demo-stack.ts';
import { GithubDeployStack } from '../lib/github-deploy-stack.ts';

// cdk deploy GuardedLlmDemo -c haikuModelId=<id> -c haikuInputPerMTok=<n> -c haikuOutputPerMTok=<n> [-c region=<r>] [-c budgetEmail=<email>]
// cdk deploy GuardedLlmGithubDeploy   (once, by hand)
const app = new cdk.App();
const ctx = (k: string) => app.node.tryGetContext(k) as string | undefined;
// Pick a region where AgentCore Runtime and your Bedrock model profile are both available. Default: eu-north-1.
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: ctx('region') ?? 'eu-north-1' };

const haikuModelId = ctx('haikuModelId');
if (haikuModelId) {
  new DemoStack(app, 'GuardedLlmDemo', {
    env,
    description: 'guarded-llm refund agent demo: AgentCore Runtime + Bedrock + CloudFront',
    haikuModelId,
    haikuPrice: { inputPerMTok: Number(ctx('haikuInputPerMTok')), outputPerMTok: Number(ctx('haikuOutputPerMTok')) },
    ...(ctx('dailyCapUsd') ? { dailyCapUsd: Number(ctx('dailyCapUsd')) } : {}),
    ...(ctx('budgetEmail') ? { budgetEmail: ctx('budgetEmail')! } : {}),
    tags: { project: 'guarded-llm-demo' },
  });
} else {
  console.warn('GuardedLlmDemo skipped: pass -c haikuModelId=<bedrock id> (see deploy/aws/README.md).');
}
new GithubDeployStack(app, 'GuardedLlmGithubDeploy', {
  env, repo: ctx('githubRepo') ?? 'BXam953/guarded-llm',
  ...(ctx('existingOidcProviderArn') ? { existingOidcProviderArn: ctx('existingOidcProviderArn')! } : {}),
});

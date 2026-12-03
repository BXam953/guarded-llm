import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

// Lets GitHub Actions deploy the demo with short-lived credentials (OIDC): no AWS keys stored in GitHub. Deploy this
// stack once by hand. The role can only be assumed by workflows on this repo's main branch, and it can only assume
// the CDK bootstrap roles (which do the actual deploy), not touch the account directly.

export type GithubDeployStackProps = cdk.StackProps & {
  repo: string; // owner/name
  /** An account can hold one GitHub OIDC provider; pass its ARN if it already exists. */
  existingOidcProviderArn?: string;
};

export class GithubDeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GithubDeployStackProps) {
    super(scope, id, props);
    const provider = props.existingOidcProviderArn
      ? iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(this, 'GithubOidc', props.existingOidcProviderArn)
      : new iam.OpenIdConnectProvider(this, 'GithubOidc', { url: 'https://token.actions.githubusercontent.com', clientIds: ['sts.amazonaws.com'] });

    const role = new iam.Role(this, 'DeployRole', {
      roleName: 'guarded-llm-demo-deploy',
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
        StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com', 'token.actions.githubusercontent.com:sub': `repo:${props.repo}:ref:refs/heads/main` },
      }),
    });
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['sts:AssumeRole'],
      resources: [`arn:aws:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`],
    }));
    // After deploy, the workflow caps log retention on the AgentCore log groups (AgentCore creates them itself).
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:PutRetentionPolicy', 'logs:DescribeLogGroups'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:*`],
    }));
    new cdk.CfnOutput(this, 'DeployRoleArn', { value: role.roleArn });
  }
}

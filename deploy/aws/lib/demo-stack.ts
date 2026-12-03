import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { DockerImageAsset, Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

// The hosted refund-agent demo.
//
//   Browser -> CloudFront -+- S3: the page and recorded runs
//                          +- /api/* -> API Gateway (HTTP API) -> gate Lambda --(IAM)--> AgentCore Runtime -> Bedrock
//
// The agent runs on Amazon Bedrock AgentCore Runtime (container, HTTP protocol). AgentCore accepts only IAM-signed
// calls, and only the gate Lambda's role may invoke it. Spend is capped per day by the library's budget check against
// a DynamoDB counter; visitors are rate limited per hour in the same table.

export type DemoStackProps = cdk.StackProps & {
  /** Bedrock inference-profile (or model) id for Claude Haiku 5.5, e.g. from `aws bedrock list-inference-profiles`. */
  haikuModelId: string;
  /** USD per million tokens, for the cost records and the daily cap. Check current Bedrock pricing. */
  haikuPrice: { inputPerMTok: number; outputPerMTok: number };
  dailyCapUsd?: number;
  perVisitorPerHour?: number;
  /** AWS Budgets alert for the whole account at 80% of this, sent to budgetEmail. */
  monthlyBudgetUsd?: number;
  budgetEmail?: string;
};

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const GEO_PREFIX = /^(us|eu|apac|global|us-gov|au|jp|ca)\./;

export class DemoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DemoStackProps) {
    super(scope, id, props);
    const dailyCapUsd = props.dailyCapUsd ?? 0.5;

    // Secrets that must not be in the repo but needn't be managed: derived from this stack's unique id at deploy time.
    const stackUuid = cdk.Fn.select(2, cdk.Fn.split('/', cdk.Aws.STACK_ID));
    const originSecret = cdk.Fn.join('-', ['ov', stackUuid]);

    // ---- shared state: daily spend + per-visitor counters, all items expire
    const table = new dynamodb.Table(this, 'State', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---- the agent on AgentCore Runtime
    const image = new DockerImageAsset(this, 'AgentImage', { directory: here('../build/runtime'), platform: Platform.LINUX_ARM64 });

    const runtimeRole = new iam.Role(this, 'RuntimeRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { // confused-deputy protection
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
      description: 'Refund-agent demo runtime: pull its image, write its logs, call one Claude model, use its table.',
    });
    image.repository.grantPull(runtimeRole);
    runtimeRole.addToPolicy(new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));
    runtimeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
    }));
    // Only the one model. A cross-region profile routes to the same model in other regions, so both ARNs are needed.
    const isProfile = GEO_PREFIX.test(props.haikuModelId);
    const foundationModel = props.haikuModelId.replace(GEO_PREFIX, '');
    runtimeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: isProfile
        ? [`arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${props.haikuModelId}`, `arn:aws:bedrock:*::foundation-model/${foundationModel}`]
        : [`arn:aws:bedrock:${this.region}::foundation-model/${foundationModel}`],
    }));
    table.grantReadWriteData(runtimeRole);

    const runtime = new agentcore.CfnRuntime(this, 'AgentRuntime', {
      agentRuntimeName: 'refund_agent_demo',
      description: 'guarded-llm refund agent demo',
      agentRuntimeArtifact: { containerConfiguration: { containerUri: image.imageUri } },
      roleArn: runtimeRole.roleArn,
      protocolConfiguration: 'HTTP',
      // No authorizerConfiguration: AgentCore's default inbound auth is IAM (SigV4). Only the gate role is granted invoke.
      // PUBLIC network mode: VPC mode would need a NAT gateway (~$30/month) for a demo that only calls AWS APIs.
      networkConfiguration: { networkMode: 'PUBLIC' },
      environmentVariables: { // non-secret configuration only
        TABLE_NAME: table.tableName,
        DAILY_CAP_USD: String(dailyCapUsd),
        HAIKU_MODEL_ID: props.haikuModelId,
        HAIKU_INPUT_PER_MTOK: String(props.haikuPrice.inputPerMTok),
        HAIKU_OUTPUT_PER_MTOK: String(props.haikuPrice.outputPerMTok),
      },
    });
    runtime.node.addDependency(runtimeRole); // the role's policy must exist before AgentCore pulls the image

    const endpoint = new agentcore.CfnRuntimeEndpoint(this, 'AgentEndpoint', {
      agentRuntimeId: runtime.attrAgentRuntimeId,
      agentRuntimeVersion: runtime.attrAgentRuntimeVersion,
      name: 'live',
    });

    // ---- the gate: the only caller allowed to invoke the runtime
    const gateLogs = new logs.LogGroup(this, 'GateLogs', { retention: logs.RetentionDays.THREE_DAYS, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const gate = new lambda.Function(this, 'Gate', {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      code: lambda.Code.fromAsset(here('../build/gate')),
      handler: 'index.handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      logGroup: gateLogs,
      environment: {
        RUNTIME_ARN: runtime.attrAgentRuntimeArn,
        RUNTIME_QUALIFIER: endpoint.name,
        TABLE_NAME: table.tableName,
        PER_HOUR: String(props.perVisitorPerHour ?? 20),
        VISITOR_SALT: stackUuid,
        ORIGIN_SECRET: originSecret,
      },
    });
    gate.node.addDependency(endpoint);
    gate.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [runtime.attrAgentRuntimeArn, `${runtime.attrAgentRuntimeArn}/*`],
    }));
    table.grantReadWriteData(gate);

    const api = new apigw.HttpApi(this, 'Api', { description: 'refund agent demo' });
    api.addRoutes({ path: '/api/ticket', methods: [apigw.HttpMethod.POST], integration: new HttpLambdaIntegration('GateIntegration', gate) });
    // A global ceiling on top of the per-visitor limit.
    const stage = api.defaultStage!.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 5, throttlingRateLimit: 2 };

    // ---- the page
    const site = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true,
    });
    const apiOriginPolicy = new cloudfront.OriginRequestPolicy(this, 'ApiOriginRequest', {
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList('CloudFront-Viewer-Address', 'Content-Type'),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
    });
    const cdn = new cloudfront.Distribution(this, 'Cdn', {
      defaultRootObject: 'index.html',
      defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(site), viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(`${api.apiId}.execute-api.${this.region}.amazonaws.com`, { customHeaders: { 'x-origin-verify': originSecret } }),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: apiOriginPolicy,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        },
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });
    new s3deploy.BucketDeployment(this, 'SiteFiles', {
      sources: [s3deploy.Source.asset(here('../build/site'))],
      destinationBucket: site, distribution: cdn, distributionPaths: ['/*'],
    });

    // ---- watching it
    new cloudwatch.Alarm(this, 'GateErrors', {
      metric: gate.metricErrors({ period: cdk.Duration.minutes(5) }),
      threshold: 5, evaluationPeriods: 1,
      alarmDescription: 'The demo gate is failing (agent unreachable, Bedrock errors or a bad deploy).',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    if (props.budgetEmail) {
      new budgets.CfnBudget(this, 'Budget', {
        budget: { budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: props.monthlyBudgetUsd ?? 10, unit: 'USD' } },
        notificationsWithSubscribers: [{
          notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' },
          subscribers: [{ subscriptionType: 'EMAIL', address: props.budgetEmail }],
        }],
      });
    }

    new cdk.CfnOutput(this, 'SiteUrl', { value: `https://${cdn.distributionDomainName}` });
    new cdk.CfnOutput(this, 'RuntimeArn', { value: runtime.attrAgentRuntimeArn });
  }
}

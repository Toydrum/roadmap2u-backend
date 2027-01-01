import {
  Arn,
  ArnFormat,
  Aws,
  BootstraplessSynthesizer,
  CfnOutput,
  CfnParameter,
  CfnRule,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  StackProps,
  Tags,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as certificatemanager from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import { AccessLogFormat } from 'aws-cdk-lib/aws-apigateway';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { ApiGatewayv2DomainProperties, CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PASSWORD_POLICY } from '@app/auth/auth-types';
import {
  createStageManagedPolicies,
  hasAccessCodeHmacSecret,
  novaMicroPilotModelArn,
  usesAccessCodeSsm,
} from './stage-policies';
import { createCommercialObservability } from './commercial-observability';
import { createBillingInfrastructure, createBillingObservability } from './billing-infrastructure';
import { bundledAwsSdkEsm } from './lambda-bundling';
import { COMMERCIAL_FLAGS_ATTRIBUTES } from '../lambda/commercial/flags';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT_DOMAIN = 'roadmap2u.com';
const CONTRACT_FILES = [
  'api/contracts.ts',
  'api/historical-privacy-documents.ts',
  'api/common-account-documents.ts',
  'api/subscription-terms-documents.ts',
  'db/schema.ts',
  'auth/auth-types.ts',
  'i18n/es.ts',
  'i18n/en.ts',
] as const;

export type DeploymentStage = 'dev' | 'test' | 'prod';

const STAGE_BOOTSTRAP_QUALIFIERS: Record<DeploymentStage, string> = {
  dev: 'rmap2udev',
  test: 'rmap2utst',
  prod: 'rmap2uprd',
};

export interface RoadmapStackProps extends StackProps {
  readonly stage: DeploymentStage;
  readonly hostedZoneId: string;
  readonly contractHash?: string;
}

export interface RoadmapHostingStackProps extends StackProps {
  readonly stage: DeploymentStage;
  readonly hostedZoneId: string;
}

export interface RoadmapCiBootstrapStackProps extends StackProps {
  readonly hostedZoneId: string;
  readonly githubOwner: string;
  readonly githubOwnerId: string;
  readonly backendRepository: string;
  readonly backendRepositoryId: string;
  readonly frontendRepository: string;
  readonly frontendRepositoryId: string;
  readonly operationsPrincipalArn: string;
}

export function assertDeploymentStage(value: string): asserts value is DeploymentStage {
  if (!['dev', 'test', 'prod'].includes(value)) {
    throw new Error(`Invalid stage "${value}". Expected one of: dev, test, prod.`);
  }
}

export function bootstrapQualifierFor(stage: DeploymentStage): string {
  assertDeploymentStage(stage);
  return STAGE_BOOTSTRAP_QUALIFIERS[stage];
}

export function createCiBootstrapSynthesizer(): BootstraplessSynthesizer {
  return new BootstraplessSynthesizer();
}

function logRetentionFor(stage: DeploymentStage): logs.RetentionDays {
  return {
    dev: logs.RetentionDays.ONE_WEEK,
    test: logs.RetentionDays.TWO_WEEKS,
    prod: logs.RetentionDays.ONE_MONTH,
  }[stage];
}

function runtimeBoundaryArn(
  stack: Stack,
  stage: DeploymentStage,
  boundaryName = `roadmap2u-${stage}-runtime-boundary`,
): string {
  return Arn.format(
    {
      partition: Aws.PARTITION,
      service: 'iam',
      region: '',
      account: stack.account,
      resource: 'policy',
      resourceName: `roadmap2u/${stage}/${boundaryName}`,
    },
    stack,
  );
}

function createRuntimeRole(
  scope: Stack,
  id: string,
  stage: DeploymentStage,
  boundaryName?: string,
  roleName?: string,
): iam.Role {
  return new iam.Role(scope, id, {
    roleName,
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    path: `/roadmap2u/${stage}/runtime/`,
    permissionsBoundary: iam.ManagedPolicy.fromManagedPolicyArn(
      scope,
      `${id}Boundary`,
      runtimeBoundaryArn(scope, stage, boundaryName),
    ),
    managedPolicies: [
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
    ],
  });
}

const COMMERCIAL_CONFIG_WRITE_ACTIONS = [
  'dynamodb:BatchWriteItem',
  'dynamodb:DeleteItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
] as const;

const FAMILY_FENCE_SAFE_READ_ATTRIBUTES = [
  'accountType',
  'accountId',
  'adultId',
  'assignedAt',
  'country',
  'createdAt',
  'createdMinorIds',
  'entityType',
  'familyFenceVersion',
  'gsi1pk',
  'gsi1sk',
  'gsi2pk',
  'gsi2sk',
  'guardianId',
  'householdId',
  'kind',
  'linkId',
  'majorityAt',
  'minorId',
  'pk',
  'primaryResponsibleId',
  'revision',
  'role',
  'seatNumber',
  'seatType',
  'sk',
  'state',
  'status',
  'updatedAt',
  'userId',
  'validFrom',
  'validUntil',
] as const;

const FAMILY_MODEL_SAFE_WRITE_ATTRIBUTES = [
  'accountId',
  'adultId',
  'assignedAt',
  'country',
  'createdAt',
  'entityType',
  'gsi1pk',
  'gsi1sk',
  'householdId',
  'linkId',
  'minorId',
  'pk',
  'primaryResponsibleId',
  'revision',
  'role',
  'seatNumber',
  'seatType',
  'sk',
  'state',
  'updatedAt',
  'validFrom',
  'validUntil',
] as const;

const COMMERCIAL_INVENTORY_TOP_LEVEL_ATTRIBUTES = [
  'accountType',
  'createdAt',
  'gsi2pk',
  'gsi2sk',
  'owner',
  'pk',
  'record',
  'rev',
  'sk',
  'status',
  'store',
  'syncedAt',
  'timestamp',
  'updatedAt',
] as const;

const COMMERCIAL_ACCESS_SAFE_ATTRIBUTES = [
  'simulation',
  'simulationOnly',
  'testClock',
  'customerId',
  'testClockId',
  'bindingId',
  'stage',
  'stripeAccountId',
  'liveMode',
  'syntheticFixture',
  'clockRevision',
  'frozenTimeSeconds',
  'providerReadyEvidence',
  'entityType',
  'accountId',
  'householdId',
  'seatType',
  'source',
  'sourceId',
  'paidThrough',
  'graceUntil',
  'pk',
  'sk',
  'userId',
  'status',
  'accountType',
  'majorityAt',
  'privacyMode',
  'state',
  'activeTrees',
  'ownerSub',
  'effectivePlanKey',
  'catalogVersion',
  'activeSources',
  'limits',
  'capabilities',
  'revision',
  'nextRecomputeAt',
  'offlineValidUntil',
  'updatedAt',
  'grantId',
  'sourceKind',
  'planKey',
  'startsAt',
  'expiresAt',
  'reason',
  'createdAt',
  'revokedAt',
] as const;

function denyCommercialConfigWrites(role: iam.Role, table: dynamodb.ITable): void {
  role.addToPolicy(
    new iam.PolicyStatement({
      sid: 'DenyCommercialConfigWrites',
      effect: iam.Effect.DENY,
      actions: [...COMMERCIAL_CONFIG_WRITE_ACTIONS],
      resources: [table.tableArn],
      conditions: {
        'ForAnyValue:StringEquals': {
          'dynamodb:LeadingKeys': 'COMMERCIAL#CONFIG',
        },
      },
    }),
  );
}

function createFunctionLogGroup(
  scope: Stack,
  id: string,
  functionName: string,
  stage: DeploymentStage,
): logs.LogGroup {
  const group = new logs.LogGroup(scope, id, {
    logGroupName: `/aws/lambda/${functionName}`,
    retention: logRetentionFor(stage),
    removalPolicy: stage === 'prod' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
  });
  return group;
}

export function calculateContractHash(): string {
  const hash = createHash('sha256');
  for (const relativePath of CONTRACT_FILES) {
    hash.update(relativePath, 'utf8');
    hash.update('\0');
    const contents = readFileSync(join(here, '..', 'shared', relativePath), 'utf8').replaceAll(
      '\r\n',
      '\n',
    );
    hash.update(contents, 'utf8');
    hash.update('\0');
  }
  return hash.digest('hex');
}

function apiDomainFor(stage: DeploymentStage): string {
  return stage === 'prod' ? `api.${ROOT_DOMAIN}` : `api.${stage}.${ROOT_DOMAIN}`;
}

function frontendDomainFor(stage: DeploymentStage): string {
  return stage === 'prod' ? ROOT_DOMAIN : `${stage}.${ROOT_DOMAIN}`;
}

function corsOriginsFor(stage: DeploymentStage): string[] {
  const deployedOrigin = `https://${frontendDomainFor(stage)}`;
  return stage === 'prod'
    ? [deployedOrigin]
    : [deployedOrigin, 'http://localhost:4200', 'http://localhost:8826'];
}

export function cloudFrontRequestRouterCode(stage: DeploymentStage): string {
  assertDeploymentStage(stage);
  const redirect =
    stage === 'prod'
      ? `if(host==='www.${ROOT_DOMAIN}'){return {statusCode:301,statusDescription:'Moved Permanently',headers:{location:{value:'https://${ROOT_DOMAIN}'+request.uri+querySuffix(request)}}};}`
      : '';
  return `function querySuffix(request){var raw=request.rawQueryString();return raw===undefined?'':'?'+raw;}function handler(event){var request=event.request;var host=request.headers.host?request.headers.host.value:'';${redirect}var uri=request.uri;var leaf=uri.substring(uri.lastIndexOf('/')+1);if(uri==='/'||uri.endsWith('/')||leaf.indexOf('.')===-1){request.uri='/index.html';}return request;}`;
}

/** Backend resources for one explicitly selected deployment stage. */
export class RoadmapStack extends Stack {
  constructor(scope: Construct, id: string, props: RoadmapStackProps) {
    super(scope, id, props);

    const { stage, hostedZoneId } = props;
    assertDeploymentStage(stage);
    if (props.env?.region && props.env.region !== 'us-east-1') {
      throw new Error('RoadMap2U infrastructure must be deployed in us-east-1.');
    }

    const production = stage === 'prod';
    const removalPolicy = production ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const adultPrivacyMode = new CfnParameter(this, 'AdultPrivacyMode', {
      type: 'String',
      default: 'off',
      allowedValues: ['off', 'enforce'],
      description:
        'Explicit adult privacy activation; ordinary releases preserve the previous value.',
    });
    const privateAdolescentMode = new CfnParameter(this, 'PrivateAdolescentMode', {
      type: 'String',
      default: 'off',
      allowedValues: ['off', 'enforce'],
      description: 'Explicit activation of verified private adolescent accounts.',
    });
    new CfnRule(this, 'PrivateAdolescentsRequireAdultPrivacy', {
      assertions: [
        {
          assert: Fn.conditionOr(
            Fn.conditionEquals(privateAdolescentMode.valueAsString, 'off'),
            Fn.conditionEquals(adultPrivacyMode.valueAsString, 'enforce'),
          ),
          assertDescription: 'Private adolescents require adult privacy enforcement.',
        },
      ],
    });
    const apiDomain = apiDomainFor(stage);
    const parameterPrefix = `/roadmap2u/${stage}`;
    const accessCodeHmacParameterName = `${parameterPrefix}/access-code-hmac/v1`;
    const accessCodeHmacParameterArn = Arn.format(
      {
        partition: Aws.PARTITION,
        service: 'ssm',
        region: this.region,
        account: this.account,
        resource: 'parameter',
        resourceName: accessCodeHmacParameterName.replace(/^\//, ''),
        arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
      },
      this,
    );
    const contractHash = props.contractHash ?? calculateContractHash();
    Tags.of(this).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(this).add('roadmap2u-stage', stage);
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
      hostedZoneId,
      zoneName: ROOT_DOMAIN,
    });

    const preSignUpName = `roadmap-pre-signup-${stage}`;
    const preSignUpRole = createRuntimeRole(this, 'PreSignUpRole', stage);
    const preSignUp = new NodejsFunction(this, 'PreSignUp', {
      functionName: preSignUpName,
      entry: join(here, '../lambda/pre-signup.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(10),
      role: preSignUpRole,
      logGroup: createFunctionLogGroup(this, 'PreSignUpLogs', preSignUpName, stage),
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });

    const postConfirmationName = `roadmap-post-confirmation-${stage}`;
    const postConfirmationRole = createRuntimeRole(this, 'PostConfirmationRole', stage);
    const postConfirmation = new NodejsFunction(this, 'PostConfirmation', {
      functionName: postConfirmationName,
      entry: join(here, '../lambda/post-confirmation.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(10),
      role: postConfirmationRole,
      logGroup: createFunctionLogGroup(this, 'PostConfirmationLogs', postConfirmationName, stage),
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });

    const pool = new cognito.UserPool(this, 'Users', {
      userPoolName: `roadmap-users-${stage}`,
      selfSignUpEnabled: true,
      signInAliases: { username: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: false, mutable: true },
        fullname: { required: false, mutable: true },
      },
      customAttributes: {
        accountType: new cognito.StringAttribute({ mutable: true }),
      },
      passwordPolicy: {
        minLength: PASSWORD_POLICY.minLength,
        requireLowercase: PASSWORD_POLICY.requireLower,
        requireUppercase: PASSWORD_POLICY.requireUpper,
        requireDigits: PASSWORD_POLICY.requireDigit,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      email: cognito.UserPoolEmail.withCognito(),
      userVerification: { emailStyle: cognito.VerificationEmailStyle.CODE },
      deletionProtection: production,
      removalPolicy,
      lambdaTriggers: { preSignUp, postConfirmation },
    });

    const webClient = pool.addClient('Web', {
      userPoolClientName: `roadmap-web-${stage}`,
      generateSecret: false,
      authFlows: { userSrp: true },
      disableOAuth: true,
      preventUserExistenceErrors: true,
      refreshTokenValidity: Duration.days(30),
      writeAttributes: new cognito.ClientAttributes().withStandardAttributes({
        email: true,
        fullname: true,
      }),
    });

    const table = new dynamodb.Table(this, 'Table', {
      tableName: `roadmap-${stage}`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: production },
      deletionProtection: production,
      removalPolicy,
    });
    const accessAuditTable = new dynamodb.Table(this, 'AccessAuditTable', {
      tableName: `roadmap-access-audit-${stage}`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: production },
      deletionProtection: production,
      removalPolicy,
    });
    accessAuditTable.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    });
    const privacyTable = new dynamodb.Table(this, 'PrivacyTable', {
      tableName: `roadmap-privacy-${stage}`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: production },
      deletionProtection: production,
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });
    privacyTable.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    });
    const grantPrivacy = (
      role: iam.Role,
      writes: string[],
      archive = false,
      deleteLedger = false,
    ) => {
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ReadIndependentPrivacy',
          actions: ['dynamodb:GetItem', 'dynamodb:Query'],
          resources: [privacyTable.tableArn],
          conditions: {
            'ForAllValues:StringLike': {
              'dynamodb:LeadingKeys': [
                'PRIVACY_STATE#*',
                'RESTORE#*',
                'HOLD#*',
                ...(writes.includes('ADOLESCENT_INVITE#*')
                  ? ['ADOLESCENT_INVITE#*', 'ADOLESCENT_GUARDIAN#*']
                  : []),
                ...(archive ? ['CONSENT_ARCHIVE#*'] : []),
              ],
            },
          },
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'TransactOnlyIndependentPrivacy',
          actions: ['dynamodb:ConditionCheckItem', ...(writes.length ? ['dynamodb:PutItem'] : [])],
          resources: [privacyTable.tableArn],
          conditions: {
            'ForAllValues:StringLike': {
              'dynamodb:LeadingKeys': writes.length ? writes : ['RESTORE#*'],
            },
            StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
          },
        }),
      );
      if (deleteLedger)
        role.addToPolicy(
          new iam.PolicyStatement({
            sid: 'DeleteOnlyClosedDecisionLedger',
            actions: ['dynamodb:DeleteItem'],
            resources: [privacyTable.tableArn],
            conditions: {
              'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'PRIVACY_STATE#*' },
              StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
            },
          }),
        );
    };
    denyCommercialConfigWrites(preSignUpRole, table);
    table.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    });
    table.addGlobalSecondaryIndex({
      indexName: 'gsi2',
      partitionKey: { name: 'gsi2pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi2sk', type: dynamodb.AttributeType.STRING },
    });

    const accountClosureDlq = new sqs.Queue(this, 'AccountClosureDlq', {
      queueName: `roadmap-account-closure-dlq-${stage}`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy,
    });
    const accountClosureQueue = new sqs.Queue(this, 'AccountClosureQueue', {
      queueName: `roadmap-account-closure-${stage}`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(4),
      visibilityTimeout: Duration.seconds(360),
      deadLetterQueue: { queue: accountClosureDlq, maxReceiveCount: 5 },
      removalPolicy,
    });

    const commercialConfigBrokerRole = createRuntimeRole(this, 'CommercialConfigBrokerRole', stage);
    const commercialConfigBrokerName = `roadmap-commercial-config-broker-${stage}`;
    const commercialConfigBroker = new NodejsFunction(this, 'CommercialConfigBroker', {
      functionName: commercialConfigBrokerName,
      entry: join(here, '../lambda/commercial-config-broker-handler.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(10),
      role: commercialConfigBrokerRole,
      logGroup: createFunctionLogGroup(
        this,
        'CommercialConfigBrokerLogs',
        commercialConfigBrokerName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        COMMERCIAL_STAGE: stage,
        COMMERCIAL_CONFIG_ALLOWLIST: JSON.stringify([
          {
            accountId: this.account,
            roleName: `roadmap2u-${stage}-commercial-migration`,
            stage,
            commands: ['bootstrap-flags', 'freeze-cutover'],
          },
          {
            accountId: this.account,
            roleName: `roadmap2u-${stage}-commercial-flag-operator`,
            stage,
            commands: ['set-flags'],
          },
        ]),
      },
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });
    commercialConfigBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadOnlyCommercialConfig',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': 'COMMERCIAL#CONFIG',
          },
        },
      }),
    );
    commercialConfigBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyCommercialConfig',
        actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': 'COMMERCIAL#CONFIG',
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    commercialConfigBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyCommercialAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': 'TARGET#*',
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    const commercialConfigBrokerUrl = commercialConfigBroker.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });

    const sponsoredAccessBrokerName = `roadmap-sponsored-access-broker-${stage}`;
    const sponsoredAccessBrokerRole = createRuntimeRole(this, 'SponsoredAccessBrokerRole', stage);
    const sponsoredAccessBroker = new NodejsFunction(this, 'SponsoredAccessBroker', {
      functionName: sponsoredAccessBrokerName,
      entry: join(here, '../lambda/sponsored-access-broker.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(15),
      role: sponsoredAccessBrokerRole,
      logGroup: createFunctionLogGroup(
        this,
        'SponsoredAccessBrokerLogs',
        sponsoredAccessBrokerName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        ACCESS_CODE_PARAMETER_NAME: accessCodeHmacParameterName,
        COMMERCIAL_STAGE: stage,
        SPONSORED_ACCESS_ALLOWLIST: JSON.stringify([
          {
            accountId: this.account,
            roleName: `roadmap2u-${stage}-sponsored-access-operator`,
            stage,
            commands: ['issue-code', 'revoke-code', 'extend-grant', 'revoke-grant', 'metadata'],
          },
        ]),
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    sponsoredAccessBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSponsoredAccessState',
        actions: ['dynamodb:GetItem', 'dynamodb:Query'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'COMMERCIAL#CONFIG',
              'ACCESS_CODE#*',
              'ADMIN#SPONSORED',
              'USER#*',
            ],
          },
        },
      }),
    );
    sponsoredAccessBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlySponsoredAccessState',
        actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'ACCESS_CODE#*',
              'ACCOUNT_CLOSURE#*',
              'ADMIN#SPONSORED',
              'USER#*',
            ],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    sponsoredAccessBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlySponsoredAccessAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    sponsoredAccessBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSponsoredAccessHmacParameter',
        actions: ['ssm:GetParameter'],
        resources: [accessCodeHmacParameterArn],
      }),
    );
    denyCommercialConfigWrites(sponsoredAccessBrokerRole, table);
    const sponsoredAccessBrokerUrl = sponsoredAccessBroker.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });

    const familyPilotBrokerName = `roadmap-family-pilot-broker-${stage}`;
    const familyPilotBrokerRole = createRuntimeRole(this, 'FamilyPilotBrokerRole', stage);
    const familyPilotBroker = new NodejsFunction(this, 'FamilyPilotBroker', {
      functionName: familyPilotBrokerName,
      entry: join(here, '../lambda/family-pilot-broker-handler.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(15),
      role: familyPilotBrokerRole,
      logGroup: createFunctionLogGroup(this, 'FamilyPilotBrokerLogs', familyPilotBrokerName, stage),
      environment: {
        TABLE_NAME: table.tableName,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        COMMERCIAL_STAGE: stage,
        PILOT_ACCOUNT_ID: this.account,
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    familyPilotBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadOnlyFamilyPilotState',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*', 'ADMIN#FAMILY_PILOT'],
          },
        },
      }),
    );
    familyPilotBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyFamilyPilotState',
        actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*', 'ADMIN#FAMILY_PILOT'],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    familyPilotBrokerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyFamilyPilotAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#FAMILY_PILOT#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    denyCommercialConfigWrites(familyPilotBrokerRole, table);
    const familyPilotBrokerUrl = familyPilotBroker.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });

    const commercialInventoryExecutorName = `roadmap-commercial-inventory-executor-${stage}`;
    const commercialInventoryExecutorRole = createRuntimeRole(
      this,
      'CommercialInventoryExecutorRole',
      stage,
      `roadmap2u-${stage}-inventory-runtime-boundary`,
      `roadmap-commercial-inventory-executor-${stage}`,
    );
    const commercialInventoryExecutor = new NodejsFunction(this, 'CommercialInventoryExecutor', {
      functionName: commercialInventoryExecutorName,
      entry: join(here, '../lambda/commercial-inventory-executor.mjs'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 1024,
      timeout: Duration.minutes(15),
      role: commercialInventoryExecutorRole,
      logGroup: createFunctionLogGroup(
        this,
        'CommercialInventoryExecutorLogs',
        commercialInventoryExecutorName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        COMMERCIAL_STAGE: stage,
        COMMERCIAL_INVENTORY_ALLOWLIST: JSON.stringify([
          {
            accountId: this.account,
            roleName: `roadmap2u-${stage}-commercial-migration`,
            stage,
          },
        ]),
      },
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });
    commercialInventoryExecutorRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ScanOnlyCommercialInventoryProjection',
        actions: ['dynamodb:Scan'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:Attributes': [...COMMERCIAL_INVENTORY_TOP_LEVEL_ATTRIBUTES],
          },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
          Null: { 'dynamodb:Attributes': 'false' },
        },
      }),
    );
    const commercialInventoryExecutorUrl = commercialInventoryExecutor.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });

    const accountClosureWorkerName = `roadmap-account-closure-worker-${stage}`;
    const accountClosureWorkerRole = createRuntimeRole(this, 'AccountClosureWorkerRole', stage);
    const accountClosureWorker = new NodejsFunction(this, 'AccountClosureWorker', {
      functionName: accountClosureWorkerName,
      entry: join(here, '../lambda/account-closure.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 512,
      timeout: Duration.seconds(60),
      role: accountClosureWorkerRole,
      logGroup: createFunctionLogGroup(
        this,
        'AccountClosureWorkerLogs',
        accountClosureWorkerName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        USER_POOL_ID: pool.userPoolId,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        ACCOUNT_CLOSURE_QUEUE_URL: accountClosureQueue.queueUrl,
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    accountClosureWorker.addEventSource(
      new SqsEventSource(accountClosureQueue, {
        ...(!production ? { enabled: this.node.tryGetContext('enableNonProdClosureWorker') === 'true' } : {}),
        batchSize: 1,
        reportBatchItemFailures: true,
      }),
    );
    accountClosureQueue.grantSendMessages(accountClosureWorker);
    accountClosureWorker.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'dynamodb:BatchWriteItem',
          'dynamodb:GetItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [table.tableArn, `${table.tableArn}/index/*`],
      }),
    );
    accountClosureWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAccountClosureWorkerFamilyCoverage',
        actions: ['dynamodb:BatchGetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' },
        },
      }),
    );
    accountClosureWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyAccountClosureWorkerFamilyChecks',
        actions: ['dynamodb:ConditionCheckItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*', 'ACCOUNT_CLOSURE#*'],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyAccountClosureAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyGuardianInviteDeletes',
        actions: ['dynamodb:DeleteItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'CODE#G#*'],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureWorker.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminDeleteUser'],
        resources: [pool.userPoolArn],
      }),
    );

    const accountClosureReconcilerName = `roadmap-account-closure-reconciler-${stage}`;
    accountClosureWorker.addEnvironment('PRIVACY_TABLE_NAME', privacyTable.tableName);
    accountClosureWorker.addEnvironment('ADULT_PRIVACY_MODE', adultPrivacyMode.valueAsString);
    grantPrivacy(
      accountClosureWorkerRole,
      ['RESTORE#*', 'PRIVACY_STATE#*', 'CONSENT_ARCHIVE#*', 'ADOLESCENT_INVITE#*'],
      true,
      true,
    );
    const accountClosureReconcilerRole = createRuntimeRole(
      this,
      'AccountClosureReconcilerRole',
      stage,
    );
    const accountClosureReconciler = new NodejsFunction(this, 'AccountClosureReconciler', {
      functionName: accountClosureReconcilerName,
      entry: join(here, '../lambda/account-closure-reconciler.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(30),
      role: accountClosureReconcilerRole,
      logGroup: createFunctionLogGroup(
        this,
        'AccountClosureReconcilerLogs',
        accountClosureReconcilerName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        ACCOUNT_CLOSURE_QUEUE_URL: accountClosureQueue.queueUrl,
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    accountClosureReconciler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [table.tableArn, `${table.tableArn}/index/gsi1`],
      }),
    );
    denyCommercialConfigWrites(accountClosureReconcilerRole, table);
    accountClosureQueue.grantSendMessages(accountClosureReconciler);
    const accountClosureReconcileSchedule = new events.Rule(
      this,
      'AccountClosureReconcileSchedule',
      {
        ruleName: `roadmap-account-closure-reconciler-${stage}`,
        schedule: events.Schedule.rate(Duration.minutes(5)),
        targets: [new eventTargets.LambdaFunction(accountClosureReconciler)],
      },
    );

    const majorityReconcilerName = `roadmap-family-majority-reconciler-${stage}`;
    const majorityReconcilerRole = createRuntimeRole(this, 'FamilyMajorityReconcilerRole', stage);
    const majorityReconciler = new NodejsFunction(this, 'FamilyMajorityReconciler', {
      functionName: majorityReconcilerName,
      entry: join(here, '../lambda/family-majority-reconciler.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(2),
      role: majorityReconcilerRole,
      logGroup: createFunctionLogGroup(
        this,
        'FamilyMajorityReconcilerLogs',
        majorityReconcilerName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        USER_POOL_ID: pool.userPoolId,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    majorityReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadDueMajorityIndex',
        actions: ['dynamodb:Query'],
        resources: [`${table.tableArn}/index/gsi2`],
      }),
    );
    majorityReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadFamilyMajorityState',
        actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:BatchGetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*'],
          },
        },
      }),
    );
    majorityReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactFamilyMajorityState',
        actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*'] },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    majorityReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactFamilyMajorityAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#FAMILY_AGE#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    majorityReconcilerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'UpdateOnlyOwnUserPoolAccountType',
        actions: ['cognito-idp:AdminUpdateUserAttributes'],
        resources: [pool.userPoolArn],
      }),
    );
    denyCommercialConfigWrites(majorityReconcilerRole, table);
    new events.Rule(this, 'FamilyMajorityReconcileSchedule', {
      ruleName: majorityReconcilerName,
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [new eventTargets.LambdaFunction(majorityReconciler)],
    });

    postConfirmation.addEnvironment('TABLE_NAME', table.tableName);
    postConfirmationRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyPostConfirmationWrites',
        actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem'],
        resources: [table.tableArn],
        conditions: {
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    denyCommercialConfigWrites(postConfirmationRole, table);
    postConfirmation.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminUpdateUserAttributes'],
        // Avoid a UserPool -> Lambda -> IAM policy -> UserPool dependency cycle.
        resources: [
          Arn.format(
            {
              partition: Aws.PARTITION,
              service: 'cognito-idp',
              region: this.region,
              account: this.account,
              resource: 'userpool',
              resourceName: '*',
            },
            this,
          ),
        ],
        conditions: {
          StringEquals: {
            'aws:ResourceTag/roadmap2u-project': 'RoadMap2U',
            'aws:ResourceTag/roadmap2u-stage': stage,
          },
        },
      }),
    );

    const routerName = `roadmap-router-${stage}`;
    const routerRole = createRuntimeRole(this, 'RouterRole', stage);
    const router = new NodejsFunction(this, 'Router', {
      functionName: routerName,
      entry: join(here, '../lambda/router.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 512,
      timeout: Duration.seconds(15),
      role: routerRole,
      logGroup: createFunctionLogGroup(this, 'RouterLogs', routerName, stage),
      environment: {
        TABLE_NAME: table.tableName,
        USER_POOL_ID: pool.userPoolId,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        ACCOUNT_CLOSURE_QUEUE_URL: accountClosureQueue.queueUrl,
        COMMERCIAL_STAGE: stage,
      },
      bundling: stage === 'dev'
        ? bundledAwsSdkEsm(join(here, '../tsconfig.json'))
        : {
            format: OutputFormat.ESM,
            tsconfig: join(here, '../tsconfig.json'),
            target: 'node22',
          },
    });
    if (stage === 'dev') {
      const pilotSubjects = new CfnParameter(this, 'TaskSuggestionsPilotSubjects', {
        type: 'String',
        default: '',
        noEcho: true,
        description: 'Cognito subjects admitted to the task suggestions pilot.',
      });
      router.addEnvironment('TASK_SUGGESTIONS_PILOT_SUBS', pilotSubjects.valueAsString);
      routerRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeOnlyNovaMicroPilot',
          actions: ['bedrock:InvokeModel'],
          resources: [novaMicroPilotModelArn(this)],
        }),
      );
    }
    routerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'RouterPrimaryDataAccess',
        actions: [
          'dynamodb:BatchGetItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:UpdateItem',
        ],
        resources: [table.tableArn, `${table.tableArn}/index/*`],
      }),
    );
    routerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyRouterConditionChecks',
        actions: ['dynamodb:ConditionCheckItem'],
        resources: [table.tableArn],
        conditions: {
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureQueue.grantSendMessages(router);
    routerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyRouterClosureAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    denyCommercialConfigWrites(routerRole, table);
    router.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'cognito-idp:AdminCreateUser',
          'cognito-idp:AdminSetUserPassword',
          'cognito-idp:AdminDeleteUser',
        ],
        resources: [pool.userPoolArn],
      }),
    );
    denyCommercialConfigWrites(accountClosureWorkerRole, table);

    const catalogName = `roadmap-catalog-${stage}`;
    router.addEnvironment('PRIVACY_TABLE_NAME', privacyTable.tableName);
    router.addEnvironment('ADULT_PRIVACY_MODE', adultPrivacyMode.valueAsString);
    router.addEnvironment('PRIVATE_ADOLESCENT_MODE', privateAdolescentMode.valueAsString);
    grantPrivacy(routerRole, [
      'PRIVACY_STATE#*',
      'RESTORE#*',
      'ADOLESCENT_INVITE#*',
      'ADOLESCENT_GUARDIAN#*',
    ]);
    routerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadOwnPrivateInvitations',
        actions: ['dynamodb:Query'],
        resources: [`${privacyTable.tableArn}/index/gsi1`],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' } },
      }),
    );
    const privacyWorkerName = `roadmap-account-closure-privacy-${stage}`;
    const privacyWorkerRole = createRuntimeRole(this, 'PrivacyMaintenanceRole', stage);
    const privacyWorker = new NodejsFunction(this, 'PrivacyMaintenance', {
      functionName: privacyWorkerName,
      entry: join(here, '../lambda/privacy-maintenance.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 512,
      timeout: Duration.seconds(60),
      role: privacyWorkerRole,
      logGroup: createFunctionLogGroup(this, 'PrivacyMaintenanceLogs', privacyWorkerName, stage),
      environment: {
        TABLE_NAME: table.tableName,
        PRIVACY_TABLE_NAME: privacyTable.tableName,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        USER_POOL_ID: pool.userPoolId,
        ADULT_PRIVACY_MODE: adultPrivacyMode.valueAsString,
        PRIVATE_ADOLESCENT_MODE: privateAdolescentMode.valueAsString,
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    grantPrivacy(privacyWorkerRole, ['PRIVACY_STATE#*', 'RESTORE#*']);
    privacyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadPrivacyErasureState',
        actions: ['dynamodb:GetItem', 'dynamodb:Query'],
        resources: [table.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' } },
      }),
    );
    privacyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadPrivacyErasureQueue',
        actions: ['dynamodb:Query'],
        resources: [`${table.tableArn}/index/gsi2`],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['PRIVACY#ERASURE', 'PRIVACY#MAJORITY'],
          },
        },
      }),
    );
    privacyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyPrivacyErasure',
        actions: [
          'dynamodb:PutItem',
          'dynamodb:DeleteItem',
          'dynamodb:UpdateItem',
          'dynamodb:ConditionCheckItem',
        ],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['USER#*', 'ACCOUNT_CLOSURE#*'] },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    privacyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadClassifiedAuditQueue',
        actions: ['dynamodb:Query'],
        resources: [`${accessAuditTable.tableArn}/index/gsi1`],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'RETENTION#AUDIT' } },
      }),
    );
    privacyWorkerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyClassifiedAuditErasure',
        actions: ['dynamodb:DeleteItem', 'dynamodb:UpdateItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#USER#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    denyCommercialConfigWrites(privacyWorkerRole, table);
    accountClosureReconcileSchedule.addTarget(new eventTargets.LambdaFunction(privacyWorker));
    const catalogRole = createRuntimeRole(this, 'CatalogRole', stage);
    // IAM scopes partition + attributes; the handler fixes sk=FLAGS, never request data.
    catalogRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadPublicCatalogFlags',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': ['COMMERCIAL#CONFIG'],
            'dynamodb:Attributes': [...COMMERCIAL_FLAGS_ATTRIBUTES],
          },
          Null: { 'dynamodb:Attributes': 'false' },
          StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    const catalog = new NodejsFunction(this, 'Catalog', {
      functionName: catalogName,
      entry: join(here, '../lambda/catalog.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(5),
      role: catalogRole,
      logGroup: createFunctionLogGroup(this, 'CatalogLogs', catalogName, stage),
      environment: { TABLE_NAME: table.tableName },
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });

    const accessReaderName = `roadmap-access-reader-${stage}`;
    const accessReaderRole = createRuntimeRole(this, 'AccessReaderRole', stage);
    const accessReader = new NodejsFunction(this, 'AccessReader', {
      functionName: accessReaderName,
      entry: join(here, '../lambda/access-reader.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(10),
      role: accessReaderRole,
      logGroup: createFunctionLogGroup(this, 'AccessReaderLogs', accessReaderName, stage),
      environment: { TABLE_NAME: table.tableName, COMMERCIAL_STAGE: stage },
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });
    accessReaderRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadCommercialAccessItems',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'ACCOUNT_CLOSURE#*'],
          },
          'ForAllValues:StringEquals': {
            'dynamodb:Attributes': [...COMMERCIAL_ACCESS_SAFE_ATTRIBUTES],
          },
        },
      }),
    );
    accessReaderRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAccessPolicyFlags',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': ['COMMERCIAL#CONFIG'],
            'dynamodb:Attributes': [...COMMERCIAL_FLAGS_ATTRIBUTES],
          },
          Null: { 'dynamodb:Attributes': 'false' },
          StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    accessReaderRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'QueryCommercialAccessGrants',
        actions: ['dynamodb:Query'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' },
          'ForAllValues:StringEquals': {
            'dynamodb:Attributes': [...COMMERCIAL_ACCESS_SAFE_ATTRIBUTES],
          },
          StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }),
    );
    accessReaderRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'MaterializeCommercialAccess',
        actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'ACCOUNT_CLOSURE#*'],
          },
          'ForAllValues:StringEquals': {
            'dynamodb:Attributes': [...COMMERCIAL_ACCESS_SAFE_ATTRIBUTES],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );

    const accessCodeRedeemerName = `roadmap-access-code-redeemer-${stage}`;
    const accessCodeRedeemerRole = createRuntimeRole(this, 'AccessCodeRedeemerRole', stage);
    const accessCodeRedeemer = new NodejsFunction(this, 'AccessCodeRedeemer', {
      functionName: accessCodeRedeemerName,
      entry: join(here, '../lambda/access-code-redeemer.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(15),
      role: accessCodeRedeemerRole,
      logGroup: createFunctionLogGroup(
        this,
        'AccessCodeRedeemerLogs',
        accessCodeRedeemerName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        ACCESS_CODE_PARAMETER_NAME: accessCodeHmacParameterName,
        COMMERCIAL_STAGE: stage,
      },
      bundling: bundledAwsSdkEsm(join(here, '../tsconfig.json')),
    });
    accessCodeRedeemerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSponsoredAccessRedemptionState',
        actions: ['dynamodb:GetItem', 'dynamodb:Query'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': [
              'COMMERCIAL#CONFIG',
              'ACCESS_CODE#*',
              'ACCOUNT_CLOSURE#*',
              'USER#*',
            ],
          },
        },
      }),
    );
    accessCodeRedeemerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ConsumeSponsoredAccessAttempt',
        actions: ['dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': 'ACCESS_CODE_ATTEMPT#*',
          },
        },
      }),
    );
    accessCodeRedeemerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlySponsoredAccessRedemption',
        actions: ['dynamodb:ConditionCheckItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['ACCESS_CODE#*', 'ACCOUNT_CLOSURE#*', 'USER#*'],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accessCodeRedeemerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlySponsoredAccessRedemptionAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accessCodeRedeemerRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSponsoredAccessHmacParameter',
        actions: ['ssm:GetParameter'],
        resources: [accessCodeHmacParameterArn],
      }),
    );
    denyCommercialConfigWrites(accessCodeRedeemerRole, table);

    const accountClosureRequestName = `roadmap-account-closure-request-${stage}`;
    const accountClosureRequestRole = createRuntimeRole(this, 'AccountClosureRequestRole', stage);
    const accountClosureRequest = new NodejsFunction(this, 'AccountClosureRequest', {
      functionName: accountClosureRequestName,
      entry: join(here, '../lambda/account-closure-request.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.seconds(15),
      role: accountClosureRequestRole,
      logGroup: createFunctionLogGroup(
        this,
        'AccountClosureRequestLogs',
        accountClosureRequestName,
        stage,
      ),
      environment: {
        TABLE_NAME: table.tableName,
        AUDIT_TABLE_NAME: accessAuditTable.tableName,
        ACCOUNT_CLOSURE_QUEUE_URL: accountClosureQueue.queueUrl,
      },
      bundling: {
        format: OutputFormat.ESM,
        tsconfig: join(here, '../tsconfig.json'),
        target: 'node22',
      },
    });
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAccountClosureRequestState',
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'ACCOUNT_CLOSURE#*'],
          },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAccountClosureRequestFamilyIndex',
        actions: ['dynamodb:Query'],
        resources: [`${table.tableArn}/index/gsi1`],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAccountClosureRequestFamilyState',
        actions: ['dynamodb:Query'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*'],
          },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadAccountClosureRequestFamilyCoverage',
        actions: ['dynamodb:BatchGetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyAccountClosureRequestFamilyChecks',
        actions: ['dynamodb:ConditionCheckItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'HOUSEHOLD#*'],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyAccountClosureRequestState',
        actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['USER#*', 'ACCOUNT_CLOSURE#*'],
          },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'TransactOnlyAccountClosureRequestAudit',
        actions: ['dynamodb:PutItem'],
        resources: [accessAuditTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#*' },
          StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
        },
      }),
    );
    accountClosureRequestRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SendOnlyAccountClosureRequest',
        actions: ['sqs:SendMessage'],
        resources: [accountClosureQueue.queueArn],
      }),
    );

    const apiCertificate = new certificatemanager.Certificate(this, 'ApiCertificate', {
      domainName: apiDomain,
      validation: certificatemanager.CertificateValidation.fromDns(zone),
    });
    const customDomain = new apigatewayv2.DomainName(this, 'ApiDomain', {
      domainName: apiDomain,
      certificate: apiCertificate,
      securityPolicy: apigatewayv2.SecurityPolicy.TLS_1_2,
    });
    const api = new apigatewayv2.HttpApi(this, 'Api', {
      apiName: `roadmap-api-${stage}`,
      createDefaultStage: false,
      corsPreflight: {
        allowOrigins: corsOriginsFor(stage),
        allowMethods: [
          apigatewayv2.CorsHttpMethod.GET,
          apigatewayv2.CorsHttpMethod.POST,
          apigatewayv2.CorsHttpMethod.PATCH,
          apigatewayv2.CorsHttpMethod.DELETE,
        ],
        allowHeaders: ['authorization', 'content-type'],
        maxAge: Duration.days(1),
      },
    });
    const authorizer = new HttpJwtAuthorizer(
      'CognitoJwt',
      `https://cognito-idp.${this.region}.amazonaws.com/${pool.userPoolId}`,
      { jwtAudience: [webClient.userPoolClientId] },
    );
    const billing = createBillingInfrastructure(this, {
      stage,
      table,
      privacyTable,
      api,
      authorizer,
      createRole: (id) => createRuntimeRole(this, id, stage),
      createLogGroup: (id, name) => createFunctionLogGroup(this, id, name, stage),
      denyConfigWrites: (role) => denyCommercialConfigWrites(role, table),
      accessAttributes: COMMERCIAL_ACCESS_SAFE_ATTRIBUTES,
      accountClosureWorker,
    });
    const catalogIntegration = new HttpLambdaIntegration('CatalogIntegration', catalog);
    const accessReaderIntegration = new HttpLambdaIntegration(
      'AccessReaderIntegration',
      accessReader,
    );
    const accessCodeRedeemerIntegration = new HttpLambdaIntegration(
      'AccessCodeRedeemerIntegration',
      accessCodeRedeemer,
    );
    const accountClosureRequestIntegration = new HttpLambdaIntegration(
      'AccountClosureRequestIntegration',
      accountClosureRequest,
    );
    accountClosureRequest.addEnvironment('PRIVACY_TABLE_NAME', privacyTable.tableName);
    accountClosureRequest.addEnvironment('ADULT_PRIVACY_MODE', adultPrivacyMode.valueAsString);
    grantPrivacy(accountClosureRequestRole, []);
    const routerIntegration = new HttpLambdaIntegration('RouterIntegration', router);
    const [stepSuggestionsRoute] = stage === 'dev'
      ? api.addRoutes({
          path: '/v1/ai/step-suggestions',
          methods: [apigatewayv2.HttpMethod.POST],
          integration: routerIntegration,
          authorizer,
        })
      : [];
    for (const [path, method] of [
      ['/v1/privacy/status', apigatewayv2.HttpMethod.GET],
      ['/v1/privacy/consents', apigatewayv2.HttpMethod.POST],
      ['/v1/privacy/export', apigatewayv2.HttpMethod.GET],
    ] as const) {
      api.addRoutes({ path, methods: [method], integration: routerIntegration, authorizer });
    }
    api.addRoutes({
      path: '/v1/plans',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: catalogIntegration,
    });
    api.addRoutes({
      path: '/v1/access',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: accessReaderIntegration,
      authorizer,
    });
    const [accessCodeRedeemRoute] = api.addRoutes({
      path: '/v1/access-codes/redeem',
      methods: [apigatewayv2.HttpMethod.POST],
      integration: accessCodeRedeemerIntegration,
      authorizer,
    });
    api.addRoutes({
      path: '/v1/me',
      methods: [apigatewayv2.HttpMethod.DELETE],
      integration: accountClosureRequestIntegration,
      authorizer,
    });
    api.addRoutes({
      path: '/v1/{proxy+}',
      methods: [apigatewayv2.HttpMethod.ANY],
      integration: routerIntegration,
      authorizer,
    });
    api.addRoutes({
      path: '/v1/{proxy+}',
      methods: [apigatewayv2.HttpMethod.OPTIONS],
      integration: routerIntegration,
    });
    const apiLogGroup = logs.LogGroup.fromLogGroupName(
      this,
      'ApiAccessLogs',
      Fn.importValue(`RoadMap2U-${stage}-ApiAccessLogGroupName`),
    );
    const defaultStage = new apigatewayv2.HttpStage(this, 'DefaultStage', {
      httpApi: api,
      stageName: '$default',
      autoDeploy: true,
      domainMapping: { domainName: customDomain },
      accessLogSettings: {
        destination: new apigatewayv2.LogGroupLogDestination(apiLogGroup),
        format: AccessLogFormat.custom(
          JSON.stringify({
            requestId: '$context.requestId',
            routeKey: '$context.routeKey',
            status: '$context.status',
            responseLength: '$context.responseLength',
            latency: '$context.responseLatency',
          }),
        ),
      },
    });
    const cfnDefaultStage = defaultStage.node.defaultChild as apigatewayv2.CfnStage;
    const cfnAccessCodeRedeemRoute = accessCodeRedeemRoute.node
      .defaultChild as apigatewayv2.CfnRoute;
    cfnDefaultStage.addDependency(cfnAccessCodeRedeemRoute);
    for (const route of billing.routes) cfnDefaultStage.addDependency(route.node.defaultChild as apigatewayv2.CfnRoute);
    cfnDefaultStage.routeSettings = {
      'POST /v1/access-codes/redeem': {
        ThrottlingBurstLimit: 5,
        ThrottlingRateLimit: 2,
      },
      'POST /v1/billing/individual/checkout': { ThrottlingBurstLimit: 5, ThrottlingRateLimit: 2 },
      'POST /v1/billing/individual/portal': { ThrottlingBurstLimit: 5, ThrottlingRateLimit: 2 },
      ...(stepSuggestionsRoute
        ? {
            'POST /v1/ai/step-suggestions': { ThrottlingBurstLimit: 5, ThrottlingRateLimit: 2 },
          }
        : {}),
    };
    if (stepSuggestionsRoute) {
      cfnDefaultStage.addDependency(stepSuggestionsRoute.node.defaultChild as apigatewayv2.CfnRoute);
    }

    const apiAlias = route53.RecordTarget.fromAlias(
      new ApiGatewayv2DomainProperties(
        customDomain.regionalDomainName,
        customDomain.regionalHostedZoneId,
      ),
    );
    new route53.ARecord(this, 'ApiAliasA', { zone, recordName: apiDomain, target: apiAlias });
    new route53.AaaaRecord(this, 'ApiAliasAaaa', { zone, recordName: apiDomain, target: apiAlias });

    const apiBaseUrl = `https://${apiDomain}`;
    const publicParameters: Record<string, string> = {
      region: this.region,
      'user-pool-id': pool.userPoolId,
      'user-pool-client-id': webClient.userPoolClientId,
      'api-base-url': apiBaseUrl,
      'contract-hash': contractHash,
    };
    for (const [name, value] of Object.entries(publicParameters)) {
      new ssm.StringParameter(this, `Parameter${name.replaceAll('-', '')}`, {
        parameterName: `${parameterPrefix}/${name}`,
        stringValue: value,
        description: `RoadMap2U ${stage} public client configuration: ${name}`,
      });
    }

    new CfnOutput(this, 'ConfigRegion', { value: this.region });
    new CfnOutput(this, 'ConfigUserPoolId', { value: pool.userPoolId });
    new CfnOutput(this, 'ConfigUserPoolClientId', { value: webClient.userPoolClientId });
    new CfnOutput(this, 'ConfigApiBaseUrl', { value: apiBaseUrl });
    new CfnOutput(this, 'ContractHash', { value: contractHash });
    new CfnOutput(this, 'CommercialConfigBrokerFunctionUrl', {
      value: commercialConfigBrokerUrl.url,
    });
    new CfnOutput(this, 'CommercialInventoryExecutorFunctionUrl', {
      value: commercialInventoryExecutorUrl.url,
    });
    new CfnOutput(this, 'SponsoredAccessBrokerFunctionUrl', {
      value: sponsoredAccessBrokerUrl.url,
    });
    new CfnOutput(this, 'FamilyPilotBrokerFunctionUrl', { value: familyPilotBrokerUrl.url });

    const commercialObservability = createCommercialObservability(this, 'CommercialObservability', {
      stage,
      functions: [
        {
          key: 'pre-signup',
          function: preSignUp,
        },
        {
          key: 'post-confirmation',
          function: postConfirmation,
        },
      ],
      api,
      accountClosureQueue,
      accountClosureDlq,
    });
    if (commercialObservability.syntheticAlarm) {
      createBillingObservability(this, stage, billing, commercialObservability.topic);
      for (const fn of [router, commercialConfigBroker, sponsoredAccessBroker, accessCodeRedeemer, accessReader]) {
        fn.addEnvironment('ENABLE_PAID_MONITORING', 'true');
      }
    }
    new CfnOutput(this, 'CommercialConfigBrokerFunctionArn', {
      value: commercialConfigBroker.functionArn,
    });
    new CfnOutput(this, 'CommercialInventoryExecutorFunctionArn', {
      value: commercialInventoryExecutor.functionArn,
    });
    new CfnOutput(this, 'SponsoredAccessBrokerFunctionArn', {
      value: sponsoredAccessBroker.functionArn,
    });
    new CfnOutput(this, 'FamilyPilotBrokerFunctionArn', { value: familyPilotBroker.functionArn });
    new CfnOutput(this, 'CommercialAlarmTopicArn', {
      value: commercialObservability.topic.topicArn,
    });
    new CfnOutput(this, 'CommercialSyntheticAlarmName', {
      value: commercialObservability.syntheticAlarm?.alarmName ?? 'disabled',
    });
  }
}

/** Private S3 + CloudFront hosting for one PWA deployment stage. */
export class RoadmapHostingStack extends Stack {
  constructor(scope: Construct, id: string, props: RoadmapHostingStackProps) {
    super(scope, id, props);

    const { stage, hostedZoneId } = props;
    assertDeploymentStage(stage);
    if (props.env?.region && props.env.region !== 'us-east-1') {
      throw new Error('RoadMap2U infrastructure must be deployed in us-east-1.');
    }

    const production = stage === 'prod';
    const removalPolicy = production ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const frontendDomain = frontendDomainFor(stage);
    const parameterPrefix = `/roadmap2u/${stage}`;
    Tags.of(this).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(this).add('roadmap2u-stage', stage);
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
      hostedZoneId,
      zoneName: ROOT_DOMAIN,
    });

    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      bucketName: `roadmap2u-${stage}-${this.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy,
      autoDeleteObjects: false,
    });

    const certificate = new certificatemanager.Certificate(this, 'SiteCertificate', {
      domainName: frontendDomain,
      subjectAlternativeNames: production ? [`www.${ROOT_DOMAIN}`] : undefined,
      validation: certificatemanager.CertificateValidation.fromDns(zone),
    });

    const responseHeadersPolicy = cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS;
    const originAccessControl = cloudfront.S3OriginAccessControl.fromOriginAccessControlId(
      this,
      'SiteOriginAccessControl',
      Fn.importValue(`RoadMap2U-${stage}-SiteOacId`),
    );

    const requestRouter = new cloudfront.Function(this, 'RequestRouter', {
      functionName: `roadmap2u-${stage}-request-router`,
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Redirect the production www host and serve index.html for Angular routes',
      code: cloudfront.FunctionCode.fromInline(cloudFrontRequestRouterCode(stage)),
    });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `RoadMap2U ${stage} PWA`,
      defaultRootObject: 'index.html',
      domainNames: production ? [ROOT_DOMAIN, `www.${ROOT_DOMAIN}`] : [frontendDomain],
      certificate,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      sslSupportMethod: cloudfront.SSLMethod.SNI,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      enableIpv6: true,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket, {
          originAccessControl,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        compress: true,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy,
        functionAssociations: [
          {
            function: requestRouter,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
    });

    // The current production apex/www records remain untouched until the
    // separately gated cutover workflow is explicitly enabled.
    if (!production) {
      const frontendAlias = route53.RecordTarget.fromAlias(new CloudFrontTarget(distribution));
      new route53.ARecord(this, 'FrontendAliasA', {
        zone,
        recordName: frontendDomain,
        target: frontendAlias,
      });
      new route53.AaaaRecord(this, 'FrontendAliasAaaa', {
        zone,
        recordName: frontendDomain,
        target: frontendAlias,
      });
    }

    const publicParameters: Record<string, string> = {
      'frontend-bucket': siteBucket.bucketName,
      'cloudfront-distribution-id': distribution.distributionId,
      'frontend-url': `https://${frontendDomain}`,
    };
    for (const [name, value] of Object.entries(publicParameters)) {
      new ssm.StringParameter(this, `Parameter${name.replaceAll('-', '')}`, {
        parameterName: `${parameterPrefix}/${name}`,
        stringValue: value,
        description: `RoadMap2U ${stage} frontend delivery configuration: ${name}`,
      });
    }

    new CfnOutput(this, 'SiteBucketName', { value: siteBucket.bucketName });
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
    });
    new CfnOutput(this, 'FrontendUrl', { value: `https://${frontendDomain}` });
  }
}

const STAGES: DeploymentStage[] = ['dev', 'test', 'prod'];

/**
 * One-time IAM bootstrap. It trusts only GitHub Environment subjects and
 * creates separate, stage-selected deploy roles for the frontend and backend.
 * Effective CloudFormation isolation still depends on each toolkit execution policy.
 */
export class RoadmapCiBootstrapStack extends Stack {
  constructor(scope: Construct, id: string, props: RoadmapCiBootstrapStackProps) {
    super(scope, id, props);

    if (props.env?.region && props.env.region !== 'us-east-1') {
      throw new Error('RoadMap2U infrastructure must be deployed in us-east-1.');
    }

    Tags.of(this).add('roadmap2u-project', 'RoadMap2U');
    const providerArn = `arn:${Aws.PARTITION}:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`;

    for (const stage of STAGES) {
      const policies = createStageManagedPolicies(this, stage, props.hostedZoneId);
      const backendRole = this.createBackendRole(providerArn, stage, props);
      const frontendRole = this.createFrontendRole(providerArn, stage, props);
      const smokeCleanupRole = this.createSmokeCleanupRole(props.operationsPrincipalArn, stage);
      const commercialMigrationRole = this.createCommercialMigrationRole(
        props.operationsPrincipalArn,
        stage,
      );
      const commercialFlagOperatorRole = this.createCommercialFlagOperatorRole(
        props.operationsPrincipalArn,
        stage,
      );
      const sponsoredAccessOperatorRole = this.createSponsoredAccessOperatorRole(
        props.operationsPrincipalArn,
        stage,
      );
      const familyPilotOperatorRole = this.createFamilyPilotOperatorRole(
        props.operationsPrincipalArn,
        stage,
      );
      const commercialE2EFixtureRole =
        stage === 'prod'
          ? undefined
          : this.createCommercialE2EFixtureRole(props.operationsPrincipalArn, stage);
      new CfnOutput(this, `${stage}BackendRoleArn`, { value: backendRole.roleArn });
      new CfnOutput(this, `${stage}FrontendRoleArn`, { value: frontendRole.roleArn });
      new CfnOutput(this, `${stage}SmokeCleanupRoleArn`, { value: smokeCleanupRole.roleArn });
      new CfnOutput(this, `${stage}CommercialMigrationRoleArn`, {
        value: commercialMigrationRole.roleArn,
      });
      new CfnOutput(this, `${stage}CommercialFlagOperatorRoleArn`, {
        value: commercialFlagOperatorRole.roleArn,
      });
      new CfnOutput(this, `${stage}SponsoredAccessOperatorRoleArn`, {
        value: sponsoredAccessOperatorRole.roleArn,
      });
      new CfnOutput(this, `${stage}FamilyPilotOperatorRoleArn`, {
        value: familyPilotOperatorRole.roleArn,
      });
      if (commercialE2EFixtureRole) {
        new CfnOutput(this, `${stage}CommercialE2EFixtureRoleArn`, {
          value: commercialE2EFixtureRole.roleArn,
        });
      }
      new CfnOutput(this, `${stage}CfnCorePolicyArn`, { value: policies.core.managedPolicyArn });
      new CfnOutput(this, `${stage}CfnApiPolicyArn`, { value: policies.api.managedPolicyArn });
      new CfnOutput(this, `${stage}CfnDataPolicyArn`, { value: policies.data.managedPolicyArn });
      new CfnOutput(this, `${stage}CfnCommercialAccessPolicyArn`, {
        value: policies.commercialAccess.managedPolicyArn,
      });
      new CfnOutput(this, `${stage}CfnEdgePolicyArn`, { value: policies.edge.managedPolicyArn });
      new CfnOutput(this, `${stage}CfnObservabilityPolicyArn`, {
        value: policies.observability.managedPolicyArn,
      });
      new CfnOutput(this, `${stage}CfnBillingPolicyArn`, {
        value: policies.billing.managedPolicyArn,
      });
      new CfnOutput(this, `${stage}RuntimeBoundaryArn`, {
        value: policies.runtimeBoundary.managedPolicyArn,
      });
      new CfnOutput(this, `${stage}InventoryRuntimeBoundaryArn`, {
        value: policies.inventoryRuntimeBoundary.managedPolicyArn,
      });
    }

    const breakGlassRole = this.createNonProdBreakGlassRole(props.operationsPrincipalArn);
    new CfnOutput(this, 'nonProdBreakGlassRoleArn', { value: breakGlassRole.roleArn });

    const dnsPlanRole = this.createDnsPlanRole(providerArn, props);
    new CfnOutput(this, 'prodDnsPlanRoleArn', { value: dnsPlanRole.roleArn });

    const dnsCutoverRole = this.createDnsCutoverRole(providerArn, props);
    new CfnOutput(this, 'prodDnsCutoverRoleArn', { value: dnsCutoverRole.roleArn });
  }

  private githubPrincipal(
    providerArn: string,
    owner: string,
    ownerId: string,
    repository: string,
    repositoryId: string,
    environment: string | readonly string[],
  ): iam.FederatedPrincipal {
    const environments = typeof environment === 'string' ? [environment] : [...environment];
    const subjects = environments.map(
      (name) => `repo:${owner}@${ownerId}/${repository}@${repositoryId}:environment:${name}`,
    );
    return new iam.FederatedPrincipal(
      providerArn,
      {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': subjects.length === 1 ? subjects[0] : subjects,
          'token.actions.githubusercontent.com:repository_owner_id': ownerId,
          'token.actions.githubusercontent.com:repository_id': repositoryId,
        },
      },
      'sts:AssumeRoleWithWebIdentity',
    );
  }

  private parameterArn(path: string): string {
    return Arn.format(
      {
        partition: Aws.PARTITION,
        service: 'ssm',
        region: this.region,
        account: this.account,
        resource: 'parameter',
        resourceName: path.replace(/^\//, ''),
      },
      this,
    );
  }

  private mfaUserPrincipal(principalArn: string): iam.IPrincipal {
    return new iam.ArnPrincipal(principalArn).withConditions({
      Bool: { 'aws:MultiFactorAuthPresent': 'true' },
      NumericLessThanEquals: { 'aws:MultiFactorAuthAge': '3600' },
    });
  }

  private createNonProdBreakGlassRole(principalArn: string): iam.Role {
    const role = new iam.Role(this, 'NonProdBreakGlassRole', {
      roleName: 'roadmap2u-nonprod-break-glass',
      description: 'MFA-only deletion role for RoadMap2U dev and test workload stacks',
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: '/roadmap2u/operations/',
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-purpose', 'nonprod-break-glass');

    const resources = (['dev', 'test'] as const).flatMap((stage) =>
      ['Backend', 'Hosting'].map(
        (stackType) =>
          `arn:${Aws.PARTITION}:cloudformation:us-east-1:${this.account}:stack/Roadmap-${stage}-${stackType}/*`,
      ),
    );
    role.attachInlinePolicy(
      new iam.Policy(this, 'NonProdBreakGlassPolicy', {
        policyName: 'NonProdBreakGlassPolicy',
        statements: [
          new iam.PolicyStatement({
            sid: 'DeleteOnlyNonProdWorkloadStacks',
            actions: [
              'cloudformation:DeleteStack',
              'cloudformation:DescribeStackEvents',
              'cloudformation:DescribeStacks',
            ],
            resources,
          }),
          new iam.PolicyStatement({
            sid: 'ListOnlyNonProdHostingVersions',
            actions: ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketVersions'],
            resources: (['dev', 'test'] as const).map(
              (stage) => `arn:${Aws.PARTITION}:s3:::roadmap2u-${stage}-${this.account}`,
            ),
          }),
          new iam.PolicyStatement({
            sid: 'DeleteOnlyNonProdHostingVersions',
            actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
            resources: (['dev', 'test'] as const).map(
              (stage) => `arn:${Aws.PARTITION}:s3:::roadmap2u-${stage}-${this.account}/*`,
            ),
          }),
        ],
      }),
    );
    return role;
  }

  private createSmokeCleanupRole(principalArn: string, stage: DeploymentStage): iam.Role {
    const role = new iam.Role(this, `SmokeCleanupRole${stage}`, {
      roleName: `roadmap2u-${stage}-smoke-cleanup`,
      description: `MFA-only deletion of RoadMap2U ${stage} smoke users and their application records`,
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: `/roadmap2u/${stage}/operations/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-stage', stage);
    Tags.of(role).add('roadmap2u-purpose', 'smoke-cleanup');

    const stageTagConditions = {
      StringEquals: {
        'aws:ResourceTag/roadmap2u-project': 'RoadMap2U',
        'aws:ResourceTag/roadmap2u-stage': stage,
      },
    };
    const tableArn = `arn:${Aws.PARTITION}:dynamodb:us-east-1:${this.account}:table/roadmap-${stage}`;
    role.attachInlinePolicy(
      new iam.Policy(this, `SmokeCleanupPolicy${stage}`, {
        policyName: `SmokeCleanupPolicy-${stage}`,
        statements: [
          new iam.PolicyStatement({
            sid: 'DeleteOnlyTaggedRoadMap2USmokeUsers',
            actions: ['cognito-idp:AdminDeleteUser', 'cognito-idp:AdminGetUser'],
            resources: [`arn:${Aws.PARTITION}:cognito-idp:us-east-1:${this.account}:userpool/*`],
            conditions: stageTagConditions,
          }),
          new iam.PolicyStatement({
            sid: 'DeleteOnlyTaggedRoadMap2USmokeRecords',
            actions: ['dynamodb:DeleteItem', 'dynamodb:Query'],
            resources: [tableArn, `${tableArn}/index/*`],
            conditions: stageTagConditions,
          }),
          new iam.PolicyStatement({
            sid: 'ReadOnlyStageUserPoolIds',
            actions: ['ssm:GetParameter'],
            resources: [this.parameterArn(`/roadmap2u/${stage}/user-pool-id`)],
          }),
          this.denyCommercialConfigStatement(stage),
        ],
      }),
    );
    return role;
  }

  private stagePrimaryTableArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:dynamodb:us-east-1:${this.account}:table/roadmap-${stage}`;
  }

  private stageAuditTableArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:dynamodb:us-east-1:${this.account}:table/roadmap-access-audit-${stage}`;
  }

  private commercialConfigBrokerArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:lambda:us-east-1:${this.account}:function:roadmap-commercial-config-broker-${stage}`;
  }

  private commercialInventoryExecutorArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:lambda:us-east-1:${this.account}:function:roadmap-commercial-inventory-executor-${stage}`;
  }

  private sponsoredAccessBrokerArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:lambda:us-east-1:${this.account}:function:roadmap-sponsored-access-broker-${stage}`;
  }

  private familyPilotBrokerArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:lambda:us-east-1:${this.account}:function:roadmap-family-pilot-broker-${stage}`;
  }

  private denyCommercialConfigStatement(stage: DeploymentStage): iam.PolicyStatement {
    return new iam.PolicyStatement({
      sid: 'DenyCommercialConfigWrites',
      effect: iam.Effect.DENY,
      actions: [...COMMERCIAL_CONFIG_WRITE_ACTIONS],
      resources: [this.stagePrimaryTableArn(stage)],
      conditions: {
        'ForAnyValue:StringEquals': {
          'dynamodb:LeadingKeys': 'COMMERCIAL#CONFIG',
        },
      },
    });
  }

  private commercialBrokerInvokeStatements(stage: DeploymentStage): iam.PolicyStatement[] {
    const brokerArn = this.commercialConfigBrokerArn(stage);
    return [
      new iam.PolicyStatement({
        sid: 'InvokeCommercialConfigBrokerFunctionUrl',
        actions: ['lambda:InvokeFunctionUrl'],
        resources: [brokerArn],
        conditions: {
          StringEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'InvokeCommercialConfigBrokerOnlyViaFunctionUrl',
        actions: ['lambda:InvokeFunction'],
        resources: [brokerArn],
        conditions: {
          Bool: { 'lambda:InvokedViaFunctionUrl': 'true' },
        },
      }),
    ];
  }

  private commercialInventoryInvokeStatements(stage: DeploymentStage): iam.PolicyStatement[] {
    const executorArn = this.commercialInventoryExecutorArn(stage);
    return [
      new iam.PolicyStatement({
        sid: 'InvokeCommercialInventoryFunctionUrl',
        actions: ['lambda:InvokeFunctionUrl'],
        resources: [executorArn],
        conditions: {
          StringEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'InvokeCommercialInventoryOnlyViaFunctionUrl',
        actions: ['lambda:InvokeFunction'],
        resources: [executorArn],
        conditions: {
          Bool: { 'lambda:InvokedViaFunctionUrl': 'true' },
        },
      }),
    ];
  }

  private sponsoredAccessBrokerInvokeStatements(stage: DeploymentStage): iam.PolicyStatement[] {
    const brokerArn = this.sponsoredAccessBrokerArn(stage);
    return [
      new iam.PolicyStatement({
        sid: 'InvokeSponsoredAccessBrokerFunctionUrl',
        actions: ['lambda:InvokeFunctionUrl'],
        resources: [brokerArn],
        conditions: {
          StringEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'InvokeSponsoredAccessBrokerOnlyViaFunctionUrl',
        actions: ['lambda:InvokeFunction'],
        resources: [brokerArn],
        conditions: {
          Bool: { 'lambda:InvokedViaFunctionUrl': 'true' },
        },
      }),
    ];
  }

  private familyPilotBrokerInvokeStatements(stage: DeploymentStage): iam.PolicyStatement[] {
    const brokerArn = this.familyPilotBrokerArn(stage);
    return [
      new iam.PolicyStatement({
        sid: 'InvokeFamilyPilotBrokerFunctionUrl',
        actions: ['lambda:InvokeFunctionUrl'],
        resources: [brokerArn],
        conditions: { StringEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' } },
      }),
      new iam.PolicyStatement({
        sid: 'InvokeFamilyPilotBrokerOnlyViaFunctionUrl',
        actions: ['lambda:InvokeFunction'],
        resources: [brokerArn],
        conditions: { Bool: { 'lambda:InvokedViaFunctionUrl': 'true' } },
      }),
    ];
  }

  private createCommercialMigrationRole(principalArn: string, stage: DeploymentStage): iam.Role {
    const role = new iam.Role(this, `CommercialMigrationRole${stage}`, {
      roleName: `roadmap2u-${stage}-commercial-migration`,
      description: `MFA-only RoadMap2U ${stage} commercial migration operator`,
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: `/roadmap2u/${stage}/operations/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-stage', stage);
    Tags.of(role).add('roadmap2u-purpose', 'commercial-migration');
    const tableArn = this.stagePrimaryTableArn(stage);
    const auditTableArn = this.stageAuditTableArn(stage);
    role.attachInlinePolicy(
      new iam.Policy(this, `CommercialMigrationPolicy${stage}`, {
        policyName: `CommercialMigrationPolicy-${stage}`,
        statements: [
          ...this.commercialBrokerInvokeStatements(stage),
          ...this.commercialInventoryInvokeStatements(stage),
          // Scan necessarily traverses every partition, so dynamodb:LeadingKeys
          // cannot scope it. Keep this allow on the exact stage migration role and
          // table, and require the script's explicit non-PII projection instead.
          // https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/specifying-conditions.html
          new iam.PolicyStatement({
            sid: 'ScanOnlyFamilyFenceProjection',
            actions: ['dynamodb:Scan'],
            resources: [tableArn],
            conditions: {
              'ForAllValues:StringEquals': {
                'dynamodb:Attributes': [...FAMILY_FENCE_SAFE_READ_ATTRIBUTES],
              },
              StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
              Null: { 'dynamodb:Attributes': 'false' },
            },
          }),
          new iam.PolicyStatement({
            sid: 'ReadOnlyUserMigrationPartitions',
            actions: ['dynamodb:GetItem'],
            resources: [tableArn],
            conditions: {
              'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'USER#*' },
              'ForAllValues:StringEquals': {
                'dynamodb:Attributes': [...FAMILY_FENCE_SAFE_READ_ATTRIBUTES],
              },
              Null: { 'dynamodb:Attributes': 'false' },
            },
          }),
          new iam.PolicyStatement({
            sid: 'ReadOnlyFamilyFenceClosures',
            actions: ['dynamodb:GetItem'],
            resources: [tableArn],
            conditions: {
              'ForAllValues:StringLike': {
                'dynamodb:LeadingKeys': 'ACCOUNT_CLOSURE#*',
              },
              'ForAllValues:StringEquals': {
                'dynamodb:Attributes': [...FAMILY_FENCE_SAFE_READ_ATTRIBUTES],
              },
              Null: { 'dynamodb:Attributes': 'false' },
            },
          }),
          new iam.PolicyStatement({
            sid: 'TransactOnlyUserMigrationWrites',
            actions: ['dynamodb:UpdateItem'],
            resources: [tableArn],
            conditions: {
              'ForAllValues:StringLike': {
                'dynamodb:LeadingKeys': 'USER#*',
              },
              StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
            },
          }),
          new iam.PolicyStatement({
            sid: 'TransactOnlyFamilyModelPuts',
            actions: ['dynamodb:PutItem'],
            resources: [tableArn],
            conditions: {
              'ForAllValues:StringLike': {
                'dynamodb:LeadingKeys': ['HOUSEHOLD#*', 'USER#*'],
              },
              'ForAllValues:StringEquals': {
                'dynamodb:Attributes': [...FAMILY_MODEL_SAFE_WRITE_ATTRIBUTES],
              },
              StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
              Null: { 'dynamodb:Attributes': 'false' },
            },
          }),
          new iam.PolicyStatement({
            sid: 'TransactOnlyFamilyFenceChecks',
            actions: ['dynamodb:ConditionCheckItem'],
            resources: [tableArn],
            conditions: {
              'ForAllValues:StringLike': {
                'dynamodb:LeadingKeys': ['ACCOUNT_CLOSURE#*', 'USER#*'],
              },
              StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
            },
          }),
          new iam.PolicyStatement({
            sid: 'TransactOnlyMigrationAudit',
            actions: ['dynamodb:PutItem'],
            resources: [auditTableArn],
            conditions: {
              'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': 'TARGET#*' },
              StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
            },
          }),
          this.denyCommercialConfigStatement(stage),
        ],
      }),
    );
    return role;
  }

  private createCommercialFlagOperatorRole(principalArn: string, stage: DeploymentStage): iam.Role {
    const role = new iam.Role(this, `CommercialFlagOperatorRole${stage}`, {
      roleName: `roadmap2u-${stage}-commercial-flag-operator`,
      description: `MFA-only RoadMap2U ${stage} commercial flag operator`,
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: `/roadmap2u/${stage}/operations/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-stage', stage);
    Tags.of(role).add('roadmap2u-purpose', 'commercial-flag-operator');
    role.attachInlinePolicy(
      new iam.Policy(this, `CommercialFlagOperatorPolicy${stage}`, {
        policyName: `CommercialFlagOperatorPolicy-${stage}`,
        statements: [
          ...this.commercialBrokerInvokeStatements(stage),
          this.denyCommercialConfigStatement(stage),
        ],
      }),
    );
    return role;
  }

  private createSponsoredAccessOperatorRole(
    principalArn: string,
    stage: DeploymentStage,
  ): iam.Role {
    const role = new iam.Role(this, `SponsoredAccessOperatorRole${stage}`, {
      roleName: `roadmap2u-${stage}-sponsored-access-operator`,
      description: `MFA-only RoadMap2U ${stage} sponsored access operator`,
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: `/roadmap2u/${stage}/operations/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-stage', stage);
    Tags.of(role).add('roadmap2u-purpose', 'sponsored-access-operator');
    role.attachInlinePolicy(
      new iam.Policy(this, `SponsoredAccessOperatorPolicy${stage}`, {
        policyName: `SponsoredAccessOperatorPolicy-${stage}`,
        statements: this.sponsoredAccessBrokerInvokeStatements(stage),
      }),
    );
    return role;
  }

  private createFamilyPilotOperatorRole(principalArn: string, stage: DeploymentStage): iam.Role {
    const role = new iam.Role(this, `FamilyPilotOperatorRole${stage}`, {
      roleName: `roadmap2u-${stage}-family-pilot-operator`,
      description: `MFA-only RoadMap2U ${stage} invited-family pilot operator`,
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: `/roadmap2u/${stage}/operations/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-stage', stage);
    Tags.of(role).add('roadmap2u-purpose', 'family-pilot-operator');
    role.attachInlinePolicy(
      new iam.Policy(this, `FamilyPilotOperatorPolicy${stage}`, {
        policyName: `FamilyPilotOperatorPolicy-${stage}`,
        statements: this.familyPilotBrokerInvokeStatements(stage),
      }),
    );
    return role;
  }

  private createCommercialE2EFixtureRole(
    principalArn: string,
    stage: Exclude<DeploymentStage, 'prod'>,
  ): iam.Role {
    const role = new iam.Role(this, `CommercialE2EFixtureRole${stage}`, {
      roleName: `roadmap2u-${stage}-commercial-e2e-fixture`,
      description: `MFA-only RoadMap2U ${stage} E2E fixture provisioning`,
      assumedBy: this.mfaUserPrincipal(principalArn),
      path: `/roadmap2u/${stage}/operations/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-project', 'RoadMap2U');
    Tags.of(role).add('roadmap2u-stage', stage);
    Tags.of(role).add('roadmap2u-purpose', 'commercial-e2e-fixture');
    role.attachInlinePolicy(
      new iam.Policy(this, `CommercialE2EFixturePolicy${stage}`, {
        policyName: `CommercialE2EFixturePolicy-${stage}`,
        statements: [
          new iam.PolicyStatement({
            sid: 'ProvisionOnlyTaggedStageFixtures',
            actions: [
              'cognito-idp:AdminCreateUser',
              'cognito-idp:AdminGetUser',
              'cognito-idp:AdminSetUserPassword',
              'cognito-idp:AdminUpdateUserAttributes',
            ],
            resources: [`arn:${Aws.PARTITION}:cognito-idp:us-east-1:${this.account}:userpool/*`],
            conditions: {
              StringEquals: {
                'aws:ResourceTag/roadmap2u-project': 'RoadMap2U',
                'aws:ResourceTag/roadmap2u-stage': stage,
              },
            },
          }),
          new iam.PolicyStatement({
            sid: 'ReadOnlyStageUserPoolId',
            actions: ['ssm:GetParameter'],
            resources: [this.parameterArn(`/roadmap2u/${stage}/user-pool-id`)],
          }),
        ],
      }),
    );
    return role;
  }

  private markerReadArns(stage: DeploymentStage, repo: 'backend' | 'frontend'): string[] {
    const own = [
      this.parameterArn(`/roadmap2u/${stage}/${repo}-release-sha`),
      this.parameterArn(`/roadmap2u/${stage}/${repo}-releases/*`),
    ];
    const previous = stage === 'test' ? 'dev' : stage === 'prod' ? 'test' : undefined;
    return previous
      ? [...own, this.parameterArn(`/roadmap2u/${previous}/${repo}-releases/*`)]
      : own;
  }

  private markerWriteArns(stage: DeploymentStage, repo: 'backend' | 'frontend'): string[] {
    return [
      this.parameterArn(`/roadmap2u/${stage}/${repo}-release-sha`),
      this.parameterArn(`/roadmap2u/${stage}/${repo}-releases/*`),
    ];
  }

  private publicConfigArns(stage: DeploymentStage): string[] {
    return [
      'region',
      'user-pool-id',
      'user-pool-client-id',
      'api-base-url',
      'frontend-bucket',
      'cloudfront-distribution-id',
      'frontend-url',
      'contract-hash',
    ].map((name) => this.parameterArn(`/roadmap2u/${stage}/${name}`));
  }

  private backendReleaseManifestArn(stage: DeploymentStage): string {
    return this.parameterArn(`/roadmap2u/${stage}/backend-release-manifests/*`);
  }

  private backendReleaseCapabilityAttestationArn(stage: DeploymentStage): string {
    return this.parameterArn(`/roadmap2u/${stage}/backend-release-capabilities/*`);
  }

  private commercialAlarmTopicArn(stage: DeploymentStage): string {
    return `arn:${Aws.PARTITION}:sns:us-east-1:${this.account}:roadmap-commercial-alerts-${stage}`;
  }

  private commercialSyntheticAlarmArn(stage: DeploymentStage): string {
    return Arn.format(
      {
        partition: Aws.PARTITION,
        service: 'cloudwatch',
        region: 'us-east-1',
        account: this.account,
        resource: 'alarm',
        resourceName: `roadmap-commercial-${stage}-synthetic`,
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      },
      this,
    );
  }

  private createBackendRole(
    providerArn: string,
    stage: DeploymentStage,
    props: RoadmapCiBootstrapStackProps,
  ): iam.Role {
    const bootstrapQualifier = bootstrapQualifierFor(stage);
    const role = new iam.Role(this, `BackendDeployRole${stage}`, {
      roleName: `roadmap2u-${stage}-backend-deploy`,
      description: `GitHub Actions backend deploy role for RoadMap2U ${stage}`,
      assumedBy: this.githubPrincipal(
        providerArn,
        props.githubOwner,
        props.githubOwnerId,
        props.backendRepository,
        props.backendRepositoryId,
        stage,
      ),
      path: `/roadmap2u/${stage}/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-stage', stage);

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'UseCdkBootstrapRoles',
        actions: ['sts:AssumeRole'],
        resources: ['deploy', 'file-publishing'].map(
          (purpose) =>
            `arn:${Aws.PARTITION}:iam::${this.account}:role/cdk-${bootstrapQualifier}-${purpose}-role-${this.account}-us-east-1`,
        ),
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadCloudFormationStatus',
        actions: [
          'cloudformation:DescribeStacks',
          'cloudformation:DescribeStackEvents',
          'cloudformation:GetTemplate',
        ],
        resources: ['Backend', 'Hosting'].map(
          (stackType) =>
            `arn:${Aws.PARTITION}:cloudformation:us-east-1:${this.account}:stack/Roadmap-${stage}-${stackType}/*`,
        ),
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ReadPrivacyFunctionConfiguration${stage}`,
        actions: ['lambda:GetFunctionConfiguration'],
        resources: [
          'roadmap-router',
          'roadmap-account-closure-privacy',
          'roadmap-account-closure-request',
          'roadmap-account-closure-worker',
        ].map(
          (name) =>
            `arn:${Aws.PARTITION}:lambda:${this.region}:${this.account}:function:${name}-${stage}`,
        ),
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ReadReleaseProofAndPublicConfig${stage}`,
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        resources: [
          ...this.publicConfigArns(stage),
          ...this.markerReadArns(stage, 'backend'),
          this.backendReleaseManifestArn(stage),
          this.backendReleaseCapabilityAttestationArn(stage),
          this.parameterArn(`/cdk-bootstrap/${bootstrapQualifier}/version`),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `WriteBackendReleaseProof${stage}`,
        actions: ['ssm:PutParameter'],
        resources: [
          ...this.markerWriteArns(stage, 'backend'),
          this.backendReleaseManifestArn(stage),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `InspectStageLogRetention${stage}`,
        actions: ['logs:DescribeLogGroups'],
        resources: ['*'],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ReadCommercialInventoryControlPlaneStack${stage}`,
        actions: ['cloudformation:DescribeStacks'],
        resources: [
          `arn:${Aws.PARTITION}:cloudformation:us-east-1:${this.account}:stack/Roadmap-CiBootstrap/*`,
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ReadCommercialInventoryBoundary${stage}`,
        actions: ['iam:GetPolicy'],
        resources: [
          `arn:${Aws.PARTITION}:iam::${this.account}:policy/roadmap2u/${stage}/roadmap2u-${stage}-inventory-runtime-boundary`,
        ],
      }),
    );
    if (usesAccessCodeSsm(stage)) {
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: `InspectSponsoredAccessHmacMetadata${stage}`,
          actions: ['ssm:DescribeParameters'],
          resources: ['*'],
          conditions: {
            StringEquals: { 'aws:RequestedRegion': this.region },
          },
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: `InspectSponsoredAccessHmacTags${stage}`,
          actions: ['ssm:GetResourcePolicies', 'ssm:ListTagsForResource'],
          resources: [this.parameterArn(`/roadmap2u/${stage}/access-code-hmac/v1`)],
        }),
      );
    }
    if (hasAccessCodeHmacSecret(stage)) {
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: `InspectSponsoredAccessHmacSecret${stage}`,
          actions: ['secretsmanager:DescribeSecret', 'secretsmanager:GetResourcePolicy'],
          resources: [
            `arn:${Aws.PARTITION}:secretsmanager:${this.region}:${this.account}:secret:roadmap2u/${stage}/access-code-hmac/v1-*`,
          ],
        }),
      );
    }
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ReadSponsoredAccessRuntimeBoundary${stage}`,
        actions: ['iam:GetPolicy', 'iam:GetPolicyVersion'],
        resources: [
          `arn:${Aws.PARTITION}:iam::${this.account}:policy/roadmap2u/${stage}/roadmap2u-${stage}-runtime-boundary`,
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `InspectCommercialAlarmTopic${stage}`,
        actions: ['sns:ListSubscriptionsByTopic'],
        resources: [this.commercialAlarmTopicArn(stage)],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ExerciseCommercialSyntheticAlarm${stage}`,
        actions: ['cloudwatch:DescribeAlarms', 'cloudwatch:SetAlarmState'],
        resources: [this.commercialSyntheticAlarmArn(stage)],
      }),
    );
    return role;
  }

  private createDnsCutoverRole(providerArn: string, props: RoadmapCiBootstrapStackProps): iam.Role {
    const role = new iam.Role(this, 'ProductionDnsCutoverRole', {
      roleName: 'roadmap2u-prod-dns-cutover',
      description:
        'Explicitly selected GitHub Actions role for the RoadMap2U production DNS cutover',
      assumedBy: this.githubPrincipal(
        providerArn,
        props.githubOwner,
        props.githubOwnerId,
        props.backendRepository,
        props.backendRepositoryId,
        'prod-dns-cutover',
      ),
      path: '/roadmap2u/prod/',
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-stage', 'prod');
    const hostedZoneArn = `arn:${Aws.PARTITION}:route53:::hostedzone/${props.hostedZoneId}`;

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ChangeOnlyRoadmapProductionRecords',
        actions: ['route53:ChangeResourceRecordSets'],
        resources: [hostedZoneArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'route53:ChangeResourceRecordSetsNormalizedRecordNames': [
              ROOT_DOMAIN,
              `www.${ROOT_DOMAIN}`,
            ],
            'route53:ChangeResourceRecordSetsRecordTypes': ['A', 'AAAA', 'CNAME'],
            'route53:ChangeResourceRecordSetsActions': ['UPSERT', 'DELETE'],
          },
        },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InspectOnlyRoadmapProductionZone',
        actions: ['route53:GetHostedZone', 'route53:ListResourceRecordSets'],
        resources: [hostedZoneArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WaitForRoadmapDnsChange',
        actions: ['route53:GetChange'],
        resources: [`arn:${Aws.PARTITION}:route53:::change/*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PersistOnlyProductionDnsBackup',
        actions: ['ssm:PutParameter'],
        resources: [this.parameterArn('/roadmap2u/prod/dns-cutover-backup')],
      }),
    );
    return role;
  }

  private createDnsPlanRole(providerArn: string, props: RoadmapCiBootstrapStackProps): iam.Role {
    const role = new iam.Role(this, 'ProductionDnsPlanRole', {
      roleName: 'roadmap2u-prod-dns-plan',
      description:
        'Read-only GitHub Actions role for reviewing the RoadMap2U production DNS cutover',
      assumedBy: this.githubPrincipal(
        providerArn,
        props.githubOwner,
        props.githubOwnerId,
        props.backendRepository,
        props.backendRepositoryId,
        'prod',
      ),
      path: '/roadmap2u/prod/',
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-stage', 'prod');
    const hostedZoneArn = `arn:${Aws.PARTITION}:route53:::hostedzone/${props.hostedZoneId}`;

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InspectOnlyRoadmapProductionZone',
        actions: ['route53:GetHostedZone', 'route53:ListResourceRecordSets'],
        resources: [hostedZoneArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ValidatePreparedProductionDistribution',
        actions: ['cloudfront:GetDistribution'],
        resources: [`arn:${Aws.PARTITION}:cloudfront::${this.account}:distribution/*`],
        conditions: {
          StringEquals: {
            'aws:ResourceTag/roadmap2u-project': 'RoadMap2U',
            'aws:ResourceTag/roadmap2u-stage': 'prod',
          },
        },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ValidatePreparedProductionCertificate',
        actions: ['acm:DescribeCertificate'],
        resources: [`arn:${Aws.PARTITION}:acm:us-east-1:${this.account}:certificate/*`],
        conditions: {
          StringEquals: {
            'aws:ResourceTag/roadmap2u-project': 'RoadMap2U',
            'aws:ResourceTag/roadmap2u-stage': 'prod',
          },
        },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadCutoverInputs',
        actions: ['ssm:GetParameter'],
        resources: [
          this.parameterArn('/roadmap2u/prod/cloudfront-distribution-id'),
          this.parameterArn('/roadmap2u/prod/backend-release-sha'),
          this.parameterArn('/roadmap2u/prod/frontend-release-sha'),
          this.parameterArn('/roadmap2u/prod/dns-cutover-backup'),
        ],
      }),
    );
    return role;
  }

  private createFrontendRole(
    providerArn: string,
    stage: DeploymentStage,
    props: RoadmapCiBootstrapStackProps,
  ): iam.Role {
    const role = new iam.Role(this, `FrontendDeployRole${stage}`, {
      roleName: `roadmap2u-${stage}-frontend-deploy`,
      description: `GitHub Actions frontend deploy role for RoadMap2U ${stage}`,
      assumedBy: this.githubPrincipal(
        providerArn,
        props.githubOwner,
        props.githubOwnerId,
        props.frontendRepository,
        props.frontendRepositoryId,
        stage,
      ),
      path: `/roadmap2u/${stage}/`,
      maxSessionDuration: Duration.hours(1),
    });
    Tags.of(role).add('roadmap2u-stage', stage);
    const bucketArn = `arn:${Aws.PARTITION}:s3:::roadmap2u-${stage}-${this.account}`;

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: `ReadFrontendConfigAndReleaseProof${stage}`,
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        resources: [
          ...this.publicConfigArns(stage),
          ...this.markerReadArns(stage, 'frontend'),
          this.parameterArn(`/roadmap2u/${stage}/backend-release-sha`),
          this.parameterArn(`/roadmap2u/${stage}/backend-releases/*`),
          this.backendReleaseManifestArn(stage),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteFrontendReleaseProof',
        actions: ['ssm:PutParameter'],
        resources: this.markerWriteArns(stage, 'frontend'),
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishFrontendObjects',
        actions: ['s3:GetBucketLocation', 's3:ListBucket'],
        resources: [bucketArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishFrontendObjectVersions',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [`${bucketArn}/*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'InvalidateStageDistribution',
        actions: [
          'cloudfront:CreateInvalidation',
          'cloudfront:GetDistribution',
          'cloudfront:GetInvalidation',
        ],
        resources: [`arn:${Aws.PARTITION}:cloudfront::${this.account}:distribution/*`],
        conditions: {
          StringEquals: {
            'aws:ResourceTag/roadmap2u-project': 'RoadMap2U',
            'aws:ResourceTag/roadmap2u-stage': stage,
          },
        },
      }),
    );
    return role;
  }
}

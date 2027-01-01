import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { RoadmapStack } from '../lib/roadmap-stack';

const ACCOUNT = '123456789012';
const HOSTED_ZONE_ID = 'Z0123456789ABCDEFGHIJ';
const templates = new Map<string, any>();
const BILLING_ALARMS = [
  'billing-dlq-visible', 'billing-queue-age', 'billing-pending-event-age',
  'billing-reconciliation-lag', 'billing-stripe-errors',
];
const PROD_ONLY_BILLING_ALARMS = [
  'billing-duplicate-subscription', 'billing-mapping-conflict',
  'billing-closure-blocked', 'billing-signature-errors',
  'billing-configuration-errors', 'billing-api-lambda-errors', 'billing-webhook-lambda-errors',
  'billing-worker-lambda-errors', 'billing-reconciler-lambda-errors',
];

function renderedBackend(stage: 'dev' | 'test' | 'prod' = 'dev', optIn = true) {
  const key = stage + String(optIn);
  const cached = templates.get(key);
  if (cached) return cached;
  const app = new App({ context: optIn ? {
    enablePaidMonitoring: 'true', enableDevBillingWorker: 'true', enableNonProdClosureWorker: 'true',
  } : {} });
  const stack = new RoadmapStack(app, `Roadmap-${stage}-Backend`, {
    env: { account: ACCOUNT, region: 'us-east-1' },
    stage,
    hostedZoneId: HOSTED_ZONE_ID,
  });
  const template = Template.fromStack(stack).toJSON();
  templates.set(key, template);
  return template;
}

function alarmMetricUnits(template: any): number {
  return Object.values(template.Resources)
    .filter((resource: any) => resource.Type === 'AWS::CloudWatch::Alarm')
    .reduce((total: number, alarm: any) => {
      const metricQueries = alarm.Properties.Metrics as any[] | undefined;
      if (!metricQueries) return total + 1;
      return (
        total +
        metricQueries.filter((query) => query.MetricStat?.Metric !== undefined).length
      );
    }, 0);
}

describe('commercial alarms', () => {
  it.each(['dev', 'test', 'prod'] as const)('omits paid signals and pauses only idle %s consumers by default', (stage) => {
    const template = renderedBackend(stage, false);
    const resources = Object.values(template.Resources) as any[];
    expect(resources.filter(r => ['AWS::CloudWatch::Alarm', 'AWS::Logs::MetricFilter'].includes(r.Type))).toHaveLength(0);
    expect(template.Outputs.CommercialSyntheticAlarmName.Value).toBe('disabled');
    expect(resources.filter(r => r.Type === 'AWS::Logs::LogGroup').length).toBeGreaterThan(0);
    expect(JSON.stringify(template)).not.toContain('ENABLE_PAID_MONITORING');
    const consumers = resources.filter(r => r.Type === 'AWS::Lambda::EventSourceMapping');
    expect(consumers).toHaveLength(2);
    const queues = consumers.filter(r => r.Properties.Enabled === false).map(r => {
      const queue = r.Properties.EventSourceArn['Fn::GetAtt'][0];
      return template.Resources[queue].Properties.QueueName;
    });
    const expected = stage === 'prod' ? [] : ['roadmap-account-closure-' + stage];
    if (stage === 'dev') expected.push('roadmap-billing-events-dev');
    expect(queues.sort()).toEqual(expected.sort());
    const enabled = renderedBackend(stage);
    expect(enabled.Outputs.CommercialSyntheticAlarmName.Value).not.toBe('disabled');
    const mappings = (Object.values(enabled.Resources) as any[]).filter(r => r.Type === 'AWS::Lambda::EventSourceMapping');
    expect(mappings).toHaveLength(2);
    expect(mappings.every(r => r.Properties.Enabled !== false)).toBe(true);
  }, 180_000);

  it.each([
    [
      'dev',
      7,
      ['api-5xx', 'synthetic'],
    ],
    ['test', 6, ['synthetic']],
    [
      'prod',
      26,
      [
        'lambda-pre-signup-errors',
        'lambda-post-confirmation-errors',
        'api-5xx',
        'account-closure-queue-age',
        'account-closure-dlq-visible',
        'configuration-drift',
        'configuration-unavailable',
        'sync-changes-p95',
        'sync-changes-5xx',
        'sync-push-p95',
        'sync-push-5xx',
        'synthetic',
      ],
    ],
  ] as const)(
    'caps %s at %i alarm-metrics with only stage-critical signals',
    (stage, expectedMetricUnits, expectedAlarmNames) => {
      const template = renderedBackend(stage);
      const alarms = Object.values(template.Resources).filter(
        (resource: any) => resource.Type === 'AWS::CloudWatch::Alarm',
      ) as any[];

      const billingAlarms = stage === 'prod'
        ? [...BILLING_ALARMS, ...PROD_ONLY_BILLING_ALARMS]
        : BILLING_ALARMS;
      expect(alarmMetricUnits(template)).toBe(expectedMetricUnits);
      expect(
        alarms.map((alarm) => alarm.Properties.AlarmName).sort(),
      ).toEqual(
        [...expectedAlarmNames, ...billingAlarms].map((name) => `roadmap-commercial-${stage}-${name}`).sort(),
      );
      const router = Object.values(template.Resources).find(
        (resource: any) => resource.Type === 'AWS::Lambda::Function' &&
          resource.Properties.FunctionName === `roadmap-router-${stage}`,
      ) as any;
      expect(router?.Properties.Environment.Variables.COMMERCIAL_STAGE).toBe(stage);
    },
    60_000,
  );

  it.each([
    ['changes', 1_500],
    ['push', 2_500],
  ] as const)('alarms on sustained latency and repeated server errors for sync %s', (route, latencyThreshold) => {
    const resources = renderedBackend('prod').Resources;
    const [topicId] = Object.entries(resources).find(
      ([, resource]: [string, any]) => resource.Type === 'AWS::SNS::Topic',
    ) as [string, any];
    const alarms = Object.values(resources).filter(
      (resource: any) => resource.Type === 'AWS::CloudWatch::Alarm',
    ) as any[];
    const policy = {
      Namespace: 'RoadMap2U/Sync',
      Dimensions: expect.arrayContaining([
        { Name: 'stage', Value: 'prod' },
        { Name: 'route', Value: route },
      ]),
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      Period: 300,
      TreatMissingData: 'notBreaching',
      AlarmActions: [{ Ref: topicId }],
    };
    const latency = alarms.find(({ Properties }) =>
      Properties.AlarmName === `roadmap-commercial-prod-sync-${route}-p95`);
    const errors = alarms.find(({ Properties }) =>
      Properties.AlarmName === `roadmap-commercial-prod-sync-${route}-5xx`);
    expect(latency?.Properties).toMatchObject({
      ...policy,
      MetricName: 'Latency',
      ExtendedStatistic: 'p95',
      EvaluateLowSampleCountPercentile: 'evaluate',
      Threshold: latencyThreshold,
    });
    expect(errors?.Properties).toMatchObject({
      ...policy,
      MetricName: 'ServerErrors',
      Statistic: 'Sum',
      Threshold: 3,
    });
    expect(latency?.Properties.Dimensions).toHaveLength(2);
    expect(errors?.Properties.Dimensions).toHaveLength(2);
  }, 60_000);

  it('creates one HTTPS-only topic and disables the conditional subscription by default', () => {
    const template = renderedBackend();
    const topics = Object.entries(template.Resources).filter(
      ([, resource]: [string, any]) => resource.Type === 'AWS::SNS::Topic',
    );
    const topicPolicies = Object.values(template.Resources).filter(
      (resource: any) => resource.Type === 'AWS::SNS::TopicPolicy',
    ) as any[];

    expect(topics).toHaveLength(1);
    expect((topics[0]?.[1] as any).Properties.TopicName).toBe('roadmap-commercial-alerts-dev');
    const topicStatements = topicPolicies.flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement,
    );
    expect(topicStatements).toContainEqual(
      expect.objectContaining({
        Effect: 'Deny',
        Action: 'sns:Publish',
        Condition: { Bool: { 'aws:SecureTransport': 'false' } },
      }),
    );
    const cloudWatchPublish = topicStatements.find(
      (statement) =>
        statement.Effect === 'Allow' && statement.Principal?.Service === 'cloudwatch.amazonaws.com',
    );
    expect(cloudWatchPublish).toMatchObject({
      Action: 'sns:Publish',
      Condition: {
        StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
      },
    });
    expect(JSON.stringify(cloudWatchPublish.Condition.ArnLike)).toContain(
      'alarm:roadmap-commercial-dev-*',
    );
    expect(template.Parameters.AlarmNotificationEmail).toMatchObject({
      Type: 'String',
      Default: '',
      NoEcho: true,
      MaxLength: 254,
    });
    expect(template.Conditions.HasAlarmNotificationEmail).toEqual({
      'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'AlarmNotificationEmail' }, ''] }],
    });
    const subscriptions = Object.values(template.Resources).filter(
      (resource: any) => resource.Type === 'AWS::SNS::Subscription',
    ) as any[];
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].Condition).toBe('HasAlarmNotificationEmail');
  }, 60_000);

  it('keeps the email out of the synthesized template and resolves it only as a NoEcho parameter', () => {
    const template = renderedBackend();
    const subscriptions = Object.values(template.Resources).filter(
      (resource: any) => resource.Type === 'AWS::SNS::Subscription',
    ) as any[];

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].Properties).toMatchObject({
      Protocol: 'email',
      Endpoint: { Ref: 'AlarmNotificationEmail' },
    });
    expect(JSON.stringify(template)).not.toContain('alerts@example.invalid');
  }, 60_000);

  it('bounds the deployment parameter without exposing invalid input', () => {
    const parameter = renderedBackend().Parameters.AlarmNotificationEmail;
    const allowed = new RegExp(parameter.AllowedPattern);

    expect(allowed.test('')).toBe(true);
    expect(allowed.test('alerts@example.invalid')).toBe(true);
    expect(allowed.test('private-secret-address')).toBe(false);
    expect(parameter.ConstraintDescription).toBe(
      'Alarm notification email must be empty or a valid email address',
    );
  }, 60_000);

  it('keeps only the two Cognito-trigger error alarms in production', () => {
    const resources = renderedBackend('prod').Resources;
    const lambdaAlarms = Object.entries(resources).filter(
      ([, resource]: [string, any]) =>
        resource.Type === 'AWS::CloudWatch::Alarm' &&
        resource.Properties.Namespace === 'AWS/Lambda' &&
        !resource.Properties.AlarmName.includes('-billing-'),
    ) as [string, any][];

    expect(
      lambdaAlarms.map(([, alarm]) => alarm.Properties.AlarmName).sort(),
    ).toEqual(
      [
        'roadmap-commercial-prod-lambda-pre-signup-errors',
        'roadmap-commercial-prod-lambda-post-confirmation-errors',
      ].sort(),
    );
    expect(lambdaAlarms.map(([logicalId]) => logicalId)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^CommercialObservabilityLambdaErrors0[A-F0-9]{8}$/),
        expect.stringMatching(/^CommercialObservabilityLambdaErrors1[A-F0-9]{8}$/),
      ]),
    );
  }, 60_000);

  it('uses only cost-capped critical signals and no DynamoDB math alarms', () => {
    const devAlarms = Object.values(renderedBackend('dev').Resources).filter(
      (resource: any) => resource.Type === 'AWS::CloudWatch::Alarm',
    ) as any[];
    const prodAlarms = Object.values(renderedBackend('prod').Resources).filter(
      (resource: any) => resource.Type === 'AWS::CloudWatch::Alarm',
    ) as any[];

    expect(
      devAlarms.map((alarm) => [alarm.Properties.Namespace, alarm.Properties.MetricName]),
    ).toEqual(
      expect.arrayContaining([
        ['AWS/ApiGateway', '5xx'],
        ['RoadMap2U', 'CommercialSyntheticAlarm'],
      ]),
    );
    expect(
      prodAlarms.map((alarm) => [alarm.Properties.Namespace, alarm.Properties.MetricName]),
    ).toEqual(
      expect.arrayContaining([
        ['AWS/Lambda', 'Errors'],
        ['AWS/ApiGateway', '5xx'],
        ['AWS/SQS', 'ApproximateAgeOfOldestMessage'],
        ['AWS/SQS', 'ApproximateNumberOfMessagesVisible'],
        ['RoadMap2U', 'ConfigurationDrift'],
        ['RoadMap2U', 'CommercialConfigurationUnavailable'],
        ['RoadMap2U', 'CommercialSyntheticAlarm'],
      ]),
    );
    for (const alarm of [...devAlarms, ...prodAlarms]) {
      expect(alarm.Properties.Namespace).not.toBe('AWS/DynamoDB');
      expect(alarm.Properties.MetricName).not.toBe('Duration');
      expect(alarm.Properties.MetricName).not.toBe('Throttles');
      expect(alarm.Properties.Metrics).toBeUndefined();
    }
  }, 60_000);

  it('uses one five-minute policy and the same topic action on every alarm', () => {
    const template = renderedBackend();
    const [topicId] = Object.entries(template.Resources).find(
      ([, resource]: [string, any]) => resource.Type === 'AWS::SNS::Topic',
    ) as [string, any];
    const alarms = Object.values(template.Resources).filter(
      (resource: any) => resource.Type === 'AWS::CloudWatch::Alarm',
    ) as any[];

    for (const alarm of alarms) {
      const metricQueries = alarm.Properties.Metrics?.filter((query: any) => query.MetricStat);
      if (metricQueries) {
        for (const query of metricQueries) expect(query.MetricStat.Period).toBe(300);
      } else {
        expect(alarm.Properties.Period).toBe(/-billing-(queue-age|dlq-visible)$/.test(alarm.Properties.AlarmName) ? 60 : 300);
      }
      expect(alarm.Properties.TreatMissingData).toBe('notBreaching');
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(alarm.Properties.AlarmName).toMatch(/^roadmap-commercial-dev-/);
    }
    expect(alarms.map((alarm) => alarm.Properties.AlarmName)).toContain(
      'roadmap-commercial-dev-synthetic',
    );
  }, 60_000);

  it('retains the production topic but deletes reproducible alarms with the stack', () => {
    const template = renderedBackend('prod');
    const topics = Object.values(template.Resources).filter(
      (resource: any) => resource.Type === 'AWS::SNS::Topic',
    ) as any[];
    const alarms = Object.values(template.Resources).filter(
      (resource: any) => resource.Type === 'AWS::CloudWatch::Alarm',
    ) as any[];

    expect(topics).toHaveLength(1);
    expect(topics[0].DeletionPolicy).toBe('Retain');
    expect(topics[0].UpdateReplacePolicy).toBe('Retain');
    expect(alarms).toHaveLength(26);
    for (const alarm of alarms) {
      expect(alarm.DeletionPolicy).not.toBe('Retain');
      expect(alarm.UpdateReplacePolicy).not.toBe('Retain');
    }
  }, 60_000);
});

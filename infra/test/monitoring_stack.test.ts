import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { testStage } from './helpers.js';

const dev = Template.fromStack(testStage('PictoraDev').monitoring);
const prod = Template.fromStack(testStage('PictoraProd').monitoring);

/** The weekly health report function: the only image function in the stack. */
function healthReport(template: Template) {
  const functions = template.findResources('AWS::Lambda::Function', {
    Properties: { PackageType: 'Image' },
  });
  const ids = Object.keys(functions);
  expect(ids).toHaveLength(1);
  const id = ids[0] as string;
  return { id, props: functions[id]?.Properties };
}

function policyStatements(template: Template, rolePrefix: string): Record<string, unknown>[] {
  return Object.values(template.findResources('AWS::IAM::Policy'))
    .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(rolePrefix))
    .flatMap((policy) => policy.Properties.PolicyDocument.Statement);
}

describe('Monitoring stack', () => {
  it.each([
    ['dev', () => dev],
    ['prod', () => prod],
  ])('has no CloudWatch alarms in %s (#201)', (_env, template) => {
    template().resourceCountIs('AWS::CloudWatch::Alarm', 0);
    template().resourceCountIs('AWS::CloudWatch::CompositeAlarm', 0);
  });

  it('creates the alert topic without a subscription when no email is given', () => {
    dev.hasResourceProperties('AWS::SNS::Topic', { TopicName: 'pictora-dev-alerts' });
    dev.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  it('subscribes the alert email from context', () => {
    const template = Template.fromStack(
      testStage('PictoraDev', { alertEmail: 'alerts@example.com' }).monitoring,
    );
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
    });
  });

  it('builds the dashboard: jobs, error rate, 5xx, latency, queues, dead letters and spend', () => {
    const [dashboard] = Object.values(dev.findResources('AWS::CloudWatch::Dashboard'));
    expect(dashboard?.Properties.DashboardName).toBe('pictora-dev');
    const body = JSON.stringify(dashboard?.Properties.DashboardBody);
    for (const title of [
      'Jobs by status',
      'Job error rate (%)',
      'App 5xx (%)',
      'Provider latency p50 (ms)',
      'Provider latency p95 (ms)',
      'Queue depth',
      'Oldest message age (s)',
      'Dead-letter queue depth',
      'Spend today (cents)',
      'Spend this month (cents)',
    ]) {
      expect(body).toContain(title);
    }
    for (const metric of [
      'JobsCreated',
      'ProviderLatencyMs',
      'ApproximateNumberOfMessagesVisible',
      'ProviderCostCents',
      'MonthlySpendCents',
    ]) {
      expect(body).toContain(metric);
    }
  });

  it('budgets prod at its $100 cap', () => {
    const [budget] = Object.values(prod.findResources('AWS::Budgets::Budget'));
    expect(budget?.Properties.Budget.BudgetLimit).toEqual({ Amount: 100, Unit: 'USD' });
  });

  it('budgets the environment at the spend cap with alerts at 50%, 80% and 100% to the alert topic', () => {
    const [budget] = Object.values(dev.findResources('AWS::Budgets::Budget'));
    expect(budget?.Properties.Budget).toMatchObject({
      BudgetName: 'pictora-dev',
      BudgetType: 'COST',
      TimeUnit: 'MONTHLY',
      BudgetLimit: { Amount: 20, Unit: 'USD' },
      CostFilters: { TagKeyValue: ['user:environment$dev'] },
    });
    const notifications = budget?.Properties.NotificationsWithSubscribers;
    expect(
      notifications.map((n: { Notification: { Threshold: number } }) => n.Notification.Threshold),
    ).toEqual([50, 80, 100]);
    for (const notification of notifications) {
      expect(notification.Subscribers).toEqual([
        { SubscriptionType: 'SNS', Address: { Ref: expect.stringMatching(/^AlertTopic/) } },
      ]);
    }
  });

  it('lets AWS Budgets publish to the alert topic', () => {
    dev.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sns:Publish',
            Principal: { Service: 'budgets.amazonaws.com' },
          }),
        ]),
      },
    });
  });
});

describe('Monitoring stack: weekly health report', () => {
  it('runs the health_report handler from the worker image, once, with its settings', () => {
    const { props } = healthReport(dev);
    expect(props.ImageConfig).toEqual({ Command: ['health_report.handler'] });
    expect(props.Architectures).toEqual(['arm64']);
    expect(props.Timeout).toBe(180);
    expect(JSON.stringify(props.Code.ImageUri)).toContain('/pictora-worker@');
    expect(props.Environment.Variables).toMatchObject({
      PICTORA_ENV: 'dev',
      TABLE_NAME: expect.anything(),
      OPENAI_SECRET_ID: 'pictora/dev/openai',
      GEMINI_SECRET_ID: 'pictora/dev/gemini',
      GEMINI_BACKEND: 'api',
      ENHANCER_MODEL: 'mock',
      APP_FUNCTION_NAME: expect.anything(),
      DEAD_LETTER_QUEUE: expect.anything(),
      SPEND_CAP_CENTS: '2000',
      ALERT_TOPIC_ARN: { Ref: expect.stringMatching(/^AlertTopic/) },
    });
    const queues = JSON.stringify(props.Environment.Variables.WATCHED_QUEUES);
    for (const name of ['openai', 'gemini', 'bedrock', 'purge']) {
      expect(queues).toContain(`\\"${name}\\":`);
    }
  });

  it("passes prod's enhancer and $100 cap", () => {
    expect(healthReport(prod).props.Environment.Variables).toMatchObject({
      PICTORA_ENV: 'prod',
      ENHANCER_MODEL: 'bedrock:us.amazon.nova-2-lite-v1:0',
      SPEND_CAP_CENTS: '10000',
    });
  });

  it('keeps its logs 30 days in dev and 90 days in prod, kept when prod is torn down', () => {
    dev.hasResource('AWS::Logs::LogGroup', {
      Properties: { RetentionInDays: 30 },
      DeletionPolicy: 'Delete',
    });
    prod.hasResource('AWS::Logs::LogGroup', {
      Properties: { RetentionInDays: 90 },
      DeletionPolicy: 'Retain',
    });
  });

  it('runs every Monday at 06:00 UTC, without retrying a failed run', () => {
    const { id } = healthReport(dev);
    dev.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'cron(0 6 ? * MON *)',
      State: 'ENABLED',
      Targets: [
        Match.objectLike({
          Arn: { 'Fn::GetAtt': [id, 'Arn'] },
          RetryPolicy: { MaximumRetryAttempts: 0 },
        }),
      ],
    });
    dev.resourceCountIs('AWS::Events::Rule', 1);
  });

  it('emails a failed run through the alert topic, without retrying it', () => {
    const { id } = healthReport(dev);
    dev.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: id },
      MaximumRetryAttempts: 0,
      DestinationConfig: {
        OnFailure: { Destination: { Ref: Match.stringLikeRegexp('^AlertTopic') } },
      },
    });
  });

  it('may read the table, the provider keys, Bedrock model lists and metrics, and publish to the topic only', () => {
    const statements = policyStatements(dev, 'HealthReportFunctionServiceRole');
    const actions = statements.flatMap((statement) => [statement.Action].flat());
    expect(actions).toEqual(
      expect.arrayContaining([
        'bedrock:ListFoundationModels',
        'bedrock:ListInferenceProfiles',
        'bedrock:GetFoundationModelAvailability',
        'cloudwatch:GetMetricData',
        'sns:Publish',
        'dynamodb:GetItem',
        'secretsmanager:GetSecretValue',
      ]),
    );
    expect(actions).not.toContain('bedrock:InvokeModel');
    expect(actions).not.toContain('dynamodb:PutItem');
    const publish = statements.filter((statement) => statement.Action === 'sns:Publish');
    expect(publish.length).toBeGreaterThan(0);
    for (const statement of publish) {
      expect(statement.Resource).toEqual({ Ref: expect.stringMatching(/^AlertTopic/) });
    }
  });
});

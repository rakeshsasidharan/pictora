import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import {
  Dashboard,
  GraphWidget,
  MathExpression,
  Metric,
  SingleValueWidget,
  type IMetric,
} from 'aws-cdk-lib/aws-cloudwatch';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { Repository } from 'aws-cdk-lib/aws-ecr';
import { Rule, Schedule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  Architecture,
  DockerImageCode,
  DockerImageFunction,
  type IFunction,
} from 'aws-cdk-lib/aws-lambda';
import { SnsDestination } from 'aws-cdk-lib/aws-lambda-destinations';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { ISecret } from 'aws-cdk-lib/aws-secretsmanager';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { IQueue } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import {
  APP_5XX_PERCENT_THRESHOLD,
  FAILURE_RATE_PERCENT_THRESHOLD,
  P95_LATENCY_THRESHOLD_MS,
} from '../../packages/core/src/health.js';
import { METRICS_SERVICE } from '../../packages/core/src/observability.js';
import { MONTHLY_SPEND_METRIC, metricsNamespace } from '../../packages/core/src/platform_cap.js';
import {
  QUEUE_PROVIDERS,
  SECRET_PROVIDERS,
  WORKER_REPOSITORY_NAME,
  geminiEnvironment,
  providerSecretName,
  type QueueProvider,
  type SecretProvider,
} from './jobs_stack.js';
import type { StageConfig } from './stage_config.js';

/** Budget alerts as a percentage of the monthly budget (tech design 11). */
export const BUDGET_THRESHOLDS = [50, 80, 100] as const;

/** Cost allocation tag that splits the budget by environment; it must be activated in Billing once. */
export const ENVIRONMENT_TAG = 'environment';

/**
 * The weekly health report (tech design 11, #201): the worker image's `health_report` handler, Mondays at
 * 06:00 UTC. It replaces the CloudWatch alarms and the daily model health check.
 */
export const HEALTH_REPORT_HANDLER = 'health_report.handler';
export const HEALTH_REPORT_MEMORY_MB = 512;
export const HEALTH_REPORT_TIMEOUT_SECONDS = 180;
export const HEALTH_REPORT_SCHEDULE = { weekDay: 'MON', hour: '6', minute: '0' } as const;

export interface MonitoringStackProps extends StackProps {
  readonly config: StageConfig;
  readonly appFunction: IFunction;
  /** The `Jobs` stack's shared dead-letter queue. */
  readonly deadLetterQueue: IQueue;
  /** The provider queues and the purge queue, for depth and age. */
  readonly queues: Record<QueueProvider, IQueue>;
  readonly purgeQueue: IQueue;
  /** The registry and the month's spend, read by the weekly report. */
  readonly table: ITable;
  /** The provider keys, for the model health check's models lists. */
  readonly providerSecrets: Readonly<Record<SecretProvider, ISecret>>;
}

/**
 * Observability for one environment (tech design 11): the alert topic, the `pictora-<env>` dashboard, the weekly
 * health report emailed through the topic, and the AWS budget. It has no CloudWatch alarms (#201).
 */
export class MonitoringStack extends Stack {
  readonly alertTopic: Topic;
  readonly dashboard: Dashboard;
  readonly healthReportFunction: DockerImageFunction;

  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);
    const { config } = props;
    const prod = config.envName === 'prod';

    this.alertTopic = new Topic(this, 'AlertTopic', {
      topicName: `pictora-${config.envName}-alerts`,
      displayName: `Pictora ${config.envName} alerts`,
      enforceSSL: true,
    });
    if (config.alertEmail) {
      this.alertTopic.addSubscription(new EmailSubscription(config.alertEmail));
    }

    const namespace = metricsNamespace(config.envName);
    const fiveMinutes = Duration.minutes(5);
    const pictoraMetric = (
      metricName: string,
      statistic: string,
      period: Duration,
      dimensions: Record<string, string> = {},
    ) =>
      new Metric({
        namespace,
        metricName,
        dimensionsMap: { service: METRICS_SERVICE, ...dimensions },
        statistic,
        period,
      });
    const counts = {
      created: pictoraMetric('JobsCreated', 'Sum', fiveMinutes),
      succeeded: pictoraMetric('JobsSucceeded', 'Sum', fiveMinutes),
      failed: pictoraMetric('JobsFailed', 'Sum', fiveMinutes),
      blocked: pictoraMetric('JobsBlocked', 'Sum', fiveMinutes),
    };
    const failureRate = new MathExpression({
      expression:
        'IF(FILL(s, 0) + FILL(f, 0) + FILL(b, 0) > 0,' +
        ' 100 * FILL(f, 0) / (FILL(s, 0) + FILL(f, 0) + FILL(b, 0)), 0)',
      usingMetrics: { s: counts.succeeded, f: counts.failed, b: counts.blocked },
      label: 'Failed jobs %',
      period: fiveMinutes,
    });
    const urlMetric = (metricName: string) =>
      new Metric({
        namespace: 'AWS/Lambda',
        metricName,
        dimensionsMap: { FunctionName: props.appFunction.functionName },
        statistic: 'Sum',
        period: fiveMinutes,
      });
    const app5xx = new MathExpression({
      expression: 'IF(requests > 0, 100 * errors / requests, 0)',
      usingMetrics: { errors: urlMetric('Url5xxCount'), requests: urlMetric('UrlRequestCount') },
      label: 'App 5xx %',
      period: fiveMinutes,
    });
    const latency = (provider: QueueProvider, statistic: string) =>
      pictoraMetric('ProviderLatencyMs', statistic, fiveMinutes, { provider });

    const watchedQueues: [string, IQueue][] = [
      ...QUEUE_PROVIDERS.map((provider): [string, IQueue] => [provider, props.queues[provider]]),
      ['purge', props.purgeQueue],
    ];
    const queueWidget = (title: string, metric: (queue: IQueue) => IMetric) =>
      new GraphWidget({
        title,
        width: 8,
        left: watchedQueues.map(([name, queue]) =>
          (metric(queue) as Metric).with({
            label: name,
            statistic: 'Maximum',
            period: fiveMinutes,
          }),
        ),
      });
    // The weekly report flags periods over these lines.
    this.dashboard = new Dashboard(this, 'Dashboard', {
      dashboardName: `pictora-${config.envName}`,
      widgets: [
        [
          new GraphWidget({
            title: 'Jobs by status',
            width: 8,
            left: [
              counts.created.with({ label: 'Created' }),
              counts.succeeded.with({ label: 'Succeeded' }),
              counts.failed.with({ label: 'Failed' }),
              counts.blocked.with({ label: 'Blocked' }),
            ],
          }),
          new GraphWidget({
            title: 'Job error rate (%)',
            width: 8,
            left: [failureRate],
            leftAnnotations: [{ value: FAILURE_RATE_PERCENT_THRESHOLD, label: 'Threshold' }],
          }),
          new GraphWidget({
            title: 'App 5xx (%)',
            width: 8,
            left: [app5xx],
            leftAnnotations: [{ value: APP_5XX_PERCENT_THRESHOLD, label: 'Threshold' }],
          }),
        ],
        [
          new GraphWidget({
            title: 'Provider latency p50 (ms)',
            width: 12,
            left: QUEUE_PROVIDERS.map((provider) =>
              latency(provider, 'p50').with({ label: provider }),
            ),
          }),
          new GraphWidget({
            title: 'Provider latency p95 (ms)',
            width: 12,
            left: QUEUE_PROVIDERS.map((provider) =>
              latency(provider, 'p95').with({ label: provider }),
            ),
            leftAnnotations: [{ value: P95_LATENCY_THRESHOLD_MS, label: 'Threshold' }],
          }),
        ],
        [
          queueWidget('Queue depth', (queue) => queue.metricApproximateNumberOfMessagesVisible()),
          queueWidget('Oldest message age (s)', (queue) =>
            queue.metricApproximateAgeOfOldestMessage(),
          ),
          new GraphWidget({
            title: 'Dead-letter queue depth',
            width: 8,
            left: [
              props.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
                statistic: 'Maximum',
                period: fiveMinutes,
              }),
            ],
          }),
        ],
        [
          new SingleValueWidget({
            title: 'Spend today (cents)',
            width: 8,
            metrics: [pictoraMetric('ProviderCostCents', 'Sum', Duration.days(1))],
          }),
          new SingleValueWidget({
            title: 'Spend this month (cents)',
            width: 8,
            // The worker's gauge has no dimensions, unlike the Powertools metrics.
            metrics: [
              new Metric({
                namespace,
                metricName: MONTHLY_SPEND_METRIC,
                statistic: 'Maximum',
                period: Duration.days(1),
              }),
            ],
          }),
          new SingleValueWidget({
            title: 'Points reserved today',
            width: 8,
            metrics: [pictoraMetric('PointsReserved', 'Sum', Duration.days(1))],
          }),
        ],
      ],
    });

    const repository = Repository.fromRepositoryName(
      this,
      'WorkerRepository',
      WORKER_REPOSITORY_NAME,
    );
    this.healthReportFunction = new DockerImageFunction(this, 'HealthReportFunction', {
      code: DockerImageCode.fromEcr(repository, {
        tagOrDigest: config.workerImageDigest,
        cmd: [HEALTH_REPORT_HANDLER],
      }),
      architecture: Architecture.ARM_64,
      memorySize: HEALTH_REPORT_MEMORY_MB,
      timeout: Duration.seconds(HEALTH_REPORT_TIMEOUT_SECONDS),
      logGroup: new LogGroup(this, 'HealthReportLogGroup', {
        retention: prod ? RetentionDays.THREE_MONTHS : RetentionDays.ONE_MONTH,
        removalPolicy: prod ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      }),
      // A run that throws (bad config, or the email not sent) is emailed through the topic, once.
      retryAttempts: 0,
      onFailure: new SnsDestination(this.alertTopic),
      environment: {
        PICTORA_ENV: config.envName,
        GIT_SHA: config.gitSha,
        TABLE_NAME: props.table.tableName,
        OPENAI_SECRET_ID: providerSecretName(config.envName, 'openai'),
        GEMINI_SECRET_ID: providerSecretName(config.envName, 'gemini'),
        // The app's prompt enhancer, checked with the registry models (#195).
        ENHANCER_MODEL: config.enhancerModel,
        ...geminiEnvironment(config),
        APP_FUNCTION_NAME: props.appFunction.functionName,
        WATCHED_QUEUES: this.toJsonString(
          Object.fromEntries(watchedQueues.map(([name, queue]) => [name, queue.queueName])),
        ),
        DEAD_LETTER_QUEUE: props.deadLetterQueue.queueName,
        SPEND_CAP_CENTS: String(config.spendCapUsd * 100),
        ALERT_TOPIC_ARN: this.alertTopic.topicArn,
      },
    });
    // Reads the registry, the month's spend and the provider keys; lists Bedrock's models and inference
    // profiles and reads the account's access to the enhancer (no resource-level scope); reads metrics (no
    // resource-level scope); and publishes the report to the topic. It never invokes a model.
    props.table.grantReadData(this.healthReportFunction);
    for (const provider of SECRET_PROVIDERS) {
      props.providerSecrets[provider].grantRead(this.healthReportFunction);
    }
    this.healthReportFunction.addToRolePolicy(
      new PolicyStatement({
        actions: [
          'bedrock:ListFoundationModels',
          'bedrock:ListInferenceProfiles',
          'bedrock:GetFoundationModelAvailability',
          'cloudwatch:GetMetricData',
        ],
        resources: ['*'],
      }),
    );
    this.alertTopic.grantPublish(this.healthReportFunction);
    new Rule(this, 'HealthReportSchedule', {
      description: 'Emails the weekly Pictora health report',
      schedule: Schedule.cron(HEALTH_REPORT_SCHEDULE),
      targets: [new LambdaFunction(this.healthReportFunction, { retryAttempts: 0 })],
    });

    this.alertTopic.addToResourcePolicy(
      new PolicyStatement({
        sid: 'AllowBudgetsToPublish',
        principals: [new ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    new CfnBudget(this, 'Budget', {
      budget: {
        budgetName: `pictora-${config.envName}`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        // The same total as the platform cap, so AWS spend (Bedrock included) alerts at the same levels as
        // the OpenAI and Google billing alerts (PRD, Global safeguards).
        budgetLimit: { amount: config.spendCapUsd, unit: 'USD' },
        costFilters: { TagKeyValue: [`user:${ENVIRONMENT_TAG}$${config.envName}`] },
      },
      notificationsWithSubscribers: BUDGET_THRESHOLDS.map((threshold) => ({
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [{ subscriptionType: 'SNS', address: this.alertTopic.topicArn }],
      })),
    });
  }
}

import {
  CloudWatchClient,
  GetMetricDataCommand,
  type MetricDataQuery,
} from '@aws-sdk/client-cloudwatch';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  APP_5XX_PERCENT_THRESHOLD,
  FAILURE_RATE_PERCENT_THRESHOLD,
  HEALTH_REPORT_DAYS,
  OLDEST_MESSAGE_THRESHOLD_SECONDS,
  P95_LATENCY_THRESHOLD_MS,
  PLATFORM_PK,
  SPEND_WARNING_PERCENTS,
  metricsNamespace,
  spendSk,
  utcMonth,
  type Environment,
} from '@pictora/core';
import { METRICS_SERVICE } from '@pictora/core/observability';
import { spendCapCents, tableContext, workerEnvironment } from './deps.js';
import { log } from './log.js';
import { runModelHealth, type ModelHealthReport, type ModelProblem } from './model_health.js';

/**
 * The weekly health report (tech design 11, #201): one email a week per environment, in place of CloudWatch
 * alarms. It covers the last 7 days: model and enhancer health, app 5xx, job failure rate, p95 provider latency,
 * queue age, the dead-letter queue, and the month's spend against the cap. It is sent every week, so a quiet
 * week still shows the check ran; the subject says whether anything needs a look.
 */

const DAY_MS = 24 * 60 * 60_000;

/** How a line of the report came out. `unchecked` is a check whose data couldn't be read. */
export type CheckStatus = 'ok' | 'look' | 'unchecked';

export interface CheckLine {
  status: CheckStatus;
  text: string;
}

export interface ReportSection {
  title: string;
  lines: CheckLine[];
}

export interface HealthReport {
  envName: Environment;
  from: Date;
  to: Date;
  sections: ReportSection[];
}

/** What the deployed report reads, from its environment (set by the Monitoring stack). */
export interface HealthReportConfig {
  envName: Environment;
  /** The worker's metrics namespace, `Pictora/<env>`. */
  namespace: string;
  appFunctionName: string;
  /** Queue name by label: the provider queues and the purge queue. */
  queues: Record<string, string>;
  deadLetterQueue: string;
  spendCapCents: number;
  topicArn: string;
}

/** The report sections the metric checks fall in. */
export const METRIC_SECTIONS = ['App and jobs', 'Provider latency', 'Queues'] as const;
export type MetricSection = (typeof METRIC_SECTIONS)[number];

/** One check over a metric series: periods above `threshold` need a look. */
export interface MetricCheck {
  /** The ID of the query that returns the series. */
  id: string;
  section: MetricSection;
  label: string;
  periodSeconds: number;
  threshold: number;
  /** What a period over the threshold means, after "N <period>s". */
  breach: string;
  format: (value: number) => string;
  /** The series' query and the queries it is computed from. */
  queries: MetricDataQuery[];
}

export interface MetricSeries {
  timestamps: Date[];
  values: number[];
  /** Set when the series couldn't be read in full. */
  error?: string;
}

export type MetricData = (
  queries: MetricDataQuery[],
  from: Date,
  to: Date,
) => Promise<Map<string, MetricSeries>>;

export interface HealthReportDeps {
  config: HealthReportConfig;
  metricData: MetricData;
  modelHealth: (now: Date) => Promise<ModelHealthReport>;
  /** The month's platform spend so far, in cents (`PLATFORM/SPEND#<yyyy-mm>`). */
  monthlySpendCents: (month: string) => Promise<number>;
}

const FIVE_MINUTES = 300;
const FIFTEEN_MINUTES = 900;

const percent = (value: number) => `${round(value)}%`;
const seconds = (ms: number) => `${round(ms / 1000)} s`;
const minutes = (secs: number) => `${round(secs / 60)} min`;
const count = (value: number) => `${round(value)}`;

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** A metric query on one statistic, not returned on its own unless it is the series checked. */
function stat(
  id: string,
  namespace: string,
  metricName: string,
  dimensions: Record<string, string>,
  statistic: string,
  periodSeconds: number,
  returnData = false,
): MetricDataQuery {
  return {
    Id: id,
    MetricStat: {
      Metric: {
        Namespace: namespace,
        MetricName: metricName,
        Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })),
      },
      Period: periodSeconds,
      Stat: statistic,
    },
    ReturnData: returnData,
  };
}

/** Query IDs must start with a lowercase letter and hold only letters, digits and underscores. */
function queryId(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

/**
 * The metric checks, at the levels the alarms used to have: app 5xx over 1% of requests in a 5-minute period,
 * over 5% of finished jobs failing in 15 minutes, p95 latency over 60 s per provider in 15 minutes, a message
 * older than 5 minutes in any queue, and any message in the dead-letter queue.
 */
export function metricChecks(config: HealthReportConfig): MetricCheck[] {
  const app = { FunctionName: config.appFunctionName };
  const pictora = (provider?: string): Record<string, string> =>
    provider ? { service: METRICS_SERVICE, provider } : { service: METRICS_SERVICE };
  const jobs = (name: string, id: string) =>
    stat(id, config.namespace, name, pictora(), 'Sum', FIFTEEN_MINUTES);
  const providers = Object.keys(config.queues).filter((name) => name !== 'purge');

  return [
    {
      id: 'app_5xx',
      section: 'App and jobs',
      label: 'App 5xx',
      periodSeconds: FIVE_MINUTES,
      threshold: APP_5XX_PERCENT_THRESHOLD,
      breach: `with over ${APP_5XX_PERCENT_THRESHOLD}% of requests failing`,
      format: percent,
      queries: [
        stat('app_errors', 'AWS/Lambda', 'Url5xxCount', app, 'Sum', FIVE_MINUTES),
        stat('app_requests', 'AWS/Lambda', 'UrlRequestCount', app, 'Sum', FIVE_MINUTES),
        {
          Id: 'app_5xx',
          Expression: 'IF(app_requests > 0, 100 * FILL(app_errors, 0) / app_requests, 0)',
          Period: FIVE_MINUTES,
          ReturnData: true,
        },
      ],
    },
    {
      id: 'job_failure_rate',
      section: 'App and jobs',
      label: 'Job failure rate',
      periodSeconds: FIFTEEN_MINUTES,
      threshold: FAILURE_RATE_PERCENT_THRESHOLD,
      breach: `with over ${FAILURE_RATE_PERCENT_THRESHOLD}% of finished jobs failing`,
      format: percent,
      queries: [
        jobs('JobsSucceeded', 'jobs_succeeded'),
        jobs('JobsFailed', 'jobs_failed'),
        jobs('JobsBlocked', 'jobs_blocked'),
        {
          Id: 'job_failure_rate',
          Expression:
            'IF(FILL(jobs_succeeded, 0) + FILL(jobs_failed, 0) + FILL(jobs_blocked, 0) > 0,' +
            ' 100 * FILL(jobs_failed, 0) /' +
            ' (FILL(jobs_succeeded, 0) + FILL(jobs_failed, 0) + FILL(jobs_blocked, 0)), 0)',
          Period: FIFTEEN_MINUTES,
          ReturnData: true,
        },
      ],
    },
    ...providers.map((provider): MetricCheck => {
      const id = queryId(`${provider}_p95_latency`);
      return {
        id,
        section: 'Provider latency',
        label: `${provider} p95 latency`,
        periodSeconds: FIFTEEN_MINUTES,
        threshold: P95_LATENCY_THRESHOLD_MS,
        breach: `with p95 latency over ${P95_LATENCY_THRESHOLD_MS / 1000} s`,
        format: seconds,
        queries: [
          stat(
            id,
            config.namespace,
            'ProviderLatencyMs',
            pictora(provider),
            'p95',
            FIFTEEN_MINUTES,
            true,
          ),
        ],
      };
    }),
    ...Object.entries(config.queues).map(([name, queue]): MetricCheck => {
      const id = queryId(`${name}_oldest_message`);
      return {
        id,
        section: 'Queues',
        label: `${name} queue`,
        periodSeconds: FIVE_MINUTES,
        threshold: OLDEST_MESSAGE_THRESHOLD_SECONDS,
        breach: `with a message waiting over ${OLDEST_MESSAGE_THRESHOLD_SECONDS / 60} minutes`,
        format: minutes,
        queries: [
          stat(
            id,
            'AWS/SQS',
            'ApproximateAgeOfOldestMessage',
            { QueueName: queue },
            'Maximum',
            FIVE_MINUTES,
            true,
          ),
        ],
      };
    }),
    {
      id: 'dead_letter',
      section: 'Queues',
      label: 'Dead-letter queue',
      periodSeconds: FIVE_MINUTES,
      threshold: 0,
      breach: 'with messages in it',
      format: count,
      queries: [
        stat(
          'dead_letter',
          'AWS/SQS',
          'ApproximateNumberOfMessagesVisible',
          { QueueName: config.deadLetterQueue },
          'Maximum',
          FIVE_MINUTES,
          true,
        ),
      ],
    },
  ];
}

/** `2026-11-28 14:05 UTC`. */
export function formatTime(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** One line for a metric check: the periods over its threshold, and the worst one. */
export function evaluateMetric(check: MetricCheck, series: MetricSeries | undefined): CheckLine {
  const period = `${check.periodSeconds / 60}-minute period`;
  if (!series || series.error) {
    return {
      status: 'unchecked',
      text: `${check.label}: couldn't read the metric (${series?.error ?? 'no result'})`,
    };
  }
  const breaches = series.values
    .map((value, index) => ({ value, at: series.timestamps[index] }))
    .filter(
      (point): point is { value: number; at: Date } =>
        point.value > check.threshold && point.at !== undefined,
    );
  if (breaches.length === 0) {
    const quiet = series.values.length === 0 ? ' (no data this week)' : '';
    return { status: 'ok', text: `${check.label}: no ${period} ${check.breach}${quiet}` };
  }
  const worst = breaches.reduce((max, point) => (point.value > max.value ? point : max));
  const plural = breaches.length === 1 ? '' : 's';
  return {
    status: 'look',
    text:
      `${check.label}: ${breaches.length} ${period}${plural} ${check.breach};` +
      ` worst ${check.format(worst.value)} at ${formatTime(worst.at)}`,
  };
}

const REASONS: Record<ModelProblem['reason'], (problem: ModelProblem) => string> = {
  missing: () => 'missing at the provider',
  deprecated: () => 'marked legacy by the provider',
  retiring: (problem) => `retires on ${problem.eolDate ?? 'a date within 60 days'}`,
  not_callable: (problem) =>
    problem.access
      ? `the account may not call it (agreement ${problem.access.agreement}, authorization ` +
        `${problem.access.authorization}, entitlement ${problem.access.entitlement}, region ` +
        `${problem.access.region})`
      : 'the account may not call it',
};

/** The model health findings: each problem, each provider that couldn't be checked, or one all-clear line. */
export function modelHealthLines(report: ModelHealthReport): CheckLine[] {
  const lines: CheckLine[] = report.problems.map((problem) => ({
    status: 'look',
    text: `${problem.modelId} (${problem.provider}): ${REASONS[problem.reason](problem)}`,
  }));
  for (const provider of report.unavailable) {
    lines.push({ status: 'unchecked', text: `${provider}: couldn't read its models list` });
  }
  if (lines.length === 0) {
    lines.push({
      status: 'ok',
      text: `${report.checked.length} checked; none missing, legacy, retiring or uncallable`,
    });
  }
  return lines;
}

/** The month's spend against the cap, flagged at 80% and at 100% (when premium qualities pause). */
export function spendLine(spentCents: number, capCents: number, month: string): CheckLine {
  const share = capCents > 0 ? (100 * spentCents) / capCents : 0;
  const text = `${month}: $${(spentCents / 100).toFixed(2)} of the $${(capCents / 100).toFixed(2)} cap (${round(share)}%)`;
  const reached = [...SPEND_WARNING_PERCENTS].reverse().find((level) => share >= level);
  if (reached === undefined) return { status: 'ok', text };
  const paused = reached >= 100 ? '; premium qualities are paused until next month' : '';
  return { status: 'look', text: `${text}, over ${reached}%${paused}` };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs every check over the 7 days to `now`. A check that fails is reported as unchecked, never thrown. */
export async function buildHealthReport(deps: HealthReportDeps, now: Date): Promise<HealthReport> {
  const from = new Date(now.getTime() - HEALTH_REPORT_DAYS * DAY_MS);
  const checks = metricChecks(deps.config);

  const [modelSection, metricLines, spend] = await Promise.all([
    deps
      .modelHealth(now)
      .then(modelHealthLines, (error: unknown): CheckLine[] => [
        { status: 'unchecked', text: `Model health check failed: ${message(error)}` },
      ]),
    deps
      .metricData(
        checks.flatMap((check) => check.queries),
        from,
        now,
      )
      .then(
        (series) => checks.map((check) => evaluateMetric(check, series.get(check.id))),
        (error: unknown): CheckLine[] =>
          checks.map((check) => ({
            status: 'unchecked',
            text: `${check.label}: couldn't read the metric (${message(error)})`,
          })),
      ),
    (async (): Promise<CheckLine> => {
      const month = utcMonth(now);
      try {
        return spendLine(await deps.monthlySpendCents(month), deps.config.spendCapCents, month);
      } catch (error) {
        return { status: 'unchecked', text: `Spend: couldn't read it (${message(error)})` };
      }
    })(),
  ]);

  return {
    envName: deps.config.envName,
    from,
    to: now,
    sections: [
      { title: 'Models and enhancer', lines: modelSection },
      ...METRIC_SECTIONS.map((title) => ({
        title,
        lines: checks.flatMap((check, index) => {
          const line = metricLines[index];
          return check.section === title && line ? [line] : [];
        }),
      })),
      { title: 'Spend', lines: [spend] },
    ],
  };
}

const MARKS: Record<CheckStatus, string> = {
  ok: 'OK',
  look: 'LOOK',
  unchecked: 'NOT CHECKED',
};

/** The email: a subject that says whether anything needs a look, and a plain-text body. */
export function formatHealthReport(report: HealthReport): { subject: string; body: string } {
  const lines = report.sections.flatMap((section) => section.lines);
  const look = lines.filter((line) => line.status === 'look').length;
  const unchecked = lines.filter((line) => line.status === 'unchecked').length;
  const parts = [
    ...(look > 0 ? [`${look} to look at`] : []),
    ...(unchecked > 0 ? [`${unchecked} not checked`] : []),
  ];
  const verdict = parts.length > 0 ? parts.join(', ') : 'all clear';
  const subject = `Pictora ${report.envName} weekly health: ${verdict}`;

  const dashboard =
    'https://us-west-2.console.aws.amazon.com/cloudwatch/home?region=us-west-2#dashboards/dashboard/' +
    `pictora-${report.envName}`;
  const body = [
    `Pictora ${report.envName} weekly health report`,
    `${formatTime(report.from)} to ${formatTime(report.to)}`,
    '',
    `Summary: ${verdict}.`,
    ...report.sections.flatMap((section) => [
      '',
      section.title.toUpperCase(),
      ...section.lines.map((line) => `- ${MARKS[line.status]}: ${line.text}`),
    ]),
    '',
    `Dashboard: ${dashboard}`,
    'What to do: docs/runbook.md, "Weekly health report".',
  ].join('\n');
  return { subject, body };
}

/** GetMetricData over every query, following pages, with each returned series by query ID. */
export function cloudWatchMetricData(
  client: Pick<CloudWatchClient, 'send'> = new CloudWatchClient({}),
): MetricData {
  return async (queries, from, to) => {
    const series = new Map<string, MetricSeries>();
    let nextToken: string | undefined;
    do {
      const page = await client.send(
        new GetMetricDataCommand({
          MetricDataQueries: queries,
          StartTime: from,
          EndTime: to,
          ScanBy: 'TimestampAscending',
          NextToken: nextToken,
        }),
      );
      for (const result of page.MetricDataResults ?? []) {
        if (!result.Id) continue;
        const entry = series.get(result.Id) ?? { timestamps: [], values: [] };
        entry.timestamps.push(...(result.Timestamps ?? []));
        entry.values.push(...(result.Values ?? []));
        if (result.StatusCode === 'InternalError' || result.StatusCode === 'Forbidden') {
          entry.error = result.Messages?.map((item) => item.Value).join('; ') || result.StatusCode;
        }
        series.set(result.Id, entry);
      }
      nextToken = page.NextToken;
    } while (nextToken);
    return series;
  };
}

/** The deployed report's settings, from the environment the Monitoring stack sets. */
export function healthReportConfig(env: NodeJS.ProcessEnv = process.env): HealthReportConfig {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const envName = workerEnvironment(env);
  let queues: unknown;
  try {
    queues = JSON.parse(required('WATCHED_QUEUES'));
  } catch (error) {
    throw new Error(`WATCHED_QUEUES is not valid JSON: ${message(error)}`, { cause: error });
  }
  if (
    typeof queues !== 'object' ||
    queues === null ||
    Array.isArray(queues) ||
    !Object.values(queues).every((name) => typeof name === 'string' && name.length > 0)
  ) {
    throw new Error('WATCHED_QUEUES must map each label to a queue name');
  }
  return {
    envName,
    namespace: metricsNamespace(envName),
    appFunctionName: required('APP_FUNCTION_NAME'),
    queues: queues as Record<string, string>,
    deadLetterQueue: required('DEAD_LETTER_QUEUE'),
    spendCapCents: spendCapCents(env),
    topicArn: required('ALERT_TOPIC_ARN'),
  };
}

/** Sends the report to the alert topic, whose subscriptions email it. */
export async function sendHealthReport(
  report: HealthReport,
  topicArn: string,
  sns: Pick<SNSClient, 'send'> = new SNSClient({}),
): Promise<void> {
  const { subject, body } = formatHealthReport(report);
  await sns.send(new PublishCommand({ TopicArn: topicArn, Subject: subject, Message: body }));
  log('INFO', 'Weekly health report sent', { subject });
}

/**
 * Runs weekly from an EventBridge schedule. A failure here (bad config, or the email not sent) is thrown, so
 * the function's failure destination emails it instead.
 */
export async function handler(): Promise<HealthReport> {
  const config = healthReportConfig();
  const table = tableContext();
  const report = await buildHealthReport(
    {
      config,
      metricData: cloudWatchMetricData(),
      modelHealth: (now) => runModelHealth(now),
      monthlySpendCents: async (month) => {
        const result = await table.client.send(
          new GetCommand({
            TableName: table.tableName,
            Key: { PK: PLATFORM_PK, SK: spendSk(month) },
          }),
        );
        const spent = result.Item?.spentCents;
        return typeof spent === 'number' ? spent : 0;
      },
    },
    new Date(),
  );
  await sendHealthReport(report, config.topicArn);
  return report;
}

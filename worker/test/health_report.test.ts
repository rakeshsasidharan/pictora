import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  METRIC_SECTIONS,
  buildHealthReport,
  cloudWatchMetricData,
  evaluateMetric,
  formatHealthReport,
  formatTime,
  healthReportConfig,
  metricChecks,
  modelHealthLines,
  sendHealthReport,
  spendLine,
  type HealthReport,
  type HealthReportConfig,
  type HealthReportDeps,
  type MetricCheck,
  type MetricSeries,
} from '../src/health_report.js';
import { log } from '../src/log.js';
import type { ModelHealthReport } from '../src/model_health.js';

vi.mock('../src/log.js', () => ({ log: vi.fn() }));
// The report runs the model health check through its deps; the deployed runner isn't used here.
vi.mock('../src/model_health.js', () => ({ runModelHealth: vi.fn() }));

const NOW = new Date('2026-12-07T06:00:00.000Z');

const CONFIG: HealthReportConfig = {
  envName: 'prod',
  namespace: 'Pictora/prod',
  appFunctionName: 'PictoraProd-Web-AppFunction',
  queues: {
    openai: 'pictora-prod-openai',
    gemini: 'pictora-prod-gemini',
    bedrock: 'pictora-prod-bedrock',
    purge: 'pictora-prod-purge',
  },
  deadLetterQueue: 'pictora-prod-dlq',
  spendCapCents: 10_000,
  topicArn: 'arn:aws:sns:us-west-2:111111111111:pictora-prod-alerts',
};

const HEALTHY_MODELS: ModelHealthReport = {
  checked: ['gpt-image-2', 'gemini-3-pro-image', 'bedrock:us.amazon.nova-2-lite-v1:0'],
  problems: [],
  unavailable: [],
};

const check = (id: string): MetricCheck => {
  const found = metricChecks(CONFIG).find((candidate) => candidate.id === id);
  if (!found) throw new Error(`No check ${id}`);
  return found;
};

const series = (points: [string, number][]): MetricSeries => ({
  timestamps: points.map(([at]) => new Date(at)),
  values: points.map(([, value]) => value),
});

/** Every metric series empty, as in a week with no traffic. */
const quietMetrics: HealthReportDeps['metricData'] = async () =>
  new Map(metricChecks(CONFIG).map((item) => [item.id, series([])]));

function deps(overrides: Partial<HealthReportDeps> = {}): HealthReportDeps {
  return {
    config: CONFIG,
    metricData: quietMetrics,
    modelHealth: async () => HEALTHY_MODELS,
    monthlySpendCents: async () => 1_234,
    ...overrides,
  };
}

describe('metricChecks', () => {
  it('checks the app, jobs, each provider latency, each queue and the dead-letter queue', () => {
    const checks = metricChecks(CONFIG);
    expect(checks.map((item) => [item.section, item.label])).toEqual([
      ['App and jobs', 'App 5xx'],
      ['App and jobs', 'Job failure rate'],
      ['Provider latency', 'openai p95 latency'],
      ['Provider latency', 'gemini p95 latency'],
      ['Provider latency', 'bedrock p95 latency'],
      ['Queues', 'openai queue'],
      ['Queues', 'gemini queue'],
      ['Queues', 'bedrock queue'],
      ['Queues', 'purge queue'],
      ['Queues', 'Dead-letter queue'],
    ]);
  });

  it('uses the former alarm levels and periods', () => {
    expect([check('app_5xx').threshold, check('app_5xx').periodSeconds]).toEqual([1, 300]);
    expect([check('job_failure_rate').threshold, check('job_failure_rate').periodSeconds]).toEqual([
      5, 900,
    ]);
    expect([
      check('openai_p95_latency').threshold,
      check('openai_p95_latency').periodSeconds,
    ]).toEqual([60_000, 900]);
    expect([
      check('purge_oldest_message').threshold,
      check('purge_oldest_message').periodSeconds,
    ]).toEqual([300, 300]);
    expect(check('dead_letter').threshold).toBe(0);
  });

  it('returns only the checked series, with unique IDs CloudWatch accepts', () => {
    const queries = metricChecks(CONFIG).flatMap((item) => item.queries);
    const ids = queries.map((query) => query.Id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-zA-Z0-9_]*$/);
    expect(queries.filter((query) => query.ReturnData).map((query) => query.Id)).toEqual(
      metricChecks(CONFIG).map((item) => item.id),
    );
  });

  it('reads the right metrics and dimensions', () => {
    const text = JSON.stringify(metricChecks(CONFIG));
    expect(text).toContain('"MetricName":"Url5xxCount"');
    expect(text).toContain('{"Name":"FunctionName","Value":"PictoraProd-Web-AppFunction"}');
    expect(text).toContain('"Namespace":"Pictora/prod"');
    expect(text).toContain('{"Name":"provider","Value":"gemini"}');
    expect(text).toContain('{"Name":"QueueName","Value":"pictora-prod-purge"}');
    expect(text).toContain('{"Name":"QueueName","Value":"pictora-prod-dlq"}');
    expect(check('openai_p95_latency').queries[0]?.MetricStat?.Stat).toBe('p95');
  });
});

describe('evaluateMetric', () => {
  it('is ok with no period over the threshold, noting a week with no data', () => {
    expect(evaluateMetric(check('app_5xx'), series([['2026-12-01T10:00:00Z', 0.5]]))).toEqual({
      status: 'ok',
      text: 'App 5xx: no 5-minute period with over 1% of requests failing',
    });
    expect(evaluateMetric(check('job_failure_rate'), series([])).text).toBe(
      'Job failure rate: no 15-minute period with over 5% of finished jobs failing (no data this week)',
    );
  });

  it('counts the periods over the threshold and names the worst', () => {
    const line = evaluateMetric(
      check('openai_p95_latency'),
      series([
        ['2026-12-01T10:00:00Z', 61_000],
        ['2026-12-02T11:15:00Z', 95_400],
        ['2026-12-03T12:30:00Z', 59_000],
      ]),
    );
    expect(line).toEqual({
      status: 'look',
      text: 'openai p95 latency: 2 15-minute periods with p95 latency over 60 s; worst 95.4 s at 2026-12-02 11:15 UTC',
    });
  });

  it('uses the singular for one period, and the queue units', () => {
    expect(
      evaluateMetric(check('gemini_oldest_message'), series([['2026-12-04T08:05:00Z', 450]])).text,
    ).toBe(
      'gemini queue: 1 5-minute period with a message waiting over 5 minutes; worst 7.5 min at 2026-12-04 08:05 UTC',
    );
    expect(evaluateMetric(check('dead_letter'), series([['2026-12-04T08:05:00Z', 2]])).text).toBe(
      'Dead-letter queue: 1 5-minute period with messages in it; worst 2 at 2026-12-04 08:05 UTC',
    );
  });

  it('marks a series it could not read as not checked', () => {
    expect(evaluateMetric(check('app_5xx'), undefined)).toEqual({
      status: 'unchecked',
      text: "App 5xx: couldn't read the metric (no result)",
    });
    expect(evaluateMetric(check('app_5xx'), { ...series([]), error: 'Forbidden' }).status).toBe(
      'unchecked',
    );
  });
});

describe('modelHealthLines', () => {
  it('gives one all-clear line when nothing is wrong', () => {
    expect(modelHealthLines(HEALTHY_MODELS)).toEqual([
      { status: 'ok', text: '3 checked; none missing, legacy, retiring or uncallable' },
    ]);
  });

  it('names each problem with its reason, and each provider not checked', () => {
    const lines = modelHealthLines({
      checked: ['gpt-image-2'],
      problems: [
        {
          modelId: 'gpt-image-1-mini',
          provider: 'openai',
          providerModelId: 'gpt-image-1-mini',
          reason: 'missing',
        },
        {
          modelId: 'sd3.5-large',
          provider: 'bedrock',
          providerModelId: 'stability.sd3-5-large-v1:0',
          reason: 'deprecated',
        },
        {
          modelId: 'gemini-3-pro-image',
          provider: 'gemini',
          providerModelId: 'gemini-3-pro-image',
          reason: 'retiring',
          eolDate: '2027-01-15',
        },
        {
          modelId: 'bedrock:us.openai.gpt-5.6-luna',
          provider: 'bedrock',
          providerModelId: 'openai.gpt-5.6-luna',
          reason: 'not_callable',
          access: {
            agreement: 'NOT_AVAILABLE',
            authorization: 'AUTHORIZED',
            entitlement: 'AVAILABLE',
            region: 'AVAILABLE',
          },
        },
      ],
      unavailable: ['gemini'],
    });
    expect(lines).toEqual([
      { status: 'look', text: 'gpt-image-1-mini (openai): missing at the provider' },
      { status: 'look', text: 'sd3.5-large (bedrock): marked legacy by the provider' },
      { status: 'look', text: 'gemini-3-pro-image (gemini): retires on 2027-01-15' },
      {
        status: 'look',
        text:
          'bedrock:us.openai.gpt-5.6-luna (bedrock): the account may not call it (agreement NOT_AVAILABLE,' +
          ' authorization AUTHORIZED, entitlement AVAILABLE, region AVAILABLE)',
      },
      { status: 'unchecked', text: "gemini: couldn't read its models list" },
    ]);
  });
});

describe('spendLine', () => {
  it('shows the spend against the cap, ok below 80%', () => {
    expect(spendLine(1_234, 10_000, '2026-12')).toEqual({
      status: 'ok',
      text: '2026-12: $12.34 of the $100.00 cap (12.3%)',
    });
  });

  it('flags 80%, and at 100% says premium qualities are paused', () => {
    expect(spendLine(8_000, 10_000, '2026-12')).toEqual({
      status: 'look',
      text: '2026-12: $80.00 of the $100.00 cap (80%), over 80%',
    });
    expect(spendLine(10_500, 10_000, '2026-12')).toEqual({
      status: 'look',
      text: '2026-12: $105.00 of the $100.00 cap (105%), over 100%; premium qualities are paused until next month',
    });
  });

  it('handles a zero cap without dividing by zero', () => {
    expect(spendLine(0, 0, '2026-12').status).toBe('ok');
  });
});

describe('buildHealthReport', () => {
  it('covers the 7 days to now, with every section in order', async () => {
    const metricData = vi.fn(quietMetrics);
    const monthlySpendCents = vi.fn(async () => 1_234);
    const report = await buildHealthReport(deps({ metricData, monthlySpendCents }), NOW);
    expect(report.from).toEqual(new Date('2026-11-30T06:00:00.000Z'));
    expect(report.to).toEqual(NOW);
    expect(report.sections.map((section) => section.title)).toEqual([
      'Models and enhancer',
      ...METRIC_SECTIONS,
      'Spend',
    ]);
    expect(
      report.sections.flatMap((section) => section.lines).every((line) => line.status === 'ok'),
    ).toBe(true);
    const [queries, from, to] = metricData.mock.calls[0] ?? [];
    expect(queries).toHaveLength(metricChecks(CONFIG).flatMap((item) => item.queries).length);
    expect([from, to]).toEqual([report.from, NOW]);
    expect(monthlySpendCents).toHaveBeenCalledWith('2026-12');
  });

  it('reports each check that fails as not checked, and still builds the rest', async () => {
    const report = await buildHealthReport(
      deps({
        modelHealth: () => Promise.reject(new Error('registry unreadable')),
        metricData: () => Promise.reject(new Error('Rate exceeded')),
        monthlySpendCents: () => Promise.reject(new Error('table missing')),
      }),
      NOW,
    );
    const lines = report.sections.flatMap((section) => section.lines);
    expect(lines.every((line) => line.status === 'unchecked')).toBe(true);
    expect(lines[0]?.text).toBe('Model health check failed: registry unreadable');
    expect(lines).toContainEqual({
      status: 'unchecked',
      text: "App 5xx: couldn't read the metric (Rate exceeded)",
    });
    expect(lines.at(-1)?.text).toBe("Spend: couldn't read it (table missing)");
  });
});

describe('formatHealthReport', () => {
  const report = (statuses: ('ok' | 'look' | 'unchecked')[]): HealthReport => ({
    envName: 'prod',
    from: new Date('2026-11-30T06:00:00Z'),
    to: NOW,
    sections: [
      {
        title: 'Queues',
        lines: statuses.map((status, index) => ({ status, text: `line ${index}` })),
      },
    ],
  });

  it('says all clear when nothing needs a look', () => {
    const { subject, body } = formatHealthReport(report(['ok', 'ok']));
    expect(subject).toBe('Pictora prod weekly health: all clear');
    expect(body.split('\n')).toEqual([
      'Pictora prod weekly health report',
      '2026-11-30 06:00 UTC to 2026-12-07 06:00 UTC',
      '',
      'Summary: all clear.',
      '',
      'QUEUES',
      '- OK: line 0',
      '- OK: line 1',
      '',
      'Dashboard: https://us-west-2.console.aws.amazon.com/cloudwatch/home?region=us-west-2#dashboards/dashboard/pictora-prod',
      'What to do: docs/runbook.md, "Weekly health report".',
    ]);
  });

  it('counts what needs a look and what was not checked, in the subject', () => {
    const { subject, body } = formatHealthReport(report(['look', 'look', 'unchecked', 'ok']));
    expect(subject).toBe('Pictora prod weekly health: 2 to look at, 1 not checked');
    expect(body).toContain('- LOOK: line 0');
    expect(body).toContain('- NOT CHECKED: line 2');
    expect(subject.length).toBeLessThanOrEqual(100);
    expect(formatHealthReport(report(['unchecked'])).subject).toBe(
      'Pictora prod weekly health: 1 not checked',
    );
  });

  it('formats times to the minute in UTC', () => {
    expect(formatTime(new Date('2026-12-02T11:15:42.123Z'))).toBe('2026-12-02 11:15 UTC');
  });
});

describe('cloudWatchMetricData', () => {
  const cloudWatch = mockClient(CloudWatchClient);
  afterEach(() => cloudWatch.reset());

  it('asks for the window in time order, and joins every page by query ID', async () => {
    const t = (at: string) => new Date(at);
    cloudWatch
      .on(GetMetricDataCommand, { NextToken: undefined })
      .resolves({
        MetricDataResults: [
          {
            Id: 'app_5xx',
            Timestamps: [t('2026-12-01T00:00:00Z')],
            Values: [0.2],
            StatusCode: 'PartialData',
          },
        ],
        NextToken: 'page-2',
      })
      .on(GetMetricDataCommand, { NextToken: 'page-2' })
      .resolves({
        MetricDataResults: [
          {
            Id: 'app_5xx',
            Timestamps: [t('2026-12-01T00:05:00Z')],
            Values: [3],
            StatusCode: 'Complete',
          },
          { Id: 'dead_letter', Timestamps: [], Values: [], StatusCode: 'Complete' },
        ],
      });
    const queries = check('app_5xx').queries;
    const data = await cloudWatchMetricData(new CloudWatchClient({ region: 'us-west-2' }))(
      queries,
      new Date('2026-11-30T06:00:00Z'),
      NOW,
    );
    expect(data.get('app_5xx')).toEqual({
      timestamps: [t('2026-12-01T00:00:00Z'), t('2026-12-01T00:05:00Z')],
      values: [0.2, 3],
    });
    expect(data.get('dead_letter')).toEqual({ timestamps: [], values: [] });
    const [first] = cloudWatch.commandCalls(GetMetricDataCommand);
    expect(first?.args[0].input).toMatchObject({
      MetricDataQueries: queries,
      StartTime: new Date('2026-11-30T06:00:00Z'),
      EndTime: NOW,
      ScanBy: 'TimestampAscending',
    });
  });

  it('marks a series CloudWatch could not return', async () => {
    cloudWatch.on(GetMetricDataCommand).resolves({
      MetricDataResults: [
        {
          Id: 'app_5xx',
          StatusCode: 'Forbidden',
          Messages: [{ Code: 'Forbidden', Value: 'Not authorized' }],
        },
      ],
    });
    const data = await cloudWatchMetricData(new CloudWatchClient({ region: 'us-west-2' }))(
      [],
      NOW,
      NOW,
    );
    expect(data.get('app_5xx')?.error).toBe('Not authorized');
  });
});

describe('healthReportConfig', () => {
  const env = {
    PICTORA_ENV: 'prod',
    APP_FUNCTION_NAME: 'PictoraProd-Web-AppFunction',
    WATCHED_QUEUES: JSON.stringify(CONFIG.queues),
    DEAD_LETTER_QUEUE: 'pictora-prod-dlq',
    SPEND_CAP_CENTS: '10000',
    ALERT_TOPIC_ARN: CONFIG.topicArn,
  };

  it('reads the settings the Monitoring stack sets', () => {
    expect(healthReportConfig(env)).toEqual(CONFIG);
  });

  it.each([
    [{ ...env, APP_FUNCTION_NAME: '' }, 'APP_FUNCTION_NAME is not set'],
    [{ ...env, ALERT_TOPIC_ARN: undefined }, 'ALERT_TOPIC_ARN is not set'],
    [{ ...env, WATCHED_QUEUES: 'nope' }, /WATCHED_QUEUES is not valid JSON/],
    [{ ...env, WATCHED_QUEUES: '["a"]' }, 'WATCHED_QUEUES must map each label to a queue name'],
    [{ ...env, WATCHED_QUEUES: '{"openai":""}' }, 'WATCHED_QUEUES must map each label'],
    [{ ...env, SPEND_CAP_CENTS: 'x' }, 'SPEND_CAP_CENTS is not valid'],
  ])('fails on a missing or bad setting (%#)', (bad, error) => {
    expect(() => healthReportConfig(bad)).toThrow(error);
  });
});

describe('sendHealthReport', () => {
  const sns = mockClient(SNSClient);
  afterEach(() => sns.reset());

  it('publishes the subject and body to the alert topic, and logs it', async () => {
    sns.on(PublishCommand).resolves({ MessageId: 'm-1' });
    const report = await buildHealthReport(deps(), NOW);
    await sendHealthReport(report, CONFIG.topicArn, new SNSClient({ region: 'us-west-2' }));
    const [call] = sns.commandCalls(PublishCommand);
    const { subject, body } = formatHealthReport(report);
    expect(call?.args[0].input).toEqual({
      TopicArn: CONFIG.topicArn,
      Subject: subject,
      Message: body,
    });
    expect(subject).toBe('Pictora prod weekly health: all clear');
    expect(log).toHaveBeenCalledWith('INFO', 'Weekly health report sent', { subject });
  });

  it('throws when the email cannot be sent, so the failure destination reports it', async () => {
    sns.on(PublishCommand).rejects(new Error('AuthorizationError'));
    const report = await buildHealthReport(deps(), NOW);
    await expect(
      sendHealthReport(report, CONFIG.topicArn, new SNSClient({ region: 'us-west-2' })),
    ).rejects.toThrow('AuthorizationError');
  });
});

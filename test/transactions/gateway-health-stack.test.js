'use strict';

// Unlike nodejsFunctionMock, keeps logRetention, which addEventMetrics requires.
jest.mock('aws-cdk-lib/aws-lambda-nodejs', () => {
  const lambdaLib = require('aws-cdk-lib/aws-lambda');
  class NodejsFunction extends lambdaLib.Function {
    constructor(scope, id, { entry, bundling, ...props }) {
      super(scope, id, { ...props, handler: 'index.handler', code: lambdaLib.Code.fromInline('exports.handler = async () => ({})') });
    }
  }
  return { NodejsFunction };
});

const { Template } = require('aws-cdk-lib/assertions');
const sns = require('aws-cdk-lib/aws-sns');
const { testStack } = require('../helpers/cdkConstruct');
const { renderTokens } = require('../helpers/cfnTokens');
const { PaymentGatewayHealthConstruct } = require('../../src/handlers/transactions/constructs');
const { overviewAlarmNames } = require('../../lib/public-api-stack/public-api-stack');

const ALERT_TOPIC = 'arn:aws:sns:ca-central-1:111111111111:ops-alerts';
const ADMIN_SECRETS = '/reserveRecApi/test/adminApiStack';
const PUBLIC_SECRETS = '/reserveRecApi/test/publicApiStack';

function synth(props = {}) {
  const stack = testStack();
  const check = new PaymentGatewayHealthConstruct(stack, 'Health', {
    functionName: 'ReserveRecApi-Test-PublicApiStack-PaymentGatewayHealth',
    environment: {
      ADMIN_MERCHANT_ID_SECRET: `${ADMIN_SECRETS}/merchantId`,
      ADMIN_PAYMENTS_API_SECRET: `${ADMIN_SECRETS}/paymentsApiPasscode`,
      PUBLIC_MERCHANT_ID_SECRET: `${PUBLIC_SECRETS}/merchantId`,
      PUBLIC_PAYMENTS_API_SECRET: `${PUBLIC_SECRETS}/paymentsApiPasscode`,
      WORLDLINE_PAYMENT_API_URL: 'https://api.na.bambora.com/v1/payments',
    },
    layers: [],
    schedule: 'cron(0 13 * * ? *)',
    alarmTopic: sns.Topic.fromTopicArn(stack, 'Alerts', ALERT_TOPIC),
    ...props,
  });
  return { template: Template.fromStack(stack), functionArn: stack.resolve(check.function.functionArn) };
}

const propertiesOf = (template, type) => Object.values(template.findResources(type)).map((r) => r.Properties);
const alarm = (template, name) => propertiesOf(template, 'AWS::CloudWatch::Alarm').find((a) => a.AlarmName === `ReserveRecApi-test-${name}`);

describe('PaymentGatewayHealthConstruct', () => {
  const { template, functionArn } = synth();

  it('runs the check on the configured schedule', () => {
    expect(propertiesOf(template, 'AWS::Events::Rule').map((r) => [r.ScheduleExpression, r.Targets.map((t) => t.Arn)])).toEqual([
      ['cron(0 13 * * ? *)', [functionArn]],
    ]);
  });

  it('emails the alert topic when the check logs payment_gateway_unhealthy', () => {
    const { Threshold, AlarmActions } = alarm(template, 'payment_gateway_unhealthy');
    expect([Threshold, AlarmActions]).toEqual([1, [ALERT_TOPIC]]);
  });

  it('emails the alert topic when the check logs no verdict for 26 hours, including when no data arrives', () => {
    const missing = alarm(template, 'payment_gateway_check_missing');
    expect(missing).toMatchObject({
      Threshold: 1, ComparisonOperator: 'LessThanThreshold', EvaluationPeriods: 1,
      TreatMissingData: 'breaching', AlarmActions: [ALERT_TOPIC],
    });
    const [sum, ...metrics] = missing.Metrics;
    expect(sum.Expression).toBe('FILL(healthy, 0) + FILL(unhealthy, 0)');
    expect(metrics.map((m) => [m.MetricStat.Metric.MetricName, m.MetricStat.Period])).toEqual([
      ['payment_gateway_healthy', 26 * 3600], ['payment_gateway_unhealthy', 26 * 3600],
    ]);
  });

  it('lists the gateway alarms on the overview page only while the check is deployed', () => {
    expect(overviewAlarmNames({}, {}, false)).not.toEqual(expect.arrayContaining(['payment_gateway_unhealthy']));
    expect(overviewAlarmNames({}, {}, false)).not.toEqual(expect.arrayContaining(['payment_gateway_check_missing']));
    expect(overviewAlarmNames({}, {}, true)).toEqual(expect.arrayContaining(['payment_gateway_unhealthy', 'payment_gateway_check_missing']));
  });

  it('reads only the admin and public merchant id and payments passcode secrets', () => {
    const statements = propertiesOf(template, 'AWS::IAM::Policy').flatMap((p) => p.PolicyDocument.Statement);
    const secretsRead = statements.filter((s) => s.Action === 'secretsmanager:GetSecretValue')
      .flatMap((s) => s.Resource).map((r) => renderTokens(r).replace(/^.*:secret:/, ''));
    expect(secretsRead).toEqual([
      `${ADMIN_SECRETS}/merchantId*`, `${ADMIN_SECRETS}/paymentsApiPasscode*`,
      `${PUBLIC_SECRETS}/merchantId*`, `${PUBLIC_SECRETS}/paymentsApiPasscode*`,
    ]);
  });

  it('takes a threshold for the unhealthy alarm from eventAlarms', () => {
    const { template: configured } = synth({ eventAlarms: { payment_gateway_unhealthy: 3 } });
    expect(alarm(configured, 'payment_gateway_unhealthy').Threshold).toBe(3);
  });
});

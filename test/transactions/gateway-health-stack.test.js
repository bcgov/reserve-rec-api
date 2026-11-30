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

const ALERT_TOPIC = 'arn:aws:sns:ca-central-1:111111111111:ops-alerts';
const SECRETS = '/reserveRecApi/test/publicApiStack';

function synth(props = {}) {
  const stack = testStack();
  const check = new PaymentGatewayHealthConstruct(stack, 'Health', {
    functionName: 'ReserveRecApi-Test-PublicApiStack-PaymentGatewayHealth',
    environment: {
      MERCHANT_ID_SECRET: `${SECRETS}/merchantId`,
      PAYMENTS_API_SECRET: `${SECRETS}/paymentsApiPasscode`,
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

describe('PaymentGatewayHealthConstruct', () => {
  const { template, functionArn } = synth();

  it('runs the check on the configured schedule', () => {
    expect(propertiesOf(template, 'AWS::Events::Rule').map((r) => [r.ScheduleExpression, r.Targets.map((t) => t.Arn)])).toEqual([
      ['cron(0 13 * * ? *)', [functionArn]],
    ]);
  });

  it('emails the alert topic when the check logs payment_gateway_unhealthy', () => {
    expect(propertiesOf(template, 'AWS::CloudWatch::Alarm').map((a) => [a.AlarmName, a.Threshold, a.AlarmActions])).toEqual([
      ['ReserveRecApi-test-payment_gateway_unhealthy', 1, [ALERT_TOPIC]],
    ]);
  });

  it('reads only the merchant id and payments passcode secrets', () => {
    const statements = propertiesOf(template, 'AWS::IAM::Policy').flatMap((p) => p.PolicyDocument.Statement);
    const secretsRead = statements.filter((s) => s.Action === 'secretsmanager:GetSecretValue')
      .flatMap((s) => s.Resource).map((r) => renderTokens(r).replace(/^.*:secret:/, ''));
    expect(secretsRead).toEqual([`${SECRETS}/merchantId*`, `${SECRETS}/paymentsApiPasscode*`]);
  });

  it('takes a threshold for the unhealthy alarm from eventAlarms', () => {
    const { template: configured } = synth({ eventAlarms: { payment_gateway_unhealthy: 3 } });
    expect(propertiesOf(configured, 'AWS::CloudWatch::Alarm').map((a) => a.Threshold)).toEqual([3]);
  });
});

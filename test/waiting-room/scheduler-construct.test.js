'use strict';

const apigw = require('aws-cdk-lib/aws-apigateway');
const lambda = require('aws-cdk-lib/aws-lambda');
const sns = require('aws-cdk-lib/aws-sns');
const { Template, Match } = require('aws-cdk-lib/assertions');

jest.mock('aws-cdk-lib/aws-lambda-nodejs', () => require('../helpers/cdkConstruct').nodejsFunctionMock());

const { AdminWaitingRoomConstruct } = require('../../src/handlers/waiting-room/admin/constructs');
const { testStack, appScopeStub } = require('../helpers/cdkConstruct');

function build(viewerProps) {
  const stack = testStack();
  stack.appScope = appScopeStub(stack);
  const authFn = new lambda.Function(stack, 'AuthFn', { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.handler', code: lambda.Code.fromInline('x') });
  const construct = new AdminWaitingRoomConstruct(stack, 'WaitingRoomAdmin', {
    api: new apigw.RestApi(stack, 'Api'),
    authorizer: new apigw.RequestAuthorizer(stack, 'Authorizer', { handler: authFn, identitySources: [apigw.IdentitySource.header('Authorization')] }),
    layers: [lambda.LayerVersion.fromLayerVersionArn(stack, 'Base', 'arn:aws:lambda:ca-central-1:111111111111:layer:base:1')],
    environment: {},
    waitingRoomTableName: 'WrTable',
    waitingRoomTableArn: 'arn:aws:dynamodb:ca-central-1:111111111111:table/WrTable',
    ...viewerProps,
    webSocketApiId: 'ws123',
    alarmTopic: sns.Topic.fromTopicArn(stack, 'Ops', 'arn:aws:sns:ca-central-1:111111111111:ops'),
  });
  return { stack, construct, template: Template.fromStack(stack) };
}

describe('WrMode2Scheduler', () => {
  let template;
  let schedulerId;

  beforeAll(() => {
    let stack;
    let construct;
    ({ stack, construct, template } = build({ viewerFunctionName: 'viewer' }));
    schedulerId = stack.getLogicalId(construct.mode2SchedulerFunction.node.defaultChild);
  });

  it('runs every minute, one at a time, with time to push to a long queue', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(1 minute)',
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [schedulerId, 'Arn'] } })],
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'TestStack-WrMode2Scheduler',
      ReservedConcurrentExecutions: 1,
      Timeout: 120,
      Environment: { Variables: Match.objectLike({ VIEWER_FUNCTION_NAME: 'viewer', MODE2_METRIC_NAMESPACE: 'ReserveRecApi/test/Mode2Scheduler' }) },
    });
  });

  it.each([
    ['a failed run', { MetricName: 'FailedRun', Namespace: 'ReserveRecApi/test/Mode2Scheduler', ComparisonOperator: 'GreaterThanOrEqualToThreshold' }],
    ['a crash', { MetricName: 'Errors', ComparisonOperator: 'GreaterThanOrEqualToThreshold' }],
    ['the runner not running', { MetricName: 'Invocations', ComparisonOperator: 'LessThanThreshold', TreatMissingData: 'breaching' }],
  ])('alarms the ops topic on %s', (_name, props) => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      ...props,
      Threshold: 1,
      AlarmActions: ['arn:aws:sns:ca-central-1:111111111111:ops'],
    });
  });
});

describe('backcountry Mode 2 switch', () => {
  it('gives the toggle and the scheduler the backcountry function and the CloudFront grant, with no day-use function', () => {
    const { stack, construct, template } = build({ backcountryViewerFunctionName: 'bc-viewer' });
    for (const [name, fn] of [['WrAdminToggleMode2', construct.toggleMode2Function], ['WrMode2Scheduler', construct.mode2SchedulerFunction]]) {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: `TestStack-${name}`,
        Environment: { Variables: Match.objectLike({ BACKCOUNTRY_VIEWER_FUNCTION_NAME: 'bc-viewer', VIEWER_FUNCTION_NAME: '' }) },
      });
      template.hasResourceProperties('AWS::IAM::Policy', {
        Roles: [{ Ref: stack.getLogicalId(fn.role.node.defaultChild) }],
        PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: Match.arrayWith(['cloudfront:PublishFunction']) })]) },
      });
    }
  });
});

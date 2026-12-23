'use strict';

const { LambdaConstruct } = require('../../../../lib/helpers/base-lambda');
const { NodejsFunction, LogLevel } = require('aws-cdk-lib/aws-lambda-nodejs');
const lambda = require('aws-cdk-lib/aws-lambda');
const iam = require('aws-cdk-lib/aws-iam');
const apigw = require('aws-cdk-lib/aws-apigateway');
const cloudwatch = require('aws-cdk-lib/aws-cloudwatch');
const { SnsAction } = require('aws-cdk-lib/aws-cloudwatch-actions');
const events = require('aws-cdk-lib/aws-events');
const targets = require('aws-cdk-lib/aws-events-targets');
const { Duration, Stack } = require('aws-cdk-lib');
const path = require('path');
const { alarmName, eventMetricNamespace } = require('../../../../lib/helpers/event-metrics');
const { grantRealtimePublish } = require('../../../../lib/admin-realtime-stack/admin-realtime-stack');

const DEFAULT_NODE_RUNTIME = lambda.Runtime.NODEJS_22_X;

const defaults = {
  resources: {
    listQueuesFunction: { name: 'WrAdminListQueues' },
    createQueuesFunction: { name: 'WrAdminCreateQueues' },
    closeQueueFunction: { name: 'WrAdminCloseQueue' },
    deleteQueueFunction: { name: 'WrAdminDeleteQueue' },
    queueMetricsFunction: { name: 'WrAdminQueueMetrics' },
    toggleMode2Function: { name: 'WrAdminToggleMode2' },
    releaseMode2Function: { name: 'WrAdminReleaseMode2' },
    mode2SchedulesFunction: { name: 'WrAdminMode2Schedules' },
    mode2SchedulerFunction: { name: 'WrMode2Scheduler' },
  },
};

class AdminWaitingRoomConstruct extends LambdaConstruct {
  constructor(scope, id, props) {
    super(scope, id, { ...props, defaults });

    const {
      waitingRoomTableName, waitingRoomTableArn, viewerFunctionName, frontDoorViewerFunctionName,
      backcountryViewerFunctionName, releaseLambdaArn, wsManagementEndpoint, webSocketApiId, alarmTopic,
    } = props;

    const handlerDir = path.join(__dirname);
    const sharedEnv = {
      ...this.resolveEnvironment(),
      WAITING_ROOM_TABLE_NAME: waitingRoomTableName,
      ...(wsManagementEndpoint ? { WEBSOCKET_MANAGEMENT_ENDPOINT: wsManagementEndpoint } : {}),
    };

    // Helper: create a NodejsFunction for a waiting-room admin handler
    const makeAdminFn = (resourceKey, filename, extraEnv = {}, fnProps = {}) => {
      const fnId = this.getResourceId(resourceKey);
      const fn = new NodejsFunction(scope, fnId, {
        runtime: DEFAULT_NODE_RUNTIME,
        entry: path.join(handlerDir, filename),
        handler: 'handler',
        bundling: { externalModules: ['aws-sdk', '/opt/*'], logLevel: LogLevel.ERROR },
        layers: this.resolveLayers(),
        environment: { ...sharedEnv, ...extraEnv },
        memorySize: 256,
        timeout: Duration.seconds(30),
        functionName: fnId,
        ...fnProps,
      });
      // Grant DynamoDB access to waiting room table
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: [
          'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem',
          'dynamodb:DeleteItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:BatchWriteItem',
        ],
        resources: [waitingRoomTableArn, `${waitingRoomTableArn}/index/*`],
      }));
      return fn;
    };

    // ── Lambda functions ────────────────────────────────────────────────────────

    this.listQueuesFunction = makeAdminFn('listQueuesFunction', 'list-queues.js');
    this.createQueuesFunction = makeAdminFn('createQueuesFunction', 'create-queues.js');
    grantRealtimePublish(this.createQueuesFunction);

    // Pushing queueClosed over the websocket fails with AccessDenied without this,
    // and callers only log that at debug (see waiting-room-stack.js's identical grant).
    const grantWsManageConnections = (fn) => {
      if (!webSocketApiId) return;
      const wsApiStack = Stack.of(scope);
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['execute-api:ManageConnections'],
        resources: [`arn:aws:execute-api:${wsApiStack.region}:${wsApiStack.account}:${webSocketApiId}/*`],
      }));
    };

    this.closeQueueFunction = makeAdminFn('closeQueueFunction', 'close-queue.js');
    grantWsManageConnections(this.closeQueueFunction);
    grantRealtimePublish(this.closeQueueFunction);

    this.deleteQueueFunction = makeAdminFn('deleteQueueFunction', 'delete-queue.js');
    grantRealtimePublish(this.deleteQueueFunction);
    this.queueMetricsFunction = makeAdminFn('queueMetricsFunction', 'queue-metrics.js');

    // Mode 2 on/off (utils/mode2.js) publishes the viewer functions and pushes
    // queueClosed, so every Lambda that calls it needs this env and these grants.
    const mode2Env = {
      VIEWER_FUNCTION_NAME: viewerFunctionName || '',
      // Front door /dayuse* fn — carries the SPA fallback, so the toggle publishes
      // gate+fallback / fallback-only code to it (empty = no front door in this env).
      FRONT_DOOR_VIEWER_FUNCTION_NAME: frontDoorViewerFunctionName || '',
      // Front door /backcountry* fn, backcountry's own Mode 2 gate (empty = backcountry Mode 2 answers 503).
      BACKCOUNTRY_VIEWER_FUNCTION_NAME: backcountryViewerFunctionName || '',
    };
    const grantMode2Switch = (fn) => {
      grantWsManageConnections(fn);
      grantRealtimePublish(fn);
      if (viewerFunctionName || frontDoorViewerFunctionName || backcountryViewerFunctionName) {
        fn.addToRolePolicy(new iam.PolicyStatement({
          actions: [
            'cloudfront:GetFunction',
            'cloudfront:UpdateFunction',
            'cloudfront:PublishFunction',
          ],
          resources: ['*'], // CloudFront functions don't support resource-level ARN conditions
        }));
      }
    };

    this.toggleMode2Function = makeAdminFn('toggleMode2Function', 'toggle-mode2.js', mode2Env);
    grantMode2Switch(this.toggleMode2Function);

    this.mode2SchedulesFunction = makeAdminFn('mode2SchedulesFunction', 'mode2-schedules.js');
    grantRealtimePublish(this.mode2SchedulesFunction);

    // The scheduler is what turns Mode 2 off, so it alarms when it fails, crashes or stops running.
    const metricNamespace = eventMetricNamespace(Stack.of(scope).getDeploymentName());
    this.mode2SchedulerFunction = makeAdminFn('mode2SchedulerFunction', 'mode2-scheduler.js', {
      ...mode2Env,
      MODE2_METRIC_NAMESPACE: `${metricNamespace}/Mode2Scheduler`,
    }, {
      // Turning off pushes to every waiting connection one at a time.
      timeout: Duration.seconds(120),
      reservedConcurrentExecutions: 1,
    });
    grantMode2Switch(this.mode2SchedulerFunction);
    new events.Rule(scope, `${this.getResourceId('mode2SchedulerFunction')}-Cron`, {
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(this.mode2SchedulerFunction)],
    });

    const schedulerAlarms = [
      new cloudwatch.Metric({
        namespace: `${metricNamespace}/Mode2Scheduler`,
        metricName: 'FailedRun',
        statistic: 'Sum',
        period: Duration.minutes(5),
      }).createAlarm(scope, 'Mode2SchedulerFailedRunAlarm', {
        alarmName: alarmName(metricNamespace, 'mode2_scheduler_failed_run'),
        alarmDescription: 'The Mode 2 scheduler could not turn Mode 2 on within 15 minutes of a schedule\'s on time, '
          + 'or could not turn it off 15 minutes after its end time. Check the WrMode2Scheduler logs and the admin page.',
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      this.mode2SchedulerFunction.metricErrors({ period: Duration.minutes(5) }).createAlarm(scope, 'Mode2SchedulerErrorsAlarm', {
        alarmName: alarmName(metricNamespace, 'mode2_scheduler_errors'),
        alarmDescription: 'The Mode 2 scheduler crashed. Mode 2 may not turn on or off on time. Check the WrMode2Scheduler logs.',
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      this.mode2SchedulerFunction.metricInvocations({ period: Duration.minutes(5) }).createAlarm(scope, 'Mode2SchedulerMissingAlarm', {
        alarmName: alarmName(metricNamespace, 'mode2_scheduler_missing'),
        alarmDescription: 'The Mode 2 scheduler did not run in 5 minutes, so Mode 2 will not turn on or off by itself. '
          + 'Check its EventBridge rule and reserved concurrency.',
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      }),
    ];
    if (alarmTopic) schedulerAlarms.forEach(alarm => alarm.addAlarmAction(new SnsAction(alarmTopic)));

    this.releaseMode2Function = makeAdminFn('releaseMode2Function', 'release-mode2.js', {
      RELEASE_LAMBDA_ARN: releaseLambdaArn || '',
    });

    // release-mode2 needs to invoke the Release Lambda
    if (releaseLambdaArn) {
      this.releaseMode2Function.addToRolePolicy(new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [releaseLambdaArn],
      }));
    }

    // ── API routes ──────────────────────────────────────────────────────────────
    const api = this.resolveApi();
    const authorizer = this.resolveAuthorizer();
    const authOptions = {
      authorizationType: apigw.AuthorizationType.CUSTOM,
      authorizer,
    };

    // /waiting-room
    const wrResource = api.root.addResource('waiting-room');

    // /waiting-room/queues
    const queuesResource = wrResource.addResource('queues');
    queuesResource.addMethod('GET', new apigw.LambdaIntegration(this.listQueuesFunction), authOptions);
    queuesResource.addMethod('POST', new apigw.LambdaIntegration(this.createQueuesFunction), authOptions);

    // /waiting-room/queues/{queueId}
    const queueResource = queuesResource.addResource('{queueId}');
    queueResource.addMethod('DELETE', new apigw.LambdaIntegration(this.deleteQueueFunction), authOptions);

    // /waiting-room/queues/{queueId}/close
    const closeResource = queueResource.addResource('close');
    closeResource.addMethod('POST', new apigw.LambdaIntegration(this.closeQueueFunction), authOptions);

    // /waiting-room/queues/{queueId}/metrics
    const metricsResource = queueResource.addResource('metrics');
    metricsResource.addMethod('GET', new apigw.LambdaIntegration(this.queueMetricsFunction), authOptions);

    // /waiting-room/mode2
    const mode2Resource = wrResource.addResource('mode2');
    mode2Resource.addMethod('POST', new apigw.LambdaIntegration(this.toggleMode2Function), authOptions);

    // /waiting-room/mode2/release
    const mode2ReleaseResource = mode2Resource.addResource('release');
    mode2ReleaseResource.addMethod('POST', new apigw.LambdaIntegration(this.releaseMode2Function), authOptions);

    // /waiting-room/mode2/schedules and /{scheduleId}
    const schedulesResource = mode2Resource.addResource('schedules');
    const schedulesIntegration = new apigw.LambdaIntegration(this.mode2SchedulesFunction);
    schedulesResource.addMethod('GET', schedulesIntegration, authOptions);
    schedulesResource.addMethod('POST', schedulesIntegration, authOptions);
    const scheduleResource = schedulesResource.addResource('{scheduleId}');
    scheduleResource.addMethod('PUT', schedulesIntegration, authOptions);
    scheduleResource.addMethod('DELETE', schedulesIntegration, authOptions);

    this.addCorsPreflightForResources([
      wrResource,
      queuesResource,
      queueResource,
      closeResource,
      metricsResource,
      mode2Resource,
      mode2ReleaseResource,
      schedulesResource,
      scheduleResource,
    ]);
  }
}

module.exports = { AdminWaitingRoomConstruct };

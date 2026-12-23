const { RemovalPolicy } = require('aws-cdk-lib');
const { Key } = require('aws-cdk-lib/aws-kms');
const { StackPrimer } = require("../helpers/stack-primer");
const { logger } = require("../helpers/utils");
const { BaseLayerConstruct, AwsUtilsLayerConstruct } = require("../../src/layers/constructs");
const { BaseStack } = require('../helpers/base-stack');
const lambda = require('aws-cdk-lib/aws-lambda');
const apigw = require('aws-cdk-lib/aws-apigateway');
const iam = require('aws-cdk-lib/aws-iam');
const sns = require('aws-cdk-lib/aws-sns');
const subscriptions = require('aws-cdk-lib/aws-sns-subscriptions');
const { NodejsFunction } = require('aws-cdk-lib/aws-lambda-nodejs');
const path = require('path');
const { DEFAULT_SES_FROM_EMAIL } = require('../email-dispatch-stack/email-dispatch-stack');

const defaults = {
  description: 'Core stack providing critical and shared resources such as Lambda layers, KMS key, and API Gateway logging role for the Reserve Recreation APIs.',
  constructs: {
    baseLayer: {
      name: 'BaseLayer',
    },
    awsUtilsLayer: {
      name: 'AwsUtilsLayer',
    },
    kmsKey: {
      name: 'KmsKey',
    },
    adminApiLoggingRole: {
      name: 'AdminApiLoggingRole',
    },
    apiLoggingAccount: {
      name: 'ApiLoggingAccount',
    },
    opsAlertTopic: {
      name: 'OpsAlertTopic',
    },
    opsAlertEmailFunction: {
      name: 'OpsAlertEmailFunction',
    },
  },
  config: {
    defaultTimezone: 'America/Vancouver',
    logLevel: process.env.LOG_LEVEL || 'info',
    defaultRefDataTableName: 'ReserveRecApi-Local-ReferenceDataTable',
    defaultAuditTableName: 'ReserveRecApi-Local-AuditTable',
    kmsKeyRemovalPolicyDestroy: true,
    kmsKeyAlias: null,
    opensearchAuditIndexName: 'audit-index',
    opensearchTransactionalDataIndexName: 'transactional-data-index',
    opensearchUserIndexName: 'user-index',
    opensearchDomainEndpoint: '',
    opensearchReferenceDataIndexName: 'reference-data-index',
    // Note: These SSM paths will be dynamically set during stack creation to match deployment environment
    publicDomainNameSSMPath: null,
    adminDomainNameSSMPath: null,
    adminAlteredDomainNameSSMPath: null,
    emailQueueUrlSSMPath: null,
    // No dynamic fallback — set in SSM config only for environments with a deployed front door.
    frontDoorViewerFnNameSSMPath: null,
    // Same, for the front door's /backcountry* fn; unset, backcountry Mode 2 answers 503.
    backcountryViewerFnNameSSMPath: null,
    sesFromEmail: DEFAULT_SES_FROM_EMAIL,
    opsAlertEmails: [],
  }
};

async function createCoreStack(scope, stackKey) {
  try {
    const primer = new StackPrimer(scope, stackKey, defaults);
    await primer.prime();
    return new CoreStack(scope, primer);
  } catch (error) {
    throw new Error(`Error creating Core Stack: ${error}`);
  }
}

class CoreStack extends BaseStack {
  constructor(scope, primer) {
    super(scope, primer, defaults);

    logger.info(`Creating Core Stack: ${this.stackId}`);

    // Default the dynamic SSM paths from the deployment environment, but let the
    // stack's SSM config override them — these previously clobbered any configured
    // value, which made it impossible to repoint (e.g. publicDomainNameSSMPath at
    // the front door's publicFrontendBase export, reserve-rec-api#207).
    const deploymentName = scope.getDeploymentName();
    if (!this.getConfigValue('publicDomainNameSSMPath')) {
      this.setConfigValue('publicDomainNameSSMPath', `/reserveRecPublic/${deploymentName}/distributionStack/distributionDomainName`);
    }
    if (!this.getConfigValue('adminDomainNameSSMPath')) {
      this.setConfigValue('adminDomainNameSSMPath', `/reserveRecAdmin/${deploymentName}/distributionStack/distributionDomainName`);
    }
    // adminFrontendBase is the vanity host when the admin distribution has one,
    // else its *.cloudfront.net name. It is the only admin host export that exists
    // in every environment (bcgov/reserve-rec-public#854).
    if (!this.getConfigValue('adminAlteredDomainNameSSMPath')) {
      this.setConfigValue('adminAlteredDomainNameSSMPath', `/reserveRecAdmin/${deploymentName}/distributionStack/adminFrontendBase`);
    }
    if (!this.getConfigValue('emailQueueUrlSSMPath')) {
      this.setConfigValue('emailQueueUrlSSMPath', `/reserveRecApi/${deploymentName}/emailDispatchStack/emailQueueUrl`)
    }
    if (!this.getConfigValue('waitingRoomViewerFnNameSSMPath')) {
      this.setConfigValue('waitingRoomViewerFnNameSSMPath', `/reserveRecPublic/${deploymentName}/distributionStack/waitingRoomViewerFnName`);
    }

    // Create the Base Lambda Layer

    this.baseLayerConstruct = new BaseLayerConstruct(this, this.getConstructId('baseLayer'), {
      environment: {
        ...process.env,
        DEFAULT_TIMEZONE: this.getConfigValue('defaultTimezone'),
        LOG_LEVEL: this.getConfigValue('logLevel'),
      }
    });

    // Create the AWS Utils Lambda Layer
    this.awsUtilsLayerConstruct = new AwsUtilsLayerConstruct(this, this.getConstructId('awsUtilsLayer'), {
      environment: {
        ...process.env,
        LOG_LEVEL: this.getConfigValue('logLevel'),
        REFERENCE_DATA_TABLE_NAME: this.getConfigValue('defaultRefDataTableName'),
        AUDIT_TABLE_NAME: this.getConfigValue('defaultAuditTableName'),
        OPENSEARCH_AUDIT_INDEX_NAME: this.getConfigValue('opensearchAuditIndexName') || 'audit-index',
        OPENSEARCH_TRANSACTIONAL_DATA_INDEX_NAME: this.getConfigValue('opensearchTransactionalDataIndexName') || 'transactional-data-index',
        OPENSEARCH_USER_INDEX_NAME: this.getConfigValue('opensearchUserIndexName') || 'user-index',
        OPENSEARCH_DOMAIN_ENDPOINT: this.getConfigValue('opensearchDomainEndpoint'),
        OPENSEARCH_REFERENCE_DATA_INDEX_NAME: this.getConfigValue('opensearchReferenceDataIndexName') || 'reference-data-index',
      }
    });

    // Create KMS Key
    if (this.getConfigValue('kmsKeyAlias')) {
      // A key already exists and we are just importing it.
      this.kmsKey = Key.fromLookup(this, this.getConstructId('kmsKey'), {
        aliasName: this.getConfigValue('kmsKeyAlias')  // Should be like 'alias/my-key'
      });
    } else {
      // Create a new key
      this.kmsKey = new Key(this, this.getConstructId('kmsKey'), {
        enableKeyRotation: true,
        alias: this.getConstructId('kmsKey'),
        description: `KMS Key for ${this.stackId}`,
        removalPolicy: this.getConfigValue('kmsKeyRemovalPolicyDestroy') ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      });

    }

    // Create API logging role
    this.apiLoggingRole = new iam.Role(this, this.getConstructId('adminApiLoggingRole'), {
      roleName: this.getConstructId('adminApiLoggingRole'),
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonAPIGatewayPushToCloudWatchLogs')
      ]
    });

    // Register the role for API Gateway logging
    new apigw.CfnAccount(this, this.getConstructId('apiLoggingAccount'), {
      cloudWatchRoleArn: this.apiLoggingRole.roleArn
    });

    // Unencrypted: alarms can't publish under the AWS-managed SNS key, and the shared key may be imported.
    this.opsAlertTopic = new sns.Topic(this, this.getConstructId('opsAlertTopic'), {
      displayName: `${this.getAppName()} ${deploymentName} ops alerts`,
    });

    // Emails each alert to opsAlertEmails with SES.
    const sesFromEmail = this.getConfigValue('sesFromEmail');
    this.opsAlertEmailFunction = new NodejsFunction(this, this.getConstructId('opsAlertEmailFunction'), {
      functionName: `${this.getAppName()}-${deploymentName}-OpsAlertEmail`,
      entry: path.join(__dirname, '../../src/handlers/opsAlertEmail/index.js'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      bundling: { externalModules: ['aws-sdk', '/opt/*'] },
      environment: {
        DEPLOYMENT_NAME: deploymentName,
        SES_FROM_EMAIL: sesFromEmail,
        OPS_ALERT_EMAILS: [].concat(this.getConfigValue('opsAlertEmails') || []).join(','),
      },
      layers: [this.baseLayerConstruct.getLayer(), this.awsUtilsLayerConstruct.getLayer()],
    });
    this.opsAlertEmailFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendEmail'],
      resources: [this.formatArn({ service: 'ses', resource: 'identity', resourceName: sesFromEmail.split('@')[1] })],
    }));
    this.opsAlertTopic.addSubscription(new subscriptions.LambdaSubscription(this.opsAlertEmailFunction));

    // Export References

    // Base Layer ARN
    this.exportReference(this, 'baseLayerArn', this.baseLayerConstruct.getLayer().layerVersionArn, `ARN of the Base Lambda Layer in ${this.stackId}`);

    // AWS Utils Layer ARN
    this.exportReference(this, 'awsUtilsLayerArn', this.awsUtilsLayerConstruct.getLayer().layerVersionArn, `ARN of the AWS Utils Lambda Layer in ${this.stackId}`);

    // KMS Key ARN
    this.exportReference(this, 'kmsKeyArn', this.kmsKey.keyArn, `ARN of the KMS Key in ${this.stackId}`);

    // Ops Alert Topic ARN
    this.exportReference(this, 'opsAlertTopicArn', this.opsAlertTopic.topicArn, `ARN of the ops alert topic in ${this.stackId}`);

    // OpenSearch Reference Data Index Name
    this.exportReference(this, 'opensearchReferenceDataIndexName', this.getConfigValue('opensearchReferenceDataIndexName'), `Name of the OpenSearch Reference Data Index in ${this.stackId}`);

    // OpenSearch Booking Index Name
    this.exportReference(this, 'opensearchTransactionalDataIndexName', this.getConfigValue('opensearchTransactionalDataIndexName'), `Name of the OpenSearch Transactional Data Index in ${this.stackId}`);

    // OpenSearch User Index Name
    this.exportReference(this, 'opensearchUserIndexName', this.getConfigValue('opensearchUserIndexName'), `Name of the OpenSearch User Index in ${this.stackId}`);

    // Bind resolve functions to scope for other stacks to consume
    scope.resolveBaseLayer = this.resolveBaseLayer.bind(this);
    scope.resolveAwsUtilsLayer = this.resolveAwsUtilsLayer.bind(this);
    scope.resolveKmsKey = this.resolveKmsKey.bind(this);
    scope.resolveOpsAlertTopicArn = this.resolveOpsAlertTopicArn.bind(this);
    scope.resolveOpenSearchReferenceDataIndexName = this.resolveOpenSearchReferenceDataIndexName.bind(this);
    scope.resolveOpenSearchTransactionalDataIndexName = this.resolveOpenSearchTransactionalDataIndexName.bind(this);
    scope.resolveOpenSearchUserIndexName = this.resolveOpenSearchUserIndexName.bind(this);
    scope.resolveAdminDomainName = this.resolveAdminDomainName.bind(this);
    scope.resolveAdminAlteredDomainName = this.resolveAdminAlteredDomainName.bind(this);
    scope.resolvePublicDomainName = this.resolvePublicDomainName.bind(this);
    scope.resolvePublicWaitingRoomViewerFnName = this.resolvePublicWaitingRoomViewerFnName.bind(this);
    scope.resolveFrontDoorViewerFnName = this.resolveFrontDoorViewerFnName.bind(this);
    scope.resolveBackcountryViewerFnName = this.resolveBackcountryViewerFnName.bind(this);
    scope.resolveEmailQueueUrl = this.resolveEmailQueueUrl.bind(this);
  }

  resolveBaseLayer(consumerScope) {
    // Get SSM Value for baseLayerArn
    const layerArn = this.resolveReference(consumerScope, this.getExportSSMPath('baseLayerArn'));


    // Create baseLayer from import
    const baseLayer = lambda.LayerVersion.fromLayerVersionArn(consumerScope, `${this.getConstructId('baseLayer')}-imported`, layerArn);

    return baseLayer;
  }

  resolveAwsUtilsLayer(consumerScope) {
    // Get SSM Value for awsUtilsLayerArn
    const layerArn = this.resolveReference(consumerScope, this.getExportSSMPath('awsUtilsLayerArn'));

    // Create awsUtilsLayer from import
    const awsUtilsLayer = lambda.LayerVersion.fromLayerVersionArn(consumerScope, `${this.getConstructId('awsUtilsLayer')}-imported`, layerArn);

    return awsUtilsLayer;
  }

  resolveKmsKey(consumerScope) {
    // Get SSM Value for kmsKeyArn
    const keyArn = this.resolveReference(consumerScope, this.getExportSSMPath('kmsKeyArn'));

    // Create kmsKey from import
    const kmsKey = Key.fromKeyArn(consumerScope, `${this.getConstructId('kmsKey')}-imported`, keyArn);


    return kmsKey;
  }

  resolveOpsAlertTopicArn(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('opsAlertTopicArn'));
  }

  resolveOpenSearchReferenceDataIndexName(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('opensearchReferenceDataIndexName'));
  }

  resolveOpenSearchTransactionalDataIndexName(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('opensearchTransactionalDataIndexName'));
  }

  resolveOpenSearchUserIndexName(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('opensearchUserIndexName'));
  }

  // Gets the Domain for the admin site from SSM
  resolveAdminDomainName(consumerScope) {
    return this.resolveReference(consumerScope, this.getConfigValue('adminDomainNameSSMPath'));
  }

  // Get the altered domain (vanity url) for the admin site from SSM
  resolveAdminAlteredDomainName(consumerScope) {
    return this.resolveReference(consumerScope, this.getConfigValue('adminAlteredDomainNameSSMPath'));
  }

  // Gets the Domain for the public site from SSM
  resolvePublicDomainName(consumerScope) {
    return this.resolveReference(consumerScope, this.getConfigValue('publicDomainNameSSMPath'));
  }

  resolveEmailQueueUrl(consumerScope) {
    return this.resolveReference(consumerScope, this.getConfigValue('emailQueueUrlSSMPath'));
  }

  // Gets the Mode 2 CloudFront Function name exported by the public distribution stack.
  // Used by the admin API toggle-mode2 Lambda to call cloudfront:GetFunction/UpdateFunction/PublishFunction.
  resolvePublicWaitingRoomViewerFnName(consumerScope) {
    return this.resolveReference(consumerScope, this.getConfigValue('waitingRoomViewerFnNameSSMPath'));
  }

  // Gets the front door's /dayuse* viewer fn name (SPA fallback + Mode 2 gate target).
  // Only resolves when frontDoorViewerFnNameSSMPath is configured — environments without
  // a deployed front door return '' so the toggle Lambda skips that target.
  resolveFrontDoorViewerFnName(consumerScope) {
    const ssmPath = this.getConfigValue('frontDoorViewerFnNameSSMPath');
    return ssmPath ? this.resolveReference(consumerScope, ssmPath) : '';
  }

  // Gets the front door's /backcountry* viewer fn name, backcountry's Mode 2 gate target ('' when unconfigured).
  resolveBackcountryViewerFnName(consumerScope) {
    const ssmPath = this.getConfigValue('backcountryViewerFnNameSSMPath');
    return ssmPath ? this.resolveReference(consumerScope, ssmPath) : '';
  }

  // Getters for resources

  getBaseLayer() {
    return this.baseLayerConstruct.getLayer();
  };

  getAwsUtilsLayer() {
    return this.awsUtilsLayerConstruct.getLayer();
  }

  getKmsKey() {
    return this.kmsKey;
  }

}

module.exports = {
  createCoreStack
};
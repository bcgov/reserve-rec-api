/**
 * Public API Stack
 * 
 * This stack defines the Public API Gateway and associated Lambda functions 
 * or the Reserve Rec APIs.
 * 
 * For local development with SAM, the stack uses flat constructs instead of nested
 * stacks to avoid issues with referencing resources across nested stack boundaries
 * in a local environment. In an AWS deployment, it uses nested stacks to better
 * organize resources and reduce the number of resources in the root stack, it also
 * includes feature flags for selective deployment of different API areas.
 *
 */

const { Aws, RemovalPolicy } = require('aws-cdk-lib');
const apigw           = require('aws-cdk-lib/aws-apigateway');
const logs            = require('aws-cdk-lib/aws-logs');
const iam             = require('aws-cdk-lib/aws-iam');
const wafv2           = require('aws-cdk-lib/aws-wafv2');
const ssm             = require('aws-cdk-lib/aws-ssm');
const sns             = require('aws-cdk-lib/aws-sns');
const { logger }      = require("../helpers/utils");
const { StackPrimer } = require("../helpers/stack-primer");
const { BaseStack }   = require('../helpers/base-stack');
const { eventMetricNamespace, DEFAULT_EVENT_ALARMS, renameLegacyEvents } = require('../helpers/event-metrics');
const { settingsEnvironment } = require('../helpers/settings-params');
const { addOverviewDashboard, addBookingsDashboard } = require('../helpers/dashboards');
const { PublicSearchLambda } = require("../../src/handlers/search/constructs")

// Flat constructs used only for local/SAM development
const { PublicConfigLambdas }                    = require('../../src/handlers/config/constructs');
const { PublicBookingsConstruct }                = require('../../src/handlers/bookings/constructs');
const { PublicFacilitiesConstruct }              = require('../../src/handlers/facilities/constructs');
const { PublicProductsConstruct }                = require('../../src/handlers/products/constructs');
const { ActivitiesConstruct }                    = require('../../src/handlers/activities/constructs');
const { GeozonesConstruct }                      = require('../../src/handlers/geozones/constructs');
const { PublicCollectionsConstruct }             = require('../../src/handlers/collections/constructs');
const { PublicMigrateConstruct }                 = require('../../src/handlers/migrate/constructs');
const { PublicProductDatesConstruct }            = require('../../src/handlers/productDates/constructs');
const {
  GATEWAY_CHECK_MISSING_ALARM, PaymentGatewayHealthConstruct, PublicTransactionsConstruct, reportingApiSecretEnv,
} = require('../../src/handlers/transactions/constructs');
const { PublicInventoryPoolsConstruct }          = require('../../src/handlers/inventoryPools/constructs');

// Nested stacks for each major domain area
const { PublicApiCoreNestedStack }               = require('./public-api-core-nested-stack/public-api-core-nested-stack');
const { PublicActivitiesNestedStack }            = require('./public-activities-nested-stack/public-activities-nested-stack');
const { PublicBookingsNestedStack }              = require('./public-bookings-nested-stack/public-bookings-nested-stack');
const { PublicConfigNestedStack }                = require('./public-config-nested-stack/public-config-nested-stack');
const { PublicFacilitiesNestedStack }            = require('./public-facilities-nested-stack/public-facilities-nested-stack');
const { PublicFeatureFlagsNestedStack }          = require('./public-feature-flags-nested-stack/public-feature-flags-nested-stack');
const { PublicGeozonesNestedStack }              = require('./public-geozones-nested-stack/public-geozones-nested-stack');
const { PublicInventoryPoolsNestedStack }        = require('./public-inventory-pools-nested-stack/public-inventory-pools-nested-stack');
const { PublicPingNestedStack }                  = require('./public-ping-nested-stack/public-ping-nested-stack');
const { PublicProductDatesNestedStack }          = require('./public-product-dates-nested-stack/public-product-dates-nested-stack');
const { PublicProductsNestedStack }              = require('./public-products-nested-stack/public-products-nested-stack');
const { PublicSearchNestedStack }                = require('./public-search-nested-stack/public-search-nested-stack');
const { PublicTransactionsNestedStack }          = require('./public-transactions-nested-stack/public-transactions-nested-stack');
const { PublicWaitingRoomNestedStack }           = require('./public-waiting-room-nested-stack/public-waiting-room-nested-stack');
const { PublicCollectionsNestedStack }           = require('./public-collections-nested-stack/public-collections-nested-stack');
const { PublicMigrateNestedStack }               = require('./public-migrate-nested-stack/public-migrate-nested-stack');

const defaults = {
  description: 'Public API stack providing a public API Gateway, authorization, and Lambda functions for the Reserve Recreation APIs.',
  constructs: {
    publicProductsConstruct:          { name: "PublicProductsConstruct" },
    publicBookingsConstruct:          { name: "PublicBookingsConstruct" },
    publicFacilitiesConstruct:        { name: "PublicFacilitiesConstruct" },
    publicProductDatesConstruct:      { name: "PublicProductDatesConstruct" },
    publicInventoryPoolsConstruct:    { name: "PublicInventoryPoolsConstruct" },
    activitiesConstruct:              { name: "ActivitiesConstruct" },
    geozonesConstruct:                { name: "GeozonesConstruct" },
    publicTransactionsConstruct:      { name: "PublicTransactionsConstruct" },
    collectionsConstruct:             { name: "PublicCollectionsConstruct" },
    migrateConstruct:                 { name: "PublicMigrateConstruct" },
    publicConfigLambdas:              { name: "PublicConfigLambdas" },

    publicActivitiesNestedStack:      { name: "PublicActivitiesNestedStack" },
    publicApiCoreNestedStack:         { name: "PublicApiCoreNestedStack" },
    publicConfigNestedStack:          { name: "PublicConfigNestedStack" },
    publicFeatureFlagsNestedStack:    { name: "PublicFeatureFlagsNestedStack" },
    publicPingNestedStack:            { name: "PublicPingNestedStack" },
    publicSearchNestedStack:          { name: "PublicSearchNestedStack" },
    publicSearchLambda:               { name: "PublicSearchLambda" },
    publicTransactionsNestedStack:    { name: "PublicTransactionsNestedStack" },
    bookingsNestedStack:              { name: "PublicBookingsNestedStack" },
    collectionsNestedStack:           { name: "PublicCollectionsNestedStack" },
    migrateNestedStack:               { name: "PublicMigrateNestedStack" },
    facilitiesNestedStack:            { name: "PublicFacilitiesNestedStack" },
    geozonesNestedStack:              { name: "PublicGeozonesNestedStack" },
    originVerifyWebAcl:               { name: "OriginVerifyWebAcl" },
    originVerifyWebAclAssociation:    { name: "OriginVerifyWebAclAssociation" },
    overviewDashboard:                { name: "OverviewDashboard" },
    paymentGatewayHealth:             { name: "PaymentGatewayHealth" },
    bookingsDashboard:                { name: "BookingsDashboard" },
    productDatesNestedStack:          { name: "PublicProductDatesNestedStack" },
    productsNestedStack:              { name: "PublicProductsNestedStack" },
    inventoryPoolsNestedStack:        { name: "PublicInventoryPoolsNestedStack" },
    waitingRoomNestedStack:           { name: "PublicWaitingRoomNestedStack" },
  },
  config: {
    corsPreflightAllowHeaders: [
      "Content-Type",
      "X-Amz-Date",
      "Authorization",
      "X-Api-Key",
      "X-Amz-Security-Token",
      "X-Id-Token",
    ],
    corsPreflightMaxAgeSeconds: 600,
    logLevel: process.env.LOG_LEVEL || 'info',
    publicApiStageName: 'api',
    inheritPublicUserPoolSettingsFromDeployment: 'true',
    publicUserPoolId: '',
    publicUserPoolClientId: '',
    tokenNetworkLimit: '',
    tokenNetworkWindowSeconds: '',
    tokenNetworkEnforce: 'false',
    opensearchReferenceDataIndexName: '',
    opensearchTransactionalIndexName: '',

    // Feature flags for selective deployment. These will allow you
    // to deploy the public API with only certain endpoints enabled, which can
    // be useful for sandbox environments or gradual rollout of new features
    enablePing: process.env.ENABLE_PING !== 'false',
    enableConfig: process.env.ENABLE_CONFIG !== 'false',
    enableSearch: process.env.ENABLE_SEARCH !== 'false',
    enableGeozones: process.env.ENABLE_GEOZONES !== 'false',
    enableFacilities: process.env.ENABLE_FACILITIES !== 'false',
    enableActivities: process.env.ENABLE_ACTIVITIES !== 'false',
    enableProducts: process.env.ENABLE_PRODUCTS !== 'false',
    enableBookings: process.env.ENABLE_BOOKINGS !== 'false',
    enablePublicTransactions: process.env.ENABLE_PUBLIC_TRANSACTIONS !== 'false',
    enableFeatureFlags: process.env.ENABLE_FEATURE_FLAGS !== 'false',
    enableProductDates: process.env.ENABLE_PRODUCT_DATES !== 'false',
    enableWaitingRoom: process.env.ENABLE_WAITING_ROOM !== 'false',
    enableCollections: process.env.ENABLE_COLLECTIONS !== 'false',
    enableInventoryPools: process.env.ENABLE_INVENTORY_POOLS !== 'false',
    enableMigrate: process.env.ENABLE_MIGRATE !== 'false',
    enablePaymentGatewayHealth: process.env.ENABLE_PAYMENT_GATEWAY_HEALTH !== 'false',

    // EventBridge schedule expression for the Worldline health check, in UTC.
    paymentGatewayHealthSchedule: 'cron(0 13 * * ? *)',
  },
  secrets: {
    merchantId: { name: "merchantId", },
    hashKey: { name: "hashKey", },
    paymentsApiPasscode: { name: "paymentsApiPasscode", },
    reportingApiPasscode: { name: "reportingApiPasscode", },
    qrSecretKey: { name: "qrSecretKey", },
  },
};

async function createPublicApiStack(scope, stackKey) {
  try {
    const primer = new StackPrimer(scope, stackKey, defaults);
    await primer.prime();
    return new PublicApiStack(scope, primer);
  } catch (error) {
    throw new Error(`Error creating Public Api Stack: ${error}`);
  }
}

class PublicApiStack extends BaseStack {
  constructor(scope, primer) {
    super(scope, primer, defaults);
    logger.info(`Creating Public API Stack: ${this.stackId}`);

    // SAM local development vs AWS deployment flag
    const isLocal = this.node.tryGetContext('@context') === 'local';

    // Resolve shared resources
    const baseLayer                       = scope.resolveBaseLayer(this);
    const awsUtilsLayer                   = scope.resolveAwsUtilsLayer(this);
    const opensearchDomainArn             = scope.resolveOpenSearchDomainArn(this);
    const openSearchDomainEndpoint        = scope.resolveOpenSearchDomainEndpoint(this);
    const referenceDataTableName          = scope.resolveRefDataTableName(this);
    const referenceDataTableArn           = scope.resolveRefDataTableArn(this)
    const transactionalDataTableName      = scope.resolveTransDataTableName(this);
    const refundRequestTopicArn           = scope.resolveRefundRequestTopicArn(this);
    const kmsKey                          = scope.resolveKmsKey(this);
    const emailQueueUrl                   = scope.resolveEmailQueueUrl(this);
    const emailQueueArn                   = scope.resolveEmailQueueArn(this);
    const smsReminderQueueUrl             = scope.resolveSmsReminderQueueUrl(this);
    const smsReminderQueueArn             = scope.resolveSmsReminderQueueArn(this);
    const adminAlteredFrontendDomain      = scope.resolveAdminAlteredDomainName(this);
    const publicFrontendDomain            = scope.resolvePublicDomainName(this);
    const inheritPublicUserPoolSettings   = this.getConfigValue('inheritPublicUserPoolSettingsFromDeployment') === 'true';
    const publicUserPoolId                = inheritPublicUserPoolSettings
                                            ? scope.resolvePublicUserPoolId(this)
                                            : this.getConfigValue('publicUserPoolId');
    const publicUserPoolArn               = `arn:${Aws.PARTITION}:cognito-idp:${Aws.REGION}:${Aws.ACCOUNT_ID}:userpool/${publicUserPoolId}`;

    // How the Authorizer determines User Pool settings:
    // If inheritPublicUserPoolSettingsFromDeployment is true, pull from the deployment stack
    // If false, use the values in config.publicUserPoolId and config.publicUserPoolClientId
    if (inheritPublicUserPoolSettings) {
      this.setConfigValue('publicUserPoolId', publicUserPoolId);
      this.setConfigValue('publicUserPoolClientId', scope.resolvePublicUserPoolClientId(this));
    }

    // Create the core API nested stack
    this.publicApiCoreNestedStack = new PublicApiCoreNestedStack(
      this,
      this.getConstructId('publicApiCoreNestedStack'),
      {
        corsPreflightAllowHeaders: this.getConfigValue('corsPreflightAllowHeaders'),
        corsPreflightMaxAgeSeconds: this.getConfigValue('corsPreflightMaxAgeSeconds'),
        publicApiStageName: this.getConfigValue('publicApiStageName'),
        logLevel: this.getConfigValue('logLevel'),
        publicUserPoolId: this.getConfigValue('publicUserPoolId'),
        publicUserPoolClientId: this.getConfigValue('publicUserPoolClientId'),
        tokenNetworkLimit: this.getConfigValue('tokenNetworkLimit'),
        tokenNetworkWindowSeconds: this.getConfigValue('tokenNetworkWindowSeconds'),
        tokenNetworkEnforce: this.getConfigValue('tokenNetworkEnforce'),
        opensearchDomainArn: opensearchDomainArn,
        baseLayer: baseLayer,
        awsUtilsLayer: awsUtilsLayer,
        appName: this.getAppName(),
        deploymentName: this.getDeploymentName(),
      },
    );

    // Get API identifiers from the core nested stack.
    // These are used to import the API into the other nested stacks without
    // creating CDK object references that consume root stack resources.
    const publicApiId = this.publicApiCoreNestedStack.getRestApiId();
    const publicApiRootResourceId = this.publicApiCoreNestedStack.getRootResourceId();

    // Ping API
    if (this.getConfigValue('enablePing')) {
      this.publicPingNestedStack = new PublicPingNestedStack(
        this,
        this.getConstructId('publicPingNestedStack'),
        {
          environment: {
            LOG_LEVEL: this.getConfigValue('logLevel'),
            API_NAME: this.publicApiCoreNestedStack.publicApi.physicalName,
          },
          layers: [baseLayer, awsUtilsLayer],
          restApiId: publicApiId,
          rootResourceId: publicApiRootResourceId,
        },
      );
    }

    // Public Config Getters
    if (this.getConfigValue('enableConfig')) {
      this.publicConfigNestedStack = new PublicConfigNestedStack(
        this,
        this.getConstructId('publicConfigNestedStack'),
        {
          layers: [baseLayer, awsUtilsLayer],
          restApiId: publicApiId,
          rootResourceId: publicApiRootResourceId,
        },
      );
    }

    // User migrate Lambda
    if (this.getConfigValue('enableMigrate')) {
      // Resolve the email claim table name and ARN, which are used for migration holds and claims
      const emailClaimTableName = scope.resolveEmailClaimTableName(this);
      const emailClaimTableArn = `arn:${Aws.PARTITION}:dynamodb:${Aws.REGION}:${Aws.ACCOUNT_ID}:table/${emailClaimTableName}`;
      const baseDeploymentName = scope.context?.DEPLOYMENT_NAME || this.getDeploymentName();
      const migrationTransactionalDataTableName = scope.isSandbox()
        ? this.resolveReference(
          this,
          `/${this.getAppName().charAt(0).toLowerCase()}${this.getAppName().slice(1)}/${baseDeploymentName}/transactionalDataStack/transactionalDataTableName`,
        )
        : transactionalDataTableName;
      const migrationTransactionalDataTableArn = scope.isSandbox()
        ? this.resolveReference(
          this,
          `/${this.getAppName().charAt(0).toLowerCase()}${this.getAppName().slice(1)}/${baseDeploymentName}/transactionalDataStack/transactionalDataTableArn`,
        )
        : scope.resolveTransDataTableArn(this);
      const migrateProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          TRANSACTIONAL_DATA_TABLE_NAME: migrationTransactionalDataTableName,
          CLAIM_TABLE_NAME: emailClaimTableName,
          PUBLIC_USER_POOL_ID: publicUserPoolId,
        },
        layers: [baseLayer, awsUtilsLayer],
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        emailQueueUrl,
        emailQueueArn,
        publicFrontendDomain,
        emailClaimTableName,
        emailClaimTableArn,
        publicUserPoolId,
        publicUserPoolArn,
        referenceDataTableArn,
        kmsKey,
        transactionalDataTableArn: migrationTransactionalDataTableArn,
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
      };

      if (isLocal) {
        this.migrateConstruct = new PublicMigrateConstruct(
          this,
          this.getConstructId('migrateConstruct'),
          migrateProps,
        );
      } else {
        this.migrateNestedStack = new PublicMigrateNestedStack(
          this,
          this.getConstructId('migrateNestedStack'),
          migrateProps,
        );
        this.migrateConstruct = this.migrateNestedStack.migrateConstruct;
      }
    }

    // Public OpenSearch Search Function
    if (this.getConfigValue('enableSearch')) {
      const searchEndpoint = `https://${openSearchDomainEndpoint}`;
      const searchProps = {
        opensearchDomainArn: opensearchDomainArn,
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          OPENSEARCH_DOMAIN_ENDPOINT: searchEndpoint,
          OPENSEARCH_REFERENCE_DATA_INDEX_NAME: this.getConfigValue('opensearchReferenceDataIndexName'),
          OPENSEARCH_TRANSACTIONAL_DATA_INDEX_NAME: this.getConfigValue('opensearchTransactionalIndexName'),
        },
        layers: [baseLayer, awsUtilsLayer],
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
      };

      if (isLocal) {
        this.publicSearchConstruct = new PublicSearchLambda(
          this,
          this.getConstructId('publicSearchLambda'),
          searchProps,
        );
      } else {
        this.publicSearchNestedStack = new PublicSearchNestedStack(
          this,
          this.getConstructId('publicSearchNestedStack'),
          searchProps,
        );
        this.publicSearchConstruct = this.publicSearchNestedStack.publicSearchConstruct;
      }
    }

    // Collections Lambdas
    if (this.getConfigValue('enableCollections')) {
      const collectionsProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        },
        layers: [baseLayer, awsUtilsLayer],
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
      };

      if (isLocal) {
        this.collectionsConstruct = new PublicCollectionsConstruct(
          this,
          this.getConstructId('collectionsConstruct'),
          collectionsProps,
        );
      } else {
        this.collectionsNestedStack = new PublicCollectionsNestedStack(
          this,
          this.getConstructId('collectionsNestedStack'),
          collectionsProps,
        );
        this.collectionsConstruct = this.collectionsNestedStack.collectionsConstruct;
      }
    }

    // Geozone Lambdas
    if (this.getConfigValue('enableGeozones')) {
      const geozonesProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        handlerPrefix: 'admin',
        publicRead: true,
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.geozonesConstruct = new GeozonesConstruct(
          this,
          this.getConstructId('geozonesConstruct'),
          geozonesProps,
        );
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.geozonesNestedStack = new PublicGeozonesNestedStack(
          this,
          this.getConstructId('geozonesNestedStack'),
          geozonesProps,
        );
        this.geozonesConstruct = this.geozonesNestedStack.geozonesConstruct;
      }
    }

    // Facilities Lambdas
    if (this.getConfigValue('enableFacilities')) {
      const facilitiesProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        handlerPrefix: 'public',
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.publicFacilitiesConstruct = new PublicFacilitiesConstruct(
          this,
          this.getConstructId('publicFacilitiesConstruct'),
          facilitiesProps,
        );
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.facilitiesNestedStack = new PublicFacilitiesNestedStack(
          this,
          this.getConstructId('facilitiesNestedStack'),
          facilitiesProps,
        );
        this.publicFacilitiesConstruct = this.facilitiesNestedStack.publicFacilitiesConstruct;
      }
    }

    // Activities Lambdas
    if (this.getConfigValue('enableActivities')) {
      const activitiesProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
          WAITING_ROOM_TABLE_NAME: scope.resolveWaitingRoomTableName(),
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        handlerPrefix: 'public',
        publicRead: true,
        waitingRoomTable: scope.getWaitingRoomTable(),
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.activitiesConstruct = new ActivitiesConstruct(
          this,
          this.getConstructId('activitiesConstruct'),
          activitiesProps,
        );
        scope.getWaitingRoomTable().grantReadData(this.activitiesConstruct.activitiesCollectionIdGetFunction);
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.publicActivitiesNestedStack = new PublicActivitiesNestedStack(
          this,
          this.getConstructId('publicActivitiesNestedStack'),
          activitiesProps,
        );
        this.activitiesConstruct = this.publicActivitiesNestedStack.activitiesConstruct;
      }
    }

    // Products Lambdas
    if (this.getConfigValue('enableProducts')) {
      const productsProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        handlerPrefix: 'public',
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.publicProductsConstruct = new PublicProductsConstruct(
          this,
          this.getConstructId('publicProductsConstruct'),
          productsProps,
        );
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.productsNestedStack = new PublicProductsNestedStack(
          this,
          this.getConstructId('productsNestedStack'),
          productsProps,
        );
        this.publicProductsConstruct = this.productsNestedStack.publicProductsConstruct;
      }
    }

    // Public inventory pool endpoint, but only used for products
    if (this.getConfigValue('enableProducts')) {
      const inventoryPoolsProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        },
        layers: [baseLayer, awsUtilsLayer],
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
      };

      if (isLocal) {
        this.publicInventoryPoolsConstruct = new PublicInventoryPoolsConstruct(
          this,
          this.getConstructId('publicInventoryPoolsConstruct'),
          inventoryPoolsProps,
        );
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.inventoryPoolsNestedStack = new PublicInventoryPoolsNestedStack(
          this,
          this.getConstructId('inventoryPoolsNestedStack'),
          inventoryPoolsProps,
        );
        this.publicInventoryPoolsConstruct = this.inventoryPoolsNestedStack.publicInventoryPoolsConstruct;
      }
    }

    // Bookings Lambdas
    if (this.getConfigValue('enableBookings')) {
      const bookingsProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
          TRANSACTIONAL_DATA_TABLE_NAME: transactionalDataTableName,
          QR_SECRET_KEY: this.getSecretValue('qrSecretKey'),
          ADMIN_ALTERED_FRONTEND_DOMAIN: adminAlteredFrontendDomain,
          // Base for user-facing links in booking emails (view/cancel buttons —
          // see bookings/methods.js). Host + path prefix, no scheme; behind the
          // front door this is e.g. dev-reserve.bcparks.ca/dayuse.
          PUBLIC_FRONTEND_DOMAIN: publicFrontendDomain,
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        handlerPrefix: 'public',
        kmsKey: kmsKey,
        eventAlarms: this.getConfigValue('eventAlarms'),
        // Pass the activities resource ID so the bookings nested stack
        // can import it via fromResourceAttributes()
        activitiesActivityIdResourceId: isLocal ? null : this.activitiesConstruct?.activitiesActivityIdResource?.resourceId,
        waitingRoomTableName: scope.resolveWaitingRoomTableName(),
        hmacSigningKeyArn: scope.resolveHmacSigningKeyArn(),
        smsReminderQueueUrl: smsReminderQueueUrl,
        smsReminderQueueArn: smsReminderQueueArn,
        emailQueueUrl: emailQueueUrl,
        emailQueueArn: emailQueueArn,
        waitingRoomTable: scope.getWaitingRoomTable(),
        hmacSigningKey: scope.getHmacSigningKey(),
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.publicBookingsConstruct = new PublicBookingsConstruct(
          this,
          this.getConstructId('publicBookingsConstruct'),
          bookingsProps,
        );
        // Add waiting room props to the booking POST Lambda
        this.publicBookingsConstruct.bookingsPostFunction.addEnvironment(
          'WAITING_ROOM_TABLE_NAME', scope.resolveWaitingRoomTableName()
        );
        this.publicBookingsConstruct.bookingsPostFunction.addEnvironment(
          'HMAC_SIGNING_KEY_ARN', scope.resolveHmacSigningKeyArn()
        );
        scope.getWaitingRoomTable().grantReadData(this.publicBookingsConstruct.bookingsPostFunction);
        scope.getHmacSigningKey().grantRead(this.publicBookingsConstruct.bookingsPostFunction);
        // Wire the email dispatch and SMS reminder queues to the booking-complete
        // Lambda. The confirmation SMS is dispatched at completion (not create),
        // so the SMS queue must be wired here.
        this.publicBookingsConstruct.bookingsCompleteFunction.addEnvironment(
          'SMS_REMINDER_QUEUE_URL', smsReminderQueueUrl
        );
        this.publicBookingsConstruct.bookingsCompleteFunction.addToRolePolicy(new iam.PolicyStatement({
          actions: ['sqs:SendMessage', 'sqs:GetQueueUrl'],
          resources: [smsReminderQueueArn],
        }));
        this.publicBookingsConstruct.bookingsCompleteFunction.addEnvironment(
          'EMAIL_QUEUE_URL', emailQueueUrl
        );
        this.publicBookingsConstruct.bookingsCompleteFunction.addToRolePolicy(new iam.PolicyStatement({
          actions: ['sqs:SendMessage', 'sqs:GetQueueUrl'],
          resources: [emailQueueArn],
        }));
        // The email queue is encrypted with the shared KMS key, so SendMessage
        // requires GenerateDataKey on that key as well.
        if (kmsKey) {
          this.publicBookingsConstruct.bookingsCompleteFunction.addToRolePolicy(new iam.PolicyStatement({
            actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
            resources: [kmsKey.keyArn],
          }));
        }
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.bookingsNestedStack = new PublicBookingsNestedStack(
          this,
          this.getConstructId('bookingsNestedStack'),
          {
            ...bookingsProps,
            holdSettings: settingsEnvironment(this, ['holdLimitsEnabled', 'holdLimits']),
            cancelSettings: settingsEnvironment(this, ['cancellationEmailEnabled']),
          },
        );
        this.publicBookingsConstruct = this.bookingsNestedStack.publicBookingsConstruct;
      }
    }

    const worldlineEnvironment = {
      MERCHANT_ID_SECRET: `/reserveRecApi/${this.getDeploymentName()}/publicApiStack/merchantId`,
      WORLDLINE_PAYMENT_API_URL: 'https://api.na.bambora.com/v1/payments',
      PAYMENTS_API_SECRET: `/reserveRecApi/${this.getDeploymentName()}/publicApiStack/paymentsApiPasscode`,
    };

    // Public Transactions Lambdas
    if (this.getConfigValue('enablePublicTransactions')) {
      const transactionsProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          TRANSACTIONAL_DATA_TABLE_NAME: transactionalDataTableName,
          HASH_KEY_SECRET: `/reserveRecApi/${this.getDeploymentName()}/publicApiStack/hashKey`,
          ...worldlineEnvironment,
          ...reportingApiSecretEnv(this),
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        refundRequestTopicArn: refundRequestTopicArn,
        kmsKey: kmsKey,
        emailQueueUrl: emailQueueUrl,
        emailQueueArn: emailQueueArn,
        smsReminderQueueUrl: smsReminderQueueUrl,
        smsReminderQueueArn: smsReminderQueueArn,
        handlerPrefix: 'public',
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.publicTransactionsConstruct = new PublicTransactionsConstruct(
          this,
          this.getConstructId('publicTransactionsConstruct'),
          transactionsProps,
        );
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.publicTransactionsNestedStack = new PublicTransactionsNestedStack(
          this,
          this.getConstructId('publicTransactionsNestedStack'),
          transactionsProps,
        );
        this.publicTransactionsConstruct = this.publicTransactionsNestedStack.publicTransactionsConstruct;
      }
    }

    // Not under enablePublicTransactions: that is off in deployed environments, and the check must run there.
    if (!isLocal && this.getConfigValue('enablePaymentGatewayHealth')) {
      this.paymentGatewayHealth = new PaymentGatewayHealthConstruct(this, this.getConstructId('paymentGatewayHealth'), {
        functionName: this.getConstructId('paymentGatewayHealth'),
        // Admin transactions take payments today and public ones at launch, so both sets are checked.
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          WORLDLINE_PAYMENT_API_URL: worldlineEnvironment.WORLDLINE_PAYMENT_API_URL,
          ADMIN_MERCHANT_ID_SECRET: `/reserveRecApi/${this.getDeploymentName()}/adminApiStack/merchantId`,
          ADMIN_PAYMENTS_API_SECRET: `/reserveRecApi/${this.getDeploymentName()}/adminApiStack/paymentsApiPasscode`,
          PUBLIC_MERCHANT_ID_SECRET: worldlineEnvironment.MERCHANT_ID_SECRET,
          PUBLIC_PAYMENTS_API_SECRET: worldlineEnvironment.PAYMENTS_API_SECRET,
        },
        layers: [baseLayer, awsUtilsLayer],
        schedule: this.getConfigValue('paymentGatewayHealthSchedule'),
        eventAlarms: this.getConfigValue('eventAlarms'),
        alarmTopic: sns.Topic.fromTopicArn(this, 'OpsAlertTopic', scope.resolveOpsAlertTopicArn(this)),
      });
    }

    // Feature Flags Lambdas
    if (this.getConfigValue('enableFeatureFlags')) {
      this.publicFeatureFlagsNestedStack = new PublicFeatureFlagsNestedStack(
        this,
        this.getConstructId('publicFeatureFlagsNestedStack'),
        {
          environment: {
            LOG_LEVEL: this.getConfigValue('logLevel'),
            REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
          },
          layers: [baseLayer, awsUtilsLayer],
          restApiId: publicApiId,
          rootResourceId: publicApiRootResourceId,
        },
      );
    }

    // ProductDates Lambdas
    if (this.getConfigValue('enableProductDates')) {
      const productDatesProps = {
        environment: {
          LOG_LEVEL: this.getConfigValue('logLevel'),
          REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        },
        layers: [baseLayer, awsUtilsLayer],
        // For local/SAM: pass the object. For nested: pass the imported API.
        api: isLocal ? this.publicApiCoreNestedStack.publicApi : null,
        authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
        restApiId: publicApiId,
        rootResourceId: publicApiRootResourceId,
        handlerPrefix: 'public',
      };

      // For local, use the flat construct for SAM compatibility.
      if (isLocal) {
        this.publicProductDatesConstruct = new PublicProductDatesConstruct(
          this,
          this.getConstructId('publicProductDatesConstruct'),
          productDatesProps,
        );
      } else {
        // For AWS deployments, use the nested stack to reduce resource count
        // in the root stack
        this.productDatesNestedStack = new PublicProductDatesNestedStack(
          this,
          this.getConstructId('productDatesNestedStack'),
          productDatesProps,
        );
        this.publicProductDatesConstruct = this.productDatesNestedStack.publicProductDatesConstruct;
      }
    }

    // Waiting Room API Lambdas — join + claim + heartbeat endpoints
    if (this.getConfigValue('enableWaitingRoom')) {
      this.waitingRoomNestedStack = new PublicWaitingRoomNestedStack(
        this,
        this.getConstructId('waitingRoomNestedStack'),
        {
          environment: {
            LOG_LEVEL: this.getConfigValue('logLevel'),
            WAITING_ROOM_TABLE_NAME: scope.resolveWaitingRoomTableName(),
            HMAC_SIGNING_KEY_ARN: scope.resolveHmacSigningKeyArn(),
            ADMISSION_TTL_MINUTES: '15',
            MAX_ADMISSION_MINUTES: '30',
            MAX_ENTRIES_PER_IP: '4',
            PUBLIC_USER_POOL_ID: publicUserPoolId,
            PUBLIC_USER_POOL_CLIENT_ID: this.getConfigValue('publicUserPoolClientId'),
          },
          layers: [baseLayer, awsUtilsLayer],
          restApiId: publicApiId,
          rootResourceId: publicApiRootResourceId,
          authorizer: this.publicApiCoreNestedStack.getAuthorizer(),
          waitingRoomTable: scope.getWaitingRoomTable(),
          hmacSigningKey: scope.getHmacSigningKey(),
        },
      );
    }

    // Ensure API redeployment when nested stacks are updated.
    // Since API Gateway Resources/Methods are now in nested stacks (not the root stack),
    // CDK doesn't automatically track their changes for redeployment.
    // We explicitly add dependencies so the deployment updates when spoke stacks change.
    const nestedStacks = [
      isLocal ? null : this.collectionsNestedStack,
      isLocal ? null : this.geozonesNestedStack,
      isLocal ? null : this.facilitiesNestedStack,
      isLocal ? null : this.publicActivitiesNestedStack,
      isLocal ? null : this.productsNestedStack,
      isLocal ? null : this.bookingsNestedStack,
      isLocal ? null : this.publicTransactionsNestedStack,
      isLocal ? null : this.productDatesNestedStack,
      isLocal ? null : this.inventoryPoolsNestedStack,
      isLocal ? null : this.migrateNestedStack,
      this.publicPingNestedStack,
      this.publicConfigNestedStack,
      this.publicSearchNestedStack,
      this.publicFeatureFlagsNestedStack,
      this.waitingRoomNestedStack,
    ].filter((stack) => stack !== null && stack !== undefined);

    // Create a unique deployment name using the current timestamp to force
    // redeployment when needed.
    const now = new Date().toISOString();

    const deployment = new apigw.Deployment(this, `Deployment-${now}`, {
      api: this.publicApiCoreNestedStack.publicApi,
    });

    // Add the dependencies to the deployment manually.
    // This tells CloudFormation to not run this deployment until all these
    // stacks are done and good to go.
    nestedStacks.forEach((nestedStack) => {
      if (nestedStack) {
        deployment.node.addDependency(nestedStack);
      }
    });

    // One structured line per request, which is what dashboards and alarms
    // read. Execution logging alone gives neither: it is per-method tracing,
    // not a queryable stream.
    const publicAccessLogs = new logs.LogGroup(this, 'PublicApiAccessLogs', {
      logGroupName: `/aws/apigateway/${this.getAppName()}-${this.getDeploymentName()}-public-access`,
      retention: logs.RetentionDays.TWO_YEARS,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Create the Stage attached to that deployment
    const stage = new apigw.Stage(this, 'PublicApiStage', {
      deployment: deployment,
      stageName: this.getConfigValue('publicApiStageName'),
      loggingLevel: apigw.MethodLoggingLevel.INFO,
      // Payload tracing writes full request and response bodies to CloudWatch,
      // which in production means personal data at two-year retention. The
      // access log below carries what is actually useful without the bodies.
      dataTraceEnabled: false,
      metricsEnabled: true,
      accessLogDestination: new apigw.LogGroupLogDestination(publicAccessLogs),
      accessLogFormat: apigw.AccessLogFormat.custom(JSON.stringify({
        requestId: apigw.AccessLogField.contextRequestId(),
        ip: apigw.AccessLogField.contextIdentitySourceIp(),
        // Set by the authorizer; 'guest' when the caller is unauthenticated.
        userId: apigw.AccessLogField.contextAuthorizer('userId'),
        requestTime: apigw.AccessLogField.contextRequestTime(),
        httpMethod: apigw.AccessLogField.contextHttpMethod(),
        // resourcePath keeps the template (/facilities/{collectionId}) while
        // path keeps the real one — the first groups, the second identifies
        // which facility, which is what busy-time analysis needs.
        resourcePath: apigw.AccessLogField.contextResourcePath(),
        path: apigw.AccessLogField.contextPath(),
        status: apigw.AccessLogField.contextStatus(),
        integrationStatus: apigw.AccessLogField.contextIntegrationStatus(),
        responseLatency: apigw.AccessLogField.contextResponseLatency(),
        integrationLatency: apigw.AccessLogField.contextIntegrationLatency(),
        userAgent: apigw.AccessLogField.contextIdentityUserAgent(),
        errorMessage: apigw.AccessLogField.contextErrorMessage(),
      })),
    });

    // Public Config Getters
    if (isLocal) {
      this.publicConfigLambdas = new PublicConfigLambdas(this, this.getConstructId('publicConfigLambdas'), {
        layers: [
          baseLayer,
          awsUtilsLayer
        ],
        api: this.publicApiCoreNestedStack.publicApi
      });
    }



    // WAF: enforce X-Origin-Verify header so only CloudFront can reach the API Gateway stage
    // Path uses reserveRecApi (camelCase) matching sandbox-setup.sh APP_NAME convention
    // Set ENABLE_ORIGIN_VERIFY_WAF=false to skip WAF deployment (e.g. sandbox local dev)
    if (process.env.ENABLE_ORIGIN_VERIFY_WAF !== 'false') {
      const originVerifySecretPath = `/reserveRecApi/${this.getDeploymentName()}/originVerifySecret`;
      const originVerifySecret = ssm.StringParameter.valueForStringParameter(this, originVerifySecretPath);

      const originVerifyWebAcl = new wafv2.CfnWebACL(this, this.getConstructId('originVerifyWebAcl'), {
        scope: 'REGIONAL',
        defaultAction: { allow: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `${this.getConstructId('originVerifyWebAcl')}Metrics`,
          sampledRequestsEnabled: true,
        },
        rules: [{
          name: 'RequireOriginVerifyHeader',
          priority: 0,
          statement: {
            notStatement: {
              statement: {
                byteMatchStatement: {
                  fieldToMatch: { singleHeader: { name: 'x-origin-verify' } },
                  positionalConstraint: 'EXACTLY',
                  searchString: originVerifySecret,
                  textTransformations: [{ priority: 0, type: 'NONE' }],
                },
              },
            },
          },
          action: { block: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'RequireOriginVerifyHeaderMetric',
            sampledRequestsEnabled: true,
          },
        }],
      });

      new wafv2.CfnWebACLAssociation(this, this.getConstructId('originVerifyWebAclAssociation'), {
        resourceArn: `arn:aws:apigateway:${this.region}::/restapis/${publicApiId}/stages/${stage.stageName}`,
        webAclArn: originVerifyWebAcl.attrArn,
      });
    }

    // The operations pages that read this API (lib/helpers/dashboards.js).
    // The overview lists both stacks' alarms by name; the identity stack's
    // thresholds are read from its config, not referenced.
    if (!isLocal) {
      const namespace = eventMetricNamespace(this.getDeploymentName());
      const api = { name: this.publicApiCoreNestedStack.publicApi.restApiName, stage: stage.stageName };
      const alarmNames = overviewAlarmNames(this.getConfigValue('eventAlarms'),
        scope.getStackByKey('publicIdentityStack')?.config?.eventAlarms, Boolean(this.paymentGatewayHealth));
      addOverviewDashboard(this, this.getConstructId('overviewDashboard'), namespace, api,
        `${this.getAppName()}-${this.getDeploymentName()}-`, alarmNames,
        scope.getStackByKey('publicIdentityStack').getConstructId('preSignUpFunction'));
      addBookingsDashboard(this, this.getConstructId('bookingsDashboard'), namespace, api);
    }

    // Export References

    // Public API ID
    this.exportReference(this, 'publicApiId', this.publicApiCoreNestedStack.getRestApiId(), `ID of the Public API Gateway in ${this.stackId}`);

    // Public API URL
    this.exportReference(this, 'publicApiUrl', stage.urlForPath('/'), `URL of the Public API Gateway in ${this.stackId}`);

    // Bind resolvers to app scope for other stacks to consume
    scope.resolvePublicApiId = this.resolvePublicApiId.bind(this);
    scope.resolvePublicApiUrl = this.resolvePublicApiUrl.bind(this);
  }

  getPublicApi() {
    return this.publicApiCoreNestedStack.publicApi;
  }

  // Resolve functions for resources
  resolvePublicApiId(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('publicApiId'));
  }

  resolvePublicApiUrl(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('publicApiUrl'));
  }

}

/** Alarms the overview page lists by name; the gateway check's exist only while it is deployed. */
function overviewAlarmNames(eventAlarms, identityEventAlarms, withGatewayHealth) {
  const names = [
    ...Object.keys({ ...DEFAULT_EVENT_ALARMS, ...eventAlarms }),
    ...Object.keys(renameLegacyEvents(identityEventAlarms)),
  ];
  return withGatewayHealth ? [...names, GATEWAY_CHECK_MISSING_ALARM] : names.filter((name) => name !== 'payment_gateway_unhealthy');
}

module.exports = {
  createPublicApiStack,
  overviewAlarmNames,
};

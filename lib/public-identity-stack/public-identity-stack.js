const { RemovalPolicy, Duration } = require('aws-cdk-lib');
const { logger } = require("../helpers/utils");
const cognito = require('aws-cdk-lib/aws-cognito');
const { StackPrimer } = require("../helpers/stack-primer");
const { BaseStack } = require('../helpers/base-stack');
const iam = require('aws-cdk-lib/aws-iam');
const lambda = require('aws-cdk-lib/aws-lambda');
const events = require('aws-cdk-lib/aws-events');
const logs = require('aws-cdk-lib/aws-logs');
const dynamodb = require('aws-cdk-lib/aws-dynamodb');
const { addEventMetrics, eventMetricNamespace } = require('../helpers/event-metrics');
const { settingsEnvironment } = require('../helpers/settings-params');
const { addAccountsDashboard } = require('../helpers/dashboards');
const targets = require('aws-cdk-lib/aws-events-targets');
const publicRoles = require('./public-roles.json');
const { buildVerificationEmail } = require('./verification-email');
const { addUserPoolWebAcl } = require('./user-pool-web-acl');

// Sign-in config (signInAliases) is immutable on an existing Cognito pool, so
// switching the public pool to email sign-in requires a NEW pool. Bump this
// version to force CloudFormation to create a fresh pool + domain (the old ones
// are removed per removalPolicy) instead of an illegal in-place update.
// Ref reserve-rec-public#561.
const PUBLIC_POOL_VERSION = 'v2';

// Load CSS file for Cognito User Pool UI customization
const fs = require('fs');
const path = require('path');
const cssPath = path.join(__dirname, 'cognito-ui-styling.css');
const userPoolStyling = fs.readFileSync(cssPath, 'utf8');

// Matches the existing log group retention; needed by the event metric
// filters (see lib/helpers/event-metrics.js).
const EVENT_LOG_RETENTION = logs.RetentionDays.TWO_YEARS;

const defaults = {
  description: 'Public Identity stack managing Cognito User Pool, Identity Pool, OIDC providers, and related IAM roles for public access to the Reserve Recreation APIs.',
  constructs: {
    cognitoAuthRole: {
      name: 'CognitoAuthRole',
    },
    cognitoUnauthRole: {
      name: 'CognitoUnauthRole',
    },
    publicIdentityPool: {
      name: 'PublicIdentityPool',
    },
    publicUserPoolClient: {
      name: 'PublicUserPoolClient',
    },
    publicUserPoolDomain: {
      name: 'UserPoolDomain',
    },
    publicUserPool: {
      name: `PublicUserPool-${PUBLIC_POOL_VERSION}`,
    },
    publicUserGroup: {
      name: 'PublicUserGroup',
    },
    bcscOIDCProvider: {
      name: 'BCSCOIDCProvider',
    },
    preSignUpFunction: {
      name: 'PreSignUp',
    },
    preSignUpPoolPolicy: {
      name: 'PreSignUpPoolPolicy',
    },
    preTokenGenerationFunction: {
      name: 'PreTokenGeneration',
    },
    postAuthenticationFunction: {
      name: 'PostAuthentication',
    },
    postAuthenticationPoolPolicy: {
      name: 'PostAuthenticationPoolPolicy',
    },
    preTokenGenerationPoolPolicy: {
      name: 'PreTokenGenerationPoolPolicy',
    },
    customMessageFunction: {
      name: 'CustomMessage',
    },
    cognitoAuditFunction: {
      name: 'CognitoAudit',
    },
    cognitoAuditRule: {
      name: 'CognitoAuditRule',
    },
    accountConfirmedFunction: {
      name: 'AccountConfirmed',
    },
    accountConfirmedPoolPolicy: {
      name: 'AccountConfirmedPoolPolicy',
    },
    userStatusCountFunction: {
      name: 'UserStatusCount',
    },
    userStatusCountRule: {
      name: 'UserStatusCountRule',
    },
    eventDashboard: {
      name: 'EventDashboard',
    },
    accountsDashboard: {
      name: 'AccountsDashboard',
    },
    emailBlocklistTable: {
      name: 'EmailBlocklist',
    },
    emailClaimTable: {
      name: 'EmailClaim',
    },
    signupRefusalTable: {
      name: 'SignupRefusal',
    },
    userPoolWebAcl: {
      name: 'UserPoolWebAcl',
    },
    userPoolWebAclAssociation: {
      name: 'UserPoolWebAclAssociation',
    },
  },
  secrets: {
    bcscClientSecret: {
      name: "bcscClientSecret"
    }
  },
  config: {
    publicCognitoCallbackUrls: [
      "http://localhost:4200"
    ],
    publicCognitoLogoutUrls: [
      "http://localhost:4200/logout"
    ],
    poolDeletionProtection: false,
    domainPrefix: "reserve-rec-public-identity",
    logLevel: process.env.LOG_LEVEL || 'info',
    // Email-change refusal ships disabled: detection logs first, the switch
    // is thrown once the soak shows it bites only what it should.
    emailChangeRefuse: 'false',
    emailChangeVeto: 'false',
    cognitoAuditEnabled: 'true',
    userPoolWebAclEnabled: 'true',
    bcscClientId: "bcsc-client-id",
    bcscIssuerUrl: "https://idtest.gov.bc.ca/oauth2",
    bcscAuthorizationEndpoint: "https://idtest.gov.bc.ca/oauth2/login/oidc/authorize",
    bcscTokenEndpoint: "https://idtest.gov.bc.ca/oauth2/token",
    bcscUserInfoEndpoint: "https://dpda9unosgd76.cloudfront.net/api/bcsc/userinfo/dev",
    bcscJwksUri: "https://idtest.gov.bc.ca/oauth2/jwks",
    // This is the public app client's write list, which is separate from the pool schema.
    // When you add an attribute by hand that users are *allowed* to save, add it here or
    // in the environment's SSM config, which replaces this list whole.
    publicClientCustomWriteAttributes: [
      'city',
      'country',
      'licensePlate',
      'mobilePhone',
      'postalCode',
      'province',
      'pwUpdate',
      'secondaryNumber',
      'streetAddress',
      'unitNumber',
      'vehicleRegLocale',
    ],
    // An SSM customAttributes replaces this list whole. The migration attributes
    // (custom:migrationPending, custom:migrationId, custom:migrationTargetName)
    // are not in this list as they were added to each pool by hand.
    customAttributes: {
      licensePlate: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      mobilePhone: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      postalCode: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      province: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      pwUpdate: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      secondaryNumber: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      streetAddress: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      vehicleRegLocale: {
        minLen: 0,
        maxLen: 2048,
        mutable: true,
      },
      // reserve-rec-public saves it on every non-BCSC contact update. No
      // lengths, matching the attribute added by hand to the prod pool.
      unitNumber: {
        mutable: true,
      },
    },
  },
};

async function createPublicIdentityStack(scope, stackKey) {
  try {
    const primer = new StackPrimer(scope, stackKey, defaults);
    await primer.prime();
    return new PublicIdentityStack(scope, primer);
  } catch (error) {
    throw new Error(`Error creating Public Identity Stack: ${error}`);
  }
}

// The public app client's write list: what a signed-in user may write for
// themselves (UpdateUserAttributes and sign-up). Without a list Cognito lets the
// client write every attribute, so users could theoretically set the custom:migration*\
// state that POST /migrate/confirm and the postAuthentication trigger own.
// - Standard attributes stay writable, as before, so the BCSC mapping (email,
//   given_name, family_name, address) can write them. email_verified and
//   phone_number_verified are left out: Cognito refuses them in a client write
//   list ("Invalid write attributes specified"). Only Cognito and admin calls set them.
// - Custom attributes come from publicClientCustomWriteAttributes, not from the
//   pool schema, because attributes are added to the pools by hand.
// Admin calls (AdminUpdateUserAttributes) are authorized by IAM, not by this list.
function publicClientWriteAttributes(customWriteAttributes) {
  if (!Array.isArray(customWriteAttributes)) {
    throw new Error('publicClientCustomWriteAttributes must be a list of custom attribute names');
  }
  const customNames = [...new Set(customWriteAttributes.map((name) => String(name).replace(/^custom:/, '')))];
  const migrationNames = customNames.filter((name) => name.startsWith('migration'));
  if (migrationNames.length) {
    throw new Error(`publicClientCustomWriteAttributes must not list ${migrationNames.join(', ')}: only the API writes the migration state`);
  }
  return new cognito.ClientAttributes()
    .withStandardAttributes({
      address: true,
      birthdate: true,
      email: true,
      familyName: true,
      fullname: true,
      gender: true,
      givenName: true,
      lastUpdateTime: true,
      locale: true,
      middleName: true,
      nickname: true,
      phoneNumber: true,
      preferredUsername: true,
      profilePage: true,
      profilePicture: true,
      timezone: true,
      website: true,
    })
    .withCustomAttributes(...customNames);
}

function createCustomAttributes(customAttributes) {
  const attributes = {};
  // Handle empty or undefined customAttributes
  if (!customAttributes || Object.keys(customAttributes).length === 0) {
    return attributes;
  }
  for (const [attrName, attrConfig] of Object.entries(customAttributes)) {
    attributes[attrName] = new cognito.StringAttribute({
      minLen: attrConfig.minLen,
      maxLen: attrConfig.maxLen,
      mutable: attrConfig.mutable,
    });
  }
  return attributes;
}

class PublicIdentityStack extends BaseStack {
  constructor(scope, primer) {
    super(scope, primer, defaults);

    logger.info(`Creating Public Identity Stack: ${this.stackId}`);

    // Import mode: If skipCreation override is set, import dev's identity resources instead of creating new ones
    // This is used for sandbox environments to share dev's public user pool and identity pool
    if (this.overrides?.skipCreation === true) {
      logger.info('Import mode enabled: Using existing public identity resources from override values');
      
      // Validate required override values
      const requiredOverrides = [
        'publicUserPoolId',
        'publicUserPoolClientId',
        'publicIdentityPoolId',
        'cognitoAuthRoleArn',
        'cognitoUnauthRoleArn'
      ];
      
      const missingOverrides = requiredOverrides.filter(key => !this.overrides[key]);
      if (missingOverrides.length > 0) {
        throw new Error(`Import mode requires these override values: ${missingOverrides.join(', ')}`);
      }

      // Export override values to sandbox's SSM paths (so downstream stacks can resolve them)
      this.exportReference(this, 'publicUserPoolId', this.overrides.publicUserPoolId, `ID of the Public Cognito User Pool in ${this.stackId} (imported)`);
      this.exportReference(this, 'publicUserPoolClientId', this.overrides.publicUserPoolClientId, `ID of the Public Cognito User Pool Client in ${this.stackId} (imported)`);
      this.exportReference(this, 'publicIdentityPoolId', this.overrides.publicIdentityPoolId, `ID of the Public Cognito Identity Pool in ${this.stackId} (imported)`);
      this.exportReference(this, 'cognitoAuthRoleArn', this.overrides.cognitoAuthRoleArn, `ARN of the Cognito Authenticated Role in ${this.stackId} (imported)`);
      this.exportReference(this, 'cognitoUnauthRoleArn', this.overrides.cognitoUnauthRoleArn, `ARN of the Cognito Unauthenticated Role in ${this.stackId} (imported)`);

      // Export role ARN if provided
      if (this.overrides.publicRoleArn) {
        this.exportReference(this, 'publicRoleArn', this.overrides.publicRoleArn, `ARN of the public role in ${this.stackId} (imported)`);
      }

      // Bind resolve functions to scope for other stacks to consume
      scope.resolvePublicUserPoolId = this.resolvePublicUserPoolId.bind(this);
      scope.resolvePublicUserPoolClientId = this.resolvePublicUserPoolClientId.bind(this);
      scope.resolvePublicIdentityPoolId = this.resolvePublicIdentityPoolId.bind(this);
      scope.resolvePublicAuthenticatedCognitoRoleArn = this.resolvePublicAuthenticatedCognitoRoleArn.bind(this);
      scope.resolvePublicUnauthenticatedCognitoRoleArn = this.resolvePublicUnauthenticatedCognitoRoleArn.bind(this);

      // Resolve email claim table name and export it for downstream stacks
      const baseDeploymentName = scope.context?.DEPLOYMENT_NAME || 'dev';
      const appName = scope.getAppName();
      const emailClaimTableName = this.resolveReference(
        this,
        `/${appName.charAt(0).toLowerCase()}${appName.slice(1)}/${baseDeploymentName}/publicIdentityStack/emailClaimTableName`,
      );
      this.exportReference(
        this,
        'emailClaimTableName',
        emailClaimTableName,
        `Name of the shared email claim table used by ${this.stackId}`,
      );
      scope.resolveEmailClaimTableName = this.resolveEmailClaimTableName.bind(this);

      logger.info('Import mode: Public Identity Stack configured with imported resources');
      return; // Skip resource creation
    }

    // Send verification emails through SES from the verified bcparks.ca identity
    // when configured. The Cognito default sender (no-reply@verificationemail.com)
    // fails SPF/DKIM alignment and lands in spam. Unset means COGNITO_DEFAULT —
    // sandboxes stay on the default sender since SES sandbox mode only delivers
    // to verified recipients.
    const userPoolFromEmail = this.getConfigValue('userPoolFromEmail');

    // Branded verification email (#460). emailAssetBaseUrl points at the public
    // app's hosted copies of the template's images — e.g.
    // https://test-reserve.bcparks.ca/dayuse/assets/email. Unset leaves the
    // pool on Cognito's default email (bcgov/reserve-rec-public#502).
    const verificationEmailBody = buildVerificationEmail(this.getConfigValue('emailAssetBaseUrl'));

    // The triggers live in this stack because this stack owns the pool.
    // UpdateUserPool replaces the whole configuration, and CloudFormation sends
    // its own view of the resource on every property change — so a trigger
    // attached from any other stack is dropped the first time this pool's
    // template changes. That happened on dev. One writer, or none survive.
    //
    // The transactional table is read from SSM rather than referenced: a hard
    // reference would cycle (transactional → opensearch → this stack). The name
    // is deterministic and already exported there.
    const baseLayer = scope.resolveBaseLayer(this);
    const awsUtilsLayer = scope.resolveAwsUtilsLayer(this);
    const ssmPath = (...parts) => '/' + [this.getAppName(), this.getDeploymentName(), ...parts]
      .map((x) => x.charAt(0).toLowerCase() + x.slice(1)).join('/');
    const transDataTableName = this.resolveReference(this, ssmPath('transactionalDataStack', 'transactionalDataTableName'));
    const transDataTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/${transDataTableName}`;
    // ReferenceDataStack is created after this stack (it depends on OpenSearch,
    // which depends on the identity stack), so resolve its exported name from
    // SSM rather than relying on a resolver that is bound later in synthesis.
    const referenceDataTableName = this.resolveReference(
      this,
      ssmPath('referenceDataStack', 'referenceDataTableName'),
    );
    const referenceDataTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/${referenceDataTableName}`;
    const auditTableName = this.resolveReference(this, ssmPath('referenceDataStack', 'auditTableName'));
    const auditTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/${auditTableName}`;
    // Email blocklist: one item per banned address, domain or pattern (see
    // src/layers/base/emailBlocklist.js). Holds defence data: retained, never
    // in the repo.
    this.emailBlocklistTable = new dynamodb.Table(this, this.getConstructId('emailBlocklistTable'), {
      tableName: this.getConstructId('emailBlocklistTable'),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const blocklistEnv = { BLOCKLIST_TABLE_NAME: this.emailBlocklistTable.tableName };
    // One item per canonical mailbox, naming the address whose account holds
    // it (see the PreSignUp handler). User PII, so kept apart from the
    // blocklist's defence data.
    this.emailClaimTable = new dynamodb.Table(this, this.getConstructId('emailClaimTable'), {
      tableName: this.getConstructId('emailClaimTable'),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    scope.resolveEmailClaimTableName = () => this.emailClaimTable.tableName;
    this.signupRefusalTable = new dynamodb.Table(this, this.getConstructId('signupRefusalTable'), {
      tableName: this.getConstructId('signupRefusalTable'),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const blocklistRead = (fn) => fn.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:Query'],
      resources: [this.emailBlocklistTable.tableArn],
    }));

    // Both triggers load the DynamoDB SDK from the layer; at the 128MB default
    // that left ~20MB of headroom and a Query took over four seconds. Cognito
    // waits at most five seconds for a trigger, so memory (and with it CPU) is
    // the lever, not the timeout.
    const TRIGGER_MEMORY_MB = 512;

    // PreSignUp — refuse account creation for blocked addresses and for a
    // second account on one mailbox.
    this.preSignUpFunction = new lambda.Function(this, this.getConstructId('preSignUpFunction'), {
      functionName: this.getConstructId('preSignUpFunction'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/preSignUp'),
      timeout: Duration.seconds(5),
      memorySize: TRIGGER_MEMORY_MB,
      layers: [baseLayer, awsUtilsLayer],
      logRetention: EVENT_LOG_RETENTION,
      environment: {
        ...blocklistEnv,
        REFERENCE_DATA_TABLE_NAME: referenceDataTableName,
        TRANSACTIONAL_DATA_TABLE_NAME: transDataTableName,
        CLAIM_TABLE_NAME: this.emailClaimTable.tableName,
        REFUSAL_TABLE_NAME: this.signupRefusalTable.tableName,
        ...settingsEnvironment(this, ['duplicateEmailRefuse']),
        LOG_LEVEL: this.getConfigValue('logLevel'),
      },
    });
    blocklistRead(this.preSignUpFunction);
    this.preSignUpFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:GetItem'],
      resources: [referenceDataTableArn],
    }));
    this.emailClaimTable.grant(this.preSignUpFunction, 'dynamodb:PutItem', 'dynamodb:UpdateItem');
    this.signupRefusalTable.grant(this.preSignUpFunction, 'dynamodb:PutItem');
    
    this.preSignUpFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem',  'dynamodb:DeleteItem', 'dynamodb:Query'],
      resources: [transDataTableArn, `${transDataTableArn}/index/*`],
    }));

    // PreTokenGeneration — fires on every authentication. Creates the user
    // record on first login and restores email_verified for BCSC accounts,
    // which Cognito resets on every federated login. Directory name is
    // historical.
    this.preTokenGenerationFunction = new lambda.Function(this, this.getConstructId('preTokenGenerationFunction'), {
      functionName: this.getConstructId('preTokenGenerationFunction'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/postConfirmation'),
      timeout: Duration.seconds(10),
      memorySize: TRIGGER_MEMORY_MB,
      layers: [baseLayer, awsUtilsLayer],
      logRetention: EVENT_LOG_RETENTION,
      environment: {
        TRANSACTIONAL_DATA_TABLE_NAME: transDataTableName,
        ...blocklistEnv,
        REFUSAL_TABLE_NAME: this.signupRefusalTable.tableName,
        EMAIL_CHANGE_REFUSE: this.getConfigValue('emailChangeRefuse'),
        LOG_LEVEL: this.getConfigValue('logLevel'),
      },
    });
    this.preTokenGenerationFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
      resources: [transDataTableArn],
    }));
    blocklistRead(this.preTokenGenerationFunction);
    this.signupRefusalTable.grant(this.preTokenGenerationFunction, 'dynamodb:Query');

    // PostAuthentication syncs migration state from the email claim to the
    // BC Parks user's custom attributes so the public app can show its banner.
    this.postAuthenticationFunction = new lambda.Function(
      this,
      this.getConstructId('postAuthenticationFunction'),
      {
        functionName: this.getConstructId('postAuthenticationFunction'),
        handler: 'index.handler',
        runtime: lambda.Runtime.NODEJS_22_X,
        code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/postAuthentication'),
        timeout: Duration.seconds(5),
        memorySize: TRIGGER_MEMORY_MB,
        layers: [baseLayer, awsUtilsLayer],
        logRetention: EVENT_LOG_RETENTION,
        environment: {
          CLAIM_TABLE_NAME: this.emailClaimTable.tableName,
          LOG_LEVEL: this.getConfigValue('logLevel'),
        },
      },
    );
    this.emailClaimTable.grant(this.postAuthenticationFunction, 'dynamodb:GetItem');

    // CustomMessage — a flagged veto on self-service email changes. Returns
    // every event untouched, so the pool's own message templates stay in
    // force; when EMAIL_CHANGE_VETO is on it throws on UpdateUserAttribute,
    // which (observed, not documented — see the handler) stops the pending
    // value being stored. Needs nothing beyond the base layer.
    this.customMessageFunction = new lambda.Function(this, this.getConstructId('customMessageFunction'), {
      functionName: this.getConstructId('customMessageFunction'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/customMessage'),
      timeout: Duration.seconds(5),
      layers: [baseLayer],
      logRetention: EVENT_LOG_RETENTION,
      environment: {
        EMAIL_CHANGE_VETO: this.getConfigValue('emailChangeVeto'),
        LOG_LEVEL: this.getConfigValue('logLevel'),
      },
    });

    // PostConfirmation — count confirmed signups and complete an approved
    // migration when Cognito first creates the federated user.
    this.accountConfirmedFunction = new lambda.Function(this, this.getConstructId('accountConfirmedFunction'), {
      functionName: this.getConstructId('accountConfirmedFunction'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/accountConfirmed'),
      timeout: Duration.seconds(60),
      memorySize: 512,
      layers: [baseLayer, awsUtilsLayer],
      logRetention: EVENT_LOG_RETENTION,
      environment: {
        TRANSACTIONAL_DATA_TABLE_NAME: transDataTableName,
        CLAIM_TABLE_NAME: this.emailClaimTable.tableName,
        AUDIT_TABLE_NAME: auditTableName,
        LOG_LEVEL: this.getConfigValue('logLevel')
      },
    });

    this.accountConfirmedFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query', 'dynamodb:TransactWriteItems'],
      resources: [transDataTableArn, `${transDataTableArn}/index/*`],
    }));
    this.emailClaimTable.grant(this.accountConfirmedFunction, 'dynamodb:UpdateItem');

    // Write to audit table when an account migration occurs
    this.accountConfirmedFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:PutItem', 'dynamodb:BatchWriteItem'],
      resources: [auditTableArn],
    }));

    // Create a public Cognito User Pool. Its construct name carries the pool
    // version (see PUBLIC_POOL_VERSION) so email sign-in lands on a fresh pool
    // (new logical id → replacement) rather than an illegal in-place update.
    this.publicUserPool = new cognito.UserPool(this, this.getConstructId('publicUserPool'), {
      userPoolName: this.getConstructId('publicUserPool'),
      lambdaTriggers: {
        preSignUp: this.preSignUpFunction,
        preTokenGeneration: this.preTokenGenerationFunction,
        postAuthentication: this.postAuthenticationFunction,
        customMessage: this.customMessageFunction,
        postConfirmation: this.accountConfirmedFunction,
      },
      // Email is the sign-in identity (no username) and is unique across the pool.
      signInAliases: { email: true },
      signInCaseSensitive: false,
      email: userPoolFromEmail
        ? cognito.UserPoolEmail.withSES({
            fromEmail: userPoolFromEmail,
            fromName: this.getConfigValue('userPoolFromName') || 'BC Parks',
            // Defaults to the sender, so a reply lands somewhere rather than
            // nowhere. Set userPoolReplyToEmail to route replies elsewhere.
            replyTo: this.getConfigValue('userPoolReplyToEmail') || userPoolFromEmail,
            sesRegion: this.getConfigValue('sesRegion') || 'ca-central-1',
            // The SES-verified identity is the domain, not the address; without
            // this the sourceArn references an unverified email identity and
            // the deploy fails.
            sesVerifiedDomain: this.getConfigValue('userPoolSesVerifiedDomain'),
          })
        : undefined,
      autoVerify: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      userVerification: {
        emailStyle: cognito.VerificationEmailStyle.CODE,
        // Use the branded template when the images have somewhere to be served
        // from; without emailAssetBaseUrl set, stay on Cognito's default rather
        // than send a branded email full of broken images
        // (bcgov/reserve-rec-public#502).
        ...(verificationEmailBody
          ? {
              emailSubject: 'Verify your e-mail with BC Parks',
              emailBody: verificationEmailBody,
            }
          : {}),
      },
      selfSignUpEnabled: true,
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
      },
      customAttributes: createCustomAttributes({
        ...this.getConfigValue('customAttributes')
      }),
      // Keep the old address active and verified until the new one is
      // confirmed from its own inbox. The prop this replaced,
      // userAttributeUpdateSettings, is not a CDK prop and applied nothing;
      // prod carried the setting by hand from 4 Sep. The template owns it now.
      keepOriginal: { email: true },
      deletionProtection: this.isSandbox() ? false : (this.getConfigValue('poolDeletionProtection') ? true : false),
      removalPolicy: RemovalPolicy.DESTROY
    });

    // Set up User Pool Domain for public users
    this.publicUserPoolDomain = new cognito.UserPoolDomain(this, this.getConstructId('publicUserPoolDomain'), {
      userPool: this.publicUserPool,
      cognitoDomain: {
        domainPrefix: this.createDomainPrefix()
      }
    });

    // Create BCSC OIDC provider
    this.bcscOIDCProvider = new cognito.UserPoolIdentityProviderOidc(this, this.getConstructId('bcscOIDCProvider'), {
      userPool: this.publicUserPool,
      name: 'BCSC',
      clientId: this.getConfigValue('bcscClientId'),
      clientSecret: this.getSecretValue('bcscClientSecret'),
      attributeRequestMethod: cognito.OidcAttributeRequestMethod.GET,
      issuerUrl: this.getConfigValue('bcscIssuerUrl'),
      endpoints: {
        authorization: this.getConfigValue('bcscAuthorizationEndpoint'),
        token: this.getConfigValue('bcscTokenEndpoint'),
        userInfo: this.getConfigValue('bcscUserInfoEndpoint'),
        jwksUri: this.getConfigValue('bcscJwksUri') || 'https://idtest.gov.bc.ca/oauth2/jwks'
      },
      scopes: ['openid', 'profile', 'email', 'address'],
      attributeMapping: {
        email: cognito.ProviderAttribute.other("email"),
        emailVerified: cognito.ProviderAttribute.other("email_verified"),
        givenName: cognito.ProviderAttribute.other("given_name"),
        familyName: cognito.ProviderAttribute.other("family_name"),
        address: cognito.ProviderAttribute.other("address"),
      }
    });

    // Setup Cognito User Pool Client for public users
    this.publicUserPoolClient = new cognito.UserPoolClient(this, this.getConstructId('publicUserPoolClient'), {
      userPool: this.publicUserPool,
      userPoolClientName: this.getConstructId('publicUserPoolClient'),
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.custom('BCSC'),
      ],
      generateSecret: false,
      selfSignUpEnabled: true,
      writeAttributes: publicClientWriteAttributes(this.getConfigValue('publicClientCustomWriteAttributes')),
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
        },
        scopes: [
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.PROFILE,
          cognito.OAuthScope.COGNITO_ADMIN,
        ],
        callbackUrls: this.getConfigValue('publicCognitoCallbackUrls'),
        logoutUrls: this.getConfigValue('publicCognitoLogoutUrls'),
      },
      accessTokenValidity: Duration.minutes(15),
      idTokenValidity: Duration.minutes(15),
      refreshTokenValidity: Duration.minutes(60),
    });

    // Add dependency to ensure BCSC provider exists before client
    this.publicUserPoolClient.node.addDependency(this.bcscOIDCProvider);

    //create an identity pool
    this.publicIdentityPool = new cognito.CfnIdentityPool(this, this.getConstructId('publicIdentityPool'), {
      identityPoolName: this.getConstructId('publicIdentityPool'),
      allowUnauthenticatedIdentities: false,
      allowClassicFlow: false,
      cognitoIdentityProviders: [
        {
          clientId: this.publicUserPoolClient.userPoolClientId,
          providerName: this.publicUserPool.userPoolProviderName,
          serverSideTokenCheck: true,
        }
      ],
    });

    // Define the authenticated role
    this.cognitoAuthRole = new iam.Role(this, this.getConstructId('cognitoAuthRole'), {
      roleName: this.getConstructId('cognitoAuthRole'),
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          'StringEquals': { 'cognito-identity.amazonaws.com:aud': this.publicIdentityPool.ref },
          'ForAnyValue:StringLike': { 'cognito-identity.amazonaws.com:amr': 'authenticated' }
        },
        'sts:AssumeRoleWithWebIdentity'
      ),
    });

    // Define the unauthenticated role
    this.cognitoUnauthRole = new iam.Role(this, this.getConstructId('cognitoUnauthRole'), {
      roleName: this.getConstructId('cognitoUnauthRole'),
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          'StringEquals': { 'cognito-identity.amazonaws.com:aud': this.publicIdentityPool.ref },
          'ForAnyValue:StringLike': { 'cognito-identity.amazonaws.com:amr': 'unauthenticated' }
        },
        'sts:AssumeRoleWithWebIdentity'
      ),
    });


    // Create public roles and user groups
    for (const [roleKey, roleConfig] of Object.entries(publicRoles)) {
      logger.debug(`Creating role and group for: ${roleKey}`);

      // Create IAM Role
      const roleName = primer.createConstructId({ name: roleConfig.roleName });
      const rolePath = primer.createConstructCfnOutputPath(roleConfig.roleName);
      const iamRole = new iam.Role(this, roleName, {
        roleName: roleName,
        description: roleConfig.description,
        assumedBy: new iam.FederatedPrincipal(
          'cognito-identity.amazonaws.com',
          {
            'StringEquals': { 'cognito-identity.amazonaws.com:aud': this.publicIdentityPool.ref },
            'ForAnyValue:StringLike': { 'cognito-identity.amazonaws.com:amr': 'authenticated' }
          },
          'sts:AssumeRoleWithWebIdentity'
        )
      });

      // Create Cognito User Group
      const groupName = primer.createConstructId({ name: roleConfig.groupName });
      const userGroup = new cognito.CfnUserPoolGroup(this, groupName, {
        groupName: groupName,
        userPoolId: this.publicUserPool.userPoolId,
        description: roleConfig.description,
      });

      scope.addGroupWithRole(roleKey, userGroup, iamRole);

      // Export Role Reference
      this.exportReference(this, `${roleKey}RoleArn`, iamRole.roleArn, `ARN of the ${roleKey} role in ${this.stackId}`);
    }

    // Create Role Mapping for Identity Pool
    new cognito.CfnIdentityPoolRoleAttachment(this, 'PublicIdentityPoolRoleAttachment', {
      identityPoolId: this.publicIdentityPool.ref,
      roles: {
        authenticated: this.cognitoAuthRole.roleArn,
        unauthenticated: this.cognitoUnauthRole.roleArn
      },
    });

    // Setup UI customization for the public user pool
    new cognito.CfnUserPoolUICustomizationAttachment(this, 'PublicCognitoUICustomization', {
      userPoolId: this.publicUserPool.userPoolId,
      clientId: this.publicUserPoolClient.userPoolClientId,
      css: userPoolStyling
    });

    // Export References

    // Public User Pool ID
    // The BCSC email_verified repair writes back to this pool. This must NOT
    // go through addToRolePolicy: that merges into the role's DefaultPolicy,
    // which the Function is made to depend on — and the pool depends on the
    // Function through lambdaTriggers, so referencing the pool ARN from there
    // is a cycle. A standalone Policy attaches to the role without the
    // Function depending on it.
    new iam.Policy(this, this.getConstructId('preTokenGenerationPoolPolicy'), {
      roles: [this.preTokenGenerationFunction.role],
      statements: [new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['cognito-idp:AdminUpdateUserAttributes'],
        resources: [this.publicUserPool.userPoolArn],
      })],
    });

    new iam.Policy(this, this.getConstructId('postAuthenticationPoolPolicy'), {
      roles: [this.postAuthenticationFunction.role],
      statements: [new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['cognito-idp:AdminUpdateUserAttributes'],
        resources: [this.publicUserPool.userPoolArn],
      })],
    });

    // Same cycle as above: the claim check looks up the claim's holder.
    new iam.Policy(this, this.getConstructId('preSignUpPoolPolicy'), {
      roles: [this.preSignUpFunction.role],
      statements: [new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['cognito-idp:AdminGetUser'],
        resources: [this.publicUserPool.userPoolArn],
      })],
    });

    // The trigger deletes the old user after migration or the newly created
    // BCSC user if migration fails.
    new iam.Policy(this, this.getConstructId('accountConfirmedPoolPolicy'), {
      roles: [this.accountConfirmedFunction.role],
      statements: [new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'cognito-idp:AdminDeleteUser',
          'cognito-idp:AdminDeleteUserAttributes',
          'cognito-idp:AdminGetUser',
          'cognito-idp:AdminUpdateUserAttributes',
        ],
        resources: [this.publicUserPool.userPoolArn],
      })],
    });

    // CognitoAudit — logs every email attribute change on the pool from the
    // CloudTrail record, including admin and console edits the triggers never
    // see. Read-only: no SSM, no writes. Not a pool trigger, so referencing
    // the pool id from its environment does not cycle.
    this.cognitoAuditFunction = new lambda.Function(this, this.getConstructId('cognitoAuditFunction'), {
      functionName: this.getConstructId('cognitoAuditFunction'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/cognitoAudit'),
      timeout: Duration.seconds(10),
      layers: [baseLayer],
      logRetention: EVENT_LOG_RETENTION,
      environment: {
        PUBLIC_USER_POOL_ID: this.publicUserPool.userPoolId,
        // PreTokenGeneration forces email_verified for BCSC accounts on every
        // login; the audit skips admin calls whose session name is that function.
        SELF_ROLE_NAME_FRAGMENT: this.getConstructId('preTokenGenerationFunction'),
        LOG_LEVEL: this.getConfigValue('logLevel'),
      },
    });

    const metricNamespace = eventMetricNamespace(this.getDeploymentName());

    // UserStatusCount — hourly gauge of unconfirmed users and the pool's
    // estimated total, written with PutMetricData (see event-metrics.js for
    // why not a filter). Not a trigger, so it may reference the pool.
    this.userStatusCountFunction = new lambda.Function(this, this.getConstructId('userStatusCountFunction'), {
      functionName: this.getConstructId('userStatusCountFunction'),
      handler: 'index.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      code: lambda.Code.fromAsset('lib/handlers/cognitoTriggers/userStatusCount'),
      timeout: Duration.seconds(60),
      layers: [baseLayer],
      logRetention: EVENT_LOG_RETENTION,
      environment: {
        PUBLIC_USER_POOL_ID: this.publicUserPool.userPoolId,
        METRIC_NAMESPACE: metricNamespace,
        LOG_LEVEL: this.getConfigValue('logLevel'),
      },
    });
    this.userStatusCountFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['cognito-idp:ListUsers', 'cognito-idp:DescribeUserPool'],
      resources: [this.publicUserPool.userPoolArn],
    }));
    this.userStatusCountFunction.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': metricNamespace } },
    }));
    new events.Rule(this, this.getConstructId('userStatusCountRule'), {
      ruleName: this.getConstructId('userStatusCountRule'),
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [new targets.LambdaFunction(this.userStatusCountFunction)],
    });

    // Metric filters for the event= lines these triggers log, and the
    // per-environment dashboard that reads them (lib/helpers/event-metrics.js).
    const eventAlarms = this.getConfigValue('eventAlarms') || {};
    addEventMetrics(
      this.preSignUpFunction,
      metricNamespace,
      ["signup_refused", "signup_phone_refused", "signup_flagged"],
      eventAlarms,
    );
    addEventMetrics(
      this.accountConfirmedFunction,
      metricNamespace,
      ["account_confirmed", "migration_processing", "migration_completed"],
      eventAlarms,
    );
    addEventMetrics(
      this.preTokenGenerationFunction,
      metricNamespace,
      [
        "account_created",
        "account_flagged",
        "email_changed",
        "email_change_refused",
      ],
      eventAlarms,
    );
    addEventMetrics(
      this.postAuthenticationFunction,
      metricNamespace,
      ['migration_pending_attribute_synced'],
      eventAlarms,
    );
    addEventMetrics(
      this.customMessageFunction,
      metricNamespace,
      ["email_change_observed", "email_change_vetoed"],
      eventAlarms,
    );
    addEventMetrics(
      this.cognitoAuditFunction,
      metricNamespace,
      [
        "email_change_requested",
        "attribute_update_failed",
        "email_change_verified",
        "attribute_verified",
        "admin_attributes_updated",
        "attributes_deleted",
      ],
      eventAlarms,
    );
    addAccountsDashboard(
      this,
      this.getConstructId("accountsDashboard"),
      metricNamespace,
      {
        userPoolId: this.publicUserPool.userPoolId,
        userPoolClientId: this.publicUserPoolClient.userPoolClientId,
      },
    );

    if (this.getConfigValue('cognitoAuditEnabled') !== 'false') {
      // Prerequisite: a CloudTrail trail recording management events in this
      // region must exist, or EventBridge receives nothing. That trail is
      // account-level and is not created here.
      this.cognitoAuditRule = new events.Rule(this, this.getConstructId('cognitoAuditRule'), {
        ruleName: this.getConstructId('cognitoAuditRule'),
        eventPattern: {
          source: ['aws.cognito-idp'],
          detailType: ['AWS API Call via CloudTrail'],
          detail: {
            eventName: [
              'UpdateUserAttributes',
              'VerifyUserAttribute',
              'AdminUpdateUserAttributes',
              'DeleteUserAttributes',
              'AdminDeleteUserAttributes',
            ],
          },
        },
      });
      this.cognitoAuditRule.addTarget(new targets.LambdaFunction(this.cognitoAuditFunction));
    }

    if (this.getConfigValue('userPoolWebAclEnabled') !== 'false') {
      addUserPoolWebAcl(this, {
        webAclId: this.getConstructId('userPoolWebAcl'),
        associationId: this.getConstructId('userPoolWebAclAssociation'),
        userPoolArn: this.publicUserPool.userPoolArn,
        callbackUrls: this.getConfigValue('publicCognitoCallbackUrls'),
        signUpRateLimit: this.getConfigValue('publicSignUpRateLimit'),
      });
    }

    this.exportReference(this, 'publicUserPoolId', this.getPublicUserPoolId(), `ID of the Public Cognito User Pool in ${this.stackId}`);

    // Public User Pool Client ID
    this.exportReference(this, 'publicUserPoolClientId', this.getPublicUserPoolClientId(), `ID of the Public Cognito User Pool Client in ${this.stackId}`);

    // Public Identity Pool ID
    this.exportReference(this, 'publicIdentityPoolId', this.getPublicIdentityPoolId(), `ID of the Public Cognito Identity Pool in ${this.stackId}`);

    // Authenticated Cognito Role ARN
    this.exportReference(this, 'cognitoAuthRoleArn', this.cognitoAuthRole.roleArn, `ARN of the Cognito Authenticated Role in ${this.stackId}`);

    // Unauthenticated Cognito Role ARN
    this.exportReference(this, 'cognitoUnauthRoleArn', this.cognitoUnauthRole.roleArn, `ARN of the Cognito Unauthenticated Role in ${this.stackId}`);

    // Bind resolve functions to scope for other stacks to consume
    scope.resolvePublicUserPoolId = this.resolvePublicUserPoolId.bind(this);
    scope.resolvePublicUserPoolClientId = this.resolvePublicUserPoolClientId.bind(this);
    scope.resolvePublicIdentityPoolId = this.resolvePublicIdentityPoolId.bind(this);
    scope.resolvePublicAuthenticatedCognitoRoleArn = this.resolvePublicAuthenticatedCognitoRoleArn.bind(this);
    scope.resolvePublicUnauthenticatedCognitoRoleArn = this.resolvePublicUnauthenticatedCognitoRoleArn.bind(this);

  }

  getPublicUserPool() {
    return this.publicUserPool;
  }

  getPublicUserPoolId() {
    return this.publicUserPool.userPoolId;
  }

  getPublicUserPoolClientId() {
    return this.publicUserPoolClient.userPoolClientId;
  }

  getPublicCognitoDomain() {
    return this.publicUserPoolDomain.domainName;
  }

  createDomainPrefix() {
    const prefix = this.getConfigValue('domainPrefix');
    // Include the pool version so the new pool's hosted-UI domain doesn't collide
    // with the old pool's domain during replacement (Ref reserve-rec-public#561).
    return `${prefix}-${PUBLIC_POOL_VERSION}-${this.getDeploymentName()}`.toLowerCase();
  }

  getPublicIdentityPoolId() {
    return this.publicIdentityPool.ref;
  }

  resolvePublicUserPoolId(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('publicUserPoolId'));
  }

  resolveEmailClaimTableName(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('emailClaimTableName'));
  }

  resolvePublicUserPoolClientId(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('publicUserPoolClientId'));
  }

  resolvePublicIdentityPoolId(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('publicIdentityPoolId'));
  }

  resolvePublicAuthenticatedCognitoRoleArn(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('cognitoAuthRoleArn'));
  }

  resolvePublicUnauthenticatedCognitoRoleArn(consumerScope) {
    return this.resolveReference(consumerScope, this.getExportSSMPath('cognitoUnauthRoleArn'));
  }

}

module.exports = {
  createPublicIdentityStack,
  publicClientWriteAttributes,
};

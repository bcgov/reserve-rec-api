# Reserve Recreation API

A comprehensive AWS CDK-based infrastructure project for managing park and recreation facility reservations. This system provides secure, scalable APIs for both administrative management and public booking functionality.

## Quick Start


### Installation & Setup

1. **Clone and install dependencies**:
  ```bash
  git clone <repository-url>
  cd reserve-rec-api
  yarn install
  ```

2. **Configure AWS credentials**:
  ```bash
  aws configure
  # Bootstrap CDK (first time only)
  cdk bootstrap
  ```

3. **Deploy to development environment**:
  ```bash
  yarn deploy:dev
  ```

### Local Development

For local testing and development:

```bash
# Start local admin API
yarn run:admin:full

# Start local public API
yarn run:public:full
```

### Key Sections

- **[🏗️ Architecture Overview](#️-architecture-overview)** - System design and stack relationships
- **[📚 Stack Descriptions](#-stack-descriptions)** - Detailed breakdown of each infrastructure component
- **[🛠️ Development Setup](#️-development-setup)** - Environment configuration and prerequisites
- **[🚀 Deployment](#-deployment)** - Local and remote deployment instructions
- **[🔒 Security Considerations](#-security-considerations)** - Authentication, authorization, and data protection
- **[🐛 Troubleshooting](#-troubleshooting)** - Common issues and debugging tips


## 🏗️ Architecture Overview

This project uses AWS Cloud Development Kit (CDK) to define infrastructure as code, consisting of a number of  interconnected stacks that provide a complete reservation management system:

```
┌─────────────────┐    ┌───────────────────┐    ┌─────────────────┐
│   Core Stack    │    │  Identity Stacks  │    │ OpenSearch Stack│
│                 │    │                   │    │                 │
│ • KMS Keys      │    │ • Admin Cognito   │    │ • Search Service│
│ • Lambda Layers │────│ • Public Cognito  │────│ • Fine-grained  │
│ • IAM Roles     │    │ • User Pools      │    │   Access Control│
└─────────────────┘    └───────────────────┘    └─────────────────┘
         │                       │                       │
         │                       │                       │
         ▼                       ▼                       ▼
┌─────────────────┐    ┌───────────────────┐    ┌─────────────────┐
│  Data Stacks    │    │   API Stacks      │    │  Future Stacks  │
│                 │    │                   │    │                 │
│ • Reference     │────│ • Admin API       │────│                 │
│   Data (DDB)    │    │ • Public API      │    │                 │
│ • Transactional │    │ • REST Endpoints  │    │                 │
│   Data (DDB)    │    │ • Lambda Functions│    │                 │
└─────────────────┘    └───────────────────┘    └─────────────────┘
```

## 📚 Stack Descriptions

### 🔧 Core Stack (`coreStack`)
**Foundation services and shared resources**
- **KMS Keys**: Encryption for data at rest and in transit
- **Lambda Layers**: Shared code and dependencies (Base Layer, AWS Utils Layer)
- **API Gateway Logging**: Centralized API request/response logging
- **IAM Roles**: Cross-stack service permissions

### 🔐 Identity Stacks
**Authentication and authorization services**

#### Admin Identity Stack (`adminIdentityStack`)
- **Admin User Pool**: Cognito user pool for administrative users
- **Admin Identity Pool**: Identity pool for administrative users (Azure Login, BCSC Login)
- **Admin Groups**: Role-based access control (park managers, system admins)

#### Public Identity Stack (`publicIdentityStack`)
- **Public User Pool**: Cognito user pool for public users
- **Self-registration**: Email verification and password policies
- **Guest Access**: Limited functionality for non-registered users

### 🔍 OpenSearch Stack (`openSearchStack`)
**Search and analytics engine**
- **OpenSearch Domain**: Managed search service with fine-grained access control
- **Security**: IAM and FGAC integration with Cognito identity providers
- **Initialization Lambda**: Automated domain setup and index templates

### 💾 Data Stacks
**Persistent data storage and management**

#### Reference Data Stack (`referenceDataStack`)
- **DynamoDB Tables**: Park information, geozones, facilities, activities, products, policies, and other quasi-static configurations
- **Reference Data Streaming**: To synchronize OpenSearch `reference-data` indexes.
- **Audit Table**: For recording changes to static data
- **PubSub Table**: For webhook subscriptions

#### Transactional Data Stack (`transactionalDataStack`)
- **DynamoDB Tables**: Reservations, bookings, payments, and user activity
- **Transactional Data Streaming**: To synchronize OpenSearch `transactional-data` indexes.

### 🚀 API Stacks
**REST API endpoints and business logic**

#### Admin API Stack (`adminApiStack`)
- **Nested Stack Architecture**: The stack is decomposed into a hub-and-spoke model. `AdminApiCoreNestedStack` owns the API Gateway and Authorizer; all domain areas (geozones, facilities, activities, products, users, bookings, verify, reports, etc.) are provisioned in their own nested stacks to stay well under CloudFormation's 500-resource-per-stack limit.
- **Data Management Endpoints**: Park administration, user management, reporting
- **Lambda Functions**: Business logic for administrative operations
- **API Gateway**: RESTful endpoints with request validation. The `RestApi` is created with `deploy: false`; the root stack owns the `Deployment` and `Stage` resources and declares explicit dependencies on every domain nested stack to ensure correct redeployment ordering.
- **Authorization**: Integration with admin Cognito user pool, provided by `AdminApiCoreNestedStack` and shared with domain stacks via authorizer reference.
- **Feature Flags**: Each domain area can be selectively enabled or disabled at synth time via `ENABLE_*` environment variables (see [Environment Configuration](#environment-configuration)).
- **Local vs. AWS deployment**: When running locally (`@context=local`), SAM-incompatible nested stacks are replaced with flat constructs for each domain area.

#### Public API Stack (`publicApiStack`)
- **Booking Endpoints**: Facility search, availability, reservation creation
- **Lambda Functions**: Public-facing business logic
- **Search Endpoints**: Public facing search logic

## 🛠️ Development Setup

### Prerequisites

- **Node.js**: Version 20 or higher
- **AWS CLI**: Version 2.x configured with appropriate credentials
- **AWS CDK**: Version 2.x

### Environment Configuration

The project supports multiple deployment environments configured via `cdk.json`:

```json
{
  "context": {
    "dev": {
      "DEPLOYMENT_NAME": "dev",
      "AWS_REGION": "ca-central-1",
      "IS_OFFLINE": "false",
      "FAIL_FAST": "false"
    },
    "test": {
      "DEPLOYMENT_NAME": "test",
      "AWS_REGION": "ca-central-1",
      "IS_OFFLINE": "false",
      "FAIL_FAST": "false"
    },
    "prod": {
      "DEPLOYMENT_NAME": "prod",
      "AWS_REGION": "ca-central-1",
      "IS_OFFLINE": "false",
      "FAIL_FAST": "false"
    },
    "local": {
      "DEPLOYMENT_NAME": "local",
      "AWS_REGION": "ca-central-1",
      "IS_OFFLINE": "true",
      "FAIL_FAST": "false"
    }
  }
}
```

- **DEPLOYMENT_NAME**: the name of the deployment (often the environment name)
- **AWS_REGION**: AWS region to deploy the app into (almost always `ca-central-1`)
- **IS_OFFLINE**: If `"true"`, the synthesizing/deployment operations will not attempt to connect to remote AWS servers for context/configuration variables (if synthesizing locally for example).
- **FAIL_FAST**: Abort synthesis of downstream stacks if an error occurs (useful for prototyping)

#### Admin API Feature Flags

Each domain area of the Admin API stack can be selectively enabled or disabled at synth/deploy time using environment variables. All flags default to `true` (enabled) unless explicitly set to `"false"`.

| Environment Variable | Domain Area |
|---|---|
| `ENABLE_PING` | Ping / health-check endpoint |
| `ENABLE_BCSC` | BC Services Card (BCSC) login endpoints |
| `ENABLE_CONFIG` | Admin config getters |
| `ENABLE_SEARCH` | OpenSearch-backed admin search |
| `ENABLE_GEOZONES` | Geozone management |
| `ENABLE_FACILITIES` | Facility management |
| `ENABLE_ACTIVITIES` | Activity management |
| `ENABLE_PRODUCTS` | Product management |
| `ENABLE_POLICIES` | Policy management |
| `ENABLE_REPORTS` | Reporting (daily passes, etc.) |
| `ENABLE_RELATIONSHIPS` | Entity relationship management |
| `ENABLE_FEATURE_FLAGS` | Feature flag management |
| `ENABLE_USERS` | User management |
| `ENABLE_BOOKINGS` | Booking management |
| `ENABLE_VERIFY` | QR code verification |
| `ENABLE_PRODUCT_MANAGEMENT` | Product dates and management |

Example — deploy without search or reports:
```bash
ENABLE_SEARCH=false ENABLE_REPORTS=false yarn deploy:dev
```

### Resource Naming Convention

The StackPrimer class enforces a consistent naming convention across all AWS resources to ensure uniqueness, traceability, and proper organization. This convention follows the pattern:

```
{AppName}-{DeploymentName}-{StackName}-{ResourceName}
```

#### Naming Components

- **AppName**: The application identifier (e.g., `ReserveRecApi`)
- **DeploymentName**: The environment or deployment instance (e.g., `Dev`, `Test`, `Prod`)
- **StackName**: The name of the relevant stack (e.g., `CoreStack`, `AdminApiStack`, `ReferenceDataStack`)
- **ResourceName**: The specific resource identifier within the stack

#### Examples

```javascript
// Lambda function in the Admin API stack
ReserveRecApi-Dev-AdminApiStack-UserManagementFunction

// DynamoDB table in the Reference Data stack
ReserveRecApi-Dev-ReferenceDataStack-ReferenceDataTable

// KMS key in the Core stack
ReserveRecApi-Test-CoreStack-DatabaseEncryptionKey

// Cognito User Pool in the Admin Identity stack
ReserveRecApi-Test-AdminIdentityStack-AdminUserPool
```

### Stack Dependencies

The system automatically manages stack dependencies. Deployment order is important, as the resources produced in some stacks are consumed by others. The current deployment order is:

1. CoreStack
2. AdminIndentityStack
3. PublicIdentityStack
4. OpenSearchStack
5. ReferenceDataStack
6. TransactionalDataStack
7. AdminApiStack
8. PublicApiStack

### Installation

1. **Clone the repository**:
   ```bash
   git clone <repository-url>
   cd reserve-rec-api
   ```

2. **Install dependencies**:
   ```bash
   yarn
   ```

3. **Configure AWS credentials**:
   ```bash
   aws configure
   ```

4. **Bootstrap CDK (first time only)**:
   ```bash
    cdk bootstrap
   ```

## 🚀 Deployment

### Configuration Management

#### Environment-Specific Configuration
- **Context Resolution**: Environment settings loaded from `cdk.json`
- **SSM Parameter Store**: Runtime configuration stored in AWS Systems Manager
- **Secrets Manager**: Sensitive data stored securely in AWS Secrets Manager
- **Local Development**: Configuration loaded from `/src/scripts/tools/local-testing/sam-config.json` for offline testing

### Local Development

This application is optimized for deployment of multiple stacks into a remote AWS environment. Local deployment is possible, but not fully supported yet.

Local deployment uses AWS SAM to generate a local API for testing at `http://localhost:3000`. This necessitates a SAM template with which to generate the API.

CDK synth/deploy operations do not generate a SAM template, so a script has been written to extract the appropriate resources from the generated CDK templates and create a SAM template from them.

In an effort to reduce the amount of Docker containers used in local development (an issue that tends impedes rapid prototyping by slowing down repeated deployments), the construction of Lambda Layer `dists` that would otherwise occur as part of a local SAM API deployment has been extracted from the process. Lambda Layer construction can now occur separately from local SAM API deployment and only needs to be rerun if the contents of the layers change.

Additionally, this application now has multiple APIs, so each must be generated and deployed separately from one another. As of now there are two APIs:

* admin
* public

Variables that can be configured for local enviroment development are stored in `/src/scripts/tooling/local-testing/sam-config.json`.

For local development and testing:

```bash
# Synthesize CloudFormation templates locally
yarn synth:local

# Build Lambda layers for local testing
yarn build:layers

# Run script to generate SAM template from generated CDK templates
yarn build:<api> (admin or public)

# Start local API for admin functions
yarn run:<api> (admin or public)

# Do all the above in one step
yarn run:<api>:full (admin or public)

```

### Remote Environment Deployments

When deploying to a remote environment, it is important to ensure that the configuration variables for each stack are readily available in the remote AWS Parameter Store and Secrets Manager.

As per the [naming convention](#resource-naming-convention) of resources, each stack should have a `config` variable in Parameter Store that follows the pattern:

```
/{AppName}/{DeploymentName}/{StackName}/config
```
Example of the config parameter for CoreStack in the `dev` environment:
```
/reserveRecApi/dev/coreStack/config
```

Refer to the `defaults` variable in each stack instantiation file for the default structure of the stack's `config` parameter.


Deploy to specific environments:

```bash
# Development environment
yarn synth:dev (optional)
yarn deploy:dev

# Test environment
yarn synth:test (optional)
yarn deploy:test

# Prior to deployment, the log level can be set to inspect the deployment process
export LOG_LEVEL=debug
```

### Settings parameters

Some settings are String parameters at `/reserveRecApi/<env>/settings/<name>`, read at deploy into a Lambda environment variable (`lib/helpers/settings-params.js`). CDK only reads them: each must exist before a deploy, or the deploy fails. A changed value takes effect at the next deploy, or at once if the environment variable on the deployed function is set to match.

| Name | Values | Environment variable | Function |
|------|--------|----------------------|----------|
| `cancellationEmailEnabled` | `true` / `false` | `CANCELLATION_EMAIL_ENABLED` | `BookingsCancelPOST` (public) |
| `duplicateEmailRefuse` | `true` / `false` | `DUPLICATE_EMAIL_REFUSE` | `PreSignUp` |
| `holdLimitsEnabled` | `true` / `false` | `HOLD_LIMITS_ENABLED` | `BookingsPOST` (public) |
| `holdLimits` | JSON object, below | `HOLD_LIMITS` | `BookingsPOST` (public) |

Anything other than `true` is off. `holdLimits` takes any of the keys `removalsBeforeWait`, `holdsPerHour` and `holdsPerDay`, each an integer from 1 to 500, for example `{"removalsBeforeWait":3,"holdsPerDay":9}`. The object is the whole config: a key left out is off, and `{}` sets no limits. An invalid value turns all hold limits off and logs `event=hold_limits_config_invalid`.

The local SAM API does not set the bookings variables, so cancellation email and hold limits are off there.

### 🧪 Sandbox Environments

Sandbox environments allow developers to deploy fully isolated personal environments for testing. Each sandbox is completely independent from dev/test/prod and other sandboxes.

#### Prerequisites

- AWS CLI configured with appropriate credentials
- CDK bootstrapped in target account
- Access to copy SSM parameters and Secrets Manager secrets

#### Quick Start

```bash
# 1. Setup - copies config and secrets from dev
./scripts/sandbox-setup.sh <your-name>   # e.g., ./scripts/sandbox-setup.sh mark

# 2. Deploy all stacks
SANDBOX_NAME=<your-name> yarn sandbox:deploy

# 3. Teardown when done (destroys all resources)
./scripts/sandbox-teardown.sh <your-name>
```

#### Available Scripts

| Script | Description |
|--------|-------------|
| `./scripts/sandbox-setup.sh <name> [base-env]` | Copy SSM configs and secrets from base environment (default: dev) |
| `./scripts/sandbox-teardown.sh <name>` | Destroy CDK stacks, delete SSM params and secrets |
| `./scripts/sandbox-edit-config.sh <name> <stack>` | Edit a specific stack's config via $EDITOR |
| `yarn sandbox:synth` | CDK synth with SANDBOX_NAME env var |
| `yarn sandbox:deploy` | CDK deploy with SANDBOX_NAME env var |
| `yarn sandbox:destroy` | CDK destroy with SANDBOX_NAME env var |

#### Resource Naming

Sandbox resources follow the pattern: `{AppName}-{BaseEnv}-{SandboxName}-{StackName}`

Example with `sandboxName=mark` on `dev`:
- Stack: `ReserveRecApi-Dev-Mark-CoreStack`
- DynamoDB: `ReserveRecApi-Dev-Mark-ReferenceDataStack-ReferenceDataTable`
- SSM Paths: `/reserveRecApi/dev-mark/coreStack/config`

#### Full Stack Deployment

To deploy a complete sandbox environment across all three repositories:

```bash
# Setup (run once per sandbox)
cd reserve-rec-api && ./scripts/sandbox-setup.sh <name>
cd ../reserve-rec-admin && ./scripts/sandbox-setup.sh <name>
cd ../reserve-rec-public && ./scripts/sandbox-setup.sh <name>

# Deploy (API must be deployed first)
cd reserve-rec-api && SANDBOX_NAME=<name> yarn sandbox:deploy
cd ../reserve-rec-admin && SANDBOX_NAME=<name> yarn sandbox:deploy
cd ../reserve-rec-public && SANDBOX_NAME=<name> yarn sandbox:deploy

# Teardown
cd reserve-rec-api && ./scripts/sandbox-teardown.sh <name>
cd ../reserve-rec-admin && ./scripts/sandbox-teardown.sh <name>
cd ../reserve-rec-public && ./scripts/sandbox-teardown.sh <name>
```

#### Cost Considerations

Each sandbox creates dedicated AWS resources including:
- OpenSearch domain (~$80-100/month idle)
- DynamoDB tables
- Lambda functions
- Cognito user pools
- CloudFront distributions

**Important:** Always teardown sandboxes when not in use to avoid unnecessary costs.

#### Customizing Configuration

After setup, you can customize stack configs before deploying:

```bash
# Edit a specific stack's config
./scripts/sandbox-edit-config.sh <name> coreStack

# Or manually edit the SSM parameter
aws ssm get-parameter --name "/reserveRecApi/dev-<name>/coreStack/config" --query "Parameter.Value" --output text | jq .
```


## 📈 Event Metrics and Alarms

Handlers log operational events as `event=<name>` followed by JSON metadata. `lib/helpers/event-metrics.js` turns each name into a CloudWatch metric of the same name in the `ReserveRecApi/<env>` namespace via a metric filter on the emitting Lambda's log group. The full list is the comment block at the top of that file.

| Group | Metrics | Emitted by |
|-------|---------|------------|
| Bookings | `hold_created`, `hold_failed`, `hold_conflict`, `hold_refused_*`, `booking_completed`, `booking_complete_failed`, `complete_refused_*`, `confirmation_email_unsent`, `cancel_refused_*`, `remove_refused_*, `cancel_failed` | Public API stack (`BookingsPOST`, `BookingsCompletePOST`, `BookingsCancelPOST`) |
| Signup | `signup_refused`, `account_confirmed`, `account_created` | Public identity stack (`PreSignUp`, `AccountConfirmed`, `PreTokenGeneration`) |
| Email change | `email_changed`, `email_change_refused`, `email_change_observed`, `email_change_vetoed` | Public identity stack (`PreTokenGeneration`, `CustomMessage`) |
| Audit | `email_change_requested`, `attribute_update_failed`, `email_change_verified`, `attribute_verified`, `admin_attributes_updated`, `attributes_deleted` | Public identity stack (`CognitoAudit`) |

Four pages read these metrics, three from `lib/helpers/dashboards.js`: `ReserveRecApi-<env>-overview` (the API as a whole with 4XX less the answers each logged as an event, a table of 4XX from the access log, Lambda errors and duration across every function carrying the environment prefix, the event alarms and the inventory-return DLQ alarm), `-bookings` (the booking routes, each route's 4XX less its refusals, the booking events, inventory), `-accounts` (Cognito's own counters beside the trigger events) and, from reserve-rec-public, `-edge` (the WAF log in us-east-1, as Insights widgets).

Inventory is published every five minutes by `InventoryMetrics` in the booking workflow stack: `inventory_available` and `inventory_capacity` per `Activity` and `Product` for `Window=today` and `Window=week` (the next `inventoryMetricsHorizonDays`, default 7), plus totals with only `Window`. The bookings page draws them and the depletion rate. Every dimension value is a billed metric, so there is nothing per date or per asset.

Four gauges are drawn on the accounts page: `estimated_users`, `native_confirmed_users`, `unconfirmed_users` and `bcsc_users`, written hourly by `UserStatusCount` with `PutMetricData`. They are stocks rather than flows, so a metric filter would show zero between readings.

Alarms are configuration, not code. Each stack's SSM config (`publicApiStack` for the bookings metrics, `publicIdentityStack` for the rest) takes an `eventAlarms` object mapping an event name to the count per 5 minutes that trips its alarm; a metric with no entry has no alarm, except those in `DEFAULT_EVENT_ALARMS` (`hold_limits_config_invalid` at 1). A key naming a renamed event (`RENAMED_EVENTS`, e.g. `email_change_request_failed`, now `attribute_update_failed`) applies to the new name.

```json
"eventAlarms": { "<event name>": <count> }
```

The payment alarms and the gateway health check alarms publish to the core stack's ops alert SNS topic. A Lambda subscribed to it emails each alarm with SES, from the core stack's `sesFromEmail` (default `noreply@bcparks.ca`, the email dispatch sender) to the addresses in the core stack's `opsAlertEmails` config. SNS email subscriptions are not used: mail from SNS does not reach government mailboxes. With `opsAlertEmails` unset or empty, alarms are logged and not emailed. To change who is emailed, edit `/reserveRecApi/<env>/coreStack/config` and deploy:

```json
"opsAlertEmails": ["<address>", "<address>"]
```

Each booking handler's catch logs one outcome per request. A refusal is a 4xx returned on purpose: it is thrown with `refused(reason, ...)` from `src/handlers/bookings/refusals.js`, which sets `data: { refusal: '<reason>' }`, and logs `hold_refused_<reason>`, `complete_refused_<reason>`, `cancel_refused_<reason>`, or `remove_refused_<reason>`; a 5xx or an unexpected error logs `hold_failed`, `booking_complete_failed` or `cancel_failed`. A hold that loses a write race logs `hold_conflict`. `genericRefusal(reason)` logs the same event names, does not return the reason, and answers 400 with `GENERIC_FAILURE_MESSAGE`.

To add an event: log it as `event=<name>` with the base layer logger, add the name to `EVENT_GROUPS`, and pass it to `addEventMetrics` where the Lambda is defined. Functions that emit events set `logRetention`, which is what lets the metric filter attach to a log group that may not exist yet.

## 🚫 Signup Email Blocklist

The `PreSignUp` trigger refuses account creation, and `PreTokenGeneration` refuses an email change, for an address on the blocklist. Addresses are compared in canonical form (lowercase, subaddress tag removed, dots removed at Gmail), so `banned+x@gmail.com` and `b.a.n.n.e.d@gmail.com` match an entry for `banned@gmail.com`. See `src/layers/base/emailBlocklist.js`.

The list lives in the identity stack's `EmailBlocklist` DynamoDB table, one item per entry, each with a reason and date. Edit it with the tool, never by hand:

```bash
node src/scripts/tools/cognito/emailBlocklist.js --env dev list
node src/scripts/tools/cognito/emailBlocklist.js --env dev add address someone@example.com --reason "..."
node src/scripts/tools/cognito/emailBlocklist.js --env dev add domain example.com --reason "..."
node src/scripts/tools/cognito/emailBlocklist.js --env dev add pattern '^sample[0-9]{4,}@' --reason "..."
node src/scripts/tools/cognito/emailBlocklist.js --env dev add phone '+1 250 555 0100' --reason "..."
node src/scripts/tools/cognito/emailBlocklist.js --env dev remove address someone@example.com
node src/scripts/tools/cognito/emailBlocklist.js --env dev import list.json --reason "..."
```

Entry kinds: `address` (exact, canonical), `domain` (the domain and its subdomains), `pattern` (case-insensitive regular expression against the canonical address), `phone` (stored as E.164, matched against the sign-up's mobile and secondary numbers; refused as `phone_blocklist`). A warm Lambda re-reads the list every five minutes. The list is defence data: it is never committed here, and a failure to read it fails open so an outage never takes signup down.

## 🏗️ CDKProject Architecture

### Core Classes

#### CDKProject Class
The main orchestrator that manages the entire deployment lifecycle:

```javascript
class CDKProject {
  // Application configuration
  getAppName()           // Returns "ReserveRecApi"
  getDeploymentName()    // Returns environment (dev/test/prod)
  getRegion()           // Returns AWS region
  isOffline()           // Checks if deploying offline
}
```

#### StackPrimer Class
Handles stack initialization and configuration resolution:

```javascript
class StackPrimer {
  // Stack setup
  prime()              // Initializes stack configuration
  nameConstructs()     // Generates CDK construct identifiers
  getDeploymentConfig() // Loads environment-specific settings
  getSecrets()         // Resolves AWS Secrets Manager values
}
```

#### BaseStack Class
Common functionality for all stacks:

```javascript
class BaseStack extends Stack {
  // Resource management
  createScopedId()     // Generates unique resource identifiers
  getConstructId()     // Gets the identifier of a construct
}
```

### Creating a Stack

Each stack has the the following structure:

* defaults
* stack definition (extends BaseStack)
* stack creation function

#### Defaults

Each stack declares default values for any variables or resources that it will create. The `defaults` variable at the head of each stack file has the following structure:

```javascript
const defaults = {
  constructs: {
    constructName: {
      name: 'ConstructName'
    }
  }
  config: {
    configVariable: "configValue"
  }
  secrets: {
    secretName: {
      name: 'SecretName'
    }
  }
}
```
* `constructs` contains a list of every construct/resource that the stack declares. To follow the same naming convention across deployments, construct names are standardized. To reference the standardized construct name, use `this.getConstructId('constructName'). For example:

```javascript
const defaults = {
  constructs: {
    tableName: {
      name: 'DynamoDBTableName'
    }
  }
}

class TableStack extends BaseStack {
  // ...

  const table = new dynamodb.Table(
    this,
    this.getConstructId('tableName'),
    { props }
  )
}

// Resulting table construct name:
// reserveRecApi/env/tableStack/dynamoDBTableName
```

* `config` contains a copy of the configuration file found in the [SSM config parameter](#remote-environment-deployments) for that stack. Values required by the stack but not provided in SSM will assume the `defaults.config` value via JS object merge. To reference config values in the stack, use `this.getConfigValue('configVariable'). For example:

```javascript
const defaults = {
  config: {
    defaultTimezone: 'America/Vancouver',
    overrides: {
      importedDynamoDBTableName: 'DynamoDBTable'
    }
  }
}

class TableStack extends BaseStack {
  // ...

  const tz = this.getConfigValue('defaultTimezome');

  const importedTableName = this.getConfigValue('overrides')?.importedDynamoDBTableName;

  if (importedTableName) {
    // use imported table reference
    this.table = dynamodb.Table.fromTableName(this, `${this.getConstructId('tableName')}-Imported`, importedTableName);
  } else {
    // initialize new DynamoDBTable
  }

  // Resulting table construct name:
  // reserveRecApi/env/tableStack/dynamoDBTableName-Imported

}
```

* `secrets` contains a list of secret names that the stack will look for in the remote AWS Secrets Manager. Secret names follow the same [naming convention](#naming-components) as components. To reference secret values in a stack, use `this.getSecretValue('secretName')`. For example:

```javascript
const defaults: {
  secrets: {
    osPassword: {
      name: 'OpenSearchMasterUserPassword'
    }
  }
}

class OpenSearchStack extends BaseStack {
  // ...

  const osMasterUserPW = this.getSecretValue('osPassword');

  // Script will check Secrets Manager for
  // reserveRecApi/env/openSearchStack/openSearchMasterUserPassword
}
```

In offline mode, the script will not look for secrets.

#### Stack Definition

To inherit functionality from the `CDKProject` class, all stacks should extend the `BaseStack` class.

```javascript
class NewStack extends BaseStack {
  constructor(scope, primer) {
    super(scope, primer, defaults);
  // ...
  }
}
```
* `scope`: Application scope (`CDKProject.this`)
* `primer`: Stack primer reference for the stack.

#### Stack Primer

Since JavaScript class constructors are synchronous, the `BaseStack` constructor cannot asynchronously look for remote `config` and `secrets` values prior to creating its constructs. Therefore, prior to instantiating a class, a `StackPrimer` is used for asynchronous configuration.

The `StackPrimer` class ingests `defaults` and fetches the remote `config` and `secrets` values, and generates the standardized construct names following the [naming convention](#naming-components). Its `prime()` function should be run before instantiating the stack.

```javascript
const primer = new StackPrimer(scope, stackKey, defaults);
// stackKey: any name for the stack, ie 'tableStack'
```

#### Stack Creation Function

The stack creation function is an asynchronous function that bundles the stack and the stack primer and returns the newly created stack. It is called by `CDKProject` to initialize the stack.

```javascript
async function createTableStack(scope, stackKey) {
  try {
    const primer = new StackPrimer(scope, stackKey, defaults);
    await primer.prime();
    return new TableStack(scope, primer);
  } catch (error) {
    throw new Error(`Error creating TableStack: ${error}`);
  }
}
```

### Cross-Stack Communication

In a multistack deployment, there are producer stacks and consumer stacks. Producer stacks initialize AWS resources/constructs and export their references to SSM. Consumer stacks import these references at deployment time. As a result, stacks can theoretically be deployed independently from one another, though it is always wise to not specify which stack needs deploying - `cdk deploy` will run through all stacks and determine which stacks need updating, and leave the rest unchanged.

#### Cross-Stack Referencing
```javascript
// Exporting from one stack (BaseStack method)
this.exportReference(scope, key, value, description);

this.exportReference(this, 'baseLayer' this.baseLayer, 'Lambda Layer containing basic shared functions');

// Importing in another stack (BaseStack method)
const importedReference = this.resolveReference(scope, key);

const baseLayer = this.resolveReference(this, 'baseLayer');
```

## 📝 Additional Resources

### AWS Documentation
- [AWS CDK Developer Guide](https://docs.aws.amazon.com/cdk/latest/guide/)
- [Amazon DynamoDB Developer Guide](https://docs.aws.amazon.com/dynamodb/)
- [Amazon OpenSearch Service Developer Guide](https://docs.aws.amazon.com/opensearch-service/)
- [Amazon Cognito Developer Guide](https://docs.aws.amazon.com/cognito/)

### Project-Specific Documentation
- `/docs/` - Detailed API documentation
- `/src/scripts/` - Deployment and utility scripts
- `/test/` - Test documentation and examples

---

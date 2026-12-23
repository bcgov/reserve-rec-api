'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SETTINGS, settingParam } = require('../lib/helpers/settings-params');
const { renderTokens } = require('./helpers/cfnTokens');

const ROOT = path.join(__dirname, '..');
const SSM_STRING = 'AWS::SSM::Parameter::Value<String>';

describe('settingParam', () => {
  it('names the parameter under the environment', () => {
    expect(settingParam('dev', 'holdLimits')).toBe('/reserveRecApi/dev/settings/holdLimits');
  });

  it('refuses an unknown setting', () => {
    expect(() => settingParam('dev', 'holdLimitsPerWeek')).toThrow(/Unknown setting/);
  });
});

// An offline dev synth of the whole app, without bundling or AWS credentials.
describe('settings in the synthesized dev templates', () => {
  let outdir;
  let templates;

  beforeAll(() => {
    outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-synth-'));
    const env = {
      ...process.env,
      CDK_OUTDIR: outdir,
      ENABLE_BOOKINGS: 'true',
      ENABLE_MIGRATE: 'true',
      CDK_CONTEXT_JSON: JSON.stringify({
        '@context': 'dev',
        dev: { DEPLOYMENT_NAME: 'dev', AWS_REGION: 'ca-central-1', IS_OFFLINE: 'true', FAIL_FAST: 'true' },
        'aws:cdk:bundling-stacks': [],
      }),
      AWS_ACCESS_KEY_ID: '',
      AWS_SECRET_ACCESS_KEY: '',
      AWS_SESSION_TOKEN: '',
      AWS_CONFIG_FILE: os.devNull,
      AWS_SHARED_CREDENTIALS_FILE: os.devNull,
      AWS_EC2_METADATA_DISABLED: 'true',
    };
    delete env.AWS_PROFILE;
    execFileSync(process.execPath, ['bin/app.js'], { cwd: ROOT, env, stdio: 'ignore' });
    templates = Object.fromEntries(fs.readdirSync(outdir)
      .filter((f) => f.endsWith('.template.json'))
      .map((f) => [f, JSON.parse(fs.readFileSync(path.join(outdir, f), 'utf8'))]));
  }, 120000);

  afterAll(() => fs.rmSync(outdir, { recursive: true, force: true }));

  const template = (pattern) => {
    const names = Object.keys(templates).filter((f) => pattern.test(f));
    expect(names).toHaveLength(1);
    return templates[names[0]];
  };

  const functionEnv = (tmpl, nameSuffix) => {
    const fns = Object.values(tmpl.Resources).filter((r) => r.Type === 'AWS::Lambda::Function'
      && typeof r.Properties.FunctionName === 'string' && r.Properties.FunctionName.endsWith(nameSuffix));
    expect(fns).toHaveLength(1);
    return fns[0].Properties.Environment.Variables;
  };

  // The SSM parameter a `{ Ref }` resolves to, following a nested stack parameter to its parent.
  const ssmSource = (value, tmpl, parent) => {
    expect(Object.keys(value)).toEqual(['Ref']);
    const param = tmpl.Parameters[value.Ref];
    if (parent && param.Type === 'String') {
      const stackResource = Object.values(parent.Resources).find((r) => r.Type === 'AWS::CloudFormation::Stack'
        && r.Properties.Parameters?.[value.Ref]);
      return ssmSource(stackResource.Properties.Parameters[value.Ref], parent);
    }
    expect(param.Type).toBe(SSM_STRING);
    return param.Default;
  };

  it('sources DUPLICATE_EMAIL_REFUSE on PreSignUp from its parameter', () => {
    const identity = template(/^ReserveRecApi-Dev-PublicIdentityStack\.template\.json$/);
    const env = functionEnv(identity, '-PreSignUp');
    expect(ssmSource(env.DUPLICATE_EMAIL_REFUSE, identity)).toBe('/reserveRecApi/dev/settings/duplicateEmailRefuse');
  });

  it('grants the migration trigger required DynamoDB and Cognito permissions', () => {
    const identity = template(/^ReserveRecApi-Dev-PublicIdentityStack\.template\.json$/);
    const accountConfirmedFunction = Object.values(identity.Resources).find((resource) => (
      resource.Type === 'AWS::Lambda::Function'
      && typeof resource.Properties.FunctionName === 'string'
      && resource.Properties.FunctionName.endsWith('-AccountConfirmed')
    ));
    expect(accountConfirmedFunction).toBeDefined();
    const roleReference = accountConfirmedFunction.Properties.Role;
    const roleId = roleReference.Ref || roleReference['Fn::GetAtt']?.[0];
    const role = identity.Resources[roleId];
    const inlineStatements = (role.Properties.Policies || [])
      .flatMap((policy) => policy.PolicyDocument.Statement);
    const attachedStatements = Object.values(identity.Resources)
      .filter((resource) => resource.Type === 'AWS::IAM::Policy'
        && resource.Properties.Roles?.some((role) => role.Ref === roleId))
      .flatMap((resource) => resource.Properties.PolicyDocument.Statement);
    const actions = [...inlineStatements, ...attachedStatements]
      .flatMap((statement) => Array.isArray(statement.Action) ? statement.Action : [statement.Action]);

    expect(actions).toEqual(expect.arrayContaining([
      'dynamodb:GetItem',
      'dynamodb:UpdateItem',
      'dynamodb:TransactWriteItems',
      'dynamodb:BatchWriteItem',
      'cognito-idp:AdminDeleteUser',
      'cognito-idp:AdminDeleteUserAttributes',
      'cognito-idp:AdminGetUser',
      'cognito-idp:AdminUpdateUserAttributes',
    ]));
  });

  it('authorizes migration email requests and keeps token confirmation public', () => {
    const migrationTemplate = Object.values(templates).find((candidate) => (
      Object.values(candidate.Resources || {}).some((resource) => (
        resource.Type === 'AWS::Lambda::Function'
        && typeof resource.Properties.FunctionName === 'string'
        && resource.Properties.FunctionName.endsWith('-MigrateEmailPOST')
      ))
    ));
    expect(migrationTemplate).toBeDefined();

    const functions = Object.entries(migrationTemplate.Resources).filter(([, resource]) => (
      resource.Type === 'AWS::Lambda::Function'
      && ['-MigrateEmailPOST', '-MigrateConfirmPOST'].some((suffix) => (
        resource.Properties.FunctionName.endsWith(suffix)
      ))
    ));
    expect(functions).toHaveLength(2);
    const functionIds = Object.fromEntries(functions.map(([id, resource]) => [
      resource.Properties.FunctionName.endsWith('-MigrateEmailPOST') ? 'email' : 'confirm',
      id,
    ]));
    expect(Object.values(migrationTemplate.Resources).some((resource) => (
      resource.Type === 'AWS::ApiGateway::Method'
      && resource.Properties.HttpMethod === 'POST'
      && resource.Properties.AuthorizationType === 'CUSTOM'
      && JSON.stringify(resource.Properties.Integration).includes(functionIds.email)
    ))).toBe(true);
    expect(Object.values(migrationTemplate.Resources).some((resource) => (
      resource.Type === 'AWS::ApiGateway::Method'
      && resource.Properties.HttpMethod === 'POST'
      && resource.Properties.AuthorizationType === 'NONE'
      && JSON.stringify(resource.Properties.Integration).includes(functionIds.confirm)
    ))).toBe(true);

    // The status check is read-only and public, like confirm
    const [statusId, statusFn] = Object.entries(migrationTemplate.Resources).find(([, resource]) => (
      resource.Type === 'AWS::Lambda::Function'
      && String(resource.Properties.FunctionName).endsWith('-MigrateStatusPOST')
    )) || [];
    expect(statusFn).toBeDefined();
    expect(Object.values(migrationTemplate.Resources).some((resource) => (
      resource.Type === 'AWS::ApiGateway::Method'
      && resource.Properties.HttpMethod === 'POST'
      && resource.Properties.AuthorizationType === 'NONE'
      && JSON.stringify(resource.Properties.Integration).includes(statusId)
    ))).toBe(true);
    const statusActions = Object.values(migrationTemplate.Resources)
      .filter((resource) => resource.Type === 'AWS::IAM::Policy'
        && JSON.stringify(resource.Properties.Roles).includes(statusFn.Properties.Role['Fn::GetAtt'][0]))
      .flatMap((resource) => resource.Properties.PolicyDocument.Statement.flatMap((statement) => [].concat(statement.Action)));
    expect(statusActions.length).toBeGreaterThan(0);
    expect(statusActions.every((action) => ['dynamodb:GetItem', 'dynamodb:Query'].includes(action)
      || action.startsWith('logs:'))).toBe(true);
  });

  // Users must not set the migration state that POST /migrate/confirm and postAuthentication own
  it('lets public users write their profile attributes but not the custom:migration* state', () => {
    const clients = Object.values(templates).flatMap((tmpl) => Object.values(tmpl.Resources || {}))
      .filter((r) => r.Type === 'AWS::Cognito::UserPoolClient'
        && JSON.stringify(r.Properties.ClientName || '').includes('PublicUserPoolClient'));
    expect(clients).toHaveLength(1);
    const write = clients[0].Properties.WriteAttributes;

    expect(write.filter((name) => name.startsWith('custom:migration'))).toEqual([]);
    // Attributes the public apps save, and the attributes the BCSC provider maps
    expect(write).toEqual(expect.arrayContaining([
      'custom:city', 'custom:country', 'custom:licensePlate', 'custom:mobilePhone', 'custom:postalCode',
      'custom:province', 'custom:pwUpdate', 'custom:secondaryNumber', 'custom:streetAddress',
      'custom:unitNumber', 'custom:vehicleRegLocale',
      'email', 'given_name', 'family_name', 'address', 'phone_number',
    ]));
    // Cognito refuses these in a client write list ("Invalid write attributes specified")
    expect(write).not.toContain('email_verified');
    expect(write).not.toContain('phone_number_verified');
  });

  it('refuses a client write list that names a migration attribute', () => {
    const { publicClientWriteAttributes } = require('../lib/public-identity-stack/public-identity-stack');

    expect(() => publicClientWriteAttributes(['city', 'custom:migrationPending'])).toThrow(/migrationPending/);
    expect(() => publicClientWriteAttributes(undefined)).toThrow(/must be a list/);
    const attributes = publicClientWriteAttributes(['custom:city', 'city']).attributes();
    expect(attributes).toEqual(expect.arrayContaining(['custom:city', 'email']));
    expect(attributes).not.toContain('email_verified');
    expect(attributes).not.toContain('phone_number_verified');
  });

  describe('payment functions', () => {
    const PAYMENT_FUNCTIONS = ['-TransPubPOST', '-TransAdminPOST', '-TransAdminRecPOST'];
    const resources = () => Object.values(templates).flatMap((tmpl) => Object.values(tmpl.Resources || {}));
    const paymentFunctions = () => resources().filter((r) => r.Type === 'AWS::Lambda::Function'
      && PAYMENT_FUNCTIONS.some((suffix) => String(r.Properties.FunctionName).endsWith(suffix)));

    it('gives the payment functions 25 s, under the API Gateway limit', () => {
      expect(paymentFunctions().map((r) => r.Properties.Timeout)).toEqual([25, 25, 25]);
    });

    it('leaves REPORTING_API_SECRET unset when the reporting secret cannot be read', () => {
      for (const fn of paymentFunctions()) {
        expect(fn.Properties.Environment.Variables).not.toHaveProperty('REPORTING_API_SECRET');
      }
    });

    const paymentAlarms = (resourceList) => resourceList.filter((r) => r.Type === 'AWS::CloudWatch::Alarm'
      && r.Properties.AlarmName.startsWith('ReserveRecApi-dev-payment_'));

    // Public transactions are disabled in deployed environments, so the alarms must not depend on them.
    it('alarms on each payment failure event from the admin transactions stack only', () => {
      const adminNested = template(/AdminTransactionsNestedStack.*\.nested\.template\.json$/);
      const alarms = paymentAlarms(Object.values(adminNested.Resources));
      expect(alarms.map((a) => [a.Properties.AlarmName, a.Properties.Threshold]).sort()).toEqual([
        ['ReserveRecApi-dev-payment_booking_completion_failed', 1],
        ['ReserveRecApi-dev-payment_record_failed', 1],
        ['ReserveRecApi-dev-payment_unconfirmed', 1],
        ['ReserveRecApi-dev-payment_void_failed', 1],
      ]);
      expect(paymentAlarms(resources())).toHaveLength(6);
    });

    it('emails the ops alert topic from the payment failure and gateway health alarms', () => {
      const adminParent = template(/^ReserveRecApi-Dev-AdminApiStack\.template\.json$/);
      const adminNested = template(/AdminTransactionsNestedStack.*\.nested\.template\.json$/);
      const publicParent = template(/^ReserveRecApi-Dev-PublicApiStack\.template\.json$/);
      const actions = (tmpl, parent) => paymentAlarms(Object.values(tmpl.Resources)).map((a) => [a.Properties.AlarmName.replace('ReserveRecApi-dev-', ''),
        (a.Properties.AlarmActions || []).map((action) => ssmSource(action, tmpl, parent))]);
      const topic = ['/reserveRecApi/dev/coreStack/opsAlertTopicArn'];
      expect([...actions(adminNested, adminParent), ...actions(publicParent)].sort()).toEqual([
        ['payment_booking_completion_failed', topic],
        ['payment_gateway_check_missing', topic],
        ['payment_gateway_unhealthy', topic],
        ['payment_record_failed', topic],
        ['payment_unconfirmed', topic],
        ['payment_void_failed', topic],
      ]);
      const core = template(/^ReserveRecApi-Dev-CoreStack\.template\.json$/);
      expect(Object.values(core.Resources).filter((r) => r.Type === 'AWS::SNS::Topic')).toHaveLength(1);
    });

    it('schedules the gateway health check daily at 13:00 UTC', () => {
      const publicParent = template(/^ReserveRecApi-Dev-PublicApiStack\.template\.json$/);
      const rules = Object.values(publicParent.Resources).filter((r) => r.Type === 'AWS::Events::Rule');
      expect(rules.map((r) => r.Properties.ScheduleExpression)).toEqual(['cron(0 13 * * ? *)']);
    });

    it('counts the public payment events into the same metrics', () => {
      const publicNested = template(/PublicTransactionsNestedStack.*\.nested\.template\.json$/);
      const metrics = Object.values(publicNested.Resources).filter((r) => r.Type === 'AWS::Logs::MetricFilter')
        .map((r) => r.Properties.MetricTransformations[0]);
      expect(metrics).toEqual(expect.arrayContaining([
        expect.objectContaining({ MetricName: 'payment_unconfirmed', MetricNamespace: 'ReserveRecApi/dev' }),
        expect.objectContaining({ MetricName: 'payment_duplicate_refused', MetricNamespace: 'ReserveRecApi/dev' }),
      ]));
    });
  });

  describe('ops alert email', () => {
    let core;
    let fnId;
    beforeAll(() => {
      core = template(/^ReserveRecApi-Dev-CoreStack\.template\.json$/);
      fnId = Object.keys(core.Resources).find((id) => core.Resources[id].Type === 'AWS::Lambda::Function'
        && core.Resources[id].Properties.FunctionName === 'ReserveRecApi-dev-OpsAlertEmail');
    });

    it('subscribes only the email function to the ops alert topic', () => {
      const topicId = Object.keys(core.Resources).find((id) => core.Resources[id].Type === 'AWS::SNS::Topic');
      const subscriptions = Object.values(core.Resources).filter((r) => r.Type === 'AWS::SNS::Subscription');
      expect(subscriptions.map((r) => r.Properties)).toEqual([
        { Protocol: 'lambda', TopicArn: { Ref: topicId }, Endpoint: { 'Fn::GetAtt': [fnId, 'Arn'] } },
      ]);
    });

    it('sends from the email dispatch sender to opsAlertEmails, empty unless configured', () => {
      expect(core.Resources[fnId].Properties.Environment.Variables).toMatchObject({
        SES_FROM_EMAIL: 'noreply@bcparks.ca', OPS_ALERT_EMAILS: '', DEPLOYMENT_NAME: 'dev',
      });
    });

    it('may send only as the sender domain identity', () => {
      const roleId = core.Resources[fnId].Properties.Role['Fn::GetAtt'][0];
      const statements = Object.values(core.Resources)
        .filter((r) => r.Type === 'AWS::IAM::Policy' && r.Properties.Roles.some((role) => role.Ref === roleId))
        .flatMap((r) => r.Properties.PolicyDocument.Statement);
      expect(statements.map((s) => [s.Action, renderTokens(s.Resource)])).toEqual([
        ['ses:SendEmail', expect.stringMatching(/:ses:ca-central-1:\d{12}:identity\/bcparks\.ca$/)],
      ]);
    });
  });

  describe('public bookings functions', () => {
    let parent;
    let nested;
    beforeAll(() => {
      parent = template(/^ReserveRecApi-Dev-PublicApiStack\.template\.json$/);
      nested = template(/PublicBookingsNestedStack.*\.nested\.template\.json$/);
    });

    it('sources CANCELLATION_EMAIL_ENABLED on the cancel POST from its parameter', () => {
      const env = functionEnv(nested, '-BookingsCancelPOST');
      expect(ssmSource(env.CANCELLATION_EMAIL_ENABLED, nested, parent))
        .toBe('/reserveRecApi/dev/settings/cancellationEmailEnabled');
    });

    it('sources HOLD_LIMITS_ENABLED and HOLD_LIMITS on the hold POST from their parameters', () => {
      const env = functionEnv(nested, '-BookingsPOST');
      expect(ssmSource(env.HOLD_LIMITS_ENABLED, nested, parent)).toBe('/reserveRecApi/dev/settings/holdLimitsEnabled');
      expect(ssmSource(env.HOLD_LIMITS, nested, parent)).toBe('/reserveRecApi/dev/settings/holdLimits');
    });

    it('alarms on the first invalid hold limits config', () => {
      const alarms = Object.values(nested.Resources).filter((r) => r.Type === 'AWS::CloudWatch::Alarm'
        && r.Properties.MetricName === 'hold_limits_config_invalid');
      expect(alarms).toHaveLength(1);
      expect(alarms[0].Properties).toMatchObject({ Threshold: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold' });
    });
  });

  it('creates no settings parameters and keeps no old switch', () => {
    const all = JSON.stringify(Object.values(templates));
    for (const tmpl of Object.values(templates)) {
      const created = Object.values(tmpl.Resources || {})
        .filter((r) => r.Type === 'AWS::SSM::Parameter')
        .map((r) => JSON.stringify(r.Properties.Name));
      expect(created.filter((name) => name.includes('/settings/'))).toEqual([]);
    }
    expect(all).not.toMatch(/HOLD_LIMITS_ENABLED_PARAMETER|holdLimits\/enabled|distributionStack\/cancellationEmailEnabled/);
    expect(all).not.toMatch(/HOLD_REMOVALS_BEFORE_WAIT|HOLD_LIMIT_PER_(HOUR|DAY)/);
  });

  it('wires each setting to one function', () => {
    const all = JSON.stringify(Object.values(templates));
    for (const envName of Object.values(SETTINGS)) {
      expect(all.match(new RegExp(`"${envName}":`, 'g'))).toHaveLength(1);
    }
  });
});

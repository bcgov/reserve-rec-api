const { LambdaConstruct } = require('../../../lib/helpers/base-lambda');
const apigw = require('aws-cdk-lib/aws-apigateway');
const iam = require('aws-cdk-lib/aws-iam');
const { Stack } = require('aws-cdk-lib');

const defaults = {
  resources: {
    featureFlagsGetPublicFunction: {
      name: 'FeatureFlagsGetPublic',
    },
    featureFlagsGetAdminFunction: {
      name: 'FeatureFlagsGetAdmin',
    },
    featureFlagsPutFunction: {
      name: 'FeatureFlagsPUT',
    }
  }
};

class AdminFeatureFlagsConstruct extends LambdaConstruct {
  constructor(scope, id, props) {
    super(scope, id, {
      ...props,
      defaults: defaults
    });

    // Add /featureFlags resource
    this.featureFlagsResource = this.resolveApi().root.addResource('featureFlags');

    // Add /featureFlags/admin resource
    this.featureFlagsAdminResource = this.featureFlagsResource.addResource('admin');

    this.addCorsPreflightForResources([
      this.featureFlagsResource,
      this.featureFlagsAdminResource,
    ]);

    // GET /featureFlags (public - no auth required)
    this.featureFlagsGetPublicFunction = this.generateBasicLambdaFn(
      scope,
      'featureFlagsGetPublicFunction',
      'src/handlers/featureFlags/GET',
      'public.handler',
      {
        basicRead: true,
      }
    );

    this.featureFlagsResource.addMethod(
      'GET',
      new apigw.LambdaIntegration(this.featureFlagsGetPublicFunction),
      {
        authorizationType: apigw.AuthorizationType.NONE
      }
    );

    // GET /featureFlags/admin (admin - requires auth, superadmin check in handler)
    this.featureFlagsGetAdminFunction = this.generateBasicLambdaFn(
      scope,
      'featureFlagsGetAdminFunction',
      'src/handlers/featureFlags/GET',
      'admin.handler',
      {
        basicRead: true,
      }
    );

    this.featureFlagsAdminResource.addMethod(
      'GET',
      new apigw.LambdaIntegration(this.featureFlagsGetAdminFunction),
      {
        authorizationType: apigw.AuthorizationType.CUSTOM,
        authorizer: this.resolveAuthorizer()
      }
    );

    // PUT /featureFlags (admin - requires auth, superadmin check in handler)
    this.featureFlagsPutFunction = this.generateBasicLambdaFn(
      scope,
      'featureFlagsPutFunction',
      'src/handlers/featureFlags/PUT',
      'admin.handler',
      {
        basicReadWrite: true,
      }
    );

    this.featureFlagsResource.addMethod(
      'PUT',
      new apigw.LambdaIntegration(this.featureFlagsPutFunction),
      {
        authorizationType: apigw.AuthorizationType.CUSTOM,
        authorizer: this.resolveAuthorizer()
      }
    );

    // Grant permissions
    this.grantBasicRefDataTableRead(this.featureFlagsGetPublicFunction);
    this.grantBasicRefDataTableReadWrite(this.featureFlagsPutFunction);
    this.grantAuditTableWrite(this.featureFlagsPutFunction);

    // PUT looks up the caller's email for "Last updated by"
    const adminUserPoolId = props?.environment?.ADMIN_USER_POOL_ID;
    if (adminUserPoolId) {
      this.featureFlagsPutFunction.addToRolePolicy(new iam.PolicyStatement({
        actions: ['cognito-idp:AdminGetUser'],
        resources: [Stack.of(this).formatArn({ service: 'cognito-idp', resource: 'userpool', resourceName: adminUserPoolId })],
      }));
    }
  }
}

class PublicFeatureFlagsConstruct extends LambdaConstruct {
  constructor(scope, id, props) {
    super(scope, id, {
      ...props,
      defaults: defaults
    });

    // Add /featureFlags resource
    this.featureFlagsResource = this.resolveApi().root.addResource('featureFlags');

    this.addCorsPreflightForResources([
      this.featureFlagsResource,
    ]);

    // GET /featureFlags (public - no auth required)
    this.featureFlagsGetPublicFunction = this.generateBasicLambdaFn(
      scope,
      'featureFlagsGetPublicFunction',
      'src/handlers/featureFlags/GET',
      'public.handler',
      {
        basicRead: true,
      }
    );

    this.featureFlagsResource.addMethod(
      'GET',
      new apigw.LambdaIntegration(this.featureFlagsGetPublicFunction),
      {
        authorizationType: apigw.AuthorizationType.NONE
      }
    );

    // Grant permissions
    this.grantBasicRefDataTableRead(this.featureFlagsGetPublicFunction);
  }
}

module.exports = {
  AdminFeatureFlagsConstruct,
  PublicFeatureFlagsConstruct
};

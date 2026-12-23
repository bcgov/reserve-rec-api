const { validateSchema } = require('./schema');

// Fields every policy type carries. Identity fields are optional: a policy being previewed has none yet.
function headerFields(policyType) {
  return {
    pk: { type: 'string' },
    sk: { type: 'string' },
    gsipk: { type: 'string' },
    gsisk: { type: 'string' },
    globalId: { type: 'string' },
    createdAt: { type: 'string' },
    lastUpdated: { type: 'string' },
    schema: { type: 'string', enum: ['policy'] },
    policyType: { type: 'string', enum: [policyType] },
    policyId: { type: ['string', 'number'] },
    policyIdVersion: { type: 'integer', min: 1 },
    isLatest: { type: 'boolean' },
    displayName: { type: 'string', required: true },
    description: { type: 'string' },
    productRules: { type: 'object', required: true },
    productDateRules: { type: 'object' },
  };
}

// A validator for one policy type: the shared header plus that type's own top-level fields.
function policyValidator(policyType, fields = {}) {
  const schema = { type: 'object', fields: { ...headerFields(policyType), ...fields } };
  return {
    validate: (policy) => validateSchema(policy, schema),
  };
}

module.exports = { policyValidator };

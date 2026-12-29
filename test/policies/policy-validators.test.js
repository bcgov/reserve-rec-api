'use strict';

const LIVE_POLICIES = require('./fixtures/live-policies.json');

const VALIDATORS = {
  reservation: require('../../src/handlers/policies/validators/reservation-policy-validator'),
  party: require('../../src/handlers/policies/validators/party-policy-validator'),
  fee: require('../../src/handlers/policies/validators/fee-policy-validator'),
  change: require('../../src/handlers/policies/validators/change-policy-validator'),
};

const minimal = (extra = {}) => ({ displayName: 'Day use', productRules: {}, ...extra });
const codesAt = (issues) => issues.map(({ path, code }) => `${path}:${code}`);

describe('policy validators', () => {
  it.each(LIVE_POLICIES.map((policy) => [policy.pk, policy]))('accepts live policy %s with no errors or warnings', (_pk, policy) => {
    expect(VALIDATORS[policy.policyType].validate(policy)).toEqual({ errors: [], warnings: [] });
  });

  it.each(Object.keys(VALIDATORS))('accepts a new %s policy with only a name and product rules', (type) => {
    expect(VALIDATORS[type].validate(minimal())).toEqual({ errors: [], warnings: [] });
  });

  it.each([
    ['displayName', undefined, 'displayName:required'],
    ['productRules', undefined, 'productRules:required'],
    ['productRules', [], 'productRules:type'],
    ['productDateRules', 'daily', 'productDateRules:type'],
    ['schema', 'product', 'schema:enum'],
    ['policyType', 'fee', 'policyType:enum'],
    ['policyId', true, 'policyId:type'],
    ['policyIdVersion', 0, 'policyIdVersion:min'],
    ['policyIdVersion', 1.5, 'policyIdVersion:type'],
    ['isLatest', 'yes', 'isLatest:type'],
    ['pk', 3, 'pk:type'],
  ])('rejects a header %s of %p', (field, value, expected) => {
    const { errors } = VALIDATORS.change.validate(minimal({ [field]: value }));

    expect(codesAt(errors)).toEqual([expected]);
  });

  it('allows reservationContext on a reservation policy only', () => {
    const context = { reservationContext: { discoveryWindowStart: '2026-01-01' } };

    expect(VALIDATORS.reservation.validate(minimal(context)).warnings).toEqual([]);
    expect(codesAt(VALIDATORS.party.validate(minimal(context)).warnings)).toEqual(['reservationContext:unknown']);
  });
});

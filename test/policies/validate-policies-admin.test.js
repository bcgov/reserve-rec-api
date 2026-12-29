'use strict';

const { adminEvent, parse } = require('../helpers/adminEvent');
const { handler } = require('../../src/handlers/policies/validate/POST/admin');
const LIVE_POLICIES = require('./fixtures/live-policies.json');

const live = (pk) => LIVE_POLICIES.find((policy) => policy.pk === pk);
const post = (body, overrides = {}) => handler({ ...adminEvent({ body }), httpMethod: 'POST', ...overrides }, {}).then(parse);

describe('POST /validate-policies', () => {
  it('refuses a caller who is not a superadmin', async () => {
    const res = await handler(adminEvent({
      permissions: { 'bcparks_1': 'staff' },
      body: { policies: { fee: live('policy::fee::1') } },
    }), {}).then(parse);

    expect(res.status).toBe(403);
  });

  it.each([
    ['a missing body', null],
    ['a body that is not JSON', '{policies'],
    ['a body that is not an object', '[]'],
    ['no policies', '{}'],
    ['policies that are not an object', JSON.stringify({ policies: [] })],
    ['an empty policies object', JSON.stringify({ policies: {} })],
    ['an unknown policy type', JSON.stringify({ policies: { booking: { displayName: 'x' } } })],
    ['a policy that is not an object', JSON.stringify({ policies: { fee: 'standard' } })],
    ['a productDate that is not an object', JSON.stringify({ policies: { fee: live('policy::fee::1') }, productDate: '2026-07-01' })],
  ])('answers 400 for %s', async (_case, body) => {
    const res = await post(undefined, { body });

    expect(res.status).toBe(400);
  });

  it('returns a result for each policy sent, and nothing for the types not sent', async () => {
    const res = await post({
      policies: { reservation: live('policy::reservation::1'), party: live('policy::party::1') },
      productDate: { date: '2026-07-01' },
    });

    expect(res.status).toBe(200);
    expect(res.data).toEqual({
      valid: true,
      results: {
        reservation: { valid: true, errors: [], warnings: [] },
        party: { valid: true, errors: [], warnings: [] },
      },
    });
  });

  it('is invalid overall when any one policy has errors, and keeps warnings apart', async () => {
    const { displayName, ...unnamedChange } = live('policy::change::1');

    const res = await post({
      policies: { fee: { ...live('policy::fee::1'), colour: 'red' }, change: unnamedChange },
    });

    expect(res.status).toBe(200);
    expect(res.data.valid).toBe(false);
    expect(res.data.results.fee).toMatchObject({ valid: true, errors: [], warnings: [{ path: 'colour', code: 'unknown' }] });
    expect(res.data.results.change).toMatchObject({ valid: false, errors: [{ path: 'displayName', code: 'required' }] });
  });
});

const { planLocations, changedFields } = require('../src/scripts/tools/cognito/backfillUserCountry');
const { userProvince } = require('../lib/handlers/cognitoTriggers/postConfirmation/userCountry');

const user = (sub, attrs = {}) => ({
  Username: sub,
  Attributes: [{ Name: 'sub', Value: sub }, ...Object.entries(attrs).map(([Name, Value]) => ({ Name, Value }))],
});

describe('backfill planLocations', () => {
  it('takes the custom attributes, falling back to the BCSC address as ISO codes, and skips users with neither', () => {
    expect(planLocations([
      user('native', { 'custom:country': ' US ', 'custom:province': 'US-WA' }),
      user('bcsc', { address: JSON.stringify({ region: 'BC', country: 'CA' }) }),
      user('bcsc-us', { address: JSON.stringify({ region: 'WA', country: 'US' }) }),
      user('both', { 'custom:country': 'CA', address: JSON.stringify({ country: 'CA' }) }),
      user('none'),
      user('bad-address', { address: '{not json' }),
    ])).toEqual([
      { sub: 'native', country: 'US', province: 'US-WA' },
      { sub: 'bcsc', country: 'CA', province: 'CA-BC' },
      { sub: 'bcsc-us', country: 'US', province: 'US-WA' },
      { sub: 'both', country: 'CA', province: '' },
    ]);
  });

  it('only writes fields that Cognito has and that differ from the record', () => {
    expect(changedFields({ country: 'CA', province: 'CA-BC' }, { country: 'Canada', province: 'CA-BC' })).toEqual(['country']);
    expect(changedFields({ country: 'CA', province: '' }, { country: 'CA', province: 'British Columbia' })).toEqual([]);
  });
});

describe('userProvince', () => {
  it('prefers custom:province and leaves an already-prefixed or country-less region alone', () => {
    expect(userProvince({ 'custom:province': 'CA-ON' }, { region: 'BC', country: 'CA' })).toBe('CA-ON');
    expect(userProvince({}, { region: 'CA-BC', country: 'CA' })).toBe('CA-BC');
    expect(userProvince({}, { region: 'BC' })).toBe('BC');
    expect(userProvince({}, {})).toBe('');
  });
});

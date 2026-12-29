/**
 * The country to store on a user record: custom:country, else the BCSC address country.
 * Both are ISO 3166-1 alpha-2 codes.
 * @param {Object} userAttributes - Cognito user attributes
 * @param {Object} address - parsed BCSC address claim
 * @returns {string}
 */
function userCountry(userAttributes = {}, address = {}) {
  return userAttributes['custom:country'] || address.country || '';
}

/**
 * The province to store on a user record: custom:province, else the BCSC address
 * region as an ISO 3166-2 code (BCSC sends "BC"; we store "CA-BC").
 * @param {Object} userAttributes - Cognito user attributes
 * @param {Object} address - parsed BCSC address claim
 * @returns {string}
 */
function userProvince(userAttributes = {}, address = {}) {
  if (userAttributes['custom:province']) return userAttributes['custom:province'];
  const region = (address.region || '').trim();
  const country = (address.country || '').trim();
  if (!region) return '';
  if (!country || region.includes('-')) return region;
  return `${country}-${region}`.toUpperCase();
}

module.exports = { userCountry, userProvince };

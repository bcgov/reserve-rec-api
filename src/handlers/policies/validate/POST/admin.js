const { Exception, logger, requestIdentity, sendResponse, checkAuthContext } = require('/opt/base');

const VALIDATORS = {
  reservation: require('../../validators/reservation-policy-validator'),
  party: require('../../validators/party-policy-validator'),
  fee: require('../../validators/fee-policy-validator'),
  change: require('../../validators/change-policy-validator'),
};

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseBody(raw) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Exception('Request body must be valid JSON', { code: 400 });
  }
  if (!isPlainObject(body)) {
    throw new Exception('Request body must be a JSON object', { code: 400 });
  }

  const { policies, productDate } = body;
  if (!isPlainObject(policies) || Object.keys(policies).length === 0) {
    throw new Exception(`"policies" must be an object holding at least one of: ${Object.keys(VALIDATORS).join(', ')}`, { code: 400 });
  }
  for (const [type, policy] of Object.entries(policies)) {
    if (!Object.hasOwn(VALIDATORS, type)) {
      throw new Exception(`Unknown policy type "${type}". Expected one of: ${Object.keys(VALIDATORS).join(', ')}`, { code: 400 });
    }
    if (!isPlainObject(policy)) {
      throw new Exception(`policies.${type} must be an object`, { code: 400 });
    }
  }
  if (productDate !== undefined && !isPlainObject(productDate)) {
    throw new Exception('"productDate" must be an object', { code: 400 });
  }
  return { policies, productDate };
}

/**
 * @api {post} /validate-policies POST
 * Validate policies against the data model without saving them
 */
exports.handler = async (event, context) => {
  logger.info('POST Validate Policies', requestIdentity(event));

  if (event?.httpMethod === 'OPTIONS') {
    return sendResponse(200, null, 'Success', null, context);
  }

  try {
    checkAuthContext(event, 'superadmin');
    const { policies, productDate } = parseBody(event?.body);

    const results = {};
    for (const [type, policy] of Object.entries(policies)) {
      const { errors, warnings } = VALIDATORS[type].validate(policy, { productDate });
      results[type] = { valid: errors.length === 0, errors, warnings };
    }
    const valid = Object.values(results).every((result) => result.valid);

    return sendResponse(200, { valid, results }, valid ? 'Policies are valid' : 'Policies have errors', null, context);
  } catch (error) {
    logger.error('Error validating policies', error?.message || error);
    return sendResponse(
      Number(error?.code) || 400,
      null,
      error?.message || 'Error validating policies',
      error?.message || 'Unknown error',
      context
    );
  }
};

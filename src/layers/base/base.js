const axios = require('axios');
const crypto = require("crypto");
const { ApiGatewayManagementApiClient, PostToConnectionCommand } = require('@aws-sdk/client-apigatewaymanagementapi');
const { DateTime } = require('luxon');
const { createLogger, format, transports } = require("winston");
const { combine, timestamp } = format;

const DEFAULT_TIMEZONE = 'America/Vancouver';

const LEVEL = process.env.LOG_LEVEL || "error";

const logger = createLogger({
  level: LEVEL,
  format: combine(
    timestamp(),
    format.printf((info) => {
      // Normalize the message
      let msg = '';
      if (typeof info.message === "string") {
        msg = info.message;
      } else {
        try {
          msg = JSON.stringify(info.message);
        } catch {
          msg = String(info.message);
        }
      }

      // winston merges object arguments into info but drops the rest, such as logger.debug('event:', JSON.stringify(e))
      const extra = (info[Symbol.for('splat')] || []).filter((a) => a === null || typeof a !== 'object');
      if (extra.length) msg = [msg, ...extra.map(String)].join(' ');

      // Handle metadata
      const { level, message, timestamp, ...rest } = info;
      let restStr = '';
      try {
        restStr = JSON.stringify(rest)
      } catch {
        restStr = String(rest)
      }
      let meta = Object.keys(rest).length > 0 ? restStr : "";

      return `${info.timestamp} [${info.level.toUpperCase()}]: ${msg}${meta ? " " + meta : ""}`;
    })
  ),
  transports: [new transports.Console()],
});

/**
 * Coerces a status code into something API Gateway will accept.
 *
 * A Lambda proxy response carrying a statusCode outside 100-599 is rejected by API
 * Gateway, which then returns its own opaque 502 -- so an out-of-range code silently
 * replaces the handler's intended error with a far less useful one.
 */
const normalizeStatusCode = function (code) {
  const parsed = Number(code);
  if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) {
    return parsed;
  }
  return 500;
};

/**
 * JSON.stringify that cannot throw.
 *
 * Handlers pass raw caught errors straight into the response body. AWS SDK errors hold a
 * circular `IncomingMessage -> req -> res` chain, so stringifying one throws and the
 * Lambda returns nothing at all -- API Gateway turns that into a 502 and the real cause
 * survives only in CloudWatch. Errors are also awkward in their own right: their
 * properties are non-enumerable, so a plain stringify renders them as `{}`.
 *
 * Errors are therefore projected down to the fields worth returning, which both removes
 * the circular chain and stops us walking the SDK's buffered HTTP response. Anything else
 * that is somehow still circular degrades to a marker rather than taking the response down.
 */
const safeStringify = function (value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, function (key, val) {
      if (val instanceof Error) {
        return {
          name: val.name,
          message: val.message,
          ...(val.code !== undefined ? { code: val.code } : {})
        };
      }
      if (val !== null && typeof val === 'object') {
        if (seen.has(val)) {
          return '[Circular]';
        }
        seen.add(val);
      }
      return val;
    });
  } catch (err) {
    // Last resort: never let response serialization be the thing that fails the request.
    logger.error('Failed to serialize response body', err?.message || err);
    return JSON.stringify({
      code: 500,
      data: null,
      msg: 'Response could not be serialized',
      error: String(err?.message || err)
    });
  }
};

/**
 * Constructs a response object with the provided parameters.
 * @param {number} code - The HTTP status code of the response.
 * @param {*} data - The data payload of the response.
 * @param {string} message - The message associated with the response.
 * @param {string|null} error - The error message, if any, associated with the response.
 * @param {*} context - Additional context or metadata related to the response.
 * @param {*} [other=null] - Additional fields to include in the response body.
 * @returns {object} - The constructed response object.
 */
const sendResponse = function (code, data, message, error, context, other = null) {
  const statusCode = normalizeStatusCode(code);

  // All responses must include the following fields as a minimum.
  // serverTime lets clients gate the booking window on server time, not the device clock.
  // Raw error objects and the Lambda context expose internals; only a plain message goes out.
  let body = {
    code: statusCode,
    data: data,
    msg: message,
    error: typeof error === "string" ? error : null,
    serverTime: Date.now()
  };

  // Prepare headers
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Headers":
      "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "OPTIONS,GET,POST,PUT",
    "Access-Control-Allow-Credentials": true
  };

  // A 503 from a throttled dependency tells the client when to come back.
  if (statusCode === 503 && data?.retryAfter) {
    headers["Retry-After"] = String(data.retryAfter);
    headers["Access-Control-Expose-Headers"] = "Retry-After";
  }

  // If other fields are present, add them to body
  if (other) {
    body = Object.assign(body, other);
  }

  const response = {
    statusCode: statusCode,
    headers: headers,
    body: safeStringify(body),
  };
  return response;
};

const checkWarmup = function (event) {
  if (event?.warmup === true) {
    return true;
  } else {
    return false;
  }
};

/**
 * Handle CORS preflight requests
 * @param {Object} event - Lambda event
 * @param {Object} context - Lambda context
 * @returns {Object|null} - Response object if OPTIONS request, null otherwise
 */
const handleCORS = function (event, context) {
  if (event?.httpMethod === "OPTIONS") {
    return sendResponse(200, {}, "Success", null, context);
  }
  return null;
};

const getNowISO = function (tz = null) {
  return getNow(tz).toISO();
};

const getNow = function (tz = null) {
  if (!tz) {
    tz = 'UTC';
  }
  return DateTime.now().setZone(tz);
};

const getNowEpoch = function () {
  return DateTime.now().toMillis();
}

const epochToISO = function (epochMillis, tz = DEFAULT_TIMEZONE) {
  return DateTime.fromMillis(epochMillis).setZone(tz).toISO();
}

const isoToEpoch = function (isoString) {
  return DateTime.fromISO(isoString).toMillis();
}

async function httpGet(url, params = null, headers = null) {
  try {
    let request = {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'None',
        'Accept': 'application/json',
      }
    };
    if (params) {
      request.params = params;
    }
    if (headers) {
      request.headers = { ...headers, ...request.headers };
    }
    return await axios.get(encodeURI(url), request);
  } catch (error) {
    logger.debug('Error getting data register records: getDataRegisterRecords function in dataRegister layer');
    throw error;
  }
}

const buildDateTimeFromShortDate = function (shortDate, tz = DEFAULT_TIMEZONE) {
  return DateTime.fromFormat(shortDate, 'yyyy-LL-dd', { zone: tz });
};

const buildDateRange = function (startDate, endDate, format = 'yyyy-LL-dd') {
  let dateRange = [];
  // convert startDate and endDate to DateTime objects
  const startDateTime = DateTime.fromISO(startDate);
  const endDateTime = DateTime.fromISO(endDate);
  let currentDate = startDateTime;
  while (currentDate <= endDateTime) {
    dateRange.push(currentDate.toFormat(format));
    currentDate = currentDate.plus({ days: 1 });
  }
  return dateRange;
};

/**
 * Sends a message to a specified WebSocket connection using AWS API Gateway.
 *
 * @param {string} targetConnectionId - The ID of the target WebSocket connection.
 * @param {string} domainName - The domain name of the API Gateway endpoint.
 * @param {string} stage - The stage of the API Gateway endpoint.
 * @param {string} message - The message to be sent to the target connection.
 * @returns {Promise<void>} - A promise that resolves when the message is sent.
 * @throws {Error} - Throws an error if the message fails to send.
 */
async function sendMessage(targetConnectionId, domainName, stage, message) {
  const client = new ApiGatewayManagementApiClient({
    endpoint: `${domainName}/${stage}`
  });

  const params = {
    ConnectionId: targetConnectionId,
    Data: JSON.stringify({ message })
  };

  try {
    logger.debug("params:", params);
    const command = new PostToConnectionCommand(params);
    const response = await client.send(command);
    logger.debug("response:", response);
    logger.info(`Message sent to connectionId: ${targetConnectionId}`);
  } catch (error) {
    console.error(`Failed to send message to connectionId: ${targetConnectionId}`, error);
  }
}

/**
 * Helper function to parse and remove key/data items from the object
 *
 * @param {Object} obj - object
 * @param {Array} fields - fields that need to be filtered out
 *
 * @returns {Object} Filtered object
 */
function removeFields(obj, fields) {
  if (!obj || typeof obj !== 'object') return obj;
  const filter = Object.fromEntries(
    Object.entries(obj).filter(([key]) => !fields.includes(key))
  );

  return filter;
}
  
/**
 * Resolves the effective response-filtering role for a user against a specific
 * collection. Superadmin permissions live at the top level of authContext.permissions
 * (`{ superadmin: 'superadmin' }`) — without this helper, a per-collection lookup
 * misses that and falls through to 'default', which strips fields like adminNotes
 * even from superadmin responses.
 *
 * @param {Object} authContext - object returned by checkAuthContext
 * @param {string} collectionId - collection being read
 * @returns {string} role to pass to filterByRole
 */
function effectiveCollectionRole(authContext, collectionId) {
  if (authContext?.permissions?.['superadmin'] === 'superadmin') {
    return 'superadmin';
  }
  const tier = authContext?.permissions?.[collectionId];
  return Object.hasOwn(TIER_RANK, tier ?? '') ? tier : 'default';
}

/**
 * Filter and sanitize the response for user role
 *
 * @param {Object} res - a single item, an array of items, or a list result `{ items, lastEvaluatedKey }`
 * @param {String} role - user role which is used for removing items
 * @param {Object} ROLE_BASED_FILTERS - object of roles with an array of attributes that
 *                                      need to be removed
 *
 * @returns {Object} Filtered response data object
 */
function filterByRole(res, role = 'default', ROLE_BASED_FILTERS) {
  // Return the response as-is for superadmin
  if (role === 'superadmin') {
    return res
  }

  // Determine the fields to remove by role, e.g. "adminNotes"
  // No role means user gets default role (least privilege)
  const fieldsToFilter = ROLE_BASED_FILTERS[role] ?? ROLE_BASED_FILTERS.default;
  const strip = (obj) => removeFields(obj, fieldsToFilter);

  if (Array.isArray(res)) return res.map(strip);
  if (Array.isArray(res?.items)) return { ...res, items: res.items.map(strip) };
  return strip(res);
}

// Superadmin is not a rank: it comes only from the permissions.superadmin key.
const TIER_RANK = { limited: 1, staff: 2 };

// True when the held tier is the required tier or a higher one; unknown tiers never qualify.
function meetsTier(heldTier, requiredTier) {
  if (!Object.hasOwn(TIER_RANK, heldTier ?? '') || !Object.hasOwn(TIER_RANK, requiredTier ?? '')) return false;
  return TIER_RANK[heldTier] >= TIER_RANK[requiredTier];
}

// Admin roles, least to most access (#682). Park Operator and Park Staff are scoped to facilities.
const ROLE_RANK = { parkStaff: 1, parkOperator: 2, hqAdmin: 3, superadmin: 4 };
const SCOPED_ROLES = ['parkStaff', 'parkOperator'];
// The legacy tier a record without `role` needs for a role check; hqAdmin and up have none.
const ROLE_LEGACY_TIER = { parkStaff: 'limited', parkOperator: 'staff' };
const MAX_REQUESTED_FACILITY_KEYS = 100;
const FACILITY_KEY = /^[^:]+::[^:]+::[^:]+$/;

const refuse = (message, code = 403) => new Exception(`Unauthorized: ${message}`, { code });
// One parse per request, shared by every helper.
const parsedContexts = new WeakMap();

/**
 * The admin authorizer's context, parsed once: { sub, role, permissions, facilities }.
 * `role` is null for a record without one; `facilities` is the key list for Park Operator
 * and Park Staff, null otherwise. A malformed value is refused with 401.
 */
function adminContext(event) {
  if (process.env.AWS_SAM_LOCAL === 'true') {
    return { sub: 'local-dev', role: 'superadmin', permissions: { superadmin: 'superadmin' }, facilities: null };
  }
  if (event && parsedContexts.has(event)) return parsedContexts.get(event);
  const authorizer = event?.requestContext?.authorizer || {};
  let context;
  try {
    const role = authorizer.role || null;
    const facilities = SCOPED_ROLES.includes(role) ? JSON.parse(authorizer.facilities) : null;
    if (facilities && !(Array.isArray(facilities) && facilities.every((key) => typeof key === 'string'))) throw new Error();
    if (SCOPED_ROLES.includes(role) && !facilities) throw new Error();
    context = {
      sub: authorizer.principalId || event?.requestContext?.claims?.sub,
      role,
      permissions: JSON.parse(authorizer.permissions || '{}'),
      facilities,
    };
  } catch {
    logger.warn('Could not parse the admin authorizer context');
    throw new Exception('Unauthorized - Invalid permissions format', { code: 401 });
  }
  if (event) parsedContexts.set(event, context);
  return context;
}

// null = every facility (Superadmin and HQ Admin); otherwise the caller's keys, maybe none.
function permittedFacilityKeys(authContext) {
  if (authContext?.permissions?.superadmin === 'superadmin') return null;
  return Array.isArray(authContext?.facilities) ? authContext.facilities : [];
}

function meetsRole(context, minRole) {
  return Object.hasOwn(ROLE_RANK, minRole) && ROLE_RANK[context.role] >= ROLE_RANK[minRole];
}

/** Refuses (403) a caller whose role is below `minRole`. A record without `role` never passes. */
function requireRole(event, minRole) {
  const context = adminContext(event);
  if (!meetsRole(context, minRole)) throw refuse(`requires the ${minRole} role or higher`);
  return context;
}

/**
 * Entry check for endpoints that scope each record afterwards: `minRole` or higher, or, for a
 * record without `role`, the tier `minRole` maps to in at least one collection.
 */
function requireAdminEntry(event, minRole) {
  const context = adminContext(event);
  if (context.role) return requireRole(event, minRole);
  const tier = ROLE_LEGACY_TIER[minRole];
  if (!tier || !Object.values(context.permissions).some((held) => meetsTier(held, tier))) {
    throw refuse(`requires the ${minRole} role or higher`);
  }
  return context;
}

// A record without `role`: the tier the role maps to, in the collection of every key.
function legacyTierCovers(context, minRole, keys) {
  const tier = ROLE_LEGACY_TIER[minRole];
  return Boolean(tier) && keys.every((key) => meetsTier(context.permissions[key.split('::')[0]], tier));
}

/**
 * For a record's own facility keys (a booking's `facilityKeys`, an activity's facilities).
 * All-access callers (Superadmin, HQ Admin) who meet `minRole` pass before the keys are read.
 * A scoped caller passes when any key is theirs. A record with no keys (a booking made
 * before #712) falls back to its `collectionId`: checked on the tier of a caller without a
 * role, refused for scoped ones. A caller without a role is refused when there is neither.
 */
function checkFacilityScope(event, minRole, recordKeys, collectionId = null) {
  const context = adminContext(event);
  if (context.role && meetsRole(context, minRole) && !permittedFacilityKeys(context)) return context;
  if (!Array.isArray(recordKeys) || recordKeys.length === 0) {
    if (typeof collectionId !== 'string' || !collectionId) throw refuse('the record has no facilities');
    if (!context.role) {
      if (!meetsTier(context.permissions[collectionId], ROLE_LEGACY_TIER[minRole])) throw refuse('no access to this collection');
      return context;
    }
    if (!meetsRole(context, minRole) || permittedFacilityKeys(context)) throw refuse('no access to this record');
    return context;
  }
  if (!context.role) {
    if (!legacyTierCovers(context, minRole, recordKeys)) throw refuse('no access to this facility');
    return context;
  }
  if (!meetsRole(context, minRole)) throw refuse(`requires the ${minRole} role or higher`);
  const permitted = permittedFacilityKeys(context);
  if (permitted && !recordKeys.some((key) => permitted.includes(key))) throw refuse('no access to this facility');
  return context;
}

/**
 * For a list of facility keys the caller sent. 400 unless it is a non-empty list of at most
 * MAX_REQUESTED_FACILITY_KEYS well-formed keys; 403 unless every key is in scope.
 */
function checkRequestedFacilityKeys(event, minRole, requestedKeys) {
  const context = adminContext(event);
  if (!Array.isArray(requestedKeys) || requestedKeys.length === 0 || requestedKeys.length > MAX_REQUESTED_FACILITY_KEYS
    || !requestedKeys.every((key) => typeof key === 'string' && FACILITY_KEY.test(key))) {
    throw new Exception(`Invalid facility keys: send 1 to ${MAX_REQUESTED_FACILITY_KEYS} keys like collectionId::facilityType::facilityId`, { code: 400 });
  }
  if (!context.role) {
    if (!legacyTierCovers(context, minRole, requestedKeys)) throw refuse('no access to one or more facilities');
    return context;
  }
  if (!meetsRole(context, minRole)) throw refuse(`requires the ${minRole} role or higher`);
  const permitted = permittedFacilityKeys(context);
  if (permitted && !requestedKeys.every((key) => permitted.includes(key))) throw refuse('no access to one or more facilities');
  return context;
}

/**
 * 
 * @param {Object} event - event object
 * @param {string} requiredTier - minimum tier ( e.g. limited, staff) required to continue
 * @param {string} collectionId - collectionId passed by endpoint
 * 
 * @returns {Object} - authContext from the event (given it passes all checks)
 */

function checkAuthContext(event, requiredTier = null, collectionId = null) {
  // Bypass auth checks when running locally with SAM
  if (process.env.AWS_SAM_LOCAL === 'true') {
    return {
      sub: 'local-dev',
      permissions: { superadmin: 'superadmin' },
    };
  }

  // Accept explicit collectionId (e.g. from query params) or fall back to path parameter
  const colId = collectionId || event?.pathParameters?.collectionId;
  
  try {
    const authContext = {
      sub: event.requestContext?.authorizer?.principalId || event.requestContext?.claims?.sub,
    };

    // Park Operator and Park Staff only reach endpoints through the facility helpers (#682).
    if (SCOPED_ROLES.includes(event?.requestContext?.authorizer?.role)) {
      throw new Exception("Unauthorized: this endpoint is not open to facility-scoped roles.", { code: 403 });
    }

    authContext.permissions = JSON.parse(event?.requestContext?.authorizer?.permissions || '{}');
    const isSuperAdmin = authContext.permissions['superadmin'] === 'superadmin';

    if (isSuperAdmin) {
      return authContext; // SuperAdmin has access to everything, don't need to check further
    }

    // If a collectionId is specified, check authContext.permissions for that collection
    if (colId) {
      if (!authContext.permissions[colId]) {
        throw new Exception(
          "Unauthorized: User does not have access to this specific collection.",
          { code: 403 },
        );
      }

      // If a requiredTier is specified e.g. 'staff' for POST/PUT,
      // verify the user's tier for this collection is at least that tier
      if (requiredTier && !meetsTier(authContext.permissions[colId], requiredTier)) {
        throw new Exception(
          `Unauthorized: User does not have the required permission tier for this operation.`,
          { code: 403 },
        );
      }

    // No collectionId — check that the user holds at least the required tier in one collection
    } else {
      if (requiredTier && !Object.values(authContext.permissions).some((tier) => meetsTier(tier, requiredTier))) {
        throw new Exception(
          `Unauthorized: User does not have the required permission tier for this operation.`,
          { code: 403 },
        );
      }
    }

    return authContext;
  } catch (e) {
    // Let errors bubble up
    if (e instanceof Exception) {
      throw e;
    }
    logger.warn('Could not parse permissions from authorizer context');
    throw new Exception("Unauthorized - Invalid permissions format", { code: 401 });
  }
}

function getRequestClaimsFromEvent(event) {
  try {
    // No longer decoding raw headers
    // Trusting only the authorizer context
    const authContext = event.requestContext?.authorizer;

    if (authContext) {
      // Check if user is authenticated (new public authorizer format)
      const isAuthenticated = authContext.isAuthenticated === 'true' || authContext.isAuthenticated === true;

      if (!isAuthenticated) {
        // Unauthenticated user - no guest access allowed for bookings
        logger.info('Unauthenticated user detected from authorizer context - no claims available');
        return null;
      }

      // Authenticated user - return claims from context or claims object
      if (authContext.claims) {
        return authContext.claims;
      }

      // New context format - construct claims object from individual fields
      if (authContext.userId && authContext.userId !== 'guest') {
        return {
          sub: authContext.userId,
          email: authContext.email || '',
          username: authContext.username || '',
          'cognito:username': authContext.username || '',
          userType: authContext.userType || 'authenticated'
        };
      }
    }

    logger.info('No authenticated context found');
    return null;
  } catch (error) {
    logger.error(`Error retrieving request claims: ${error.message}`);
    return null;
  }
}

function getHeaderValue(headers, name) {
  const lower = name.toLowerCase();
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : headers[key];
}

const REDACTED_HEADERS = ['authorization', 'x-id-token', 'cookie'];
const REDACTED_QUERY_PARAMS = ['token'];

function maskKeys(values, names) {
  if (!values) return values;
  return Object.fromEntries(Object.entries(values).map(([key, value]) =>
    [key, names.includes(key.toLowerCase()) ? '[redacted]' : value]));
}

/** Headers safe to log: credentials (Authorization, X-Id-Token, Cookie) are masked. */
function redactHeaders(headers) {
  return maskKeys(headers, REDACTED_HEADERS);
}

/** An API Gateway or authorizer event safe to log: credentials in headers and the query string are masked. */
function redactEvent(event) {
  if (!event || typeof event !== 'object') return event;
  return {
    ...event,
    ...(event.authorizationToken && { authorizationToken: '[redacted]' }),
    ...(event.cookies && { cookies: '[redacted]' }),
    headers: redactHeaders(event.headers),
    multiValueHeaders: redactHeaders(event.multiValueHeaders),
    queryStringParameters: maskKeys(event.queryStringParameters, REDACTED_QUERY_PARAMS),
    multiValueQueryStringParameters: maskKeys(event.multiValueQueryStringParameters, REDACTED_QUERY_PARAMS),
  };
}

// x-viewer-ip when set, else the address from CloudFront-Viewer-Address ("ip:port",
// IPv6 bracketed). Header names match case-insensitively; null when neither is set.
function getClientIp(headers) {
  const viewerIp = getHeaderValue(headers, 'x-viewer-ip')?.trim();
  if (viewerIp) return viewerIp;
  const raw = getHeaderValue(headers, 'CloudFront-Viewer-Address');
  if (!raw) return null;
  const bracketed = raw.match(/^\[(.+)\]:\d+$/);
  if (bracketed) return bracketed[1];
  const lastColon = raw.lastIndexOf(':');
  return lastColon === -1 ? raw : raw.slice(0, lastColon);
}

/**
 * Identity fields for one request, for handler entry logs. `requestId` is the
 * id the API Gateway access log also records, so the two can be joined.
 */
function requestIdentity(event) {
  const ctx = event?.requestContext || {};
  const auth = ctx.authorizer || {};
  // Only the Cognito sub identifies the caller; email and username stay out.
  const userId = auth.userId && auth.userId !== 'guest' ? auth.userId : null;
  return {
    requestId: ctx.requestId || null,
    userId: userId,
    authenticated: auth.isAuthenticated === 'true' || auth.isAuthenticated === true,
    ip: ctx.identity?.sourceIp || null,
    clientIp: getClientIp(event?.headers),
    userAgent: ctx.identity?.userAgent || null,
    httpMethod: ctx.httpMethod || event?.httpMethod || null,
    path: ctx.path || event?.path || null,
  };
}

const Exception = class extends Error {
  constructor(message, errorData) {
    super(message);
    this.code = errorData?.code || null;
    this.error = errorData?.error || null;
    this.msg = message || null;
    this.data = errorData?.data || null;
    if (errorData?.errorCode) this.errorCode = errorData.errorCode;
  }
};

/**
 * Validation patterns for common fields
 */
const VALIDATION_PATTERNS = {
  BOOKING_ID: /^[a-zA-Z0-9-_]{8,100}$/,
  QR_HASH: /^[a-f0-9]{16}$/i
};

/**
 * Calculate total party size from party information object
 * @param {Object} partyInformation - Party information with adult, senior, youth, child counts
 * @returns {number} Total party size
 */
const calculatePartySize = function(partyInformation) {
  if (!partyInformation) return 0;
  return (partyInformation.adult || 0) +
         (partyInformation.senior || 0) +
         (partyInformation.youth || 0) +
         (partyInformation.child || 0);
};

/**
 * Write audit log entry for operations requiring security audit trail
 * @param {string} user - User ID performing the operation
 * @param {string} entityId - Entity ID being operated on (e.g., bookingId)
 * @param {string} operation - Operation type (e.g., 'QR_VERIFY_SUCCESS', 'QR_VERIFY_FAILED')
 * @param {object} metadata - Additional metadata about the operation
 * @param {Function} marshallFn - Marshall function from dynamodb layer
 * @param {Function} batchWriteFn - Batch write function from dynamodb layer
 * @param {string} auditTableName - Name of the audit table
 */
async function writeAuditLog(user, entityId, operation, metadata = {}, marshallFn, batchWriteFn, auditTableName, failOnError = false) {
  try {
    const timestamp = new Date().toISOString();

    const auditRecord = marshallFn({
      pk: user,
      // The uuid keeps two writes by one user in the same millisecond from overwriting each other.
      sk: `${timestamp}#${crypto.randomUUID()}`,
      gsipk: `entity::${entityId}`,
      gsisk: timestamp,
      operation: operation,
      metadata: {
        entityId,
        ...metadata,
        timestamp
      }
    }, { removeUndefinedValues: true });

    await batchWriteFn([auditRecord], 25, auditTableName);
    logger.debug('Audit log written', { user, entityId, operation });
  } catch (error) {
    logger.error('Failed to write audit log', { error: error.message, user, entityId, operation });
    if (failOnError) throw error;
  }
}

module.exports = {
  DateTime,
  Exception,
  buildDateTimeFromShortDate,
  buildDateRange,
  calculatePartySize,
  checkWarmup,
  epochToISO,
  handleCORS,
  getNow,
  getNowEpoch,
  getNowISO,
  effectiveCollectionRole,
  filterByRole,
  checkAuthContext,
  meetsTier,
  adminContext,
  requireRole,
  requireAdminEntry,
  checkFacilityScope,
  checkRequestedFacilityKeys,
  permittedFacilityKeys,
  MAX_REQUESTED_FACILITY_KEYS,
  getClientIp,
  getHeaderValue,
  getRequestClaimsFromEvent,
  redactEvent,
  redactHeaders,
  isoToEpoch,
  logger,
  requestIdentity,
  sendMessage,
  sendResponse,
  safeStringify,
  httpGet,
  VALIDATION_PATTERNS,
  writeAuditLog
};

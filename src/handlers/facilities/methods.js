const {
  REFERENCE_DATA_TABLE_NAME,
  batchGetData,
  runQuery,
  getOne,
  marshall,
  incrementCounter,
  excludeDeletedItems,
  excludeHiddenItems,
  batchWriteData,
  AUDIT_TABLE_NAME,
} = require("/opt/dynamodb");
const { Exception, logger, filterByRole, effectiveCollectionRole, writeAuditLog } = require("/opt/base");
const { ALLOWED_FILTERS, ROLE_BASED_FILTERS } = require("./configs");
const { getRelationshipsByGsipk, expandRelationships } = require("../../common/relationship-utils");

/**
 * Adds any filter expressions if any filters were added to query.
 *
 * @param {Object} queryObj - The object query
 * @param {Array} filters - Filter items that are passed from the query
 *
 * @returns {Object} the queryObj with any FilterExpressions added
 *
 */
function addFilters(queryObj, filters) {
  try {
    ALLOWED_FILTERS.forEach((item) => {
      if (item.name in filters) {
        if (queryObj.FilterExpression) {
          queryObj.FilterExpression += " AND ";
        } else if (!queryObj.FilterExpression) {
          queryObj.FilterExpression = "";
        }

        if (!queryObj.ExpressionAttributeNames) {
          queryObj.ExpressionAttributeNames = {};
        }

        if (item.type == "list") {
          queryObj.FilterExpression += `contains(#${item.name}, :${item.name})`;
        } else {
          queryObj.FilterExpression += `#${item.name} = :${item.name}`;
        }

        queryObj.ExpressionAttributeNames[`#${item.name}`] = item.name;
        queryObj.ExpressionAttributeValues[`:${item.name}`] = marshall(
          filters[item.name],
        );
      }
    });

    return queryObj;
  } catch (error) {
    throw error;
  }
}

/**
 * Resolves the `paginated` flag. Defaults to true; only an explicit boolean
 * false or the string "false" turns pagination off. An empty query-string
 * value ("") therefore keeps the default rather than dumping the whole
 * partition.
 *
 * @param {boolean|string} [value]
 * @returns {boolean}
 */
function isPaginated(value) {
  return !(value === false || value === "false");
}

/**
 * Throws a 409 if any of the given display names is already used by another
 * facility in the same park, or is repeated within the request itself.
 *
 * @async
 * @param {string} collectionId
 * @param {{displayName: string, sk?: string}[]} entries - names being set; `sk`
 *   identifies the facility being updated so it is not compared against itself.
 */
async function assertFacilityNamesAvailable(collectionId, entries) {
  const targets = (entries || [])
    .map((e) => ({ name: String(e?.displayName || "").trim(), sk: e?.sk }))
    .filter((e) => e.name);
  if (!targets.length) {
    return;
  }

  // Reject duplicates within the request itself.
  const seen = new Set();
  for (const { name } of targets) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new Exception(
        `A facility named "${name}" is listed more than once in this request.`,
        { code: 409 },
      );
    }
    seen.add(key);
  }

  // Reject names already used by a different facility in the same park.
  // paginated: false so every existing facility is checked, not just page 1.
  const existing = await getFacilitiesByCollectionId(
    collectionId,
    {},
    { paginated: false },
  );
  const usedBy = new Map(); // lowercased displayName -> owning sk
  for (const item of existing?.items || []) {
    const key = String(item?.displayName || "").trim().toLowerCase();
    if (key) {
      usedBy.set(key, item?.sk);
    }
  }
  for (const { name, sk } of targets) {
    const owner = usedBy.get(name.toLowerCase());
    if (owner && owner !== sk) {
      throw new Exception(
        `A facility named "${name}" already exists in this park.`,
        { code: 409 },
      );
    }
  }
}

/**
 * Retrieves all facilities matching a facility collection id.
 *
 * @async
 * @param {Object} collectionId - The collectionId of the facility.
 * @param {Object} [params] - Optional parameters for pagination control.
 * @param {number} [params.limit] - Maximum number of items to return.
 * @param {string} [params.lastEvaluatedKey] - Key to resume pagination from.
 * @param {boolean} [params.paginated=true] - Whether to enable pagination.
 *
 * @returns {Promise<Object>} Query response containing:
 *   - items: Array of facility objects
 *   - lastEvaluatedKey: Key for pagination continuation
 *   - count: Number of items returned
 *
 * @throws {Exception} With code 400 if database operation fails
 *
 */
async function getFacilitiesByCollectionId(
  collectionId,
  filters,
  params = null,
  onlyVisible = false,
) {
  logger.info("Get Facilities by Facility Collection ID");
  try {
    const limit = params?.limit || null;
    const lastEvaluatedKey = params?.lastEvaluatedKey || null;
    const paginated = isPaginated(params?.paginated);
    let queryObj = {
      TableName: REFERENCE_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: {
        ":pk": { S: `facility::${collectionId}` },
      },
    };

    if (Object.keys(filters).length > 0) {
      queryObj = addFilters(queryObj, filters);
    }
    queryObj = excludeDeletedItems(queryObj);
    if (onlyVisible) queryObj = excludeHiddenItems(queryObj);

    const res = await runQuery(queryObj, limit, lastEvaluatedKey, paginated);
    logger.info(`Facilities: ${res?.items?.length} found.`);
    return res;
  } catch (error) {
    throw new Exception("Error getting facilities", {
      code: 400,
      error: error,
    });
  }
}

/**
 * Retrieves facilities matching the specified Facility Type.
 *
 * @async
 * @param {Object} collectionId - The facility collection ID of the facility.
 * @param {Object} facilityType - Type of facility to retrieve.
 * @param {Object} [params] - Optional parameters for pagination control.
 * @param {number} [params.limit] - Maximum number of items to return.
 * @param {string} [params.lastEvaluatedKey] - Key to resume pagination from.
 * @param {boolean} [params.paginated=true] - Whether to enable pagination.
 *
 * @returns {Promise<Object>} Query response containing:
 *   - items: Array of facility objects
 *   - lastEvaluatedKey: Key for pagination continuation
 *   - count: Number of items returned
 *
 * @throws {Exception} With code 400 if database operation fails
 */
async function getFacilitiesByFacilityType(
  collectionId,
  facilityType,
  filters,
  params = null,
  onlyVisible = false,
) {
  logger.info("Get Facility by Facility Type");
  try {
    const limit = params?.limit || null;
    const lastEvaluatedKey = params?.lastEvaluatedKey || null;
    const paginated = isPaginated(params?.paginated);
    let queryObj = {
      TableName: REFERENCE_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: {
        ":pk": { S: `facility::${collectionId}` },
        ":sk": { S: `${facilityType}::` },
      },
    };

    if (Object.keys(filters).length > 0) {
      queryObj = addFilters(queryObj, filters);
    }
    queryObj = excludeDeletedItems(queryObj);
    if (onlyVisible) queryObj = excludeHiddenItems(queryObj);

    const res = await runQuery(queryObj, limit, lastEvaluatedKey, paginated);
    logger.info(`Facilities: ${res?.items?.length} found.`);
    return res;
  } catch (error) {
    throw new Exception("Error getting facilities", {
      code: 400,
      error: error,
    });
  }
}

/**
 * Retrieves facilities matching the specified Facility ID.
 *
 * @async
 * @param {Object} collectionId - The facility collection ID number.
 * @param {Object} facilityType - Type of facility.
 * @param {Object} facilityId - The ID of the facility.
 *
 * @returns {Promise<Object>} Query response containing:
 *   - items: facility object
 *
 * @throws {Exception} With code 400 if database operation fails
 */
async function getFacilityByFacilityId(
  collectionId,
  facilityType,
  facilityId,
  fetchActivities = false,
  fetchGeozones = false,
) {
  logger.info("Get Facility By Facility Type and ID");
  try {
    let res = await getOne(
      `facility::${collectionId}`,
      `${facilityType}::${facilityId}`,
    );
    // Soft-deleted facilities are treated as not found
    if (res?.isDeleted) {
      return null;
    }
    if (fetchActivities && res) {
      const activityRelationships = await runQuery({
        TableName: REFERENCE_DATA_TABLE_NAME,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
        ExpressionAttributeValues: {
          ":pk": {
            S: `rel::facility::${collectionId}::${facilityType}::${facilityId}`,
          },
          ":sk": { S: `activity::` },
        },
      });

      // If there are activity relationships, batch get the activities and add them to the response
      if (activityRelationships?.items?.length > 0) {
        const activityKeys = activityRelationships.items.map((rel) => ({
          pk: rel.pk2,
          sk: rel.sk2,
        }));
        res.activities = await batchGetData(
          activityKeys,
          REFERENCE_DATA_TABLE_NAME,
        );
      } else {
        res.activities = [];
      }
    }

    if (fetchGeozones && res) {
      // Get the geozone(s) that this facility is related to using gsi reverse lookup
      // (because the geozone is always the main pk and facility is the gsipk of this relationship direction)
      const facilityRelPk = `rel::facility::${collectionId}::${facilityType}::${facilityId}`;
      const geozoneRelationships = await getRelationshipsByGsipk(
        facilityRelPk,
        'geozone',
      );

      if (geozoneRelationships?.items?.length > 0) {
        const geozoneKeys = geozoneRelationships.items.map((rel) => ({
          pk: rel.pk1,
          sk: rel.sk1,
        }));
        res.geozones = await batchGetData(
          geozoneKeys,
          REFERENCE_DATA_TABLE_NAME,
        );
      } else {
        res.geozones = [];
      }
    }

    logger.debug(`Facility: ${JSON.stringify(res, null, 2)}`);
    return res;
  } catch (error) {
    throw new Exception("Error getting facility", { code: 400, error: error });
  }
}

/**
 * Processes incoming requests by handling batch operations and individual items.
 * Validates facilityType and facilityId parameters, falling back to body values if needed.
 *
 * @param {Object} collectionId - Facility Collection ID number
 * @param {Object|Array} body - Request payload (single item or array of items)
 * @param {string} requestType - Type of HTTP request ("PUT" or "POST")
 * @param {string} facilityType - Type of facility
 * @param {string} [facilityId] - Optional ID of the facility
 *
 * @returns {Array} Array of processed update requests
 */
async function parseRequest(
  collectionId,
  body,
  requestType,
  facilityType,
  facilityId = null,
) {
  let updateRequests = [];
  // Check if the request is a batch request
  if (Array.isArray(body)) {
    for (let item of body) {
      updateRequests.push(
        await processItem(
          collectionId,
          item,
          requestType,
          facilityType,
          facilityId,
        ),
      );
    }
  } else {
    updateRequests.push(
      await processItem(
        collectionId,
        body,
        requestType,
        facilityType,
        facilityId,
      ),
    );
  }

  return updateRequests;
}

/**
 * Processes individual items based on request type, creating appropriate key structures.
 * Handles PUT and POST requests differently, managing primary and sort keys accordingly.
 *
 * @param {Object} collectionId - Facility Collection ID number
 * @param {Object} item - Item data to process
 * @param {string} requestType - Type of HTTP request ("PUT" or "POST")
 * @param {string} facilityType - Type of facility
 * @param {string} [facilityId] - Optional ID of the facility
 *
 * @returns {Object} Processed item with key structure and data
 */
async function processItem(
  collectionId,
  item,
  requestType,
  facilityType,
  facilityId = null,
) {
  const pk = `facility::${collectionId}`;
  let sk = null;

  // You should have a facilityType in queryParams or the item
  if (!facilityType && !item.facilityType) {
    throw new Error(`facilityType is not specified in one of the requests.`, {
      code: 400,
    });
  }

  // facilityType should be taken from queryParams, but can be taken from item if it's a bulk update
  facilityType = facilityType ?? item?.facilityType;

  if (requestType == "PUT") {
    // Throw an error if facilityId is not passed in
    if (!facilityId && !item.facilityId) {
      throw new Error(`facilityId is not specified in one of the requests.`, {
        code: 400,
      });
    }

    // facilityId should be taken from queryParams, but can be taken from item if it's a bulk update
    facilityId = facilityId ?? item?.facilityId;
    sk = `${facilityType}::${facilityId}`;

    // Remove items that can't be in a PUT request
    delete item.pk;
    delete item.sk;
    delete item.facilityType;
    delete item.facilityId;
  } else if (requestType == "POST") {
    // Throw an error if facilityId is passed in POST request, as we only allow auto increment for POST requests
    if (facilityId) {
      throw new Error(
        "Can't specify facilityId in POST request; must be null to allow auto increment",
        { code: 400 },
      );
    }

    // Make sure defaults are set for the item
    item["collectionId"] = collectionId;
    item["facilityType"] = facilityType;
    if (!item?.hasOwnProperty("showOnMap")) {
      item.showOnMap = true;
    }

    // If it's a retry attempt, remove these attributes from the item (if they exist)
    delete item?.facilityId;
    delete item?.creationDate;
    delete item?.lastUpdated;
    delete item?.version;

    // If it's a POST request, we need to increment the identifier
    // or we need to create the counter if it doesn't already exist. incrementCounter does either.
    // Pass in the pk to start iterating the collection.
    const identifier = await incrementCounter(pk, [facilityType]);

    // Create the sk from the facilityType and the identifier
    sk = `${facilityType}::${String(identifier)}`;

    item.pk = pk;
    item.sk = sk;
    item.facilityType = facilityType;
    item.facilityId = Number(identifier);
    item.identifier = Number(identifier);
  }

  return {
    key: { pk: pk, sk: sk },
    data: item,
  };
}

async function fetchFacilities(
  collectionId,
  facilityType,
  facilityId,
  queryParams,
  authContext,
) {
  if (!collectionId) {
    throw new Exception("Facility Collection ID (collectionId) is required", {
      code: 400,
    });
  }

  let filters = {};
  let res = null;
  let allowedFilters = ALLOWED_FILTERS;
  // Loop through each allowed filter to check if it's in queryParams
  allowedFilters.forEach((filter) => {
    if (queryParams[filter.name]) {
      // If the filter.name is found in queryParams, add it to the result object
      filters[filter.name] =
        queryParams[filter.name] === "true"
          ? true
          : queryParams[filter.name] === "false"
            ? false
            : queryParams[filter.name];
    }
  });

  // Effective role for this collection. Default (unauthenticated / public)
  // callers must not see draft (isVisible:false) records; staff+ still do.
  const role = effectiveCollectionRole(authContext, collectionId);
  const onlyVisible = role === "default";

  if (facilityType && facilityId) {
    res = await getFacilityByFacilityId(
      collectionId,
      facilityType,
      facilityId,
      queryParams?.fetchActivities || false,
      queryParams?.fetchGeozones || false,
    );
    // A draft opened by URL is treated as not found, like a soft-deleted one.
    if (onlyVisible && res?.isVisible === false) res = null;
    // The same goes for the draft activities attached to it.
    if (onlyVisible && res?.activities) {
      res.activities = res.activities.filter((activity) => activity?.isVisible !== false);
    }
  }

  if (facilityType && !facilityId) {
    res = await getFacilitiesByFacilityType(
      collectionId,
      facilityType,
      filters,
      queryParams,
      onlyVisible,
    );
  }

  if (!facilityType && !facilityId) {
    res = await getFacilitiesByCollectionId(collectionId, filters, queryParams, onlyVisible);
  }

  // Filter each record's fields by the caller's role (strips adminNotes etc.).
  // filterByRole only reads the top level, so the attached records need their own pass.
  for (const field of ["activities", "geozones"]) {
    if (res?.[field]) res[field] = filterByRole(res[field], role, ROLE_BASED_FILTERS);
  }
  return filterByRole(res, role, ROLE_BASED_FILTERS);
}

// The orcs a request asks for: a number, or null when it is removed.
function requestedOrcs(field) {
  if (field !== null && typeof field === "object") {
    return field.action === "remove" ? null : field.value ?? null;
  }
  return field;
}

/**
 * The orcs changes in parsed facility requests (#678). Setting, changing or
 * removing a facility's orcs needs superadmin and an audit entry. A PUT that
 * sends the stored value again is not a change.
 *
 * @param {Array} requests - Parsed requests ({ key, data }) from parseRequest
 * @param {boolean} compareStored - true for PUT: read each facility's stored orcs
 * @returns {Array} { key, oldOrcs, newOrcs } per facility whose orcs changes
 */
async function getOrcsChanges(requests, compareStored) {
  const changes = [];
  for (const { key, data } of requests) {
    if (!data || !Object.hasOwn(data, "orcs")) continue;
    const newOrcs = requestedOrcs(data.orcs);
    const oldOrcs = compareStored ? (await getOne(key.pk, key.sk))?.orcs ?? null : null;
    if (newOrcs !== oldOrcs) changes.push({ key, oldOrcs, newOrcs });
  }
  return changes;
}

// One audit entry per facility whose orcs changed, as the caller.
async function auditOrcsChanges(changes, user) {
  for (const { key, oldOrcs, newOrcs } of changes) {
    await writeAuditLog(
      user,
      `${key.pk}::${key.sk}`,
      "FACILITY-ORCS-UPDATE",
      { oldOrcs, newOrcs },
      marshall,
      batchWriteData,
      AUDIT_TABLE_NAME,
    );
  }
}

module.exports = {
  getFacilitiesByCollectionId,
  getFacilitiesByFacilityType,
  getFacilityByFacilityId,
  fetchFacilities,
  parseRequest,
  processItem,
  assertFacilityNamesAvailable,
  getOrcsChanges,
  auditOrcsChanges,
};

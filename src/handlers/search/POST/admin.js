// Import necessary libraries and modules
const {
  client,
  OSQuery,
  OPENSEARCH_REFERENCE_DATA_INDEX_NAME,
  nonKeyableTerms,
} = require("/opt/opensearch");
const { requestIdentity, sendResponse, logger, filterByRole } = require("/opt/base");

// This is the PUBLIC (unauthenticated) search endpoint, so results are sanitized for the
// default role: admin-only fields are stripped and hidden (isVisible:false) documents are
// never returned. The ref-data stream indexes the whole DynamoDB item, so without this the
// raw _source would leak adminNotes and unpublished records.
const PUBLIC_ROLE_FILTERS = { default: ["adminNotes"] };
const isPublicHit = (hit) => hit?._source?.isVisible !== false;
const toPublicHit = (hit) => ({
  ...hit,
  _source: filterByRole(hit._source, "default", PUBLIC_ROLE_FILTERS),
});

// A common word like "park" or "lake" matches many parks. Past this many, the text isn't
// naming a park, so the search runs without adding any inventory.
const MAX_NAMED_PARKS = 5;

// Facilities, activities and products don't carry their park's name, so a search for a park
// has to find them by the park's collectionId. Every word must match, or "Mount Seymour"
// would also bring in other parks.
const findParksByName = async (text) => {
  try {
    const response = await client.search({
      index: OPENSEARCH_REFERENCE_DATA_INDEX_NAME,
      size: 100,
      _source: ["collectionId", "isVisible"],
      body: {
        query: {
          bool: {
            must: [{ match: { displayName: { query: text, operator: "and" } } }],
            filter: [{ term: { schema: "collection" } }],
          },
        },
      },
    });
    const parkIds = (response?.body?.hits?.hits || [])
      .filter(isPublicHit)
      .map((hit) => hit._source?.collectionId)
      .filter(Boolean);
    return parkIds.length > MAX_NAMED_PARKS ? [] : parkIds;
  } catch (err) {
    // The lookup only adds results, so the main search still runs without it
    logger.error("Park lookup failed, searching without it:", err?.message || err);
    return [];
  }
};

// Lambda function entry point
exports.handler = async function (event, context) {
  logger.debug("Search:", requestIdentity(event));

  // Allow CORS
  if (event.httpMethod === "OPTIONS") {
    return sendResponse(200, {}, "Success", null, context);
  }

  try {
    // Extract query parameters from the event
    const body = JSON.parse(event?.body) || {};
    const userQuery = body?.text;

    // Handle autocomplete/suggest requests
    if (body?.suggest && userQuery) {
      logger.info("Handling suggest request");

      // Build a query with filters for suggestions
      let query = new OSQuery(OPENSEARCH_REFERENCE_DATA_INDEX_NAME, {
        ...body,
        size: body?.suggestSize || 10,
      });

      // Apply filters
      // Support both nested filters object and top-level filter fields
      let termQuery = { ...body };
      if (body.filters && typeof body.filters === "object") {
        // If filters is a nested object, merge it into termQuery
        termQuery = { ...termQuery, ...body.filters };
      }

      logger.info("termQuery filtering:", termQuery);
      // Remove non-keyable terms (like suggest, text, etc.)
      for (const term in termQuery) {
        if (nonKeyableTerms.indexOf(term) > -1) {
          delete termQuery[term];
        }
      }

      // Apply filters if any exist
      if (Object.keys(termQuery).length > 0) {
        query.addFilterTermsRule(termQuery, true);
      }

      // Use prefix query for filtered autocomplete with fuzzy matching
      const searchField =
        body?.suggestField?.replace(".suggest", "") || "searchTerms";
      const fuzziness = body?.fuzziness || "AUTO";

      // Split multi-word queries and search for ANY matching term
      const queryTerms = userQuery.trim().split(/\s+/);

      // Initialize bool structure
      if (!query.query.bool) {
        query.query.bool = {};
      }
      if (!query.query.bool.should) {
        query.query.bool.should = [];
      }

      if (queryTerms.length === 1) {
        // Single term - use both prefix (higher boost) and fuzzy (lower boost)
        // Exact prefix matches rank higher, but fuzzy matches still appear
        query.query.bool.should.push({
          match_phrase_prefix: {
            [searchField]: {
              query: userQuery,
              max_expansions: 50,
              boost: 3.0,
            },
          },
        });

        query.query.bool.should.push({
          match: {
            [searchField]: {
              query: userQuery,
              fuzziness: fuzziness,
              prefix_length: 1,
              max_expansions: 50,
              boost: 1.0,
            },
          },
        });
      } else {
        // Multiple terms - create OR query for each term with descending boost values
        // Include both prefix and fuzzy matching for each term

        queryTerms.forEach((term, index) => {
          // First term gets highest priority, subsequent terms get progressively lower priority
          const prefixBoost =
            index === 0 ? 3.0 : index === 1 ? 2.0 : index === 2 ? 1.5 : 1.0;

          const fuzzyBoost = prefixBoost * 0.5; // Fuzzy gets half the boost of prefix

          // Prefix match (exact)
          query.query.bool.should.push({
            match_phrase_prefix: {
              [searchField]: {
                query: term,
                max_expansions: 50,
                boost: prefixBoost,
              },
            },
          });

          // Fuzzy match (approximate)
          query.query.bool.should.push({
            match: {
              [searchField]: {
                query: term,
                fuzziness: fuzziness,
                prefix_length: 1,
                max_expansions: 50,
                boost: fuzzyBoost,
              },
            },
          });
        });
      }

      // Require at least one term to match
      query.query.bool.minimum_should_match = 1;

      logger.debug(
        "Suggestion query structure:",
        JSON.stringify(query.query, null, 2)
      );

      const searchResponse = await query.search();

      // Provide the display name for the suggestions (public: drop hidden, strip admin fields)
      const suggestions = searchResponse.body.hits.hits
        .filter(isPublicHit)
        .map((hit) => ({
          text: hit._source.displayName,
          score: hit._score,
          _source: filterByRole(hit._source, "default", PUBLIC_ROLE_FILTERS),
        }));

      return sendResponse(200, suggestions, "Success", null, context);
    }

    // Construct the search query
    let query = new OSQuery(OPENSEARCH_REFERENCE_DATA_INDEX_NAME, body);

    // Text search with optional fuzzy matching
    if (userQuery) {
      if (body?.fuzzy) {
        // Use fuzzy matching for approximate search
        query.addFuzzyMatchRule("searchTerms", userQuery, {
          fuzziness: body?.fuzziness || "AUTO",
          prefixLength: body?.fuzzyPrefixLength || 0,
          maxExpansions: body?.fuzzyMaxExpansions || 50,
        });
      } else {
        // Standard query string search
        query.addMatchQueryStringRule(userQuery);
      }

      const parkIds = await findParksByName(userQuery);
      if (parkIds.length) {
        const { must, ...bool } = query.query.bool;
        query.query.bool = {
          ...bool,
          should: [
            { bool: { must } },
            // Boosted so the park's own inventory ranks above loose text matches
            { terms: { collectionId: parkIds, boost: 10 } },
          ],
        };
        // A park can hold more than the default 10 results
        if (!body.size) query.size = 100;
      }
    }

    // Term filtering
    let termQuery = { ...body };
    for (const term in termQuery) {
      if (nonKeyableTerms.indexOf(term) > -1) {
        delete termQuery[term];
      }
    }

    logger.debug("Term query filtering:", termQuery);
    query.addFilterTermsRule(termQuery, true);

    // Send the query to the OpenSearch cluster
    let response = await query.search();
    logger.debug("Request:", query.request); // Log the request (available after sending)
    logger.debug("Response:", response); // Log the response

    // Public sanitization: drop hidden documents and strip admin-only fields from each hit
    const hits = response?.body?.hits;
    if (Array.isArray(hits?.hits)) {
      hits.hits = hits.hits.filter(isPublicHit).map(toPublicHit);
    }

    // Send a success response
    return sendResponse(200, hits, "Success", null, context);
  } catch (err) {
    logger.error(JSON.stringify(err)); // Log the error

    // Send an error response
    return sendResponse(
      err?.code || 400,
      [],
      err?.msg || "Error",
      err?.error || err,
      context
    );
  }
};

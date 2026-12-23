"use strict";

// Scheduled check that the Worldline gateway is live: its public status page, and a signed-in lookup
// of a transaction that does not exist with each credential set (admin, public). None moves money.
const axios = require("axios");
const { logger } = require("/opt/base");
const { getPayment } = require("../worldline-client");

const STATUS_PAGE_URL = "https://status.na.bambora.com/api/v2/summary.json";
const CARD_COMPONENT = "Credit and Debit Card Payments";
const STATUS_PAGE_TIMEOUT_MS = 10000;
const UNKNOWN_TRANSACTION_ID = "999999999";
// Worldline's answer to a signed-in lookup of an unknown id: HTTP 404 with this code.
const INVALID_TRANSACTION_ID_CODE = 201;

/** Resolves with null when the card component is operational, else with what failed. */
async function checkStatusPage() {
  let data;
  try {
    ({ data } = await axios.get(STATUS_PAGE_URL, { timeout: STATUS_PAGE_TIMEOUT_MS }));
  } catch (error) {
    return { check: "status_page", reason: "unreachable", httpStatus: error.response?.status, error: error.code || error.message };
  }
  const component = Array.isArray(data?.components) && data.components.find((c) => c.name === CARD_COMPONENT);
  if (!component) return { check: "status_page", reason: "component_missing" };
  if (component.status === "under_maintenance") return { check: "status_page", reason: "under_maintenance" };
  if (component.status !== "operational") {
    return { check: "status_page", reason: "not_operational", componentStatus: component.status };
  }
  return null;
}

/**
 * Resolves with null when Worldline accepts this credential set ("admin" or "public") and reports the
 * id unknown, else with what failed.
 */
async function checkLookup(credentials) {
  const prefix = credentials.toUpperCase();
  try {
    await getPayment(UNKNOWN_TRANSACTION_ID, {
      merchantIdSecret: process.env[`${prefix}_MERCHANT_ID_SECRET`],
      passcodeSecret: process.env[`${prefix}_PAYMENTS_API_SECRET`],
    });
    return { check: "lookup", credentials, reason: "unexpected_success" };
  } catch (error) {
    if (error.providerNotCalled) return { check: "lookup", credentials, reason: "not_configured", error: error.message };
    const httpStatus = error.response?.status;
    const code = error.response?.data?.code;
    if (httpStatus === 404 && code === INVALID_TRANSACTION_ID_CODE) return null;
    let reason = "no_response";
    if (httpStatus === 401) reason = "credentials_refused";
    else if (httpStatus) reason = "unexpected_response";
    // Only the code and message: the axios error's config carries the Authorization header.
    return { check: "lookup", credentials, reason, httpStatus, code, error: error.code || error.message };
  }
}

// A bug in a check is reported as its failure, so the run still logs a verdict.
const guarded = (label, run) => run().catch((error) => ({ ...label, reason: "check_error", error: error.message }));

exports.handler = async () => {
  const failures = (await Promise.all([
    guarded({ check: "status_page" }, checkStatusPage),
    ...["admin", "public"].map((credentials) => guarded({ check: "lookup", credentials }, () => checkLookup(credentials))),
  ])).filter(Boolean);
  if (failures.length) {
    logger.error("event=payment_gateway_unhealthy", { failures });
  } else {
    logger.info("event=payment_gateway_healthy");
  }
  return { healthy: failures.length === 0, failures };
};

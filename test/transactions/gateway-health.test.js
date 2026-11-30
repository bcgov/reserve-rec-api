"use strict";

// Real Worldline client; only Secrets Manager and HTTP are doubled.
process.env.PAYMENTS_API_SECRET = "/secrets/paymentsApiPasscode";
process.env.MERCHANT_ID_SECRET = "/secrets/merchantId";
process.env.WORLDLINE_PAYMENT_API_URL = "https://api.na.bambora.com/v1/payments";

jest.mock("axios");
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({ SecretString: "secret-value" }),
  })),
  GetSecretValueCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
jest.mock("/opt/base", () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const axios = require("axios");
const { logger } = require("/opt/base");
const { handler } = require("../../src/handlers/transactions/gatewayHealth");

const STATUS_PAGE = "https://status.na.bambora.com/api/v2/summary.json";
const LOOKUP = "https://api.na.bambora.com/v1/payments/999999999";

const statusPage = (status) => ({
  data: { components: [{ name: "Other", status: "major_outage" }, { name: "Credit and Debit Card Payments", status }] },
});
const AUTHORIZATION = `Passcode ${Buffer.from("secret-value:secret-value").toString("base64")}`;
// Shaped like an axios error, which carries the signed request's headers.
const httpError = (status, data) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data },
  config: { headers: { Authorization: AUTHORIZATION } },
});
const unknownId = () => httpError(404, { code: 201, category: 3, message: "Invalid transaction ID" });

// Answers each URL with its own outcome: an object resolves, an Error rejects.
function respond({ page = statusPage("operational"), lookup = unknownId() } = {}) {
  axios.get.mockImplementation(async (url) => {
    const outcome = { [STATUS_PAGE]: page, [LOOKUP]: lookup }[url];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
}

async function failures() {
  const result = await handler();
  expect(result.healthy).toBe(result.failures.length === 0);
  return result.failures;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.WORLDLINE_PAYMENT_API_URL = "https://api.na.bambora.com/v1/payments";
});

describe("payment gateway health check", () => {
  it("is healthy when the card component is operational and Worldline reports the id unknown", async () => {
    respond();
    expect(await failures()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith("event=payment_gateway_healthy");
    expect(logger.error).not.toHaveBeenCalled();
  });

  describe("status page", () => {
    it("is unhealthy when the card component is degraded", async () => {
      respond({ page: statusPage("degraded_performance") });
      expect(await failures()).toEqual([
        { check: "status_page", reason: "not_operational", componentStatus: "degraded_performance" },
      ]);
    });

    it("is unhealthy when the card component is missing", async () => {
      respond({ page: { data: { components: [{ name: "Credit Card Payments", status: "operational" }] } } });
      expect(await failures()).toEqual([{ check: "status_page", reason: "component_missing" }]);
    });

    it("is unhealthy when the page is unreachable", async () => {
      respond({ page: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
      expect(await failures()).toEqual([expect.objectContaining({ check: "status_page", reason: "unreachable", error: "ENOTFOUND" })]);
    });
  });

  describe("signed-in lookup", () => {
    it("is unhealthy when Worldline refuses the credentials", async () => {
      respond({ lookup: httpError(401, { code: 317, category: 2, message: "CALL HELP DESK" }) });
      expect(await failures()).toEqual([expect.objectContaining({
        check: "lookup", reason: "credentials_refused", httpStatus: 401, code: 317,
      })]);
    });

    it("is unhealthy on a 404 with another code", async () => {
      respond({ lookup: httpError(404, { code: 999 }) });
      expect(await failures()).toEqual([expect.objectContaining({ check: "lookup", reason: "unexpected_response", httpStatus: 404, code: 999 })]);
    });

    it("is unhealthy on a 5xx", async () => {
      respond({ lookup: httpError(503, "Service Unavailable") });
      expect(await failures()).toEqual([expect.objectContaining({ check: "lookup", reason: "unexpected_response", httpStatus: 503 })]);
    });

    it("is unhealthy on a timeout", async () => {
      respond({ lookup: Object.assign(new Error("timeout of 3000ms exceeded"), { code: "ECONNABORTED" }) });
      expect(await failures()).toEqual([expect.objectContaining({ check: "lookup", reason: "no_response", error: "ECONNABORTED" })]);
    });

    it("is unhealthy without calling Worldline when its URL is not configured", async () => {
      delete process.env.WORLDLINE_PAYMENT_API_URL;
      respond();
      expect(await failures()).toEqual([
        { check: "lookup", reason: "not_configured", error: "WORLDLINE_PAYMENT_API_URL is not set" },
      ]);
      expect(axios.get).not.toHaveBeenCalledWith(expect.stringContaining("/payments/"), expect.anything());
    });
  });

  it("logs one unhealthy line naming every failed check and no credentials", async () => {
    respond({ page: statusPage("major_outage"), lookup: httpError(401, { code: 317 }) });
    await handler();
    expect(logger.info).not.toHaveBeenCalledWith("event=payment_gateway_healthy");
    expect(logger.error).toHaveBeenCalledTimes(1);
    const [message, metadata] = logger.error.mock.calls[0];
    expect(message).toBe("event=payment_gateway_unhealthy");
    expect(metadata.failures.map((f) => f.check)).toEqual(["status_page", "lookup"]);
    expect(JSON.stringify(metadata)).not.toContain(AUTHORIZATION.split(" ")[1]);
  });
});

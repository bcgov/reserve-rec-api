"use strict";

// Minimal waiver validation tests following existing test patterns
jest.mock("/opt/base", () => ({
  Exception: jest.fn(function (message, data) {
    this.message = message;
    this.code = data?.code;
    this.data = data?.data;
  }),
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("/opt/dynamodb", () => ({
  TRANSACTIONAL_DATA_TABLE_NAME: "trans",
  REFERENCE_DATA_TABLE_NAME: "ref",
}));

jest.mock("../../src/handlers/activities/methods", () => ({
  getActivityByActivityId: jest.fn(),
  getActivitiesByCollectionId: jest.fn(),
}));

jest.mock("../../src/handlers/facilities/methods", () => ({
  getFacilityByFacilityId: jest.fn(),
}));

jest.mock("../../src/handlers/users/methods", () => ({
  getUserInfoByUserName: jest.fn(),
  getUserInfoBySub: jest.fn(),
}));

jest.mock("../../src/handlers/productDates/methods", () => ({
  fetchProductDates: jest.fn(),
}));

jest.mock("/opt/sns", () => ({
  snsPublishCommand: jest.fn(),
  snsPublishSend: jest.fn(),
}), { virtual: true });

jest.mock("../../lib/handlers/emailDispatch/utils", () => ({
  sendConfirmationEmail: jest.fn(),
  sendCancellationEmail: jest.fn(),
}));

jest.mock("@aws-sdk/util-dynamodb", () => ({
  unmarshall: jest.fn((x) => x),
}));

const { getFacilityByFacilityId } = require("../../src/handlers/facilities/methods");
const { validateWaiverIfRequired } = require("../../src/handlers/bookings/methods");
const { CURRENT_WAIVER_VERSION } = require("../../src/common/data-constants");

describe("Waiver validation", () => {
  beforeEach(() => jest.clearAllMocks());

  describe("validateWaiverIfRequired", () => {
    it("returns null when facility does not require waiver", () => {
      const result = validateWaiverIfRequired(false, {}, Date.now());
      expect(result).toBeNull();
    });

    it("throws when waiver required but not provided", () => {
      expect(() => {
        validateWaiverIfRequired(true, {}, Date.now());
      }).toThrow();
    });

    it("returns validated waiver with server-generated timestamp", () => {
      const queryTime = 1702000000000;
      const clientTimestamp = "2026-12-07T10:00:00.000Z";
      
      const result = validateWaiverIfRequired(true, {
        waiver: {
          waiverAccepted: true,
          waiverVersion: CURRENT_WAIVER_VERSION,
          acceptedAt: clientTimestamp,
        },
      }, queryTime);

      expect(result).toEqual({
        waiverAccepted: true,
        waiverVersion: CURRENT_WAIVER_VERSION,
        acceptedAt: new Date(queryTime).toISOString(),
      });
      // Verify client timestamp was ignored
      expect(result.acceptedAt).not.toBe(clientTimestamp);
    });

    it("throws when waiverAccepted is false", () => {
      expect(() => {
        validateWaiverIfRequired(true, {
          waiver: {
            waiverAccepted: false,
            waiverVersion: CURRENT_WAIVER_VERSION,
          },
        }, Date.now());
      }).toThrow();
    });

    it("throws when waiver version does not match", () => {
      expect(() => {
        validateWaiverIfRequired(true, {
          waiver: {
            waiverAccepted: true,
            waiverVersion: "old-waiver.pdf",
          },
        }, Date.now());
      }).toThrow();
    });
  });
});

"use strict";

// Mock /opt/* layers and the modules that methods.js pulls in at require-time.
jest.mock("/opt/base", () => ({
  Exception: jest.fn(function (message, data) {
    this.message = message;
    this.code = data?.code;
    this.data = data;
  }),
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("/opt/dynamodb", () => ({
  TRANSACTIONAL_DATA_TABLE_NAME: "trans",
  REFERENCE_DATA_TABLE_NAME: "ref",
  SPARSE_GSI1_NAME: "gsi1",
  USERID_INDEX_NAME: "userIdx",
  USERID_PROPERTY_NAME: "userId",
  getOneByGlobalId: jest.fn(),
  marshall: jest.fn((x) => x),
  runQuery: jest.fn(),
  getOne: jest.fn(),
}));

jest.mock("/opt/sns", () => ({
  snsPublishCommand: jest.fn(),
  snsPublishSend: jest.fn(),
}), { virtual: true });

jest.mock("../../lib/handlers/emailDispatch/utils", () => ({
  sendConfirmationEmail: jest.fn(),
  sendCancellationEmail: jest.fn(),
}));

jest.mock("../../src/handlers/users/methods", () => ({
  getUserInfoByUserName: jest.fn(),
  getUserInfoBySub: jest.fn(),
}));

// The activities and productDates modules are required by methods.js but the
// cancellation-email function doesn't touch them.
jest.mock("../../src/handlers/activities/methods", () => ({
  getActivityByActivityId: jest.fn(),
  getActivitiesByCollectionId: jest.fn(),
}));
jest.mock("../../src/common/data-utils", () => ({
  getAndAttachNestedProperties: jest.fn(),
  quickApiPutHandler: jest.fn(),
  quickApiUpdateHandler: jest.fn(),
}));
jest.mock("../../src/handlers/productDates/methods", () => ({
  fetchProductDates: jest.fn(),
}));
jest.mock("@aws-sdk/util-dynamodb", () => ({
  unmarshall: jest.fn((x) => x),
}));

const { sendBookingCancellationEmail, sendBookingConfirmationEmail } = require("../../src/handlers/bookings/methods");
const { getUserInfoBySub } = require("../../src/handlers/users/methods");
const { sendCancellationEmail, sendConfirmationEmail } = require("../../lib/handlers/emailDispatch/utils");
const { logger } = require("/opt/base");

const SUB = "11111111-2222-3333-4444-555555555555";

const baseEmailParams = {
  booking: { bookingId: "BK-1", displayName: "Day-use pass" },
  customer: { firstName: "Jane", lastName: "Doe" },
  location: { parkName: "Test Park" },
  branding: { contactEmail: "info@bcparks.ca" },
};

function cognitoUser({ email = "jane@example.com", verified = "true" } = {}) {
  return {
    Attributes: [
      { Name: "email", Value: email },
      { Name: "email_verified", Value: verified },
    ],
  };
}

describe("sendBookingCancellationEmail", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sendCancellationEmail.mockResolvedValue({ messageId: "msg-1" });
  });

  it("queues the email for a verified, sub-resolved recipient", async () => {
    getUserInfoBySub.mockResolvedValue(cognitoUser());

    const result = await sendBookingCancellationEmail(baseEmailParams, SUB);

    expect(getUserInfoBySub).toHaveBeenCalledWith(SUB, "public");
    expect(sendCancellationEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        customerData: expect.objectContaining({ email: "jane@example.com" }),
        bookingData: baseEmailParams.booking,
      })
    );
    expect(result).toEqual({ messageId: "msg-1" });
  });

  it("skips and logs ERROR when email_verified is false", async () => {
    getUserInfoBySub.mockResolvedValue(cognitoUser({ verified: "false" }));

    const result = await sendBookingCancellationEmail(baseEmailParams, SUB);

    expect(sendCancellationEmail).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "Skipped cancellation email - email not verified",
      expect.objectContaining({ sub: SUB, bookingId: "BK-1" })
    );
    expect(result).toBeNull();
  });

  it("skips and warns when the Cognito record has no email attribute", async () => {
    getUserInfoBySub.mockResolvedValue({ Attributes: [] });

    const result = await sendBookingCancellationEmail(baseEmailParams, SUB);

    expect(sendCancellationEmail).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "Cannot send cancellation email - no email address on Cognito user",
      expect.objectContaining({ sub: SUB, bookingId: "BK-1" })
    );
    expect(result).toBeNull();
  });

  it("skips when the sub is missing", async () => {
    const result = await sendBookingCancellationEmail(baseEmailParams, null);

    expect(getUserInfoBySub).not.toHaveBeenCalled();
    expect(sendCancellationEmail).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it("skips when emailParams.booking is missing", async () => {
    const result = await sendBookingCancellationEmail({}, SUB);

    expect(getUserInfoBySub).not.toHaveBeenCalled();
    expect(sendCancellationEmail).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it("swallows errors from getUserInfoBySub and returns null", async () => {
    getUserInfoBySub.mockRejectedValue(new Error("Cognito down"));

    const result = await sendBookingCancellationEmail(baseEmailParams, SUB);

    expect(sendCancellationEmail).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "Failed to queue booking cancellation email",
      expect.objectContaining({ bookingId: "BK-1" })
    );
    expect(result).toBeNull();
  });
});

describe("sendBookingConfirmationEmail", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sendConfirmationEmail.mockResolvedValue({ messageId: "msg-2" });
  });

  it("sends to the identity completeBooking resolved without looking the account up again", async () => {
    const result = await sendBookingConfirmationEmail(baseEmailParams, SUB, {
      email: "jane@example.com",
      emailVerified: true,
    });

    expect(getUserInfoBySub).not.toHaveBeenCalled();
    expect(sendConfirmationEmail).toHaveBeenCalledWith(expect.objectContaining({ email: "jane@example.com" }));
    expect(result).toEqual({ messageId: "msg-2" });
  });

  it("looks the account up by sub when no identity is passed", async () => {
    getUserInfoBySub.mockResolvedValue(cognitoUser());

    await sendBookingConfirmationEmail(baseEmailParams, SUB);

    expect(getUserInfoBySub).toHaveBeenCalledWith(SUB, "public", undefined);
    expect(sendConfirmationEmail).toHaveBeenCalledWith(expect.objectContaining({ email: "jane@example.com" }));
  });

  it("does not send to an unverified identity", async () => {
    const result = await sendBookingConfirmationEmail(baseEmailParams, SUB, {
      email: "jane@example.com",
      emailVerified: false,
    });

    expect(sendConfirmationEmail).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it("counts an email lost to a Cognito throttle as unsent and transient", async () => {
    getUserInfoBySub.mockRejectedValue(Object.assign(new Error("busy"), { code: 503 }));

    const result = await sendBookingConfirmationEmail(baseEmailParams, SUB);

    expect(sendConfirmationEmail).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "event=confirmation_email_unsent",
      expect.objectContaining({ bookingId: "BK-1", sub: SUB, transient: true })
    );
    expect(result).toBeNull();
  });

  it("sends a copy without the account links to the person the booking is for", async () => {
    const params = { ...baseEmailParams, alternateOccupantEmail: "sam@example.invalid" };

    await sendBookingConfirmationEmail(params, SUB, { email: "jane@example.com", emailVerified: true });

    expect(sendConfirmationEmail).toHaveBeenCalledTimes(2);
    expect(sendConfirmationEmail).toHaveBeenNthCalledWith(1, expect.objectContaining({ email: "jane@example.com" }));
    expect(sendConfirmationEmail).toHaveBeenNthCalledWith(2, expect.objectContaining({
      email: "sam@example.invalid",
      customerData: expect.objectContaining({ email: "sam@example.invalid" }),
      bookingData: expect.objectContaining({ accountBookingUrl: null, cancellationUrl: null }),
    }));
  });

  it("sends one email when the other person's address is the account holder's", async () => {
    const params = { ...baseEmailParams, alternateOccupantEmail: "Jane@Example.com" };

    await sendBookingConfirmationEmail(params, SUB, { email: "jane@example.com", emailVerified: true });

    expect(sendConfirmationEmail).toHaveBeenCalledTimes(1);
  });

  it("sends no copy when the account holder's email is skipped", async () => {
    const params = { ...baseEmailParams, alternateOccupantEmail: "sam@example.invalid" };

    await sendBookingConfirmationEmail(params, SUB, { email: "jane@example.com", emailVerified: false });

    expect(sendConfirmationEmail).not.toHaveBeenCalled();
  });

  it("keeps the account holder's result when the copy fails", async () => {
    sendConfirmationEmail.mockResolvedValueOnce({ messageId: "msg-2" }).mockRejectedValueOnce(new Error("Invalid email payload"));
    const params = { ...baseEmailParams, alternateOccupantEmail: "sam@example.invalid" };

    const result = await sendBookingConfirmationEmail(params, SUB, { email: "jane@example.com", emailVerified: true });

    expect(result).toEqual({ messageId: "msg-2" });
    expect(logger.error).toHaveBeenCalledWith(
      "event=confirmation_email_unsent",
      expect.objectContaining({ bookingId: "BK-1", recipient: "alternateOccupant" })
    );
  });

  it("counts a failed enqueue as unsent but not transient", async () => {
    sendConfirmationEmail.mockRejectedValue(new Error("Invalid email payload"));

    await sendBookingConfirmationEmail(baseEmailParams, SUB, { email: "jane@example.com", emailVerified: true });

    expect(logger.error).toHaveBeenCalledWith(
      "event=confirmation_email_unsent",
      expect.objectContaining({ bookingId: "BK-1", transient: false })
    );
  });
});

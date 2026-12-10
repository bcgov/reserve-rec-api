"use strict";

jest.mock("/opt/base", () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("/opt/ses", () => ({ sendEmail: jest.fn() }), { virtual: true });

const { logger } = require("/opt/base");
const { sendEmail } = require("/opt/ses");
const { handler } = require("../src/handlers/opsAlertEmail");

const ALARM = {
  AlarmName: "ReserveRecApi-dev-payment_unconfirmed",
  AlarmDescription: "Worldline gave no answer. Check the TransAdminPOST log group.",
  AWSAccountId: "111111111111",
  NewStateValue: "ALARM",
  NewStateReason: "Threshold Crossed: 1 datapoint [2.0] was greater than or equal to the threshold (1.0).",
  StateChangeTime: "2026-12-08T20:15:00.000+0000",
  Region: "Canada (Central)",
  OldStateValue: "OK",
};

const snsEvent = (...messages) => ({
  Records: messages.map((Message) => ({ Sns: { Subject: "ALARM: \"payment_unconfirmed\"", Message } })),
});

beforeEach(() => {
  jest.clearAllMocks();
  sendEmail.mockResolvedValue({ MessageId: "id" });
  process.env.OPS_ALERT_EMAILS = "ops@example.com,oncall@example.com";
  process.env.SES_FROM_EMAIL = "noreply@example.com";
  process.env.DEPLOYMENT_NAME = "dev";
});

describe("ops alert email", () => {
  it("emails each alarm to every recipient as plain text", async () => {
    await handler(snsEvent(JSON.stringify(ALARM), JSON.stringify({ ...ALARM, AlarmName: "ReserveRecApi-dev-payment_void_failed" })));

    expect(sendEmail.mock.calls.map(([params]) => params.subject)).toEqual([
      "[dev] ALARM: ReserveRecApi-dev-payment_unconfirmed",
      "[dev] ALARM: ReserveRecApi-dev-payment_void_failed",
    ]);
    const [params] = sendEmail.mock.calls[0];
    expect(params).toMatchObject({
      source: "noreply@example.com",
      destination: { ToAddresses: ["ops@example.com", "oncall@example.com"] },
    });
    expect(params).not.toHaveProperty("htmlBody");
    expect(params.textBody).toBe([
      "State: ALARM (was OK)",
      `Reason: ${ALARM.NewStateReason}`,
      `Description: ${ALARM.AlarmDescription}`,
      "Time: 2026-12-08T20:15:00.000+0000",
      "Account: 111111111111, Canada (Central)",
    ].join("\n\n"));
  });

  it("sends a message that is not alarm JSON as it came, so nothing is lost", async () => {
    await handler(snsEvent("not json {"));

    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      subject: "[dev] ALARM: \"payment_unconfirmed\"",
      textBody: "not json {",
    }));
  });

  it("logs a warning and sends nothing when no recipients are configured", async () => {
    process.env.OPS_ALERT_EMAILS = "";

    await expect(handler(snsEvent(JSON.stringify(ALARM)))).resolves.toBeUndefined();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("opsAlertEmails is empty"), { records: 1 });
  });

  it("fails the invocation when SES refuses, so SNS retries it", async () => {
    sendEmail.mockRejectedValue(new Error("MessageRejected"));

    await expect(handler(snsEvent(JSON.stringify(ALARM)))).rejects.toThrow("MessageRejected");
  });
});

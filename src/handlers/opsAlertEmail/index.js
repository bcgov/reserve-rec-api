"use strict";

// Emails each ops alert topic message with SES: SNS email subscriptions send from an address government mail drops.
const { logger } = require("/opt/base");
const { sendEmail } = require("/opt/ses");

/** Subject and plain-text body for one SNS message; a message that is not an alarm is sent as it came. */
function format({ Message, Subject }) {
  let alarm;
  try {
    alarm = JSON.parse(Message);
  } catch {
    alarm = null;
  }
  if (!alarm?.AlarmName) {
    return { subject: Subject || "Ops alert", body: Message };
  }
  const lines = [
    ["State", alarm.OldStateValue ? `${alarm.NewStateValue} (was ${alarm.OldStateValue})` : alarm.NewStateValue],
    ["Reason", alarm.NewStateReason],
    ["Description", alarm.AlarmDescription],
    ["Time", alarm.StateChangeTime],
    ["Account", [alarm.AWSAccountId, alarm.Region].filter(Boolean).join(", ")],
  ].filter(([, value]) => value);
  return {
    subject: `${alarm.NewStateValue}: ${alarm.AlarmName}`,
    body: lines.map(([label, value]) => `${label}: ${value}`).join("\n\n"),
  };
}

exports.handler = async (event) => {
  const recipients = (process.env.OPS_ALERT_EMAILS || "").split(",").filter(Boolean);
  if (!recipients.length) {
    logger.warn("Ops alert not emailed: opsAlertEmails is empty", { records: event.Records.length });
    return;
  }
  // A send that throws fails the invocation, so SNS retries it.
  for (const record of event.Records) {
    const { subject, body } = format(record.Sns);
    await sendEmail({
      source: process.env.SES_FROM_EMAIL,
      destination: { ToAddresses: recipients },
      subject: `[${process.env.DEPLOYMENT_NAME}] ${subject}`,
      textBody: body,
    });
  }
};

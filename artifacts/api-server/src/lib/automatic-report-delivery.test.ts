import assert from "node:assert/strict";
import test from "node:test";
import type { AutomaticReportDelivery } from "@workspace/db";
import {
  classifyDeliveryRecovery,
  getPreviousWeekStartPrague,
  getResendDeadlines,
  isPragueMondayAt0600,
  planRecoveryClaim,
} from "./automatic-report-delivery-state";

function delivery(
  overrides: Partial<AutomaticReportDelivery> = {},
): AutomaticReportDelivery {
  return {
    weekStart: "2026-11-09",
    status: "preparing",
    idempotencyKey: "mealpulse-weekly-report/2026-11-09",
    claimToken: "old-token",
    attemptCount: 1,
    leaseExpiresAt: new Date("2026-11-16T05:00:00.000Z"),
    firstResendStartedAt: null,
    resendKeyExpiresAt: null,
    retryNotAfter: null,
    requestMetadata: null,
    pdfContent: null,
    resendEmailId: null,
    sentAt: null,
    lastError: null,
    createdAt: new Date("2026-11-16T04:00:00.000Z"),
    updatedAt: new Date("2026-11-16T04:00:00.000Z"),
    ...overrides,
  };
}

test("send window is exactly Monday 06:00 in Prague across DST", () => {
  assert.equal(isPragueMondayAt0600(new Date("2026-01-05T05:00:00.000Z")), true);
  assert.equal(isPragueMondayAt0600(new Date("2026-07-06T04:00:00.000Z")), true);
  assert.equal(isPragueMondayAt0600(new Date("2026-07-06T05:00:00.000Z")), false);
  assert.equal(isPragueMondayAt0600(new Date("2026-07-07T04:00:00.000Z")), false);
});

test("previous report week is calculated from the Prague calendar date", () => {
  assert.equal(
    getPreviousWeekStartPrague(new Date("2026-11-16T05:00:00.000Z")),
    "2026-11-09",
  );
  assert.equal(
    getPreviousWeekStartPrague(new Date("2026-07-06T04:00:00.000Z")),
    "2026-06-29",
  );
});

test("failed before Resend can be retried with a new token and higher attempt", () => {
  const current = delivery({
    status: "failed",
    leaseExpiresAt: null,
    lastError: "PDF error",
  });
  const plan = planRecoveryClaim(
    current,
    classifyDeliveryRecovery(current, new Date("2026-11-16T06:00:00.000Z")),
    "new-token",
    new Date("2026-11-16T06:00:00.000Z"),
  );

  assert.equal(plan?.nextStatus, "preparing");
  assert.equal(plan?.claimToken, "new-token");
  assert.equal(plan?.attemptCount, 2);
  assert.notEqual(plan?.claimToken, current.claimToken);
});

test("a stale preparation may resume, but a current lease must not", () => {
  const expired = delivery({ leaseExpiresAt: new Date("2026-11-16T05:00:00.000Z") });
  const active = delivery({ leaseExpiresAt: new Date("2026-11-16T07:00:00.000Z") });
  const now = new Date("2026-11-16T06:00:00.000Z");

  assert.equal(classifyDeliveryRecovery(expired, now), "prepare");
  assert.equal(classifyDeliveryRecovery(active, now), "skip");
});

test("stale sending and unknown states replay only the frozen request inside 23 hours", () => {
  const withinWindow = delivery({
    status: "unknown",
    leaseExpiresAt: new Date("2026-11-16T05:00:00.000Z"),
    firstResendStartedAt: new Date("2026-11-16T04:00:00.000Z"),
    resendKeyExpiresAt: new Date("2026-11-17T04:00:00.000Z"),
    retryNotAfter: new Date("2026-11-17T03:00:00.000Z"),
    requestMetadata: {
      from: "sender@example.test",
      to: ["recipient@example.test"],
      subject: "subject",
      html: "<p>saved</p>",
      attachmentFilename: "report.pdf",
    },
    pdfContent: Buffer.from("%PDF-original"),
  });
  const afterWindow = delivery({
    ...withinWindow,
    retryNotAfter: new Date("2026-11-17T03:00:00.000Z"),
  });

  assert.equal(
    classifyDeliveryRecovery(withinWindow, new Date("2026-11-16T06:00:00.000Z")),
    "replay",
  );
  assert.equal(
    classifyDeliveryRecovery(afterWindow, new Date("2026-11-17T03:00:00.000Z")),
    "expire",
  );
});

test("sent and ambiguous rows cannot use the failed-state recovery path", () => {
  const sent = delivery({ status: "sent", firstResendStartedAt: new Date() });
  const ambiguousFailed = delivery({
    status: "failed",
    firstResendStartedAt: new Date(),
  });

  assert.equal(classifyDeliveryRecovery(sent, new Date()), "already-sent");
  assert.equal(
    classifyDeliveryRecovery(ambiguousFailed, new Date()),
    "skip",
  );
  assert.equal(
    planRecoveryClaim(ambiguousFailed, "prepare", "new-token", new Date()),
    null,
  );
});

test("an active recovery lease cannot be claimed again", () => {
  const original = delivery({ status: "failed", leaseExpiresAt: null });
  const firstPlan = planRecoveryClaim(
    original,
    "prepare",
    "winner-token",
    new Date("2026-11-16T06:00:00.000Z"),
  );
  assert.ok(firstPlan);

  const recovered = {
    ...original,
    status: firstPlan.nextStatus,
    claimToken: firstPlan.claimToken,
    attemptCount: firstPlan.attemptCount,
    leaseExpiresAt: firstPlan.leaseExpiresAt,
  };

  assert.equal(recovered.claimToken, "winner-token");
  assert.equal(recovered.attemptCount, 2);

  const recoveryAction = classifyDeliveryRecovery(
    recovered,
    new Date("2026-11-16T06:00:00.000Z"),
  );

  assert.equal(recoveryAction, "skip");
  assert.equal(
    planRecoveryClaim(
      recovered,
      recoveryAction,
      "stale-loser-token",
      new Date("2026-11-16T06:00:00.000Z"),
    ),
    null,
  );
});
test("retry deadline keeps a one-hour reserve before Resend key expiry", () => {
  const firstStartedAt = new Date("2026-11-16T06:00:00.000Z");
  const deadlines = getResendDeadlines(firstStartedAt);

  assert.equal(
    deadlines.retryNotAfter.getTime() - firstStartedAt.getTime(),
    23 * 60 * 60 * 1000,
  );
  assert.equal(
    deadlines.resendKeyExpiresAt.getTime() - firstStartedAt.getTime(),
    24 * 60 * 60 * 1000,
  );
});

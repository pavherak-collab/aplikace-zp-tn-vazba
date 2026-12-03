import type {
  AutomaticReportDelivery,
  AutomaticReportDeliveryStatus,
} from "@workspace/db";

export const AUTOMATIC_REPORT_LEASE_MS = 10 * 60 * 1000;
export const AUTOMATIC_REPORT_SAFE_RETRY_MS = 23 * 60 * 60 * 1000;
export const RESEND_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

export type DeliveryRecoveryAction =
  | "prepare"
  | "replay"
  | "expire"
  | "skip"
  | "already-sent";

export type DeliveryRecoveryRecord = Pick<
  AutomaticReportDelivery,
  | "status"
  | "claimToken"
  | "attemptCount"
  | "leaseExpiresAt"
  | "firstResendStartedAt"
  | "resendKeyExpiresAt"
  | "retryNotAfter"
  | "requestMetadata"
  | "pdfContent"
>;

export interface RecoveryClaimPlan {
  expectedStatus: AutomaticReportDeliveryStatus;
  nextStatus: "preparing" | "sending";
  claimToken: string;
  attemptCount: number;
  leaseExpiresAt: Date;
}

const pragueWeekdayFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Prague",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const pragueDateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Prague",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function isPragueMondayAt0600(now: Date): boolean {
  const parts = pragueWeekdayFormatter.formatToParts(now);
  return (
    parts.find((part) => part.type === "weekday")?.value === "Mon" &&
    parts.find((part) => part.type === "hour")?.value === "06" &&
    parts.find((part) => part.type === "minute")?.value === "00"
  );
}

export function getPreviousWeekStartPrague(now: Date): string {
  const parts = pragueDateFormatter.formatToParts(now);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);
  if (![year, month, day].every(Number.isInteger)) {
    throw new Error("Could not determine the Prague calendar date");
  }

  const localDate = new Date(Date.UTC(year, month - 1, day));
  const daysSinceMonday = (localDate.getUTCDay() + 6) % 7;
  localDate.setUTCDate(localDate.getUTCDate() - daysSinceMonday - 7);

  const monthText = String(localDate.getUTCMonth() + 1).padStart(2, "0");
  const dayText = String(localDate.getUTCDate()).padStart(2, "0");
  return `${localDate.getUTCFullYear()}-${monthText}-${dayText}`;
}

function leaseHasExpired(record: DeliveryRecoveryRecord, now: Date): boolean {
  return !record.leaseExpiresAt || record.leaseExpiresAt <= now;
}

export function classifyDeliveryRecovery(
  record: DeliveryRecoveryRecord,
  now: Date,
): DeliveryRecoveryAction {
  if (record.status === "sent") return "already-sent";

  if (
    record.status === "failed" &&
    record.firstResendStartedAt === null
  ) {
    return "prepare";
  }

  if (
    record.status === "preparing" &&
    record.firstResendStartedAt === null &&
    leaseHasExpired(record, now)
  ) {
    return "prepare";
  }

  if (record.status === "sending" || record.status === "unknown") {
    if (record.retryNotAfter && record.retryNotAfter <= now) {
      return "expire";
    }

    if (
      leaseHasExpired(record, now) &&
      record.retryNotAfter !== null &&
      record.retryNotAfter > now &&
      record.requestMetadata !== null &&
      record.pdfContent !== null
    ) {
      return "replay";
    }
  }

  return "skip";
}

export function planRecoveryClaim(
  record: DeliveryRecoveryRecord,
  action: DeliveryRecoveryAction,
  newClaimToken: string,
  now: Date,
): RecoveryClaimPlan | null {
  if (action === "prepare") {
    if (
      (record.status !== "preparing" && record.status !== "failed") ||
      record.firstResendStartedAt !== null
    ) {
      return null;
    }
    return {
      expectedStatus: record.status,
      nextStatus: "preparing",
      claimToken: newClaimToken,
      attemptCount: record.attemptCount + 1,
      leaseExpiresAt: new Date(now.getTime() + AUTOMATIC_REPORT_LEASE_MS),
    };
  }

  if (
    action === "replay" &&
    (record.status === "sending" || record.status === "unknown") &&
    record.requestMetadata !== null &&
    record.pdfContent !== null &&
    record.retryNotAfter !== null &&
    record.retryNotAfter > now
  ) {
    return {
      expectedStatus: record.status,
      nextStatus: "sending",
      claimToken: newClaimToken,
      attemptCount: record.attemptCount + 1,
      leaseExpiresAt: new Date(now.getTime() + AUTOMATIC_REPORT_LEASE_MS),
    };
  }

  return null;
}

export function getResendDeadlines(firstStartedAt: Date): {
  retryNotAfter: Date;
  resendKeyExpiresAt: Date;
} {
  return {
    retryNotAfter: new Date(
      firstStartedAt.getTime() + AUTOMATIC_REPORT_SAFE_RETRY_MS,
    ),
    resendKeyExpiresAt: new Date(
      firstStartedAt.getTime() + RESEND_IDEMPOTENCY_WINDOW_MS,
    ),
  };
}

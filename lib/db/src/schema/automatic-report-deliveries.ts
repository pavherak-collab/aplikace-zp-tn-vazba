import { sql } from "drizzle-orm";
import {
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const automaticReportDeliveryStatuses = [
  "preparing",
  "sending",
  "sent",
  "failed",
  "unknown",
] as const;

export type AutomaticReportDeliveryStatus =
  (typeof automaticReportDeliveryStatuses)[number];

export interface AutomaticReportRequestMetadata {
  from: string;
  to: string[];
  subject: string;
  html: string;
  attachmentFilename: string;
}

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const automaticReportDeliveriesTable = pgTable(
  "automatic_report_deliveries",
  {
    weekStart: date("week_start").primaryKey(),
    status: text("status")
      .$type<AutomaticReportDeliveryStatus>()
      .notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 256 })
      .notNull()
      .unique(),
    claimToken: uuid("claim_token").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
    }),
    firstResendStartedAt: timestamp("first_resend_started_at", {
      withTimezone: true,
    }),
    resendKeyExpiresAt: timestamp("resend_key_expires_at", {
      withTimezone: true,
    }),
    retryNotAfter: timestamp("retry_not_after", { withTimezone: true }),
    requestMetadata: jsonb("request_metadata").$type<AutomaticReportRequestMetadata>(),
    pdfContent: bytea("pdf_content"),
    resendEmailId: text("resend_email_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "automatic_report_deliveries_status_check",
      sql`${table.status} IN ('preparing', 'sending', 'sent', 'failed', 'unknown')`,
    ),
    check(
      "automatic_report_deliveries_sent_confirmation_check",
      sql`${table.status} <> 'sent' OR (${table.sentAt} IS NOT NULL AND ${table.resendEmailId} IS NOT NULL)`,
    ),
    check(
      "automatic_report_deliveries_send_start_check",
      sql`${table.status} NOT IN ('sending', 'sent', 'unknown') OR ${table.firstResendStartedAt} IS NOT NULL`,
    ),
    check(
      "automatic_report_deliveries_attempt_count_check",
      sql`${table.attemptCount} >= 0`,
    ),
    index("automatic_report_deliveries_status_lease_idx").on(
      table.status,
      table.leaseExpiresAt,
    ),
  ],
);

export type AutomaticReportDelivery =
  typeof automaticReportDeliveriesTable.$inferSelect;

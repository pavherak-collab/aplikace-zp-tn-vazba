CREATE TABLE "automatic_report_deliveries" (
	"week_start" date PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"idempotency_key" varchar(256) NOT NULL,
	"claim_token" uuid NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"first_resend_started_at" timestamp with time zone,
	"resend_key_expires_at" timestamp with time zone,
	"retry_not_after" timestamp with time zone,
	"request_metadata" jsonb,
	"pdf_content" "bytea",
	"resend_email_id" text,
	"sent_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automatic_report_deliveries_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "automatic_report_deliveries_status_check" CHECK ("automatic_report_deliveries"."status" IN ('preparing', 'sending', 'sent', 'failed', 'unknown')),
	CONSTRAINT "automatic_report_deliveries_sent_confirmation_check" CHECK ("automatic_report_deliveries"."status" <> 'sent' OR ("automatic_report_deliveries"."sent_at" IS NOT NULL AND "automatic_report_deliveries"."resend_email_id" IS NOT NULL)),
	CONSTRAINT "automatic_report_deliveries_send_start_check" CHECK ("automatic_report_deliveries"."status" NOT IN ('sending', 'sent', 'unknown') OR "automatic_report_deliveries"."first_resend_started_at" IS NOT NULL),
	CONSTRAINT "automatic_report_deliveries_attempt_count_check" CHECK ("automatic_report_deliveries"."attempt_count" >= 0)
);
--> statement-breakpoint
CREATE INDEX "automatic_report_deliveries_status_lease_idx" ON "automatic_report_deliveries" USING btree ("status","lease_expires_at");
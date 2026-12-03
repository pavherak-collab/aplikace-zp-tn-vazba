import { randomUUID } from "node:crypto";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
} from "drizzle-orm";
import {
  automaticReportDeliveriesTable,
  db,
  emailLogsTable,
  emailSettingsTable,
  type AutomaticReportDelivery,
  type AutomaticReportRequestMetadata,
  type WeeklyReport,
} from "@workspace/db";
import { buildEmailHtml, generateReportPdf } from "./email-service";
import { logger } from "./logger";
import { generateAndStoreWeeklyReport } from "./report-generator";
import {
  AUTOMATIC_REPORT_LEASE_MS,
  classifyDeliveryRecovery,
  getPreviousWeekStartPrague,
  getResendDeadlines,
  planRecoveryClaim,
} from "./automatic-report-delivery-state";

const deliveryTable = automaticReportDeliveriesTable;
const safeRetryError =
  "Výsledek odeslání není potvrzen; automatické opakování je omezeno stejným klíčem Resend.";

export type AutomaticReportResult =
  | { status: "sent"; message: string }
  | { status: "skipped"; message: string }
  | { status: "failed"; message: string; error: string }
  | { status: "unknown"; message: string; error: string };

type ClaimedDelivery = {
  row: AutomaticReportDelivery;
  mode: "prepare" | "replay";
};

function getRecipientList(recipients: string): string[] {
  return recipients
    .split(",")
    .map((recipient) => recipient.trim())
    .filter(Boolean);
}

function getLeaseExpiredCondition(now: Date) {
  return or(isNull(deliveryTable.leaseExpiresAt), lte(deliveryTable.leaseExpiresAt, now));
}

async function claimDelivery(
  weekStart: string,
  now: Date,
): Promise<ClaimedDelivery | { status: "skip"; message: string } | { status: "unknown"; message: string }> {
  const initialClaimToken = randomUUID();
  const idempotencyKey = `mealpulse-weekly-report/${weekStart}`;
  const [created] = await db
    .insert(deliveryTable)
    .values({
      weekStart,
      status: "preparing",
      idempotencyKey,
      claimToken: initialClaimToken,
      attemptCount: 1,
      leaseExpiresAt: new Date(now.getTime() + AUTOMATIC_REPORT_LEASE_MS),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: deliveryTable.weekStart })
    .returning();

  if (created) return { row: created, mode: "prepare" };

  const [existing] = await db
    .select()
    .from(deliveryTable)
    .where(eq(deliveryTable.weekStart, weekStart))
    .limit(1);
  if (!existing) {
    return { status: "skip", message: "Týdenní nárok se mezitím změnil." };
  }

  const action = classifyDeliveryRecovery(existing, now);
  if (action === "already-sent") {
    return { status: "skip", message: "Report za tento týden už byl odeslán." };
  }
  if (action === "expire") {
    await purgeExpiredPayload(existing, now);
    return {
      status: "unknown",
      message: "Výsledek zůstal nejasný a bezpečné okno pro opakování vypršelo.",
    };
  }
  if (action === "skip") {
    return {
      status: existing.status === "unknown" ? "unknown" : "skip",
      message:
        existing.status === "unknown"
          ? "Předchozí výsledek odeslání není potvrzen; automatické odeslání se nyní neopakuje."
          : "Pro tento týden už probíhá zpracování.",
    };
  }

  const nextClaimToken = randomUUID();
  const plan = planRecoveryClaim(existing, action, nextClaimToken, now);
  if (!plan) {
    return { status: "skip", message: "Nárok na zpracování už převzalo jiné spuštění." };
  }

  const conditions = [
    eq(deliveryTable.weekStart, weekStart),
    eq(deliveryTable.claimToken, existing.claimToken),
    eq(deliveryTable.status, plan.expectedStatus),
  ];

  if (plan.expectedStatus === "preparing") {
    conditions.push(isNull(deliveryTable.firstResendStartedAt));
    conditions.push(getLeaseExpiredCondition(now)!);
  } else if (plan.expectedStatus === "failed") {
    conditions.push(isNull(deliveryTable.firstResendStartedAt));
  } else {
    conditions.push(getLeaseExpiredCondition(now)!);
    conditions.push(gt(deliveryTable.retryNotAfter, now));
    conditions.push(isNotNull(deliveryTable.requestMetadata));
    conditions.push(isNotNull(deliveryTable.pdfContent));
  }

  const [claimed] = await db
    .update(deliveryTable)
    .set({
      status: plan.nextStatus,
      claimToken: plan.claimToken,
      attemptCount: plan.attemptCount,
      leaseExpiresAt: plan.leaseExpiresAt,
      updatedAt: now,
    })
    .where(and(...conditions))
    .returning();

  if (!claimed) {
    return { status: "skip", message: "Nárok na zpracování už převzalo jiné spuštění." };
  }

  return {
    row: claimed,
    mode: plan.nextStatus === "preparing" ? "prepare" : "replay",
  };
}

async function purgeExpiredPayload(
  row: AutomaticReportDelivery,
  now: Date,
): Promise<void> {
  if (!row.retryNotAfter || row.retryNotAfter > now) return;

  await db
    .update(deliveryTable)
    .set({
      status: "unknown",
      requestMetadata: null,
      pdfContent: null,
      leaseExpiresAt: null,
      lastError: row.lastError ?? safeRetryError,
      updatedAt: now,
    })
    .where(
      and(
        eq(deliveryTable.weekStart, row.weekStart),
        eq(deliveryTable.claimToken, row.claimToken),
        inArray(deliveryTable.status, ["sending", "unknown"]),
        lte(deliveryTable.retryNotAfter, now),
      ),
    );
}

export async function cleanupExpiredAutomaticReportPayloads(
  now = new Date(),
): Promise<number> {
  const expired = await db
    .select()
    .from(deliveryTable)
    .where(
      and(
        inArray(deliveryTable.status, ["sending", "unknown"]),
        lte(deliveryTable.retryNotAfter, now),
        or(
          isNotNull(deliveryTable.requestMetadata),
          isNotNull(deliveryTable.pdfContent),
        ),
      ),
    );

  let purged = 0;
  for (const row of expired) {
    await purgeExpiredPayload(row, now);
    purged++;
  }
  return purged;
}

async function markPreSendFailure(
  row: AutomaticReportDelivery,
  error: string,
): Promise<void> {
  await db
    .update(deliveryTable)
    .set({
      status: "failed",
      requestMetadata: null,
      pdfContent: null,
      leaseExpiresAt: null,
      lastError: error,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(deliveryTable.weekStart, row.weekStart),
        eq(deliveryTable.claimToken, row.claimToken),
        eq(deliveryTable.status, "preparing"),
        isNull(deliveryTable.firstResendStartedAt),
      ),
    );
}

async function markUnknown(
  row: AutomaticReportDelivery,
  error: string,
): Promise<void> {
  await db
    .update(deliveryTable)
    .set({
      status: "unknown",
      leaseExpiresAt: new Date(Date.now() + AUTOMATIC_REPORT_LEASE_MS),
      lastError: `${safeRetryError} ${error}`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(deliveryTable.weekStart, row.weekStart),
        eq(deliveryTable.claimToken, row.claimToken),
        eq(deliveryTable.status, "sending"),
      ),
    );
}

async function addEmailLog(
  weekStart: string,
  recipients: string[],
  status: "success" | "failure",
  error: string | null,
): Promise<void> {
  try {
    await db.insert(emailLogsTable).values({
      weekStart,
      recipients: recipients.join(", "),
      status,
      error,
    });
  } catch (logError) {
    logger.error({ logError, weekStart }, "Could not persist automatic email log");
  }
}

async function beginResend(
  row: AutomaticReportDelivery,
  metadata: AutomaticReportRequestMetadata,
  pdfContent: Buffer,
  now: Date,
): Promise<AutomaticReportDelivery | null> {
  const firstStartedAt = row.firstResendStartedAt ?? now;
  const deadlines = getResendDeadlines(firstStartedAt);
  const [sending] = await db
    .update(deliveryTable)
    .set({
      status: "sending",
      requestMetadata: metadata,
      pdfContent,
      firstResendStartedAt: firstStartedAt,
      resendKeyExpiresAt: deadlines.resendKeyExpiresAt,
      retryNotAfter: deadlines.retryNotAfter,
      leaseExpiresAt: new Date(now.getTime() + AUTOMATIC_REPORT_LEASE_MS),
      updatedAt: now,
    })
    .where(
      and(
        eq(deliveryTable.weekStart, row.weekStart),
        eq(deliveryTable.claimToken, row.claimToken),
        eq(deliveryTable.status, "preparing"),
        isNull(deliveryTable.firstResendStartedAt),
      ),
    )
    .returning();
  return sending ?? null;
}

async function sendStoredRequest(
  row: AutomaticReportDelivery,
  apiKey: string,
): Promise<string> {
  if (!row.requestMetadata || !row.pdfContent) {
    throw new Error("Uložený požadavek pro bezpečné opakování chybí.");
  }

  const { Resend } = await import("resend");
  const resend = new Resend(apiKey);
  const response = await resend.emails.send(
    {
      from: row.requestMetadata.from,
      to: row.requestMetadata.to,
      subject: row.requestMetadata.subject,
      html: row.requestMetadata.html,
      attachments: [
        {
          filename: row.requestMetadata.attachmentFilename,
          content: row.pdfContent,
        },
      ],
    },
    { idempotencyKey: row.idempotencyKey },
  );

  if (response.error) {
    throw new Error(response.error.message);
  }
  if (!response.data?.id) {
    throw new Error("Resend nepotvrdil ID přijaté zprávy.");
  }
  return response.data.id;
}

async function persistSent(
  row: AutomaticReportDelivery,
  resendEmailId: string,
): Promise<boolean> {
  let persisted = false;
  await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(deliveryTable)
      .set({
        status: "sent",
        resendEmailId,
        sentAt: new Date(),
        requestMetadata: null,
        pdfContent: null,
        leaseExpiresAt: null,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deliveryTable.weekStart, row.weekStart),
          eq(deliveryTable.claimToken, row.claimToken),
          eq(deliveryTable.status, "sending"),
        ),
      )
      .returning({ weekStart: deliveryTable.weekStart });

    if (!updated) return;

    await tx.insert(emailLogsTable).values({
      weekStart: row.weekStart,
      recipients: row.requestMetadata?.to.join(", ") ?? "",
      status: "success",
      error: null,
    });
    persisted = true;
  });
  return persisted;
}

export async function processAutomaticWeeklyReport(
  now = new Date(),
): Promise<AutomaticReportResult> {
  const weekStart = getPreviousWeekStartPrague(now);
  const [settings] = await db.select().from(emailSettingsTable).limit(1);
  if (!settings?.enabled) {
    return { status: "skipped", message: "Automatické odesílání je vypnuté." };
  }

  const recipients = getRecipientList(settings.recipients);
  if (recipients.length === 0) {
    return { status: "skipped", message: "Nejsou nastaveni příjemci e-mailu." };
  }

  const claim = await claimDelivery(weekStart, now);
  if ("status" in claim) {
    return claim.status === "unknown"
      ? { status: "unknown", message: claim.message, error: claim.message }
      : { status: "skipped", message: claim.message };
  }

  let row = claim.row;
  if (claim.mode === "prepare") {
    try {
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) throw new Error("RESEND_API_KEY není nastaveno.");

      const reportDate = new Date(`${weekStart}T12:00:00.000Z`);
      const report: WeeklyReport =
        await generateAndStoreWeeklyReport(reportDate);
      if (report.weekStart !== weekStart) {
        throw new Error(
          `Vygenerovaný týden ${report.weekStart} neodpovídá nároku ${weekStart}.`,
        );
      }

      const pdfContent = await generateReportPdf(report);
      if (
        pdfContent.length === 0 ||
        pdfContent.subarray(0, 5).toString("ascii") !== "%PDF-"
      ) {
        throw new Error("Vygenerovaný soubor není platné PDF.");
      }

      const metadata: AutomaticReportRequestMetadata = {
        from: settings.fromAddress,
        to: recipients,
        subject: "Týdenní přehled školních obědů",
        html: buildEmailHtml(report),
        attachmentFilename: `tydenni-prehled-obedu-${weekStart}.pdf`,
      };
      const sending = await beginResend(row, metadata, pdfContent, new Date());
      if (!sending) {
        return {
          status: "skipped",
          message: "Zpracování převzalo jiné spuštění; e-mail nebyl znovu zahájen.",
        };
      }
      row = sending;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Neznámá chyba při přípravě reportu.";
      try {
        await markPreSendFailure(row, message);
      } catch (stateError) {
        logger.error(
          { stateError, weekStart, claimToken: row.claimToken },
          "Could not persist automatic report preparation failure",
        );
      }
      await addEmailLog(weekStart, recipients, "failure", message);
      logger.error({ error, weekStart }, "Automatic weekly report preparation failed");
      return {
        status: "failed",
        message: "Report se nepodařilo připravit; Resend nebyl zavolán.",
        error: message,
      };
    }
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    const message = "RESEND_API_KEY není dostupné pro odeslání.";
    await markUnknown(row, message);
    await addEmailLog(weekStart, recipients, "failure", `${safeRetryError} ${message}`);
    return { status: "unknown", message: safeRetryError, error: message };
  }

  try {
    const resendEmailId = await sendStoredRequest(row, apiKey);
    const persisted = await persistSent(row, resendEmailId);
    if (!persisted) {
      return {
        status: "unknown",
        message: "Resend odpověděl, ale aktuální claim už vlastní jiné spuštění.",
        error: "The claim token changed before the result could be stored.",
      };
    }
    return {
      status: "sent",
      message: `Resend přijal týdenní report za ${weekStart}.`,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Neznámá chyba při volání Resendu.";
    try {
      await markUnknown(row, message);
    } catch (stateError) {
      logger.error(
        { stateError, weekStart, claimToken: row.claimToken },
        "Could not persist unknown automatic email outcome",
      );
    }
    await addEmailLog(
      weekStart,
      row.requestMetadata?.to ?? recipients,
      "failure",
      `${safeRetryError} ${message}`,
    );
    logger.error({ error, weekStart }, "Automatic weekly report outcome is unknown");
    return { status: "unknown", message: safeRetryError, error: message };
  }
}

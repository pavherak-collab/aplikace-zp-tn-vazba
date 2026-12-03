import {
  cleanupExpiredAutomaticReportPayloads,
  processAutomaticWeeklyReport,
} from "../../artifacts/api-server/src/lib/automatic-report-delivery";
import { isPragueMondayAt0600 } from "../../artifacts/api-server/src/lib/automatic-report-delivery-state";

export default async () => {
  const now = new Date();

  const purged = await cleanupExpiredAutomaticReportPayloads(now);
  if (purged > 0) {
    console.log(`MealPulse report cleanup removed ${purged} expired payload(s).`);
  }

  if (!isPragueMondayAt0600(now)) {
    console.log(
      "MealPulse weekly report skipped — outside Monday 06:00 Europe/Prague.",
    );
    return;
  }

  console.log("MealPulse weekly report started.");

  const result = await processAutomaticWeeklyReport(now);
  if (result.status === "failed" || result.status === "unknown") {
    throw new Error(result.error || result.message);
  }

  console.log(`MealPulse weekly report ${result.status}: ${result.message}`);
};

export const config = {
  schedule: "0 4,5 * * *",
};

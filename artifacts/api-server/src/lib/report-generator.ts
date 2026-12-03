import { and, gte, lt } from "drizzle-orm";
import { db, feedbackTable, weeklyReportsTable } from "@workspace/db";
import type { TopComment, MealBreakdownItem } from "@workspace/db";
import { logger } from "./logger";

const reportTimeZone = "Europe/Prague";

const pragueDateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: reportTimeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const pragueDateTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: reportTimeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

type CalendarDate = { year: number; month: number; day: number };

function getNumberPart(
  parts: Intl.DateTimeFormatPart[],
  type: string,
): number {
  const value = parts.find((part) => part.type === type)?.value;
  const result = Number(value);
  if (!value || !Number.isInteger(result)) {
    throw new Error(`Could not read ${type} for ${reportTimeZone}`);
  }
  return result;
}

function getPragueCalendarDate(date: Date): CalendarDate {
  const parts = pragueDateFormatter.formatToParts(date);
  return {
    year: getNumberPart(parts, "year"),
    month: getNumberPart(parts, "month"),
    day: getNumberPart(parts, "day"),
  };
}

function addCalendarDays(date: CalendarDate, days: number): CalendarDate {
  const result = new Date(Date.UTC(date.year, date.month - 1, date.day));
  result.setUTCDate(result.getUTCDate() + days);
  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate(),
  };
}

function toPragueMidnight(date: CalendarDate): Date {
  const targetAsUtc = Date.UTC(date.year, date.month - 1, date.day);
  let candidate = targetAsUtc;

  // Resolve the local midnight against the actual offset for this date. Doing
  // this separately for each boundary handles 23/25-hour DST transition weeks.
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = pragueDateTimeFormatter.formatToParts(new Date(candidate));
    const localTimeAsUtc = Date.UTC(
      getNumberPart(parts, "year"),
      getNumberPart(parts, "month") - 1,
      getNumberPart(parts, "day"),
      getNumberPart(parts, "hour"),
      getNumberPart(parts, "minute"),
      getNumberPart(parts, "second"),
    );
    const correction = targetAsUtc - localTimeAsUtc;
    if (correction === 0) {
      return new Date(candidate);
    }
    candidate += correction;
  }

  throw new Error(
    `Could not resolve midnight for ${formatCalendarDate(date)} in ${reportTimeZone}`,
  );
}

function formatCalendarDate(date: CalendarDate): string {
  const month = String(date.month).padStart(2, "0");
  const day = String(date.day).padStart(2, "0");
  return `${date.year}-${month}-${day}`;
}

function getWeekRange(from?: Date): {
  start: Date;
  end: Date;
  weekStartStr: string;
} {
  const localDate = getPragueCalendarDate(from ?? new Date());
  const dateAsUtc = new Date(
    Date.UTC(localDate.year, localDate.month - 1, localDate.day),
  );
  const daysFromMonday = (dateAsUtc.getUTCDay() + 6) % 7;
  dateAsUtc.setUTCDate(dateAsUtc.getUTCDate() - daysFromMonday);

  const startDate = {
    year: dateAsUtc.getUTCFullYear(),
    month: dateAsUtc.getUTCMonth() + 1,
    day: dateAsUtc.getUTCDate(),
  };
  const endDate = addCalendarDays(startDate, 7);

  return {
    start: toPragueMidnight(startDate),
    end: toPragueMidnight(endDate),
    weekStartStr: formatCalendarDate(startDate),
  };
}

function extractTopComments(rows: Array<{ meal: string; comment: string | null }>): TopComment[] {
  const counts = new Map<string, { count: number; meal: string }>();
  for (const row of rows) {
    if (!row.comment) continue;
    const normalized = row.comment.trim().toLowerCase();
    if (normalized.length < 3) continue;
    const existing = counts.get(normalized);
    if (existing) {
      existing.count++;
    } else {
      counts.set(normalized, { count: 1, meal: row.meal });
    }
  }

  return Array.from(counts.entries())
    .map(([text, { count, meal }]) => ({ text, count, meal }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
}

export async function generateAndStoreWeeklyReport(weekFrom?: Date) {
  const { start: weekStart, end: weekEnd, weekStartStr } = getWeekRange(weekFrom);

  logger.info({ weekStart: weekStartStr }, "Generating weekly report");

  const weekRows = await db
    .select()
    .from(feedbackTable)
    .where(
      and(
        gte(feedbackTable.createdAt, weekStart),
        lt(feedbackTable.createdAt, weekEnd),
      ),
    )
    .orderBy(feedbackTable.createdAt);

  const total = weekRows.length;
  const positive = weekRows.filter((r) => r.rating === "positive").length;
  const neutral = weekRows.filter((r) => r.rating === "neutral").length;
  const negative = weekRows.filter((r) => r.rating === "negative").length;

  const mealsInWeek = [...new Set(weekRows.map((r) => r.meal))];
  const mealBreakdown: MealBreakdownItem[] = mealsInWeek.map((meal) => {
    const rows = weekRows.filter((r) => r.meal === meal);
    return {
      meal,
      positive: rows.filter((r) => r.rating === "positive").length,
      neutral: rows.filter((r) => r.rating === "neutral").length,
      negative: rows.filter((r) => r.rating === "negative").length,
      total: rows.length,
    };
  });

  let bestMeal: string | null = null;
let worstMeal: string | null = null;

if (mealBreakdown.length > 0) {
  const sorted = [...mealBreakdown].sort(
    (a, b) =>
      b.positive / (b.total || 1) - a.positive / (a.total || 1)
  );

  const bestRows = weekRows.filter((r) => r.meal === sorted[0].meal);
  const worstRows = weekRows.filter(
    (r) => r.meal === sorted[sorted.length - 1].meal
  );

  bestMeal =
    bestRows.find((r) => r.mealName?.trim())?.mealName?.trim() ||
    sorted[0].meal;

  worstMeal =
    worstRows.find((r) => r.mealName?.trim())?.mealName?.trim() ||
    sorted[sorted.length - 1].meal;

  if (sorted[0].meal === sorted[sorted.length - 1].meal) {
    worstMeal = null;
  }
}

  const topComments = extractTopComments(weekRows);

  const [stored] = await db
    .insert(weeklyReportsTable)
    .values({
      weekStart: weekStartStr,
      totalFeedback: total,
      positiveCount: positive,
      neutralCount: neutral,
      negativeCount: negative,
      bestMeal,
      worstMeal,
      topComments,
      mealBreakdown,
      generatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [weeklyReportsTable.weekStart],
      set: {
        totalFeedback: total,
        positiveCount: positive,
        neutralCount: neutral,
        negativeCount: negative,
        bestMeal,
        worstMeal,
        topComments,
        mealBreakdown,
        generatedAt: new Date(),
      },
    })
    .returning();

  logger.info({ id: stored.id, weekStart: weekStartStr, total }, "Weekly report stored");
  return stored;
}

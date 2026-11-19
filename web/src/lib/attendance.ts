// Attendance is derived from verified centre visits: pure rules, so `npm run check` exercises them.
import { TZ } from "./format";

/** A visit start is refused when the device reports a location less precise than this. */
// ponytail: fixed threshold, since Settings are frozen for this change; move it to Settings if field devices need a different limit.
export const VISIT_MAX_ACCURACY_M = 200;
export const SELFIE_MAX_BYTES = 2 * 1024 * 1024;
/** Longest period one attendance view covers. */
export const ATT_MAX_DAYS = 92;
/** Working days, 0 = Sunday. Nobody is marked absent on other days; a verified visit on one still counts as present. */
// ponytail: Monday to Saturday, no holiday calendar; add a holidays list if absences on public holidays must be excluded.
export const WORKING_DAYS = [1, 2, 3, 4, 5, 6];

/** The India calendar date (YYYY-MM-DD) of an instant: an attendance day ends at midnight India time. */
export const istDay = (d: Date | string = new Date()) => new Date(d).toLocaleDateString("en-CA", { timeZone: TZ });
export const fmtTime = (d?: string | null) => (d ? new Date(d).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: TZ }) : "—");

const isDay = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);

export type AttFilter = { date?: string; from?: string; to?: string; month?: string; ac?: string; aso?: string; status?: string };

/** The days a filter covers, newest last: a month, else a date range, else one date (today by default). Never past today, at most ATT_MAX_DAYS. */
export function attRange(f: AttFilter, today: string, fallback: "day" | "month" = "day"): { from: string; to: string } {
  let from = today, to = today;
  const month = /^\d{4}-\d{2}$/.test(f.month ?? "") ? f.month! : !f.from && !f.to && !isDay(f.date) && fallback === "month" ? today.slice(0, 7) : null;
  if (month && isDay(`${month}-01`)) {
    from = `${month}-01`;
    const [y, m] = month.split("-").map(Number);
    to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  } else if (isDay(f.from) || isDay(f.to)) {
    from = isDay(f.from) ? f.from! : f.to!;
    to = isDay(f.to) ? f.to! : today;
  } else if (isDay(f.date)) from = to = f.date!;
  if (to > today) to = today;
  if (from > to) from = to;
  if (addDays(from, ATT_MAX_DAYS - 1) < to) from = addDays(to, -(ATT_MAX_DAYS - 1));
  return { from, to };
}

export type AttAc = { id: string; name: string; username: string; active: boolean; created_at: string; asos: string[] };
export type AttVisit = { id: number; ac_id: string; centre_id: number; aso: string; day: string; started_at: string; status: string };
/** Pending = today, no verified visit yet: the working day has not ended, so it is not an absence. */
export type AttStatus = "Present" | "Absent" | "Pending";
export type AttRow = { ac_id: string; name: string; username: string; asos: string[]; day: string; first: string | null; last: string | null; visits: number; status: AttStatus };

/** One row per coordinator per day, newest day first. Present needs a verified visit; Absent is only ever given to a working day that has ended. */
export function attendanceRows(acs: AttAc[], visits: AttVisit[], range: { from: string; to: string }, today: string): AttRow[] {
  const by = new Map<string, AttVisit[]>();
  for (const v of visits) by.set(`${v.ac_id}|${v.day}`, [...(by.get(`${v.ac_id}|${v.day}`) ?? []), v]);
  const rows: AttRow[] = [];
  for (let day = range.to; day >= range.from; day = addDays(day, -1)) {
    const working = WORKING_DAYS.includes(new Date(day).getUTCDay());
    for (const a of acs) {
      const vs = (by.get(`${a.id}|${day}`) ?? []).sort((x, y) => x.started_at.localeCompare(y.started_at));
      const base = { ac_id: a.id, name: a.name, username: a.username, day };
      if (vs.length) rows.push({ ...base, asos: [...new Set(vs.map(v => v.aso))], first: vs[0].started_at, last: vs.at(-1)!.started_at, visits: vs.length, status: "Present" });
      // No absence on a rest day, before the account existed, or for a deactivated account.
      else if (working && a.active && istDay(a.created_at) <= day && day <= today) rows.push({ ...base, asos: a.asos, first: null, last: null, visits: 0, status: day < today ? "Absent" : "Pending" });
    }
  }
  return rows;
}

/** True for a JPEG, by content: the name and declared type are not trusted. */
export const isJpeg = (b: Uint8Array) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

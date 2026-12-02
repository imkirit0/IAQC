import { levelOf } from "./scoring";

/** One timezone for every displayed date and deadline, wherever the page renders (server or browser). */
export const TZ = "Asia/Kolkata";
export const pct = (v: number | null | undefined) => (v == null ? "—" : `${(+v).toFixed(2)}%`);
export const fmtDate = (d?: string | null) =>
  d ? new Date(d.length === 10 ? d + "T00:00:00" : d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: TZ }) : "—";
export const fmtDT = (d?: string | null) =>
  d ? new Date(d).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: TZ }) : "—";
export const ref = (id: number) => `IAQA-${String(id).padStart(5, "0")}`;
export const initials = (name: string) => name.replace(/\(.*\)/, "").trim().split(/\s+/).map(w => w[0]).slice(0, 2).join("").toUpperCase();
export const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD in local time

/** Risk levels are styled by position: lv0 (Dark Red) to lv5 (Light Green). Empty for anything that is not a level. */
export const lvClass = (c: string) => (levelOf(c) < 0 ? "" : `lv${levelOf(c)}`);
export const LEVEL_NOTE = ["Critical risk", "High risk", "Elevated risk", "Moderate risk", "Low risk", "Very low risk"];
export const catLabel = (c: string) => (levelOf(c) < 0 ? c : `${c} · ${LEVEL_NOTE[levelOf(c)]}`);
export const lvColor = (i: number) => `var(--lv${i})`;
export const catColor = (c: string) => (levelOf(c) < 0 ? "var(--grey-mark)" : lvColor(levelOf(c)));
/** The two red levels: what the overview counts as "Red" and lists for attention. */
export const isRed = (c: string) => c === "Dark Red" || c === "Red";

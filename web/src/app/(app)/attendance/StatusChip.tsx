import type { AttStatus } from "@/lib/attendance";

const TONE: Record<AttStatus, string> = { Present: "ok", Absent: "Critical", Pending: "" };
/** Today without a verified visit is shown as "No visit yet": absence is decided only once the day has ended. */
export const StatusChip = ({ s }: { s: AttStatus }) =>
  <span className={`chip ${TONE[s]}`} title={s === "Pending" ? "No verified visit yet today. Absence is decided only when the day ends." : undefined}>{s === "Pending" ? "No visit yet" : s}</span>;

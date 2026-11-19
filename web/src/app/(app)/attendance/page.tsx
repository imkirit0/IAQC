import { Suspense } from "react";
import Form from "next/form";
import Link from "next/link";
import Loading from "../loading";
import { requireRole } from "@/lib/auth";
import { getAttendance } from "@/lib/data";
import { fmtTime, type AttFilter, type AttStatus } from "@/lib/attendance";
import { fmtDate } from "@/lib/format";
import { Ledger, PageHead } from "@/components/ui";
import { StatusChip } from "./StatusChip";

export const metadata = { title: "Attendance" };

type Props = { searchParams: Promise<AttFilter> };

/** Attendance comes only from verified centre visits; nothing on this page can mark it. The IAQA Coordinator sees everyone, an Area Coordinator themselves. */
async function Attendance({ searchParams }: Props) {
  const me = await requireRole("iaqc", "ac");
  const sp = await searchParams, all = me.role === "iaqc";
  const { range, today, rows, coordinators, asos, total } = await getAttendance(me, sp);
  const oneDay = range.from === range.to, n = (s: AttStatus) => rows.filter(r => r.status === s).length;
  const visits = rows.reduce((t, r) => t + r.visits, 0), days = oneDay ? "" : " days";
  const period = oneDay ? fmtDate(range.from) : `${fmtDate(range.from)} to ${fmtDate(range.to)}`;
  // Per-coordinator totals for a period of more than one day.
  const groups = new Map<string, typeof rows>();
  rows.forEach(r => groups.set(r.ac_id, [...(groups.get(r.ac_id) ?? []), r]));
  const summary = [...groups.values()].map(rs => ({ ...rs[0], asos: [...new Set(rs.flatMap(r => r.asos))], present: rs.filter(r => r.status === "Present").length, absent: rs.filter(r => r.status === "Absent").length, visits: rs.reduce((t, r) => t + r.visits, 0) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <PageHead title={all ? "Attendance" : "My attendance"} sub={`${period}. Attendance is recorded automatically when a centre visit starts with a verified location and live selfie.`} />
      <Ledger cells={all
        ? [{ label: "Total Area Coordinators", value: total }, { label: `Present${days}`, value: n("Present"), tone: "g" }, { label: `Absent${days}`, value: n("Absent"), tone: "r" }, { label: "Total centre visits", value: visits }]
        : [{ label: "Verified visits today", value: rows.filter(r => r.day === today).reduce((t, r) => t + r.visits, 0) }, { label: "Days present", value: n("Present"), tone: "g" }, { label: "Days absent", value: n("Absent"), tone: "r" }, { label: "Total centre visits", value: visits }]} />
      <div className="card">
        <Form action="" className="filters">
          <label className="row small" style={{ gap: 6 }}>Date<input type="date" name="date" defaultValue={sp.date} max={today} /></label>
          <label className="row small" style={{ gap: 6 }}>From<input type="date" name="from" defaultValue={sp.from} max={today} /></label>
          <label className="row small" style={{ gap: 6 }}>To<input type="date" name="to" defaultValue={sp.to} max={today} /></label>
          <label className="row small" style={{ gap: 6 }}>Month<input type="month" name="month" defaultValue={sp.month} max={today.slice(0, 7)} /></label>
          {all && <select name="ac" defaultValue={sp.ac ?? ""} aria-label="Area Coordinator"><option value="">All Area Coordinators</option>{coordinators.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>}
          {all && <select name="aso" defaultValue={sp.aso ?? ""} aria-label="ASO"><option value="">All ASOs</option>{asos.map(a => <option key={a}>{a}</option>)}</select>}
          <select name="status" defaultValue={sp.status ?? ""} aria-label="Attendance status"><option value="">Present and absent</option><option>Present</option><option>Absent</option></select>
          <button className="btn sm">Apply</button>
          <Link className="btn sm quiet" href="/attendance">{all ? "Today" : "This month"}</Link>
          <span className="small faint">A month overrides a date range, and a range overrides a single date.</span>
        </Form>
        <div className="tw"><table>
          <thead><tr><th>Area Coordinator</th><th>ASO</th><th>Attendance date</th><th>First visit</th><th>Last visit</th><th className="right">Total visits</th><th>Status</th><th /></tr></thead>
          <tbody>{rows.map(r => (
            <tr key={`${r.ac_id}${r.day}`}>
              <td data-l="Area Coordinator">{r.name}<div className="small faint">{r.username}</div></td>
              <td data-l="ASO" className="small">{r.asos.join(", ") || "—"}</td>
              <td data-l="Attendance date" className="nowrap">{fmtDate(r.day)}</td>
              <td data-l="First visit" className="nowrap">{fmtTime(r.first)}</td>
              <td data-l="Last visit" className="nowrap">{fmtTime(r.last)}</td>
              <td data-l="Total visits" className="right">{r.visits}</td>
              <td data-l="Status"><StatusChip s={r.status} /></td>
              <td data-l="" className="right"><Link className="btn sm" href={`/attendance/${r.ac_id}/${r.day}`}>View details</Link></td>
            </tr>
          ))}
          {!rows.length && <tr><td data-l="" colSpan={8} className="empty"><b>No attendance records</b>Nothing matches this period and these filters.</td></tr>}</tbody>
        </table></div>
      </div>
      {!oneDay && all && summary.length > 0 && (
        <div className="card">
          <div className="hd"><h2>Summary for the period</h2></div>
          <div className="tw"><table>
            <thead><tr><th>Area Coordinator</th><th>ASO</th><th className="right">Days present</th><th className="right">Days absent</th><th className="right">Total visits</th></tr></thead>
            <tbody>{summary.map(s => (
              <tr key={s.ac_id}>
                <td data-l="Area Coordinator">{s.name}</td><td data-l="ASO" className="small">{s.asos.join(", ") || "—"}</td>
                <td data-l="Days present" className="right">{s.present}</td><td data-l="Days absent" className="right">{s.absent}</td><td data-l="Total visits" className="right">{s.visits}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </div>
      )}
    </>
  );
}

// Data streams in behind a skeleton so navigation to this page is instant.
export default function PageWithSuspense(props: Props) {
  return <Suspense fallback={<Loading />}><Attendance {...props} /></Suspense>;
}

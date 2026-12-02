import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import Loading from "../../../loading";
import { requireRole } from "@/lib/auth";
import { getAttendanceDay } from "@/lib/data";
import { fmtTime } from "@/lib/attendance";
import { fmtDate, fmtDT } from "@/lib/format";
import { fmtDistance } from "@/lib/support";
import { Icon } from "@/components/Icon";
import { PageHead } from "@/components/ui";
import { StatusChip } from "../../StatusChip";

export const metadata = { title: "Attendance details" };

type Props = { params: Promise<{ ac: string; day: string }> };

async function Details({ params }: Props) {
  const me = await requireRole("iaqc", "ac");
  const { ac, day } = await params;
  const d = await getAttendanceDay(me, ac, day);
  if (!d) notFound(); // also when this user may not see it
  return (
    <>
      <PageHead back={<Link href="/attendance" className="back"><Icon name="left" />Attendance</Link>} title={d.ac.name} sub={`Attendance for ${fmtDate(d.day)}`}>
        {d.status && <StatusChip s={d.status} />}
      </PageHead>
      <div className="cols">
        <div className="card"><div className="hd"><h2>Coordinator</h2></div><div className="bd">
          <dl className="info-list">
            <dt>Area Coordinator</dt><dd>{d.ac.name}</dd>
            <dt>User ID</dt><dd>{d.ac.username}</dd>
            <dt>Associated ASO</dt><dd>{d.asos.join(", ") || "—"}</dd>
            <dt>Attendance date</dt><dd>{fmtDate(d.day)}</dd>
            <dt>Attendance status</dt><dd>{d.status ? <StatusChip s={d.status} /> : "Not a working day"}</dd>
          </dl>
        </div></div>
        <div className="card"><div className="hd"><h2>Visit summary</h2></div><div className="bd">
          <dl className="info-list" style={{ marginBottom: d.visits.length ? 14 : 0 }}><dt>Total centre visits</dt><dd>{d.visits.length}</dd></dl>
          {d.visits.map(v => (
            <div key={v.id} className="row small" style={{ gap: 10, padding: "5px 0", borderTop: "1px solid var(--rule)" }}>
              <span className="nowrap">{fmtTime(v.started_at)}</span><span className="grow">{v.centre_name} <span className="faint">{v.centre_code}</span></span><span className={`chip ${v.status === "Completed" ? "ok" : ""}`}>{v.status}</span>
            </div>
          ))}
          {!d.visits.length && <p className="small muted" style={{ margin: 0 }}>No verified centre visit was recorded on this date.</p>}
        </div></div>
      </div>
      {d.visits.map((v, i) => (
        <div className="card" key={v.id} style={{ marginTop: 22 }}>
          <div className="hd"><h2>Visit {i + 1}: {v.centre_name}</h2><span className="spacer" /><span className={`chip ${v.status === "Completed" ? "ok" : ""}`}>{v.status}</span></div>
          <div className="bd cols">
            <dl className="info-list">
              <dt>Centre</dt><dd>{v.centre_name} ({v.centre_code}, ID {v.centre_id})</dd>
              <dt>ASO</dt><dd>{v.aso}</dd>
              <dt>Visit started</dt><dd>{fmtDT(v.started_at)}</dd>
              <dt>GPS coordinates</dt><dd><a href={`https://www.google.com/maps?q=${v.gps_lat},${v.gps_lng}`} target="_blank" rel="noreferrer">{v.gps_lat.toFixed(6)}, {v.gps_lng.toFixed(6)}</a> <span className="small faint">(open map)</span></dd>
              <dt>Location accuracy</dt><dd>±{Math.round(v.gps_accuracy)} m</dd>
              <dt>From the centre</dt><dd>{v.dist == null ? <span className="faint">Centre has no registered coordinates</span> : fmtDistance(v.dist)}</dd>
              <dt>Report</dt><dd>{v.status === "Completed" ? `Submitted ${fmtDT(v.completed_at)}` : "Not submitted"}</dd>
            </dl>
            <div>
              {/* A ten-minute signed link to the private selfie; reload the page for a new one. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {v.selfie_url ? <a href={v.selfie_url} target="_blank" rel="noreferrer"><img src={v.selfie_url} alt={`Live selfie of ${d.ac.name} at ${v.centre_name}, ${fmtDT(v.started_at)}`} style={{ width: "100%", maxWidth: 360, borderRadius: 8, display: "block" }} /></a>
                : <p className="small muted">The selfie could not be loaded. Reload the page.</p>}
            </div>
          </div>
        </div>
      ))}
    </>
  );
}

// Data streams in behind a skeleton so navigation to this page is instant.
export default function PageWithSuspense(props: Props) {
  return <Suspense fallback={<Loading />}><Details {...props} /></Suspense>;
}


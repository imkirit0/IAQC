import { Suspense } from "react";
import Loading from "../../loading";
import { notFound } from "next/navigation";
import { requireRole } from "@/lib/auth";
import { getActiveVisit, getCentreRecords, getCentres, getSettings, makeSnapshot } from "@/lib/data";
import { VisitForm } from "./VisitForm";
import { StartVisit } from "./StartVisit";

export const metadata = { title: "Visit report" };

async function VisitPage({ params }: { params: Promise<{ id: string }> }) {
  const me = await requireRole("ac");
  const { id } = await params;
  const [centres, snap, st] = await Promise.all([getCentres({ acId: me.id }), makeSnapshot(), getSettings()]);
  const centre = centres.find(c => c.id === Number(id));
  if (!centre) notFound(); // not assigned to this coordinator
  if (!snap.sections.length) return <div className="card"><div className="empty"><b>No active checklist</b>Please contact the IAQA Coordinator.</div></div>;
  const info = { id: centre.id, name: centre.name, code: centre.code, location: centre.location, district: centre.district };
  // The report form opens only for a visit started today with a verified location and live selfie.
  const visit = await getActiveVisit(me.id, centre.id);
  if (!visit) return <StartVisit centre={info} />;
  return <VisitForm userId={me.id} centre={info} snap={snap} gpsRequired={st.gps_required} records={await getCentreRecords(centre.id)} startedAt={visit.started_at} />;
}

// Data streams in behind a skeleton so navigation to this page is instant.
export default function PageWithSuspense(props: { params: Promise<{ id: string }> }) {
  return <Suspense fallback={<Loading />}><VisitPage {...props} /></Suspense>;
}

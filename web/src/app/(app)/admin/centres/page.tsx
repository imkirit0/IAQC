import { Suspense } from "react";
import Loading from "../../loading";
import { districtList, requireRole } from "@/lib/auth";
import { getAsos, getCentres, getUsers } from "@/lib/data";
import { CentresManager } from "./CentresManager";

export const metadata = { title: "Centres" };

async function CentresPage() {
  const me = await requireRole("iaqc"); // a district-limited coordinator gets only their districts' centres
  const [centres, users, all] = await Promise.all([getCentres({ district: me.district }), getUsers(), getAsos()]);
  const asos = me.district ? districtList(me.district) : all;
  return <CentresManager centres={centres} acs={users.filter(u => u.role === "ac").map(u => ({ id: u.id, name: u.name, username: u.username, active: u.active }))}
    asos={asos} directorList={users.filter(u => u.role === "cmd" && u.district && u.active).map(u => ({ name: u.name, district: u.district! }))} />;
}

// Data streams in behind a skeleton so navigation to this page is instant.
export default function PageWithSuspense() {
  return <Suspense fallback={<Loading />}><CentresPage /></Suspense>;
}

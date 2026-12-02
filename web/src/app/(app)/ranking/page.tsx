import { Suspense } from "react";
import Loading from "../loading";
import { requireRole } from "@/lib/auth";
import { getRanking } from "@/lib/data";
import { fmtDate } from "@/lib/format";
import { LEVELS, STANDING_VISITS } from "@/lib/scoring";
import { Ledger, PageHead } from "@/components/ui";
import { RankingTable } from "./RankingTable";
import { RiskRail } from "./RiskRail";
import { PrintButton } from "@/components/PrintButton";

export const metadata = { title: "Risk ranking" };


async function RankingPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const me = await requireRole("iaqc", "cmd");
  const { from, to } = await searchParams;
  const { centres, settings } = await getRanking(from, to, me.district);
  const n = (k: string) => centres.filter(c => c.category === k).length;
  const latest = centres.map(c => c.last_visit).filter(Boolean).sort().at(-1);
  return (
    <>
      <PageHead title={me.role === "cmd" ? "Centre ranking" : "Risk ranking"} sub={`${centres.length} active centres${latest ? ` · latest assessment ${fmtDate(latest)}` : " · no assessments submitted yet"}`}><PrintButton /></PageHead>
      <Ledger cells={[
        { label: "Active centres", value: centres.length }, { label: "Assessed", value: centres.filter(c => c.assessment_id).length },
        ...[...LEVELS].reverse().map((l, i) => ({ label: l, value: n(l), tone: `lv${LEVELS.length - 1 - i}` as const })),
        { label: "Critical alerts", value: centres.filter(c => c.alerts.length).length, tone: "c" },
        { label: "Pending visits", value: centres.filter(c => c.due).length, note: `not visited in last ${settings.visit_cycle_days} days` },
      ]} />
      <RiskRail centres={centres} />
      <RankingTable centres={centres} from={from ?? ""} to={to ?? ""} defaultDir={me.role === "cmd" ? -1 : 1} />
      <p className="small faint" style={{ marginTop: 14, maxWidth: "110ch" }}>
        Ranking places centres with critical alerts first, then by risk level ({LEVELS.join(", ")}), then the lowest compliance score.
        A centre&apos;s score is the weighted average of its last {STANDING_VISITS} visits, the latest counting most, so a centre has to stay consistent to keep a good score. A risk level set by IAQA is marked <b>Set by IAQA</b>. Centres without a valid assessment are shown as <b>Not Assessed</b>, never as low risk.
        Levels: {settings.thresholds.map((c, i) => `${LEVELS[i + 1]} ≥ ${c}%`).join(", ")}; below {settings.thresholds[0]}% is {LEVELS[0]}.
        {from || to ? " Period filter applied: scores use the assessments within the selected period." : ""}
      </p>
    </>
  );
}

// Data streams in behind a skeleton so navigation to this page is instant.
export default function PageWithSuspense(props: { searchParams: Promise<{ from?: string; to?: string }> }) {
  return <Suspense fallback={<Loading />}><RankingPage {...props} /></Suspense>;
}

// Scoring engine: pure functions, shared by server code and the self-check script.
export type Status = "C" | "P" | "N" | "NA";
export type Priority = "Critical" | "High" | "Medium" | "Low";
/** Risk levels, worst to best. A score's level is the number of cut-offs it reaches. */
export const LEVELS = ["Dark Red", "Red", "Yellow", "Light Yellow", "Green", "Light Green"] as const;
export type Level = (typeof LEVELS)[number];
export type Category = Level | "Unscorable" | "Incomplete" | "Not Assessed";
export const DEFAULT_CUTS = [50, 60, 70, 80, 90];
/** Index of a level in LEVELS, or -1 for Unscorable / Incomplete / Not Assessed. */
export const levelOf = (c: string) => (LEVELS as readonly string[]).indexOf(c);

export const STATUSES: Status[] = ["C", "P", "N", "NA"];
export const PRIORITIES: Priority[] = ["Critical", "High", "Medium", "Low"];
export const STATUS_LABEL: Record<Status, string> = { C: "Compliant", P: "Partially Compliant", N: "Non-Compliant", NA: "Not Applicable" };

/** Five ascending cut-off scores between the six levels. */
export type Thresholds = number[];
export type Factors = { C: number; P: number; N: number };
export type SnapCriterion = { id: number; text: string; description: string; priority: Priority; weight: number; critical: boolean; mandatory: boolean };
export type Snapshot = { version: number; rules: { factors: Factors; thresholds: Thresholds }; sections: { id: number; name: string; criteria: SnapCriterion[] }[] };
export type Responses = Record<string, { status?: string; remark?: string }>;

export type Item = SnapCriterion & { section: string; status: Status | null; points: number | null; remark: string; alert: boolean };
export type SectionScore = { id: number; name: string; earned: number; max: number; score: number | null; category: Category; violations: number };
export type Alert = { criterion_id: number; text: string; section: string; remark: string };
export type Result = {
  score: number | null; risk: number | null; category: Category; status: "Scored" | "Unscorable" | "Incomplete";
  earned: number; max: number; counts: Record<Status | "unanswered", number>; assessed: number;
  sections: SectionScore[]; items: Item[]; alerts: Alert[]; thresholds: Thresholds; factors: Factors;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/** The cut-offs to band with. Reports and settings saved under the old three-colour rules ({green, yellow}) use the defaults. */
export const cuts = (th: unknown): Thresholds =>
  Array.isArray(th) && th.length === LEVELS.length - 1 && th.every(n => typeof n === "number") ? th : DEFAULT_CUTS;

export function category(score: number | null, th: unknown): Category {
  if (score == null) return "Unscorable";
  return LEVELS[cuts(th).filter(c => score >= c).length];
}

export const STANDING_VISITS = 5;
/**
 * A centre's standing across its visits: the weighted mean of its last five scored visits, the latest counting most
 * (weights 1, 2, … oldest to latest), so one good visit cannot erase a poor record. Unscored visits are left out, never counted as zero.
 * IAQA's risk level set on the latest report still decides the band.
 */
export function standing(visits: { score: number | null; category: Category; override?: { category: Category } | null }[], th: unknown) {
  const scores = visits.flatMap(v => v.score ?? []).slice(-STANDING_VISITS), latest = visits.at(-1);
  const score = scores.length ? r2(scores.reduce((a, s, i) => a + s * (i + 1), 0) / ((scores.length * (scores.length + 1)) / 2)) : null;
  return {
    score, risk: score == null ? null : r2(100 - score), visits: scores.length,
    category: latest?.override?.category ?? (score == null ? latest?.category ?? "Not Assessed" : category(score, th)),
  };
}

export const needsRemark = (c: { critical: boolean; priority: Priority }, st?: string | null) =>
  st === "N" || (st === "P" && (c.critical || c.priority === "Critical" || c.priority === "High"));

/** Snapshot (checklist + rules at submission time) + responses -> full, traceable score. */
export function compute(snap: Snapshot, responses: Responses): Result {
  const f = snap.rules.factors, th = cuts(snap.rules.thresholds);
  const counts = { C: 0, P: 0, N: 0, NA: 0, unanswered: 0 };
  const sections: SectionScore[] = [], items: Item[] = [], alerts: Alert[] = [];
  let te = 0, tm = 0;
  for (const s of snap.sections) {
    let se = 0, sm = 0, viol = 0;
    for (const c of s.criteria) {
      const r = responses[String(c.id)] ?? {};
      let st = (STATUSES as string[]).includes(r.status ?? "") ? (r.status as Status) : null;
      let pts: number | null = null;
      if (!st) { counts.unanswered++; st = null; }
      else {
        counts[st]++;
        if (st !== "NA") {
          pts = (c.weight * f[st]) / 100;
          se += pts; sm += c.weight;
          if (st === "N" || st === "P") viol++;
        }
      }
      const alert = Boolean(c.critical && st === "N");
      if (alert) alerts.push({ criterion_id: c.id, text: c.text, section: s.name, remark: r.remark ?? "" });
      items.push({ ...c, section: s.name, status: st, points: pts, remark: r.remark ?? "", alert });
    }
    const sc = sm ? r2((se / sm) * 100) : null;
    sections.push({ id: s.id, name: s.name, earned: r2(se), max: sm, score: sc, category: category(sc, th), violations: viol });
    te += se; tm += sm;
  }
  const complete = counts.unanswered === 0;
  const score = tm && complete ? r2((te / tm) * 100) : null;
  return {
    score, risk: score == null ? null : r2(100 - score),
    category: complete ? category(score, th) : "Incomplete",
    status: !complete ? "Incomplete" : !tm ? "Unscorable" : "Scored",
    earned: r2(te), max: tm, counts, assessed: counts.C + counts.P + counts.N,
    sections, items, alerts, thresholds: th, factors: f,
  };
}

export function validateResponses(snap: Snapshot, resp: Responses): string[] {
  const errors: string[] = [];
  for (const s of snap.sections) for (const c of s.criteria) {
    const r = resp[String(c.id)] ?? {};
    const st = r.status, rem = (r.remark ?? "").trim();
    if (!(STATUSES as string[]).includes(st ?? "")) errors.push(`Not answered: ${c.text}`);
    else if (st === "NA" && c.mandatory) errors.push(`Mandatory criterion cannot be Not Applicable: ${c.text}`);
    else if (needsRemark(c, st) && !rem) errors.push(`Remark required: ${c.text}`);
  }
  return errors;
}

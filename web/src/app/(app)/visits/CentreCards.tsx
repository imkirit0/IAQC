"use client";
import Link from "next/link";
import { motion } from "motion/react";
import { useStorageValue } from "@/lib/client";
import { Icon } from "@/components/Icon";
import { fmtDate, lvClass } from "@/lib/format";
import { levelOf } from "@/lib/scoring";
import { draftKey } from "./draft";

type C = { id: number; code: string; name: string; location: string; district: string; last_visit: string | null; status: string | null };
/** Spoken names for the status colours. Anything else (no report yet, or an unscorable one) is the neutral indicator. */
const STATUS = ["Critical attention required", "Serious attention required", "Needs improvement", "Fair", "Satisfactory", "Excellent"];

/** open = centres with a verified visit in progress today. */
export function CentreCards({ userId, centres, open }: { userId: string; centres: C[]; open: number[] }) {
  const ids = useStorageValue(() => centres.filter(c => localStorage.getItem(draftKey(userId, c.id))).map(c => c.id).join(","));
  const drafts = new Set(ids.split(",").filter(Boolean).map(Number));

  if (!centres.length) return <div className="card"><div className="empty"><b>No centres assigned</b>Please ask the IAQA Coordinator to assign centres to your account.</div></div>;
  return (
    <motion.div className="centre-cards" initial="h" animate="s" variants={{ s: { transition: { staggerChildren: 0.06 } } }}>
      {centres.map(c => {
        const draft = drafts.has(c.id), started = open.includes(c.id);
        return (
          <motion.div key={c.id} className="card" variants={{ h: { opacity: 0, y: 12 }, s: { opacity: 1, y: 0, transition: { duration: 0.5, ease: [0.16, 1, 0.3, 1] } } }}
            whileHover={{ y: -3, boxShadow: "var(--shadow-lg)" }} transition={{ type: "spring", stiffness: 400, damping: 30 }}>
            <div className="bd">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div className="code">{c.code}</div>
                <span className={`status-dot ${lvClass(c.status ?? "")}`} role="img" aria-label={`IAQA status: ${STATUS[levelOf(c.status ?? "")] ?? "not yet evaluated"}`} />
              </div>
              <h2 style={{ margin: "4px 0 6px" }}>{c.name}</h2>
              <div className="small muted" style={{ marginBottom: 14 }}>{c.location}, {c.district}<br />Last visit {fmtDate(c.last_visit)}</div>
              {started ? <span className="draft">Visit in progress</span> : draft && <span className="draft">Draft in progress</span>}
              <div className="row" style={{ gap: 8 }}>
                <Link className="btn primary" href={`/visits/${c.id}`}>{started ? "Continue report" : "Start visit"}<Icon name="right" /></Link>
                <Link className="btn quiet" href={`/support/new?centre=${c.id}`}>Request support</Link>
              </div>
            </div>
          </motion.div>
        );
      })}
    </motion.div>
  );
}

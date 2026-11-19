// Clears all operational data for a fresh start, leaving the Checklist and Settings exactly as they are.
//   npx tsx scripts/reset-operational.ts            dry run: does everything inside a transaction, reports, then rolls back
//   npx tsx scripts/reset-operational.ts --apply    the same, committed; then empties the file buckets
// Requires a backup taken in the last 24 hours (npx tsx scripts/backup.ts).
//
// Cleared: assessments and their reviews and checks, support requests and history, student feedback responses, centres, ASOs,
//   the Directory (entries, submissions, infrastructure), information sharing, Reference Data (categories, items, versions, tables, files),
//   visits and attendance, and every Area Coordinator, Department In-Charge and ASO Director account.
// Kept: checklist sections and criteria, every Settings value, the IAQA Coordinator and CMD accounts, the student feedback form
//   and its published versions, and the audit log (migration 0004 reads it to know which checklist sections were deleted on purpose).
import { config } from "dotenv";
config({ path: ".env.local" });
import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync } from "node:fs";
import { Client } from "pg";
import { createClient } from "@supabase/supabase-js";

const APPLY = process.argv.includes("--apply");
// Listed in full and truncated without CASCADE: if any other table referred to one of these, the database would refuse rather than clear it too.
const CLEAR = ["reviews", "directory_checks", "visits", "attendance", "support_events", "support_requests", "assessments", "feedback_responses",
  "directory_changes", "directory", "infrastructure", "info_shares", "reference_sheet_rows", "reference_versions", "reference_items", "reference_categories", "centres"];
const BUCKETS = ["reference", "feedback", "visits"];
// The ASO list is kept in the settings table but is managed on the Centres page, not in Settings: it is the one key cleared.
const PROTECTED = {
  sections: "select md5(coalesce(string_agg(row_to_json(t)::text, '|' order by id), '')) h, count(*)::int n from public.sections t",
  criteria: "select md5(coalesce(string_agg(row_to_json(t)::text, '|' order by id), '')) h, count(*)::int n from public.criteria t",
  settings: "select md5(coalesce(string_agg(row_to_json(t)::text, '|' order by key), '')) h, count(*)::int n from public.settings t where key <> 'asos'",
  "kept accounts": "select md5(coalesce(string_agg(row_to_json(t)::text, '|' order by id), '')) h, count(*)::int n from public.profiles t where role = 'iaqc' or (role = 'cmd' and not exists (select 1 from auth.users u where u.id = t.id and coalesce(u.raw_app_meta_data->>'district', '') <> ''))",
  "feedback form": "select md5(coalesce((select row_to_json(f)::text from public.feedback_form f), '') || coalesce((select string_agg(row_to_json(v)::text, '|' order by version) from public.feedback_versions v), '')) h, (select count(*)::int from public.feedback_versions) n",
};

async function main() {
  const newest = existsSync("../backups") ? Math.max(0, ...readdirSync("../backups").map(d => `../backups/${d}/manifest.json`).filter(existsSync).map(f => statSync(f).mtimeMs)) : 0;
  assert(Date.now() - newest < 24 * 3600e3, "No backup from the last 24 hours. Run: npx tsx scripts/backup.ts");

  const db = new Client({ connectionString: process.env.DIRECT_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();
  const one = async (sql: string) => (await db.query(sql)).rows[0];
  // One query at a time: a single connection inside one transaction.
  const prints = async () => { const o: Record<string, { h: string; n: number }> = {}; for (const [k, sql] of Object.entries(PROTECTED)) o[k] = await one(sql); return o; };
  const counts = async () => { const o: Record<string, number> = {}; for (const t of [...CLEAR, "profiles"]) o[t] = (await one(`select count(*)::int n from public."${t}"`)).n; return o; };

  await db.query("begin");
  try {
    const before = await prints(), had = await counts();
    await db.query(`truncate ${CLEAR.map(t => `public."${t}"`).join(", ")} restart identity`);
    // Area Coordinators, Department In-Charges and ASO Directors (read-only accounts tied to a district). Removing the sign-in account removes its profile.
    const gone = await db.query(`delete from auth.users u using public.profiles p where p.id = u.id
      and (p.role in ('ac', 'dept') or (p.role = 'cmd' and coalesce(u.raw_app_meta_data->>'district', '') <> '')) returning p.role`);
    await db.query("delete from public.settings where key = 'asos'");

    const after = await prints(), left = await counts();
    assert.deepEqual(after, before, "Checklist, Settings or a kept account would change: nothing was cleared");
    for (const t of CLEAR) assert.equal(left[t], 0, `${t} is not empty`);
    const roles = (await db.query("select role, count(*)::int n from public.profiles group by 1 order by 1")).rows;
    assert(roles.every(r => r.role === "iaqc" || r.role === "cmd"), "an operational account is left");
    assert.equal((await one("select count(*)::int n from auth.users u where not exists (select 1 from public.profiles p where p.id = u.id)")).n, 0, "a sign-in account without a profile is left");
    await db.query("insert into public.audit_log (username, action, detail) values ('system', 'OPERATIONAL_DATA_RESET', $1)",
      [JSON.stringify({ cleared: had, accounts_removed: gone.rowCount })]);

    console.log("rows cleared:", had, `\naccounts removed: ${gone.rowCount}`, "\naccounts kept:", roles, "\nprotected (unchanged):", Object.fromEntries(Object.entries(after).map(([k, v]) => [k, `${v.n} rows, ${v.h.slice(0, 8)}`])));
    await db.query(APPLY ? "commit" : "rollback");
  } catch (e) { await db.query("rollback"); throw e; } finally { await db.end(); }
  if (!APPLY) return console.log("\nDRY RUN: rolled back, nothing changed. Add --apply to clear the data.");

  // Stored files are outside the database transaction, so they go last.
  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
  for (const b of BUCKETS) {
    const walk = async (dir: string, files: string[] = []) => {
      const { data, error } = await admin.storage.from(b).list(dir, { limit: 1000 }); // ponytail: one page per folder; loop if a folder ever holds more than 1000 files
      if (error) throw new Error(`${b}: ${error.message}`);
      for (const o of data) { const path = dir ? `${dir}/${o.name}` : o.name; if (o.id) files.push(path); else await walk(path, files); }
      return files;
    };
    const files = await walk("");
    for (let i = 0; i < files.length; i += 100) { const { error } = await admin.storage.from(b).remove(files.slice(i, i + 100)); if (error) throw new Error(`${b}: ${error.message}`); }
    assert.equal((await walk("")).length, 0, `bucket ${b} is not empty`);
    console.log(`bucket ${b}: ${files.length} file(s) removed`);
  }
  console.log("\nReset complete.");
}
main().catch(e => { console.error("✗", e.message); process.exit(1); });

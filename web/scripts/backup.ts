// Full backup before a data reset: every public table, the sign-in accounts and every stored file. Run: npx tsx scripts/backup.ts
// Writes to ../backups/<time>/ (git-ignored: it holds personal data and password hashes, keep it private).
import { config } from "dotenv";
config({ path: ".env.local" });
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Client } from "pg";
import { createClient } from "@supabase/supabase-js";

async function main() {
  const dir = `../backups/${new Date().toISOString().replace(/[:.]/g, "-")}`;
  mkdirSync(dir, { recursive: true });
  const db = new Client({ connectionString: process.env.DIRECT_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();
  await db.query("begin transaction isolation level repeatable read read only"); // one consistent snapshot
  const { rows: tables } = await db.query("select table_schema s, table_name t from information_schema.tables where table_type = 'BASE TABLE' and (table_schema = 'public' or (table_schema = 'auth' and table_name in ('users', 'identities')) or (table_schema = 'storage' and table_name in ('buckets', 'objects'))) order by 1, 2");
  const manifest: Record<string, number> = {};
  for (const { s, t } of tables) {
    const { rows } = await db.query(`select * from ${s}."${t}"`);
    writeFileSync(`${dir}/${s}.${t}.json`, JSON.stringify(rows));
    manifest[`${s}.${t}`] = rows.length;
  }
  const { rows: objects } = await db.query("select bucket_id, name from storage.objects");
  await db.query("commit");
  await db.end();

  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
  let files = 0;
  for (const o of objects) {
    const { data, error } = await admin.storage.from(o.bucket_id).download(o.name);
    if (error) throw new Error(`${o.bucket_id}/${o.name}: ${error.message}`);
    const path = `${dir}/files/${o.bucket_id}/${o.name}`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(await data.arrayBuffer()));
    files++;
  }
  writeFileSync(`${dir}/manifest.json`, JSON.stringify({ at: new Date().toISOString(), rows: manifest, files }, null, 2));
  console.log(manifest, `${files}/${objects.length} files`, `\nbackup written to ${dir}`);
}
main().catch(e => { console.error("✗", e.message); process.exit(1); });

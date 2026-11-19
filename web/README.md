# RDS — Risk Detection System (Next.js + Supabase)

Internal Audit and Quality Control of Franchise Centres — demonstration application.

## Set up (about 5 minutes)

1. **Create the database schema.** In the Supabase Dashboard, open **SQL Editor**, paste the contents of
   `supabase/migrations/0001_rds_schema.sql`, and run it — then each later file in `supabase/migrations/` in order
   (or set `DIRECT_URL` in `.env.local` and run `npm run migrate`, which applies them all; every file is idempotent).
2. **Add your keys.** Copy `.env.example` to `.env.local` and fill in the values from
   **Project Settings → API Keys**:
   - `NEXT_PUBLIC_SUPABASE_URL` — the project URL
   - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` — the publishable key (or the legacy `anon` key)
   - `SUPABASE_SECRET_KEY` — the secret key (or the legacy `service_role` key). Server-only; never commit it.
3. **Load the demo data and check it:**
   ```
   npm install
   npm run seed        # add -- --reset to wipe and reload demo data
   npm run import-centres -- --apply   # load the real centre list (supabase/centres.json) and remove demo centres; re-runnable
   npm run verify      # RLS lockdown, reference scores, immutability
   ```
4. **Run:** `npm run dev`, then open http://localhost:3000.

## Demo accounts (DEMO DATA only)

| Role | Username | Password |
|---|---|---|
| IAQC Coordinator | `iaqc` | `Iaqc@Demo2026` |
| CMD (read-only) | `cmd` | `Cmd@Demo2026` |
| ASO Director, Malappuram (read-only, MLP centres only) | `aso` | `Aso@Demo2026` |
| Area Coordinators | `arjun.ac` · `priya.ac` · `rahul.ac` | `Arjun@Demo2026` · `Priya@Demo2026` · `Rahul@Demo2026` |
| Department In-Charges (Academics, Marketing) | `academics` · `marketing` | `Academics@Demo2026` · `Marketing@Demo2026` |

Usernames map to Supabase Auth users `<username>@rds.local`.

## How it is built

- **Next.js 16 App Router** with Cache Components: each page's shell is prerendered and per-user data streams in behind skeletons.
- **Security:** RLS is enabled on every table with *no* policies, so the browser key can only sign in. All reads and writes run in
  server components and server actions using the secret key, after `requireRole` / `guard` checks (`src/lib/auth.ts`).
  Deactivated users lose access on their next request. Logins, refusals and admin changes go to `audit_log`.
- **Scoring** (`src/lib/scoring.ts`) is a pure function of a report's stored snapshot (checklist + rules at submission time), so later checklist
  changes never alter past scores. A database trigger makes submitted assessments immutable. `npm run check` runs the engine's self-check.
- **Design:** "Audit report" system — paper and ink, Newsreader + Public Sans, hairline rules, light / dark / auto themes (`src/app/globals.css`).
- **Motion** (`motion` package): page transitions, shared-layout nav and answer highlights, animated sorting and filtering, count-up figures,
  drawn trend lines, spring dialogs and toasts, a theme cross-fade. All respect the OS "reduce motion" setting.

## Support requests

Area Coordinators and ASO Directors raise support requests (training, academic, PRO, marketing, materials, certification…) for one of their
centres — from **My support requests**, from a centre card, or straight after submitting a visit report (linked to that report).

- **IAQA Coordinator** (Support tab) reviews, assigns a department and optionally a named in-charge, and sets a *response* deadline and an optional
  *completion* deadline. Reassigning or changing deadlines requires a reason. When support is delivered, IAQA verifies it (switchable under Settings).
- **Department in-charges** (role `dept`, one department each, optionally one district; created under Users) see only their department's requests from centres in their district (a district PRO never sees another district's requests; no district = all districts): accept, reject with a reason,
  ask for clarification, post progress, put on hold, and record the support actually delivered (training: topic, mode, participants, outcome).
- **CMD** sees every request, department performance and full histories, read-only.
- Workflow rules (who may do what from which status) live in `src/lib/support.ts` and are enforced in the `supportAction` server action.
  *Overdue* is a flag beside the status, derived from the deadlines. The masthead shows a count of requests waiting on the user.
- Every step writes a row to `support_events`; a trigger makes that history append-only, and another keeps the original request text unchangeable.

## Directory and information sharing

- **Directory** (trainers, placement officers; the old PRO list is hidden, its rows kept): Area Coordinators add and edit entries, but each change waits as *Pending* until the IAQA
  Coordinator verifies it (or rejects it with a remark the coordinator sees and can correct). Until then the verified version stays listed.
  IAQA edits directly. Other roles read verified entries only. District PROs (in-charges of the PRO department) have no Directory access.
- **Information sharing**: a PRO sends an item (subject, remarks) to an Area Coordinator or the other way round; the recipient accepts it, optionally
  with a reply. Items are never edited after sending (a trigger enforces it); only IAQA can delete one. Every user can read and filter the history.
  The tab shows a count of items waiting for the user's acceptance.

## Deleting users and centres

Delete deactivates by default: the user loses access on their next request, and their records keep their name. Restore reactivates.
Permanent deletion is allowed only when nothing refers to the account (or, for a centre, when it has no visit reports or support requests).
IAQA and CMD system accounts cannot be deleted. ASOs are added under Centres (every centre picks one); ASO Directors under Users, with a unique mobile number and email.

## Deleting checklist sections and criteria

IAQA can permanently delete a section (with its criteria) or a single criterion after confirming. Deactivating remains the reversible option.
Submitted reports keep their own snapshot and are unaffected; a draft in progress moves to the new checklist version on reload.

## Visit location

Submitting a visit report captures one GPS fix from the device (latitude, longitude, accuracy, fix time). The server accepts it only if it is
less than 10 minutes old, measured from its own receive time and the fix's age on the device's own clock (so a device with a
wrong clock or time zone still passes). The browser is asked for a fresh fix, never a cached one, with 20 seconds to find it (Windows laptops locate
through Wi-Fi). Rejected fixes are logged with the device and browser. If location fails, the coordinator sees why and can retry, or (unless Settings require location) submit the report marked
*unverified* with a reason. Coordinates are never filled in from the centre's own location. If a centre has registered coordinates (Centres → Edit),
IAQA and CMD see the distance on the scorecard and a flag beyond the configured threshold. A flag means the visit needs review; it does not prove anything.

## Visit verification and attendance

**Start visit** (My centres) asks the device for its location, then opens the camera in the page for a live selfie. There is no file picker, so a saved
photo cannot be used. The server records the visit only when both arrive: a fix under 10 minutes old and accurate to 200 m or better
(`VISIT_MAX_ACCURACY_M` in `src/lib/attendance.ts`), and a JPEG stored in the private `visits` bucket. The date and time are the database's. The report form
opens only for a visit started today (India time); submitting the report marks the visit *Completed*.

Attendance is never entered by anyone. The first verified visit of a coordinator's day creates their `attendance` row for that day (one per coordinator
per day, enforced by the database); later visits that day attach to it. A working day (Monday to Saturday) that has ended with no verified visit shows as
*Absent*; today shows *No visit yet* until it ends. The IAQA Coordinator's **Attendance** tab has the daily cards, filters (date, range, month, coordinator,
ASO, status), a per-coordinator summary for periods, and each day's visits with map link, accuracy, distance from the centre's registered point and selfie.
Area Coordinators see only their own under **My attendance**. Visit and attendance rows cannot be edited or deleted (database triggers).

## Starting afresh

`npx tsx scripts/backup.ts` writes every table, account and stored file to `../backups/` (git-ignored; it holds personal data and password hashes).
`npx tsx scripts/reset-operational.ts` then shows what a reset would clear and rolls back; add `--apply` to do it. It clears all operational data, centres,
ASOs and Area Coordinator / Department In-Charge / ASO Director accounts, and refuses to commit if the Checklist, Settings or the IAQA and CMD accounts would change.

## Deploy

Push to GitHub and import into Vercel (or any Node host), then set the same three environment variables. Every route is per-user, so no extra caching config is needed.

## Limitations (prototype)

- Users are not forced to change temporary passwords at first sign-in (they can change them from the user menu).
- Visit-report drafts are kept in the device's browser storage until submitted.
- All centres, people and records are fictional. Checklist criteria are sample, configurable policy requirements.
- Notifications are in-app only (count on the Support tab and the request lists); there is no email or SMS.
- Support requests have no file attachments, and a requester's original text cannot be corrected (only answered through clarification).
- Times display in Asia/Kolkata.
- A selfie proves a live camera capture in the page, not whose face it is: there is no face detection or matching. IAQA reviews the photo.
- A visit started on one day cannot be reported on the next; the coordinator starts (and verifies) a new visit.
- There is no holiday calendar: every Monday to Saturday counts as a working day for absences.

## Student feedback

One form, managed by the IAQA Coordinator under **Student feedback**, answered by students at the public `/feedback` page without an account. The address never changes.
Editing changes a draft; **Publish** makes it a new, permanently stored version, and each response stays tied to the version it answered, so later edits never alter past feedback.
Responses cannot be edited or deleted (database triggers); the only change allowed is Pending Verification to Verified, once.
The public action validates every answer on the server and is protected by a signed one-use ticket, a trap field and a per-network rate limit. Uploads are checked by content and kept in a private bucket.

## Reference Data spreadsheets

Excel and CSV uploads must have **ASO Name** as the first column, with an ASO known to the Directory on every row. The first sheet is shown as a searchable table.
Rows are stored per ASO (`reference_sheet_rows`), and the database query is limited to the viewer's ASOs: an Area Coordinator's come from their centres, a district account's from its district.
Only users who can see every ASO download the original file, since it holds all ASOs' rows. Everyone else downloads a file of their own rows.

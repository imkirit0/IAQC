"use server";
import { refresh } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { audit, canRequest, districtList, Forbidden, guard, hasDistrict, HOME, inScope, isPro, usernameToEmail, type Me } from "@/lib/auth";
import { authClient, db } from "@/lib/supabase";
import { acDistricts, actorsOn, getActiveVisit, getAsos, getFeedbackForm, getRefSheet, getSettings, hashIp, makeSnapshot, refScope, sameRegion, ticketAge, VISITS_BUCKET, type DirChange, type SupportRow } from "@/lib/data";
import { isJpeg, istDay, SELFIE_MAX_BYTES, VISIT_MAX_ACCURACY_M } from "@/lib/attendance";
import { parseSheet, sheetFile } from "@/lib/sheet";
import { cleanForm, FB_MAX_TOTAL_MB, fbContentType, fbExt, fbSearchText, fileContentMatches, formErrors, validateAnswers, type FbFile } from "@/lib/feedback";
import { ACTIONS, CATEGORIES, can, CHECK_OUTCOMES, cleanSpecs, DIRECTORY, isRefSheet, nextStatus, refFileError, SR_PRIORITIES, srRef, type ActionName, type DirKind, type Spec } from "@/lib/support";
import { LEVELS, levelOf, PRIORITIES, STATUSES, validateResponses, type Priority, type Responses } from "@/lib/scoring";

export type Result = { ok?: true; error?: string; data?: Record<string, unknown> };

const clean = (s: unknown, n = 500) => String(s ?? "").trim().slice(0, n);
class Invalid extends Error {}

/** Wraps an action: known validation/permission errors become user-facing messages. */
async function run(fn: () => Promise<Result | void>): Promise<Result> {
  try {
    const r = await fn();
    refresh(); // re-render the current page with the change (nothing here is cached, so no revalidation needed)
    return r ?? { ok: true };
  } catch (e) {
    if (e instanceof Invalid || e instanceof Forbidden) return { error: e.message };
    const msg = (e as Error).message ?? "";
    if (/duplicate key/i.test(msg)) return { error: "A record with this code or username already exists." };
    console.error(e);
    return { error: "Something went wrong. Please try again." };
  }
}
function check(cond: unknown, msg: string): asserts cond { if (!cond) throw new Invalid(msg); }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function ok(p: PromiseLike<{ data: any; error: { message: string } | null }>) {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data;
}

/** Settings, the checklist, accounts and other system-wide records: only an IAQA Coordinator with no district limit. */
async function guardHead() {
  const me = await guard("iaqc");
  if (me.district) throw new Forbidden("Only a head-office IAQA Coordinator can do this.");
  return me;
}
/** A district-limited IAQA Coordinator acts only on centres in their districts. */
async function centreScope(me: Me, centreId: number) {
  if (!me.district) return;
  const { data: c } = await db().from("centres").select("district").eq("id", centreId).maybeSingle();
  check(c && inScope(me, c.district), "That centre is outside your districts.");
}
async function reportScope(me: Me, assessmentId: number) {
  if (!me.district) return;
  const { data: a } = await db().from("assessments").select("centre_id").eq("id", assessmentId).maybeSingle();
  check(a, "Report not found.");
  await centreScope(me, a.centre_id);
}

async function bumpVersion() {
  const st = await getSettings();
  await ok(db().from("settings").upsert({ key: "checklist_version", value: st.checklist_version + 1 }));
}

// ---------- auth ----------

export async function login(_: Result | null, form: FormData): Promise<Result> {
  const username = clean(form.get("username"), 80).toLowerCase(), password = String(form.get("password") ?? "");
  if (!username || !password) return { error: "Enter your username and password." };
  const { data, error } = await (await authClient()).auth.signInWithPassword({ email: usernameToEmail(username), password });
  if (error || !data.user) {
    await audit(null, "LOGIN_FAILED", username);
    return { error: "Invalid username or password." };
  }
  const { data: p } = await db().from("profiles").select("role, active, username").eq("id", data.user.id).maybeSingle();
  if (!p?.active) {
    await (await authClient()).auth.signOut();
    return { error: "This account has been deactivated." };
  }
  await audit({ id: data.user.id, username: p.username }, "LOGIN", p.role);
  redirect(HOME[p.role as keyof typeof HOME]);
}

export async function logout() {
  await (await authClient()).auth.signOut();
  redirect("/login");
}

export async function changePassword(current: string, next: string) {
  return run(async () => {
    const me = await guard("ac", "iaqc", "cmd", "dept");
    check(next.length >= 8, "New password must be at least 8 characters.");
    const { error } = await (await authClient()).auth.signInWithPassword({ email: usernameToEmail(me.username), password: current });
    check(!error, "Current password is incorrect.");
    await ok(db().auth.admin.updateUserById(me.id, { password: next }));
    await audit(me, "PASSWORD_CHANGED", me.username);
  });
}

// ---------- settings & checklist ----------

export async function saveSettings(input: { cuts: number[]; P: number; N: number; weights: Record<Priority, number>; cycle: number }) {
  return run(async () => {
    const me = await guardHead();
    const { P, N, weights, cycle } = input, thresholds = Array.isArray(input.cuts) ? input.cuts.map(Number) : [];
    check([...thresholds, P, N, cycle, ...PRIORITIES.map(p => weights[p])].every(Number.isFinite), "All values must be numbers.");
    check(thresholds.length === LEVELS.length - 1 && thresholds.every((c, i) => c > (thresholds[i - 1] ?? 0) && c <= 100), "Cut-offs must rise from one level to the next, above 0 and at most 100.");
    check(0 <= N && N <= P && P <= 100, "Response scoring must satisfy 0 ≤ Non-Compliant ≤ Partial ≤ 100.");
    check(PRIORITIES.every(p => weights[p] > 0) && cycle >= 1, "Weights and the visit cycle must be positive.");
    const old = await getSettings();
    const factors = { C: 100, P, N };
    await ok(db().from("settings").upsert([
      { key: "thresholds", value: thresholds }, { key: "factors", value: factors },
      { key: "priority_weights", value: weights }, { key: "visit_cycle_days", value: Math.round(cycle) },
    ]));
    if (JSON.stringify(old.thresholds) !== JSON.stringify(thresholds) || JSON.stringify(old.factors) !== JSON.stringify(factors)) await bumpVersion();
    await audit(me, "SETTINGS_UPDATED", JSON.stringify({ thresholds, factors, weights, cycle }));
  });
}

export async function saveSection(id: number | null, input: { name: string; sort: number; active: boolean }) {
  return run(async () => {
    const me = await guardHead();
    const row = { name: clean(input.name, 120), sort: Math.round(input.sort || 0), active: input.active };
    check(row.name, "Section name is required.");
    if (id) await ok(db().from("sections").update(row).eq("id", id));
    else await ok(db().from("sections").insert(row));
    await bumpVersion();
    await audit(me, id ? "SECTION_UPDATED" : "SECTION_CREATED", `${row.name} active=${row.active}`);
  });
}

export async function saveCriterion(id: number | null, input: { section_id: number; text: string; description: string; priority: Priority; weight: number; critical: boolean; mandatory: boolean; active: boolean; sort: number }) {
  return run(async () => {
    const me = await guardHead();
    check(clean(input.text), "Criterion text is required.");
    check(PRIORITIES.includes(input.priority), "Choose a priority.");
    check(input.weight > 0 && input.weight <= 100, "Weight must be between 0 and 100.");
    const row = { section_id: input.section_id, text: clean(input.text, 300), description: clean(input.description, 1000), priority: input.priority, weight: input.weight,
      critical: input.critical, mandatory: input.mandatory, active: input.active, sort: Math.round(input.sort || 0) };
    if (id) await ok(db().from("criteria").update(row).eq("id", id));
    else await ok(db().from("criteria").insert(row));
    await bumpVersion();
    await audit(me, id ? "CRITERION_UPDATED" : "CRITERION_CREATED", `${row.text} [${row.priority}, w=${row.weight}, critical=${row.critical}, active=${row.active}]`);
  });
}

/** Permanent deletion of a section and its criteria. Submitted reports keep their own snapshot, so they are unaffected.
 *  Migration 0004 reads the audit detail, which must start with the section name, so it does not restore a deleted section. */
export async function deleteSection(id: number) {
  return run(async () => {
    const me = await guardHead();
    const { data: s } = await db().from("sections").select("name").eq("id", id).maybeSingle();
    check(s, "Section not found.");
    // ponytail: two statements, not atomic; on delete cascade on criteria.section_id if a partial delete ever matters
    const gone = await ok(db().from("criteria").delete().eq("section_id", id).select("id"));
    await ok(db().from("sections").delete().eq("id", id));
    await bumpVersion();
    await audit(me, "SECTION_DELETED", `${s.name} (${gone.length} criteria)`);
  });
}

/** Permanent deletion of a criterion. Submitted reports keep their own snapshot, so they are unaffected. */
export async function deleteCriterion(id: number) {
  return run(async () => {
    const me = await guardHead();
    const { data: c } = await db().from("criteria").select("text").eq("id", id).maybeSingle();
    check(c, "Criterion not found.");
    await ok(db().from("criteria").delete().eq("id", id));
    await bumpVersion();
    await audit(me, "CRITERION_DELETED", c.text);
  });
}

// ---------- centres & users ----------

export async function saveCentre(id: number | null, input: { code: string; name: string; location: string; district: string; ac_id: string | null; active: boolean; lat: number | null; lng: number | null }) {
  return run(async () => {
    const me = await guard("iaqc");
    const row = { code: clean(input.code, 30).toUpperCase(), name: clean(input.name, 150), location: clean(input.location, 150), district: clean(input.district, 80), ac_id: input.ac_id || null, active: input.active,
      lat: input.lat ?? null, lng: input.lng ?? null };
    check(row.code && row.name && row.location && row.district, "Code, name, location and ASO are required.");
    row.district = await validDistrict(row.district);
    check(inScope(me, row.district), "Choose one of your ASOs.");
    if (id) await centreScope(me, id);
    check((row.lat == null) === (row.lng == null), "Enter both latitude and longitude, or neither.");
    check(row.lat == null || (Math.abs(row.lat) <= 90 && Math.abs(row.lng!) <= 180), "Latitude must be within ±90 and longitude within ±180.");
    if (row.ac_id) {
      const { data } = await db().from("profiles").select("role").eq("id", row.ac_id).maybeSingle();
      check(data?.role === "ac", "Assigned user must be an Area Coordinator.");
    }
    if (id) await ok(db().from("centres").update(row).eq("id", id));
    else await ok(db().from("centres").insert(row));
    await audit(me, !id ? "CENTRE_CREATED" : row.active ? "CENTRE_UPDATED" : "CENTRE_ARCHIVED", `${row.code} ${row.name} active=${row.active}`);
  });
}

async function assignCentres(uid: string, ids?: number[]) {
  if (!ids) return;
  await ok(db().from("centres").update({ ac_id: null }).eq("ac_id", uid));
  if (ids.length) await ok(db().from("centres").update({ ac_id: uid }).in("id", ids));
}

/** ASO Director = read-only (cmd) account scoped to one district via app_metadata. Returns its district, or null. */
async function asoDistrict(id: string): Promise<string | null> {
  const { data } = await db().auth.admin.getUserById(id);
  return (data.user?.app_metadata?.district as string) || null;
}
async function validDistrict(d: string) {
  const aso = (await getAsos()).find(a => a.toLowerCase() === d.trim().toLowerCase());
  check(aso, "Choose an ASO from the list.");
  return aso;
}
/** A Department In-Charge's districts: one or more, sent as "A, B". */
async function validDistricts(list: string) {
  return (await Promise.all(districtList(clean(list, 1000)).map(validDistrict))).join(", ");
}

export async function addAso(name: string) {
  return run(async () => {
    const me = await guardHead();
    const aso = clean(name, 80);
    check(aso, "Enter the ASO name.");
    check(!aso.includes(","), "An ASO name cannot contain a comma.");
    check(!(await getAsos()).some(a => a.toLowerCase() === aso.toLowerCase()), "That ASO already exists.");
    await ok(db().from("settings").upsert({ key: "asos", value: [...(await getSettings()).asos, aso] }));
    await audit(me, "ASO_CREATED", aso);
  });
}

async function validDepartment(d: string) {
  const dep = (await getSettings()).departments.find(x => x.toLowerCase() === d.trim().toLowerCase());
  check(dep, "Choose a department.");
  return dep;
}

/** ASO Directors' mobile and email: optional, valid, and not used by another account. */
async function contact(input: { phone?: string; email?: string }, self?: string) {
  const phone = clean(input.phone, 20).replace(/[\s-]/g, "") || null, email = clean(input.email, 120).toLowerCase() || null;
  check(!phone || /^\+?\d{10,15}$/.test(phone), "Enter a valid mobile number (10 to 15 digits).");
  check(!email || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), "Email address is invalid.");
  for (const [col, v, label] of [["phone", phone, "mobile number"], ["email", email, "email address"]] as const) {
    if (!v) continue;
    const { data } = await db().from("profiles").select("id").eq(col, v).neq("id", self ?? "00000000-0000-0000-0000-000000000000").limit(1);
    check(!data?.length, `Another account already uses this ${label}.`);
  }
  return { phone, email };
}

export async function createUser(input: { username: string; name: string; area: string; password: string; centre_ids: number[]; district?: string; department?: string; phone?: string; email?: string; role?: "iaqc" }) {
  return run(async () => {
    const me = await guardHead();
    const username = clean(input.username, 60).toLowerCase();
    check(/^[a-z0-9._]+$/.test(username), "Username may contain letters, digits, '.' and '_' only.");
    check(clean(input.name), "Full name is required.");
    check(input.password.length >= 8, "Temporary password must be at least 8 characters.");
    const { data: dup } = await db().from("profiles").select("id").eq("username", username).maybeSingle();
    check(!dup, "That username is already taken.");
    const iaqc = input.role === "iaqc"; // a further IAQA Coordinator: head office, or limited to the districts given
    const department = !iaqc && input.department ? await validDepartment(input.department) : null;
    const district = input.district ? (department || iaqc ? await validDistricts(input.district) : await validDistrict(clean(input.district, 80))) : null;
    const reach = district && !department && !iaqc ? await contact(input) : null;
    check(!reach || (reach.phone && reach.email), "Enter the ASO's mobile number and email.");
    const created = await ok(db().auth.admin.createUser({ email: usernameToEmail(username), password: input.password, email_confirm: true, ...(district && { app_metadata: { district } }) }));
    const p = await db().from("profiles").insert({ id: created.user!.id, username, name: clean(input.name, 100), role: iaqc ? "iaqc" : department ? "dept" : district ? "cmd" : "ac",
      area: iaqc ? district ?? "Head Office" : department ? (district ? `${department}, ${district}` : department) : district ?? clean(input.area, 100), department, ...reach });
    if (p.error) { await db().auth.admin.deleteUser(created.user!.id); throw new Error(p.error.message); }
    if (iaqc) return void await audit(me, "USER_CREATED", `${username} (IAQA Coordinator, ${district ?? "all districts"})`);
    if (department) return void await audit(me, "USER_CREATED", `${username} (Department In-Charge, ${department}, ${district ?? "all districts"})`);
    if (district) return void await audit(me, "USER_CREATED", `${username} (ASO Director, ${district})`);
    await assignCentres(created.user!.id, input.centre_ids);
    await audit(me, "USER_CREATED", `${username} (Area Coordinator) centres=${input.centre_ids.join(",")}`);
  });
}

export async function updateUser(id: string, input: { name: string; area: string; active: boolean; centre_ids?: number[]; district?: string; department?: string; phone?: string; email?: string }) {
  return run(async () => {
    const me = await guardHead();
    const { data: u } = await db().from("profiles").select("username, role, department").eq("id", id).maybeSingle();
    check(clean(input.name), "Full name is required.");
    // district: a list sets it, "" clears it (all districts), left out keeps it (deactivate / restore must not widen anyone's reach).
    const districts = async () => (input.district === undefined ? await asoDistrict(id) : input.district ? await validDistricts(input.district) : null);
    if (u?.role === "iaqc") {
      const district = await districts();
      check(id !== me.id || (input.active && !district), "You cannot deactivate or limit your own account.");
      await ok(db().auth.admin.updateUserById(id, { app_metadata: { district } }));
      await ok(db().from("profiles").update({ name: clean(input.name, 100), area: district ?? "Head Office", active: input.active }).eq("id", id));
      return void await audit(me, input.active ? "USER_UPDATED" : "USER_DEACTIVATED", `${u.username} (IAQA Coordinator) district=${district ?? "all"} active=${input.active}`);
    }
    if (u?.role === "dept") {
      const department = input.department ? await validDepartment(input.department) : u.department;
      const district = await districts();
      await ok(db().auth.admin.updateUserById(id, { app_metadata: { district } }));
      await ok(db().from("profiles").update({ name: clean(input.name, 100), area: district ? `${department}, ${district}` : department, department, active: input.active }).eq("id", id));
      return void await audit(me, "USER_UPDATED", `${u.username} department=${department} district=${district ?? "all"} active=${input.active}`);
    }
    const aso = u?.role === "cmd" && await asoDistrict(id);
    check(u?.role === "ac" || aso, "Only Area Coordinator, ASO Director and Department In-Charge accounts can be managed here.");
    let area = clean(input.area, 100);
    if (aso && input.district) {
      area = await validDistrict(clean(input.district, 80));
      await ok(db().auth.admin.updateUserById(id, { app_metadata: { district: area } }));
    } else if (aso) area = aso;
    const reach = aso && (input.phone !== undefined || input.email !== undefined) ? await contact(input, id) : {};
    await ok(db().from("profiles").update({ name: clean(input.name, 100), area, active: input.active, ...reach }).eq("id", id));
    if (!aso) await assignCentres(id, input.centre_ids);
    await audit(me, input.active ? "USER_UPDATED" : "USER_DEACTIVATED", `${u!.username} active=${input.active}`);
  });
}

export async function resetPassword(id: string, password: string) {
  return run(async () => {
    const me = await guardHead();
    check(password.length >= 8, "Temporary password must be at least 8 characters.");
    const { data: u } = await db().from("profiles").select("username, role").eq("id", id).maybeSingle();
    check(u?.role === "ac" || u?.role === "dept" || u?.role === "iaqc" || (u?.role === "cmd" && await asoDistrict(id)), "Account not found.");
    await ok(db().auth.admin.updateUserById(id, { password }));
    await audit(me, "PASSWORD_RESET", u!.username);
  });
}

/** Permanent deletion, only for accounts nothing refers to; otherwise the user is deactivated instead (their records keep their name).
 *  IAQA and CMD system accounts are never deletable, so IAQA can neither delete itself nor the last IAQA account. */
export async function deleteUser(id: string) {
  return run(async () => {
    const me = await guardHead();
    const { data: u } = await db().from("profiles").select("username, name, role").eq("id", id).maybeSingle();
    check(u && (u.role === "ac" || u.role === "dept" || (u.role === "cmd" && await asoDistrict(id))), "Only Area Coordinator, ASO Director and Department In-Charge accounts can be deleted.");
    const { error } = await db().from("profiles").delete().eq("id", id); // assigned centres become unassigned (on delete set null)
    if (error?.code === "23503") throw new Invalid("This user has linked records and cannot be permanently deleted. Deactivate instead.");
    if (error) throw new Error(error.message);
    await ok(db().auth.admin.deleteUser(id));
    await audit(me, "USER_DELETED", `${u.username} (${u.name}, ${u.role})`);
  });
}

/** Permanent deletion of a centre that has no visit reports or support requests; otherwise it must be archived (deactivated). */
export async function deleteCentre(id: number) {
  return run(async () => {
    const me = await guard("iaqc");
    const { data: c } = await db().from("centres").select("code, name").eq("id", id).maybeSingle();
    check(c, "Centre not found.");
    await centreScope(me, id);
    const { error } = await db().from("centres").delete().eq("id", id);
    if (error?.code === "23503") throw new Invalid("This centre has linked records (visit reports or support requests). Archive it instead.");
    if (error) throw new Error(error.message);
    await audit(me, "CENTRE_DELETED", `${c.code} ${c.name}`);
  });
}

/** IAQA sets a report's risk level by judgement (null = back to computed). Stored as a review; the report itself never changes. */
export async function setRiskLevel(assessmentId: number, input: { category: string | null; note: string }) {
  return run(async () => {
    const me = await guard("iaqc");
    check(input.category == null || levelOf(input.category) >= 0, "Choose one of the six risk levels.");
    check(clean(input.note), "Give the reason for this decision.");
    const { data: a } = await db().from("assessments").select("id").eq("id", assessmentId).maybeSingle();
    check(a, "Report not found.");
    await reportScope(me, assessmentId);
    await ok(db().from("reviews").insert({ assessment_id: assessmentId, criterion_id: null, user_id: me.id, outcome: "Risk Level Set", set_category: input.category, note: clean(input.note, 2000) }));
    await audit(me, "RISK_LEVEL_SET", `assessment #${assessmentId} → ${input.category ?? "computed"}`);
  });
}

// ---------- assessments ----------

/** age = ms between the fix and sending it, measured on the device's own clock, so a wrong device clock or time zone cannot fail it. */
type GpsFix = { lat: number; lng: number; accuracy: number | null; age: number };
const GPS_MAX_AGE_MS = 10 * 60e3;

/** A real, recent device fix as columns; never substituted with a registered point. Capture time is the server's receive time minus the age. */
function fixFields(g: GpsFix) {
  check(Number.isFinite(g.lat) && Number.isFinite(g.lng) && Math.abs(g.lat) <= 90 && Math.abs(g.lng) <= 180 && (g.accuracy == null || (Number.isFinite(g.accuracy) && g.accuracy >= 0)), "The captured location is invalid. Capture it again.");
  check(Number.isFinite(g.age) && g.age < GPS_MAX_AGE_MS, "The captured location is out of date. Capture it again.");
  return { gps_lat: g.lat, gps_lng: g.lng, gps_accuracy: g.accuracy == null ? null : Math.round(g.accuracy), gps_at: new Date(Date.now() - Math.max(0, g.age)).toISOString(), gps_reason: null };
}
/** Device and browser, for diagnosing location failures. */
const device = async () => clean((await headers()).get("user-agent"), 200);
/** Support submissions record where they were made, or why that is unknown; a missing location never blocks them. */
export type Located = { gps?: GpsFix | null; gps_reason?: string };
const located = (l: Located = {}) => (l.gps ? fixFields(l.gps) : { gps_reason: clean(l.gps_reason, 300) || "Location not provided" });

/** Start Visit: the visit exists only once a fresh device location and a live selfie are both stored. The first one of the day is the coordinator's attendance.
 *  Form fields: centre_id, lat, lng, accuracy, age (ms since the fix, device clock), selfie (JPEG taken by the page's camera view). */
export async function startVisit(form: FormData) {
  return run(async () => {
    const me = await guard("ac");
    const { data: c } = await db().from("centres").select("id, code, district, ac_id, active").eq("id", Number(form.get("centre_id"))).maybeSingle();
    check(c && c.active && c.ac_id === me.id, "This centre is not assigned to you.");
    // A repeated Start Visit returns the visit already in progress instead of adding one.
    const open = await getActiveVisit(me.id, c.id);
    if (open) return { ok: true as const, data: { id: open.id } };
    try {
      const num = (k: string) => (form.get(k) === null || form.get(k) === "" ? NaN : Number(form.get(k)));
      const gps = fixFields({ lat: num("lat"), lng: num("lng"), accuracy: num("accuracy"), age: num("age") });
      check(gps.gps_accuracy != null && Number.isFinite(gps.gps_accuracy), "The captured location is invalid. Capture it again.");
      check(gps.gps_accuracy <= VISIT_MAX_ACCURACY_M, `Your location is only accurate to ${gps.gps_accuracy} m; ${VISIT_MAX_ACCURACY_M} m or better is needed. Move near a window or outdoors and capture it again.`);
      const f = form.get("selfie");
      check(f instanceof File && f.size > 0, "A live selfie is required to start the visit.");
      check(f.size <= SELFIE_MAX_BYTES, "The selfie is too large. Take it again.");
      const bytes = new Uint8Array(await f.arrayBuffer());
      check(isJpeg(bytes), "The selfie could not be read. Take it again.");
      const path = `${istDay()}/${me.id}/${crypto.randomUUID()}.jpg`;
      const up = await db().storage.from(VISITS_BUCKET).upload(path, bytes, { contentType: "image/jpeg" });
      if (up.error) throw new Error(up.error.message);
      const v = await db().rpc("start_visit", { p_ac: me.id, p_centre: c.id, p_aso: c.district, p_lat: gps.gps_lat, p_lng: gps.gps_lng, p_accuracy: gps.gps_accuracy, p_selfie: path });
      if (v.error) {
        await db().storage.from(VISITS_BUCKET).remove([path]);
        const again = /duplicate key/i.test(v.error.message) ? await getActiveVisit(me.id, c.id) : null; // two Start Visit taps raced: the first one counted
        if (again) return { ok: true as const, data: { id: again.id } };
        throw new Error(v.error.message);
      }
      const { count } = await db().from("visits").select("id", { count: "exact", head: true }).eq("attendance_id", v.data.attendance_id);
      if (count === 1) await audit(me, "ATTENDANCE_RECORDED", `attendance #${v.data.attendance_id} ${v.data.day} ${me.username}`);
      await audit(me, "VISIT_STARTED", `visit #${v.data.id} ${c.code} attendance #${v.data.attendance_id} at ${gps.gps_lat},${gps.gps_lng} ±${gps.gps_accuracy} m | ${await device()}`);
      return { ok: true as const, data: { id: v.data.id } };
    } catch (e) {
      if (e instanceof Invalid) await audit(me, "VISIT_VERIFICATION_FAILED", `${c.code} ${e.message} | ${await device()}`);
      throw e;
    }
  });
}

export async function submitAssessment(input: { centre_id: number; visit_date: string; responses: Responses; general_remarks: string; checklist_version: number; gps: GpsFix | null; gps_reason?: string }) {
  return run(async () => {
    const me = await guard("ac");
    const { data: c } = await db().from("centres").select("id, code, ac_id, active").eq("id", input.centre_id).maybeSingle();
    check(c && c.active && c.ac_id === me.id, "This centre is not assigned to you.");
    const visit = await getActiveVisit(me.id, c.id);
    check(visit, "Start the visit first: your location and a live selfie are needed before a report can be submitted. Go back to My centres and choose Start visit.");
    const vd = new Date(input.visit_date + "T00:00:00"), today = new Date(new Date().toDateString());
    check(!isNaN(+vd) && vd <= today && (+today - +vd) / 864e5 <= 60, "Visit date must be within the last 60 days and not in the future.");
    // Location: verified only with a real, recent device fix; never substituted with the centre's registered point.
    const g = input.gps, st = await getSettings();
    let gps: Record<string, unknown>;
    if (g) {
      try { gps = { gps_status: "verified", ...fixFields(g) }; }
      catch (e) { await audit(me, "LOCATION_REJECTED", `${c!.code} age=${Math.round(g.age / 1000)}s accuracy=${g.accuracy ?? "?"} ${(e as Error).message} | ${await device()}`); throw e; }
    } else {
      check(!st.gps_required, "Your current location is required to submit this report. Allow location access and try again.");
      check(clean(input.gps_reason), "Explain why your location could not be captured.");
      gps = { gps_status: "unavailable", gps_reason: clean(input.gps_reason, 500) };
    }
    const snap = await makeSnapshot();
    check(input.checklist_version === snap.version, "The checklist was updated while you were filling it in. Reload and review your answers.");
    const errs = validateResponses(snap, input.responses ?? {});
    check(!errs.length, "Report incomplete: " + errs.slice(0, 4).join("; ") + (errs.length > 4 ? ` (+${errs.length - 4} more)` : ""));
    const ids = new Set(snap.sections.flatMap(s => s.criteria.map(x => String(x.id))));
    const responses = Object.fromEntries(Object.entries(input.responses).filter(([k]) => ids.has(k)).map(([k, v]) => [k, { status: v.status, remark: clean(v.remark, 2000) }]));
    const row = await ok(db().from("assessments").insert({
      centre_id: c!.id, ac_id: me.id, visit_date: input.visit_date, checklist_version: snap.version, snapshot: snap, responses, general_remarks: clean(input.general_remarks, 3000), ...gps,
    }).select("id, submitted_at").single());
    const done = await db().from("visits").update({ status: "Completed", completed_at: new Date().toISOString(), assessment_id: row.id }).eq("id", visit.id);
    if (done.error) console.error(done.error); // the report is already final; the visit simply stays "Started"
    else await audit(me, "VISIT_COMPLETED", `visit #${visit.id} ${c!.code} report #${row.id}`);
    await audit(me, "ASSESSMENT_SUBMITTED", `#${row.id} ${c!.code} visit=${input.visit_date} location=${gps.gps_status}${gps.gps_at ? ` captured=${gps.gps_at}` : ""} | ${await device()}`);
    return { ok: true, data: { id: row.id, submitted_at: row.submitted_at, reference: `IAQA-${String(row.id).padStart(5, "0")}` } };
  });
}

export async function addReview(assessmentId: number, input: { criterion_id: number | null; outcome: string; note: string; corrected_status: string | null }) {
  return run(async () => {
    const me = await guard("iaqc");
    check(["Note", "Verified - Confirmed", "Verified - Not Substantiated", "Correction Recorded", "Resolved"].includes(input.outcome), "Choose an outcome.");
    check(clean(input.note), "A note is required.");
    check(!input.corrected_status || (STATUSES as string[]).includes(input.corrected_status), "Invalid corrected status.");
    await reportScope(me, assessmentId);
    await ok(db().from("reviews").insert({ assessment_id: assessmentId, criterion_id: input.criterion_id, user_id: me.id, outcome: input.outcome, note: clean(input.note, 2000), corrected_status: input.corrected_status || null }));
    await audit(me, "REVIEW_ADDED", `assessment #${assessmentId} criterion=${input.criterion_id ?? "-"} ${input.outcome}`);
  });
}

// ---------- support requests ----------

export async function saveSupportSettings(input: { departments: string[]; verification: boolean; gps_required: boolean; gps_flag_m: number }) {
  return run(async () => {
    const me = await guardHead();
    const departments = [...new Set(input.departments.map(d => clean(d, 60)).filter(Boolean))];
    check(departments.length && departments.length <= 30, "List between 1 and 30 departments.");
    check(Number.isFinite(input.gps_flag_m) && input.gps_flag_m >= 10 && input.gps_flag_m <= 100000, "Distance threshold must be between 10 and 100,000 metres.");
    const value = { departments, support_verification: !!input.verification, gps_required: !!input.gps_required, gps_flag_m: Math.round(input.gps_flag_m) };
    await ok(db().from("settings").upsert(Object.entries(value).map(([key, v]) => ({ key, value: v }))));
    await audit(me, "SETTINGS_UPDATED", JSON.stringify(value));
  });
}

async function srEvent(me: Me, id: number, actor: string, action: string, from: string | null, to: string | null, note: string, data: Record<string, unknown> | null, loc: Located | undefined) {
  await ok(db().from("support_events").insert({ request_id: id, user_id: me.id, actor, action, from_status: from, to_status: to, note, data, ...located(loc) }));
}

export async function createSupportRequest(input: { centre_id: number; assessment_id: number | null; department: string; category: string; title: string; remarks: string; priority: string; preferred_date: string } & Located) {
  return run(async () => {
    const me = await guard("ac", "cmd");
    check(canRequest(me), "Only Area Coordinators and ASO Directors can raise support requests.");
    const { data: c } = await db().from("centres").select("id, code, ac_id, district, active").eq("id", input.centre_id).maybeSingle();
    check(c?.active && (me.role === "ac" ? c.ac_id === me.id : !!me.district && hasDistrict(me.district, c.district)), "Choose one of your centres.");
    let assessment_id: number | null = null;
    if (input.assessment_id) {
      const { data: a } = await db().from("assessments").select("id, centre_id, ac_id").eq("id", input.assessment_id).maybeSingle();
      check(a && a.centre_id === c.id && (me.role !== "ac" || a.ac_id === me.id), "The linked visit report does not belong to this centre.");
      assessment_id = a.id;
    }
    const department = (await getSettings()).departments.find(d => d === input.department);
    check(department, "Choose a department.");
    check(CATEGORIES.includes(input.category), "Choose a support category.");
    check((SR_PRIORITIES as readonly string[]).includes(input.priority), "Choose a priority.");
    const title = clean(input.title, 120), remarks = clean(input.remarks, 4000), preferred_date = input.preferred_date || null;
    check(title, "Give the request a short title.");
    check(remarks.length >= 20, "Describe the support needed, why, and the expected outcome (at least 20 characters).");
    check(!preferred_date || (/^\d{4}-\d{2}-\d{2}$/.test(preferred_date) && !isNaN(Date.parse(preferred_date))), "Preferred date is invalid.");
    const row = await ok(db().from("support_requests").insert({ requester_id: me.id, centre_id: c.id, assessment_id, department, category: input.category, title, remarks, priority: input.priority, preferred_date })
      .select("id").single());
    await srEvent(me, row.id, "requester", "create", null, "Submitted", remarks, { centre: c.code, department, category: input.category, title, priority: input.priority, preferred_date, assessment_id }, input);
    await audit(me, "SUPPORT_REQUEST_CREATED", `${srRef(row.id)} ${c.code} ${department}`);
    return { ok: true, data: { id: row.id, reference: srRef(row.id) } };
  });
}

export type SupportInput = {
  note?: string; department?: string; assignee_id?: string; response_due?: string; completion_due?: string; estimated_completion?: string;
  delivery?: { date?: string; description?: string; topic?: string; mode?: string; participants?: string; outcome?: string };
} & Located;

/** Every workflow step goes through here: the role/status rules in lib/support.ts decide, the history row records it. */
export async function supportAction(id: number, action: ActionName, input: SupportInput = {}) {
  return run(async () => {
    const me = await guard("ac", "cmd", "iaqc", "dept");
    check(Object.hasOwn(ACTIONS, action), "Unknown action.");
    const r = await ok(db().from("support_requests").select("*").eq("id", id).maybeSingle()) as SupportRow | null;
    const district = r ? (await ok(db().from("centres").select("district").eq("id", r.centre_id).single())).district as string : "";
    const actors = r ? actorsOn(me, r, district) : [];
    if (!r || !can(action, actors, r.status)) {
      await audit(me, "ACCESS_DENIED", `support ${action} on #${id}`);
      throw new Forbidden("This action is not available for this request.");
    }
    const def: { by: readonly string[]; reason?: boolean } = ACTIONS[action];
    const note = clean(input.note, 3000), st = await getSettings(), now = new Date().toISOString();
    const actor = def.by.find(a => (actors as string[]).includes(a))!;
    check(!def.reason || note, "A reason or note is required for this action.");
    const to = nextStatus(action, r.status, { resume: r.resume_status, verification: st.support_verification });
    const patch: Record<string, unknown> = { status: to };
    let data: Record<string, unknown> | null = null;
    const iso = (v: string | undefined, label: string) => { const t = v ? Date.parse(v) : NaN; check(Number.isFinite(t), `Set the ${label}.`); return new Date(t).toISOString(); };

    if (action === "assign" || action === "reassign" || action === "deadlines") {
      if (action !== "deadlines") {
        const department = st.departments.find(d => d === input.department);
        check(department, "Choose a department.");
        let assignee: string | null = null;
        if (input.assignee_id) {
          const { data: u } = await db().from("profiles").select("id, role, department, active").eq("id", input.assignee_id).maybeSingle();
          check(u?.role === "dept" && u.active && u.department === department, "Choose an active in-charge of that department.");
          const ud = await asoDistrict(u.id); // in-charges only work within their own district
          check(hasDistrict(ud, district), "That in-charge belongs to another district.");
          assignee = u.id;
        }
        // A new assignment starts the department's response and delivery afresh.
        Object.assign(patch, { assigned_department: department, assignee_id: assignee, assigned_at: now, responded_at: null, accepted_at: null, delivered_at: null, resume_status: null });
      }
      const response_due = iso(input.response_due, "response deadline"), completion_due = input.completion_due ? iso(input.completion_due, "completion deadline") : null;
      check(action === "deadlines" || Date.parse(response_due) > Date.now(), "The response deadline must be in the future.");
      check(!completion_due || completion_due >= response_due, "The completion deadline cannot be before the response deadline.");
      Object.assign(patch, { response_due, completion_due });
      data = { department: patch.assigned_department ?? r.assigned_department, assignee_id: patch.assignee_id ?? r.assignee_id, response_due, completion_due,
        previous: { department: r.assigned_department, assignee_id: r.assignee_id, response_due: r.response_due, completion_due: r.completion_due } };
    }
    if (action === "clarify") patch.resume_status = r.status;
    if (action === "respond") patch.resume_status = null;
    if (actor === "dept" && ["accept", "reject", "clarify"].includes(action) && !r.responded_at) patch.responded_at = now;
    if (action === "accept") patch.accepted_at = now;
    if (action === "progress" && input.estimated_completion) {
      check(/^\d{4}-\d{2}-\d{2}$/.test(input.estimated_completion), "Estimated completion date is invalid.");
      patch.estimated_completion = input.estimated_completion;
      data = { estimated_completion: input.estimated_completion };
    }
    if (action === "complete") {
      const d = input.delivery ?? {}, training = r.category === "Training";
      const delivery = { date: clean(d.date, 10), description: clean(d.description, 3000), outcome: clean(d.outcome, 1000),
        ...(training && { topic: clean(d.topic, 200), mode: clean(d.mode, 40), participants: clean(d.participants, 500) }) };
      check(/^\d{4}-\d{2}-\d{2}$/.test(delivery.date) && Date.parse(delivery.date) <= Date.now(), "Enter the date the support was delivered (not in the future).");
      check(delivery.description.length >= 20, "Describe the support actually provided (at least 20 characters).");
      check(delivery.outcome, "Record the outcome.");
      check(!training || (delivery.topic && delivery.mode && delivery.participants), "For training, record the topic, delivery mode and participants.");
      Object.assign(patch, { delivery, delivered_at: now, verified_at: null, verified_by: null });
      data = delivery;
    }
    if (action === "verify") Object.assign(patch, { verified_at: now, verified_by: me.id });
    if (action === "return") patch.delivered_at = null;

    // Applies only if nobody else moved the request on in the meantime.
    const upd = await ok(db().from("support_requests").update(patch).eq("id", id).eq("status", r.status).select("id"));
    check(upd.length, "This request was just updated by someone else. Reload and try again.");
    await srEvent(me, id, actor, action, r.status, to, note, data, input);
    await audit(me, `SUPPORT_${action.toUpperCase()}`, `${srRef(id)} ${r.status} → ${to}`);
  });
}

// ---------- contact directories ----------

/** IAQA edits the live list directly. An Area Coordinator's addition or edit waits as Pending until IAQA verifies it.
 *  PROs cannot use the Directory at all; other roles only read it. */
export async function saveDirEntry(id: number | null, input: { kind: DirKind; name: string; phone: string; email: string; district: string; notes: string;
  qualification?: string; division?: string; gctid?: string; centre_ids?: number[]; active?: boolean }) {
  return run(async () => {
    const me = await guard("iaqc", "ac");
    check(Object.hasOwn(DIRECTORY, input.kind) && input.kind !== "pro", "Choose a list."); // the PRO list is retired (rows kept, hidden)
    const old = id ? await ok(db().from("directory").select("district, centre_ids").eq("id", id).maybeSingle()) as { district: string | null; centre_ids: number[] } | null : null;
    check(!id || old, "This entry no longer exists.");
    // Trainers belong to one or more centres: IAQA picks any active centre, an Area Coordinator their own.
    // An AC's edit leaves the trainer's links to other coordinators' centres as they were.
    let centre_ids: number[] = [];
    if (input.kind === "trainer") {
      const cs = await ok(db().from("centres").select("id, ac_id, district").eq("active", true)) as { id: number; ac_id: string | null; district: string }[];
      const mine = new Set(cs.filter(c => (me.role === "iaqc" ? inScope(me, c.district) : c.ac_id === me.id)).map(c => c.id));
      const kept = (me.role === "ac" || me.district) && old ? old.centre_ids.filter(i => !mine.has(i)) : []; // links outside this user's reach stay as they were
      centre_ids = [...new Set([...kept, ...(input.centre_ids ?? []).map(Number).filter(i => mine.has(i))])];
      check(centre_ids.length, "Choose at least one centre for this trainer.");
    }
    const d = clean(input.district, 80);
    let district: string | null;
    if (me.role === "ac") {
      const mine = await acDistricts(me.id);
      // An AC proposes entries for their own centres' districts; an edit may keep the entry's existing district.
      district = mine.find(x => x.toLowerCase() === d.toLowerCase()) ?? (old && (old.district ?? "") === d ? old.district : null);
      check(district || (old && !old.district && !d), "Choose one of your ASOs.");
    } else {
      district = d ? await validDistrict(d) : null;
      // A district-limited IAQA Coordinator keeps to entries of their own districts (not the all-district ones).
      check(!me.district || (district && inScope(me, district) && (!old || (old.district && inScope(me, old.district)))), "Choose one of your ASOs.");
    }
    const trainer = input.kind === "trainer";
    const row = { kind: input.kind, name: clean(input.name, 100), phone: clean(input.phone, 40), email: clean(input.email, 120), notes: clean(input.notes, 1000), district,
      qualification: trainer ? clean(input.qualification, 200) : "", division: trainer ? clean(input.division, 100) : "", gctid: trainer ? clean(input.gctid, 40) : "", centre_ids, active: input.active !== false };
    check(row.name, "Name is required.");
    check(row.phone || row.email, "Enter a phone number or an email address.");
    check(!row.email || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.email), "Email address is invalid.");
    const what = `${DIRECTORY[row.kind].label}: ${row.name} (${row.district ?? "all districts"})`;
    if (me.role === "ac") {
      const c = await ok(db().from("directory_changes").insert({ ...row, entry_id: id, submitted_by: me.id }).select("id").single());
      return void await audit(me, id ? "DIRECTORY_EDIT_SUBMITTED" : "DIRECTORY_ADD_SUBMITTED", `#${c.id} ${what}${id ? ` (entry #${id})` : ""}`);
    }
    const live = { ...row, updated_at: new Date().toISOString() };
    if (id) await ok(db().from("directory").update(live).eq("id", id));
    else await ok(db().from("directory").insert(live));
    await audit(me, id ? "DIRECTORY_UPDATED" : "DIRECTORY_CREATED", what);
  });
}

/** IAQA verifies a pending submission (it goes live) or rejects it with a remark (the live list is unchanged). */
export async function reviewDirChange(id: number, verify: boolean, remark: string) {
  return run(async () => {
    const me = await guard("iaqc");
    const note = clean(remark, 1000);
    check(verify || note, "Give a remark explaining the rejection.");
    if (me.district) {
      const { data: p } = await db().from("directory_changes").select("district").eq("id", id).maybeSingle();
      check(p?.district && inScope(me, p.district), "That submission is outside your districts.");
    }
    const [c] = await ok(db().from("directory_changes").update({ status: verify ? "Verified" : "Rejected", reviewed_by: me.id, reviewed_at: new Date().toISOString(), remark: note })
      .eq("id", id).eq("status", "Pending").select("*")) as DirChange[];
    check(c, "This submission has already been reviewed.");
    const what = `#${id} ${DIRECTORY[c.kind].label}: ${c.name}`;
    if (!verify) return void await audit(me, "DIRECTORY_REJECTED", `${what} — ${note}`);
    const live = { kind: c.kind, name: c.name, phone: c.phone, email: c.email, district: c.district, notes: c.notes,
      qualification: c.qualification, division: c.division, gctid: c.gctid, centre_ids: c.centre_ids, active: c.active !== false, updated_at: new Date().toISOString() };
    if (c.entry_id) await ok(db().from("directory").update(live).eq("id", c.entry_id));
    else await ok(db().from("directory").insert(live));
    await audit(me, "DIRECTORY_VERIFIED", what);
  });
}

export async function deleteDirEntry(id: number, kind: DirKind) {
  return run(async () => {
    const me = await guard("iaqc");
    check(Object.hasOwn(DIRECTORY, kind), "Choose a list.");
    if (me.district) {
      const { data: e } = await db().from("directory").select("district").eq("id", id).maybeSingle();
      check(e?.district && inScope(me, e.district), "That entry is outside your districts.");
    }
    // Pending edits of a removed entry can no longer be applied.
    await ok(db().from("directory_changes").update({ status: "Rejected", reviewed_by: me.id, reviewed_at: new Date().toISOString(), remark: "The entry was removed from the Directory." })
      .eq("entry_id", id).eq("status", "Pending"));
    const [e] = await ok(db().from("directory").delete().eq("id", id).select("name"));
    await audit(me, "DIRECTORY_DELETED", `${DIRECTORY[kind].label}: ${e?.name ?? `#${id}`}`);
  });
}

// ---------- infrastructure (Directory) ----------

/** The centre, if this user may maintain its infrastructure: IAQA any centre, an Area Coordinator their own active ones. */
async function infraCentre(me: Me, centreId: number) {
  const { data: c } = await db().from("centres").select("id, code, ac_id, active, district").eq("id", centreId).maybeSingle();
  check(c && (me.role === "iaqc" ? inScope(me, c.district) : c.active && c.ac_id === me.id), "Choose one of your centres.");
  return c as { id: number; code: string };
}

/** An entry is a name plus any number of free-form specifications. An existing entry stays with its centre. */
export async function saveInfra(id: number | null, input: { centre_id: number; name: string; specs: Spec[] }) {
  return run(async () => {
    const me = await guard("iaqc", "ac");
    const old = id ? await ok(db().from("infrastructure").select("centre_id").eq("id", id).maybeSingle()) as { centre_id: number } | null : null;
    check(!id || old, "This entry no longer exists.");
    const c = await infraCentre(me, old?.centre_id ?? Number(input.centre_id));
    const name = clean(input.name, 120), specs = cleanSpecs(input.specs);
    check(name, "Name is required.");
    check(specs.every(s => s.label), "Give every specification a name.");
    const row = { name, specs, updated_at: new Date().toISOString(), updated_by: me.id };
    if (id) await ok(db().from("infrastructure").update(row).eq("id", id));
    else await ok(db().from("infrastructure").insert({ ...row, centre_id: c.id }));
    await audit(me, id ? "INFRASTRUCTURE_UPDATED" : "INFRASTRUCTURE_CREATED", `${c.code}: ${name} (${specs.length} specifications)`);
  });
}

export async function deleteInfra(id: number) {
  return run(async () => {
    const me = await guard("iaqc", "ac");
    const old = await ok(db().from("infrastructure").select("centre_id, name").eq("id", id).maybeSingle()) as { centre_id: number; name: string } | null;
    check(old, "This entry no longer exists.");
    const c = await infraCentre(me, old.centre_id);
    await ok(db().from("infrastructure").delete().eq("id", id));
    await audit(me, "INFRASTRUCTURE_DELETED", `${c.code}: ${old.name}`);
  });
}

/** IAQA verifies one of the centre's infrastructure entries or trainers against an assessment, or records a discrepancy.
 *  Kept apart from the Directory and the report, neither of which it changes. */
export async function recordCheck(assessmentId: number, input: { subject: "infrastructure" | "trainer"; subject_id: number; outcome: string; note: string }) {
  return run(async () => {
    const me = await guard("iaqc");
    const outcome = CHECK_OUTCOMES.find(o => o === input.outcome), note = clean(input.note, 2000);
    check(outcome, "Choose Verified or Discrepancy.");
    check(outcome === "Verified" || note, "Describe the discrepancy observed.");
    const { data: a } = await db().from("assessments").select("id, centre_id").eq("id", assessmentId).maybeSingle();
    check(a, "Report not found.");
    await centreScope(me, a.centre_id);
    const { data: item } = input.subject === "infrastructure"
      ? await db().from("infrastructure").select("name").eq("id", input.subject_id).eq("centre_id", a.centre_id).maybeSingle()
      : await db().from("directory").select("name").eq("id", input.subject_id).eq("kind", "trainer").contains("centre_ids", [a.centre_id]).maybeSingle();
    check(item, "This item is no longer listed for the centre.");
    await ok(db().from("directory_checks").insert({ assessment_id: a.id, subject: input.subject === "infrastructure" ? "infrastructure" : "trainer", subject_id: input.subject_id, label: item.name, outcome, note, user_id: me.id }));
    await audit(me, "DIRECTORY_CHECK", `assessment #${a.id} ${input.subject}: ${item.name} → ${outcome}`);
  });
}

// ---------- reference data ----------

const REF_BUCKET = "reference";

/** Categories are whatever the IAQA Coordinator names them; none are built in. */
export async function saveRefCategory(id: number | null, name: string) {
  return run(async () => {
    const me = await guardHead();
    const n = clean(name, 80);
    check(n, "Enter the category name.");
    const { data: dup } = await db().from("reference_categories").select("id").ilike("name", n.replace(/[\\%_]/g, "\\$&")).neq("id", id ?? 0).limit(1);
    check(!dup?.length, "That category already exists.");
    if (id) await ok(db().from("reference_categories").update({ name: n }).eq("id", id));
    else await ok(db().from("reference_categories").insert({ name: n }));
    await audit(me, id ? "REFERENCE_CATEGORY_RENAMED" : "REFERENCE_CATEGORY_CREATED", n);
  });
}

/** Only an empty category can be deleted, so no reference data is lost by it. */
export async function deleteRefCategory(id: number) {
  return run(async () => {
    const me = await guardHead();
    const { count } = await db().from("reference_items").select("id", { count: "exact", head: true }).eq("category_id", id);
    check(!count, "Move or delete this category's reference data first.");
    const [c] = await ok(db().from("reference_categories").delete().eq("id", id).select("name"));
    check(c, "Category not found.");
    await audit(me, "REFERENCE_CATEGORY_DELETED", c.name);
  });
}

/** Adds an item or updates one. Each save is a new version: earlier versions and their files stay as the item's history.
 *  A spreadsheet must pass the ASO checks before anything is stored; its rows are saved by ASO for the table view.
 *  Form fields: id (blank = new), category_id, title, content, file (optional; an update without one keeps the current file), remove_file. */
export async function saveRefItem(form: FormData) {
  return run(async () => {
    const me = await guardHead();
    const id = Number(form.get("id")) || null, category_id = Number(form.get("category_id"));
    const title = clean(form.get("title"), 150), content = clean(form.get("content"), 20000);
    const f = form.get("file"), file = f instanceof File && f.size > 0 ? f : null;
    check(title, "Title is required.");
    const { data: cat } = await db().from("reference_categories").select("id, name").eq("id", category_id).maybeSingle();
    check(cat, "Choose a category.");
    const fileErr = file ? refFileError(file.name, file.size) : null;
    check(!fileErr, fileErr ?? "");
    const sheet = file && isRefSheet(file.name) ? parseSheet(await file.arrayBuffer(), file.name, await getAsos()) : null;
    if (sheet && "error" in sheet) throw new Invalid(sheet.error);
    const [prev] = id ? await ok(db().from("reference_versions").select("file_path, file_name, sheet_columns").eq("item_id", id).order("id", { ascending: false }).limit(1)) as { file_path: string | null; file_name: string | null; sheet_columns: string[] | null }[] : [];
    check(!id || prev, "This item no longer exists.");
    const keep = prev && !form.get("remove_file") ? prev : { file_path: null, file_name: null, sheet_columns: null };
    check(content || file || keep.file_path, "Enter the details or attach a file.");

    const itemId = id ?? (await ok(db().from("reference_items").insert({ category_id }).select("id").single())).id as number;
    if (id) await ok(db().from("reference_items").update({ category_id }).eq("id", id));
    let attached = keep;
    if (file) {
      const path = `${itemId}/${crypto.randomUUID()}.${file.name.split(".").pop()!.toLowerCase()}`;
      const up = await db().storage.from(REF_BUCKET).upload(path, file, { contentType: file.type || "application/octet-stream" });
      const stored = !up.error && sheet ? await db().from("reference_sheet_rows").insert(sheet.parts.map(p => ({ ...p, file_path: path }))) : null;
      if (up.error || stored?.error) {
        if (!up.error) await db().storage.from(REF_BUCKET).remove([path]);
        if (!id) await db().from("reference_items").delete().eq("id", itemId); // do not leave an item with no version behind
        throw new Error((up.error ?? stored!.error!).message);
      }
      attached = { file_path: path, file_name: clean(file.name, 200), sheet_columns: sheet?.columns ?? null };
    }
    await ok(db().from("reference_versions").insert({ item_id: itemId, title, content, ...attached, updated_by: me.id }));
    await audit(me, id ? "REFERENCE_UPDATED" : "REFERENCE_CREATED", `${cat.name}: ${title}${file ? ` (file ${attached.file_name})` : ""}`);
  });
}

/** Removes an item with its update history and files. The audit log keeps the record that it existed. */
export async function deleteRefItem(id: number) {
  return run(async () => {
    const me = await guardHead();
    const vs = await ok(db().from("reference_versions").select("title, file_path").eq("item_id", id).order("id", { ascending: false })) as { title: string; file_path: string | null }[];
    check(vs.length, "This item no longer exists.");
    await ok(db().from("reference_items").delete().eq("id", id));
    const paths = [...new Set(vs.flatMap(v => v.file_path ?? []))];
    if (paths.length) {
      await ok(db().from("reference_sheet_rows").delete().in("file_path", paths));
      await db().storage.from(REF_BUCKET).remove(paths);
    }
    await audit(me, "REFERENCE_DELETED", `${vs[0].title} (${vs.length} versions)`);
  });
}

/** The table of one version (current or historical), holding only the rows this user may read. */
export async function refSheet(versionId: number): Promise<Result> {
  try {
    const sheet = await getRefSheet(await guard("ac", "iaqc", "cmd", "dept"), versionId);
    return sheet ? { ok: true, data: { sheet } } : { error: "This table is no longer available." };
  } catch (e) {
    return { error: e instanceof Forbidden ? e.message : "The table could not be loaded. Please try again." };
  }
}

/** Downloads the file of one version (current or historical). Users limited to certain ASOs never get an original spreadsheet, which holds every ASO's rows:
 *  they receive a file of their own rows instead. Everyone else, and every non-spreadsheet file, gets a one-minute download link. */
export async function refFileUrl(versionId: number): Promise<Result> {
  try {
    const me = await guard("ac", "iaqc", "cmd", "dept");
    const { data: v } = await db().from("reference_versions").select("file_path, file_name").eq("id", versionId).maybeSingle();
    if (!v?.file_path) return { error: "This file is no longer available." };
    if (isRefSheet(v.file_name ?? "") && await refScope(me)) {
      const sheet = await getRefSheet(me, versionId);
      if (!sheet) return { error: "This spreadsheet is awaiting re-upload by the IAQA Coordinator with an ASO Name column." }; // uploaded before ASO filtering: its rows cannot be separated
      if (!sheet.rows.length) return { error: "This file has no rows for your ASO." };
      return { ok: true, data: { base64: sheetFile(sheet.columns, sheet.rows.map(r => r.cells)), name: `${v.file_name!.replace(/\.\w+$/, "")} - my ASO.xlsx` } };
    }
    const { data, error } = await db().storage.from(REF_BUCKET).createSignedUrl(v.file_path, 60, { download: v.file_name ?? true });
    if (error || !data) return { error: "The file could not be opened. Please try again." };
    return { ok: true, data: { url: data.signedUrl } };
  } catch (e) {
    return { error: e instanceof Forbidden ? e.message : "The file could not be opened. Please try again." };
  }
}

// ---------- student feedback ----------

const FEEDBACK_BUCKET = "feedback";

export async function saveFeedbackDraft(raw: unknown) {
  return run(async () => {
    const me = await guardHead();
    await ok(db().from("feedback_form").update({ draft: cleanForm(raw), updated_at: new Date().toISOString(), updated_by: me.id }).eq("id", 1));
    await audit(me, "FEEDBACK_DRAFT_SAVED");
  });
}

/** Makes the draft what students see, as a new version. Earlier versions stay untouched for the responses that used them. The public link does not change. */
export async function publishFeedback(raw: unknown) {
  return run(async () => {
    const me = await guardHead();
    const form = cleanForm(raw), errs = formErrors(form);
    check(!errs.length, errs.join(" "));
    await ok(db().from("feedback_form").update({ draft: form, updated_at: new Date().toISOString(), updated_by: me.id }).eq("id", 1));
    const cur = await getFeedbackForm();
    if (JSON.stringify(cur.published) === JSON.stringify(form)) return { ok: true as const, data: { version: cur.version } };
    const { data: last } = await db().from("feedback_versions").select("version").order("version", { ascending: false }).limit(1).maybeSingle();
    const version = (last?.version ?? 0) + 1;
    await ok(db().from("feedback_versions").insert({ version, form, published_by: me.id }));
    await ok(db().from("feedback_form").update({ version }).eq("id", 1));
    await audit(me, "FEEDBACK_PUBLISHED", `version ${version}`);
    return { ok: true as const, data: { version } };
  });
}

/** Opens or closes collection. Closing removes nothing. */
export async function setFeedbackActive(active: boolean) {
  return run(async () => {
    const me = await guardHead();
    if (active) check((await getFeedbackForm()).published, "Publish the form before opening collection.");
    await ok(db().from("feedback_form").update({ active: !!active }).eq("id", 1));
    await audit(me, active ? "FEEDBACK_OPENED" : "FEEDBACK_CLOSED");
  });
}

export async function verifyFeedback(id: number) {
  return run(async () => {
    const me = await guardHead();
    const done = await ok(db().from("feedback_responses").update({ status: "Verified", verified_at: new Date().toISOString(), verified_by: me.id }).eq("id", id).eq("status", "Pending Verification").select("id"));
    check(done.length, "This response is already verified.");
    await audit(me, "FEEDBACK_VERIFIED", `#${id}`);
  });
}

/** A one-minute download link for a file a student attached. The path comes only from the stored answer. */
export async function feedbackFileUrl(id: number, questionId: string): Promise<Result> {
  try {
    await guardHead();
    const { data: r } = await db().from("feedback_responses").select("answers").eq("id", id).maybeSingle();
    const f = r?.answers?.[questionId] as FbFile | undefined;
    if (!f?.path) return { error: "This file is no longer available." };
    const { data, error } = await db().storage.from(FEEDBACK_BUCKET).createSignedUrl(f.path, 60, { download: f.name });
    if (error || !data) return { error: "The file could not be opened. Please try again." };
    return { ok: true, data: { url: data.signedUrl } };
  } catch (e) {
    return { error: e instanceof Forbidden ? e.message : "The file could not be opened. Please try again." };
  }
}

const MIN_FILL_MS = 2000, RATE_WINDOW_MS = 10 * 60 * 1000;
// ponytail: a whole centre can share one internet address, so the limit is generous; add a CAPTCHA if automated abuse gets past it.
const RATE_LIMIT = 40;

/** The one action open to anyone: no sign-in, so it trusts nothing that was sent. It returns only success or an error, never stored data.
 *  Form fields: ticket, version, answers (JSON), website (a trap field people never see), file:<question id>. */
export async function submitFeedback(fd: FormData): Promise<Result> {
  const uploaded: string[] = [];
  try {
    if (fd.get("website")) return { ok: true }; // a bot filled the trap: pretend it worked and store nothing
    const ticket = String(fd.get("ticket") ?? "").slice(0, 200), age = ticketAge(ticket);
    if (age == null) return { error: "Please reload this page and try again." };
    if (age < MIN_FILL_MS) return { error: "That was very quick. Please check your answers and submit again." };

    const cur = await getFeedbackForm();
    if (!cur.active || !cur.published) return { error: "Feedback collection is currently closed." };
    if (Number(fd.get("version")) !== cur.version) return { error: "This form was updated while you had it open. Please reload the page to see the latest version." };
    const { data: dup } = await db().from("feedback_responses").select("id").eq("ticket", ticket).maybeSingle();
    if (dup) return { ok: true }; // the same form sent twice: the first one counted

    const ip_hash = hashIp((await headers()).get("x-forwarded-for")?.split(",")[0].trim() || "unknown");
    const { count } = await db().from("feedback_responses").select("id", { count: "exact", head: true }).eq("ip_hash", ip_hash).gte("submitted_at", new Date(Date.now() - RATE_WINDOW_MS).toISOString());
    if ((count ?? 0) >= RATE_LIMIT) return { error: "Too many submissions from this network. Please try again in a few minutes." };

    let raw: Record<string, unknown>;
    try { raw = JSON.parse(String(fd.get("answers") ?? "{}")); } catch { return { error: "Please reload this page and try again." }; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Please reload this page and try again." };
    const files = new Map<string, File>();
    for (const q of cur.published.items) {
      if (q.kind !== "q" || q.type !== "file") continue;
      const f = fd.get(`file:${q.id}`);
      delete raw[q.id]; // only a real uploaded file can answer a file question
      if (f instanceof File && f.size > 0) { files.set(q.id, f); raw[q.id] = { name: f.name, size: f.size }; }
    }
    const { errors, answers } = validateAnswers(cur.published, raw);
    if ([...files.values()].reduce((n, f) => n + f.size, 0) > FB_MAX_TOTAL_MB * 1024 * 1024) return { error: `Attached files must total ${FB_MAX_TOTAL_MB} MB or less.` };
    for (const [id, f] of files) if (!errors[id] && !fileContentMatches(f.name, new Uint8Array(await f.arrayBuffer()))) errors[id] = "This file's content does not match its type.";
    if (Object.keys(errors).length) return { error: "Please correct the highlighted questions.", data: { fields: errors } };

    for (const [id, f] of files) {
      const path = `v${cur.version}/${crypto.randomUUID()}.${fbExt(f.name)}`; // the student's file name is never part of the storage path
      const up = await db().storage.from(FEEDBACK_BUCKET).upload(path, f, { contentType: fbContentType(f.name) });
      if (up.error) throw new Error(up.error.message);
      uploaded.push(path);
      (answers[id] as FbFile).path = path;
    }
    const { error } = await db().from("feedback_responses").insert({ version: cur.version, answers, search_text: fbSearchText(answers), ticket, ip_hash });
    if (error) {
      if (uploaded.length) await db().storage.from(FEEDBACK_BUCKET).remove(uploaded);
      if (/duplicate key/i.test(error.message)) return { ok: true }; // two copies raced: the other one counted
      throw new Error(error.message);
    }
    return { ok: true };
  } catch (e) {
    console.error(e);
    return { error: "Your feedback could not be sent. Please try again." };
  }
}

// ---------- information sharing ----------

/** PRO → Area Coordinator or Area Coordinator → PRO. Once sent, an item is never edited. */
export async function sendShare(input: { recipient_id: string; subject: string; remarks: string }) {
  return run(async () => {
    const me = await guard("ac", "dept");
    check(me.role === "ac" || isPro(me), "Only PROs and Area Coordinators can share information.");
    const subject = clean(input.subject, 150), remarks = clean(input.remarks, 4000);
    check(subject, "Subject is required.");
    check(remarks, "Remarks are required.");
    const { data: to } = await db().from("profiles").select("id, username, role, department, active").eq("id", input.recipient_id).maybeSingle();
    check(to?.active && (me.role === "ac" ? isPro(to) : to.role === "ac"), me.role === "ac" ? "Choose an active PRO." : "Choose an active Area Coordinator.");
    check((await sameRegion())(me.role === "ac" ? me.id : to.id, me.role === "ac" ? to.id : me.id), "You can share only with someone in your own district.");
    const row = await ok(db().from("info_shares").insert({ sender_id: me.id, recipient_id: to.id, subject, remarks }).select("id").single());
    await audit(me, "INFO_SHARED", `#${row.id} to ${to.username}: ${subject}`);
  });
}

export async function acceptShare(id: number, reply: string) {
  return run(async () => {
    const me = await guard("ac", "dept");
    const upd = await ok(db().from("info_shares").update({ accepted_at: new Date().toISOString(), reply: clean(reply, 2000) })
      .eq("id", id).eq("recipient_id", me.id).is("accepted_at", null).select("id"));
    check(upd.length, "This item is not waiting for your acceptance.");
    await audit(me, "INFO_ACCEPTED", `#${id}`);
  });
}

export async function deleteShare(id: number) {
  return run(async () => {
    const me = await guardHead();
    const [r] = await ok(db().from("info_shares").delete().eq("id", id).select("subject"));
    check(r, "Item not found.");
    await audit(me, "INFO_DELETED", `#${id} ${r.subject}`);
  });
}

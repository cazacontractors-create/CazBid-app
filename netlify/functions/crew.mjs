/* ============================================================================
   /.netlify/functions/crew — CazBid Crew App data layer (NEW, additive-only)
   ----------------------------------------------------------------------------
   The crew companion app (its own site, cazbid-crew.netlify.app) shares data
   with main CazBid through THIS endpoint only. Nothing here touches or changes
   any endpoint the main app already calls — new file, new Blobs store.

   Store "crew-data":
     jobs           -> [{ id, name, trade, pin, active, estCost, estHours, createdAt }]
     employees      -> [{ id, name, phone, pin (PERSONAL code), jobIds: [], active, createdAt }]
                       — a personal code is a second way in: join/jobs/all/log accept EITHER a
                       job code (everyone on that job) OR an employee code (that person's
                       assigned jobs). Managed from the main app (emp-set / emp-list).
     crew           -> [{ id, name, phone, firstSeen }]
     log:<jobId>    -> [{ id, kind: "cost"|"hours"|"timer"|"co", crewName, crewPhone,
                          at (device ISO), receivedAt (server ISO), ...kind fields }]

   POST ops (JSON body { op, ... }):
     setup  { job:{ id?, name, trade, pin, estCost, estHours, active }, currentPin? }
            -> upsert a job. Creating is open (foreman does it from the crew app until
               the main-app management panel ships); MODIFYING an existing job requires
               its current pin. Returns { job }.
     join   { pin, name, phone } -> { crewId, jobs:[{id,name,trade,estCost,estHours}] }
            (active jobs matching the pin; pins never echo back)
     co-img { jobId, pin, image:{id,coId,itemId,kind,caption,phase,visible,by,data} }
            -> CO photos/signatures at cophoto:<jobId> (300KB/call — the log's 8KB/entry
               cap can't hold images). Append-only, dup-safe by image id.
     log    { jobId, pin, entries:[...] } -> { ok, count } — APPEND-ONLY (audit trail:
            crew can add, never edit or delete). Caps: 50 entries/call, 100KB body,
            8KB per entry (receipt/CO photos stay in the crew app device, not here).
     inv-item { pin, who, item }  -> create/edit a WAREHOUSE item definition (never its count)
     inv-move { pin, who, moves:[{id,itemId,type,qty,method,jobId?,note?}] }
            -> log IN / claim OUT / recount. Append-only, idempotent by move id. A claim with a
               jobId also writes a `cost` entry into log:<jobId> so the main app's existing
               "pull crew activity into job costing" flow attaches it — no new import path.
   GET ops:
     ?op=jobs&pin=...            -> { jobs } (same shape as join)
     ?op=log&job=<id>&pin=...    -> { job, entries } (crew refresh + the main app's
                                    later Crew Activity panel read the same way)
     ?op=inv-list&pin=[&cost=1]  -> { items } (cost only for a JOB code — see pubItem)
     ?op=inv-log&item=<id>&pin=  -> { itemId, qty, entries } (one item's full history)
     ?op=inv-recent&pin=...      -> { entries } (capped feed: where material is going)
   ========================================================================== */
import { getStore } from "@netlify/blobs";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "Content-Type" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: Object.assign({ "content-type": "application/json", "cache-control": "no-store" }, CORS) });
const rid = () => Math.random().toString(36).slice(2, 10);
const S = (v, n) => String(v == null ? "" : v).slice(0, n || 200);
const N = (v) => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };
// "coev" = CHANGE-ORDER EVENT (event-sourced CO module). Rides op=log so it inherits the
// crew app's offline queue, id-dedup and append-only audit guarantees. State is FOLDED from
// these events client-side — the store has no etag/CAS, so a mutable CO record shared by
// office+field would lose updates; an append-only event log cannot.
const KINDS = ["cost", "hours", "timer", "co", "coev"];

const pubJob = (j) => ({ id: j.id, name: j.name, trade: j.trade || "", estCost: N(j.estCost), estHours: N(j.estHours) }); // pins never leave the server (except emp-list, which the boss unlocks with a JOB code)
const empByPin = (emps, pin) => (emps || []).find((e) => e.active !== false && e.pin === pin) || null;
const jobsForPin = (jobs, emps, pin) => {
  const emp = empByPin(emps, pin);
  if (emp) { const set = new Set(emp.jobIds || []); return { emp, jobs: jobs.filter((j) => j.active !== false && set.has(j.id)) }; }
  return { emp: null, jobs: jobs.filter((j) => j.active !== false && j.pin === pin) };
};
const canLog = (job, emps, pin) => !!job && (job.pin === pin || (() => { const e = empByPin(emps, pin); return !!(e && (e.jobIds || []).indexOf(job.id) >= 0); })());

/* ---------------------------------------------------------------------------
   WAREHOUSE INVENTORY (additive — new keys, new ops; nothing above changes)
     inv:items      -> [{ id, name, aliases[], lane, unit, qty, reorder, tare, each,
                          perRoll, bookRef, bookCost, active, createdAt, updatedAt, by }]
                       `qty` is a MATERIALISED balance so the list read is one blob.
     inv:log:<id>   -> that item's append-only ledger. Per ITEM, not one global blob, so two
                       people claiming different material never contend for the same write.
     inv:recent     -> capped feed (500) for "where is it walking off to". LOSSY BY DESIGN —
                       the per-item ledgers are the audit trail and are never truncated.
   The shelf is ONE shared list, not job-scoped: any valid crew credential (a job code or a
   personal employee code) can read it and move material — that's the point, a guy checks the
   shelf before driving out. Every move is stamped with who made it.
--------------------------------------------------------------------------- */
const INV_LANES = ["count", "weight", "roll"];
// WEIGHT UNITS. The bucket is pounds and the fastener is grams — forcing one unit on both makes
// you type a screw as 0.011 lb, and that rounding multiplies across the whole bucket. So each
// weight carries its OWN unit and the server stores the canonical grams alongside it, which is
// what every count is actually computed from.
const INV_WU = { g: 1, kg: 1000, oz: 28.349523125, lb: 453.59237 };
const wUnit = (u) => (Object.prototype.hasOwnProperty.call(INV_WU, String(u || "")) ? String(u) : "lb"); // absent => lb, which is what pre-unit items were entered in
const toG = (v, u) => Math.round(N(v) * INV_WU[wUnit(u)] * 1e6) / 1e6;
const INV_TYPES = ["logIn", "claimOut", "recountAdjust", "opening"];
const anyCrewCred = (jobs, emps, pin) => !!pin && (!!empByPin(emps, pin) || jobs.some((j) => j.active !== false && j.pin === pin));
// The balance is DERIVED from the ledger, never arithmetic on a stored number — so a write that
// loses a race can't silently corrupt a count. logIn adds, claimOut subtracts, and a recount or
// opening SETS the count outright (the physical shelf always wins over the running total).
const invFold = (entries) => {
  let q = 0;
  (entries || []).forEach((e) => {
    if (!e) return;
    if (e.type === "claimOut") q -= N(e.qty);
    else if (e.type === "recountAdjust" || e.type === "opening") q = N(e.qty);
    else q += N(e.qty);
  });
  return Math.round(q * 100) / 100;
};
// This store has no compare-and-swap. Read -> mutate -> write -> READ BACK: if our change isn't
// in what comes back, another writer landed in between, so rebuild on top of THEIR version and
// try again. `mutate` must be idempotent — everything here dedups by entry id, so it is.
const rmw = async (store, key, mutate, landed) => {
  let out = null;
  for (let i = 0; i < 4; i++) {
    const cur = (await store.get(key, { type: "json" })) || [];
    await store.setJSON(key, mutate(Array.isArray(cur) ? cur : []));
    out = (await store.get(key, { type: "json" })) || [];
    if (landed(out)) return out;
  }
  return out;
};
// Money is OMITTED unless the caller asks for it with a job code (the office holds those). The
// crew app never asks, so material cost is not merely hidden on those screens — it never reaches
// the phone, which is how "the crew app shows no dollar figures" stays true by construction.
const pubItem = (x, withCost) => {
  const o = { id: x.id, name: x.name, aliases: x.aliases || [], lane: x.lane, unit: x.unit || "", qty: N(x.qty), reorder: N(x.reorder), tare: N(x.tare), each: N(x.each), tareUnit: wUnit(x.tareUnit), eachUnit: wUnit(x.eachUnit), tareG: toG(x.tare, x.tareUnit), eachG: toG(x.each, x.eachUnit), perRoll: N(x.perRoll), active: x.active !== false, low: N(x.reorder) > 0 && N(x.qty) <= N(x.reorder), updatedAt: x.updatedAt || "" };
  if (withCost) { o.bookRef = x.bookRef || ""; o.bookCost = N(x.bookCost); }
  return o;
};

export default async (req) => {
  if (req.method === "OPTIONS") return new Response("", { status: 200, headers: CORS });
  let store;
  try { store = getStore({ name: "crew-data", consistency: "strong" }); }
  catch (e) { return json({ error: "store unavailable: " + String((e && e.message) || e) }, 500); }

  try {
    const url = new URL(req.url);

    if (req.method === "GET") {
      const op = url.searchParams.get("op") || "";
      const pin = S(url.searchParams.get("pin"), 40);
      const jobs = (await store.get("jobs", { type: "json" })) || [];
      const emps = (await store.get("employees", { type: "json" })) || [];
      if (op === "jobs") {
        if (!pin) return json({ error: "pin required" }, 400);
        return json({ jobs: jobsForPin(jobs, emps, pin).jobs.map(pubJob) });
      }
      if (op === "all") {
        // SCHEDULE VIEW: any crew member with a valid code (job OR personal) can SEE the whole
        // active board (name/trade/est man-hours). Logging stays locked to assigned/coded jobs.
        const mineSet = new Set(jobsForPin(jobs, emps, pin).jobs.map((j) => j.id));
        if (!pin || (!mineSet.size && !jobs.some((j) => j.active !== false && j.pin === pin) && !empByPin(emps, pin))) return json({ error: "a valid crew code is required" }, 403);
        return json({ jobs: jobs.filter((j) => j.active !== false).map((j) => ({ id: j.id, name: j.name, trade: j.trade || "", estHours: N(j.estHours), mine: mineSet.has(j.id), estCost: mineSet.has(j.id) ? N(j.estCost) : 0 })) });
      }
      if (op === "log") {
        const jobId = S(url.searchParams.get("job"), 40);
        const job = jobs.find((j) => j.id === jobId);
        if (!canLog(job, emps, pin)) return json({ error: "not found" }, 404); // wrong pin reads as missing
        const entries = (await store.get("log:" + jobId, { type: "json" })) || [];
        return json({ job: pubJob(job), entries });
      }
      if (op === "co-img") {
        const jobId = S(url.searchParams.get("job"), 40);
        const job = jobs.find((j) => j.id === jobId);
        if (!canLog(job, emps, pin)) return json({ error: "not found" }, 404);
        const imgs = (await store.get("cophoto:" + jobId, { type: "json" })) || [];
        const coId = S(url.searchParams.get("co"), 40);
        return json({ images: coId ? imgs.filter((x) => x.coId === coId) : imgs });
      }
      if (op === "emp-list") {
        // BOSS VIEW: unlocked by a JOB code (the main app holds those) — an employee's personal
        // code deliberately does NOT open the roster, so crew can't read each other's codes.
        if (!pin || !jobs.some((j) => j.pin === pin)) return json({ error: "a job crew code is required" }, 403);
        return json({ employees: emps.map((e) => ({ id: e.id, name: e.name, phone: e.phone || "", pin: e.pin, jobIds: e.jobIds || [], active: e.active !== false })) });
      }
      // ---- WAREHOUSE: one shared shelf, readable by anyone with a valid crew code ----
      if (op === "inv-list") {
        if (!anyCrewCred(jobs, emps, pin)) return json({ error: "a valid crew code is required" }, 403);
        const items = (await store.get("inv:items", { type: "json" })) || [];
        const all = url.searchParams.get("all") === "1";
        const withCost = url.searchParams.get("cost") === "1" && jobs.some((j) => j.pin === pin);
        return json({ items: items.filter((x) => all || x.active !== false).map((x) => pubItem(x, withCost)) });
      }
      if (op === "inv-log") {
        if (!anyCrewCred(jobs, emps, pin)) return json({ error: "a valid crew code is required" }, 403);
        const itemId = S(url.searchParams.get("item"), 40);
        if (!itemId) return json({ error: "item required" }, 400);
        const entries = (await store.get("inv:log:" + itemId, { type: "json" })) || [];
        // SELF-HEAL. The ledger is the truth; inv:items.qty is a cache, and without CAS a write
        // for item A can be clobbered by a concurrent write for item B. Opening an item's history
        // is the natural moment to reconcile it, so drift can't outlive someone looking at it.
        const real = invFold(entries);
        const items = (await store.get("inv:items", { type: "json" })) || [];
        const rec = items.find((x) => x.id === itemId);
        const drifted = !!rec && N(rec.qty) !== real;
        if (drifted) await rmw(store, "inv:items", (cur) => cur.map((x) => (x.id === itemId ? Object.assign({}, x, { qty: real }) : x)), (back) => { const r = back.find((x) => x.id === itemId); return !r || N(r.qty) === real; });
        return json({ itemId, qty: real, healed: drifted, entries });
      }
      if (op === "inv-recent") {
        if (!anyCrewCred(jobs, emps, pin)) return json({ error: "a valid crew code is required" }, 403);
        const entries = (await store.get("inv:recent", { type: "json" })) || [];
        return json({ entries: entries.slice(-200).reverse() });
      }
      return json({ error: "unknown op" }, 400);
    }

    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const raw = await req.text();
    // co-img carries an image; everything else stays on the tight 100KB budget. (The old single
    // 100KB gate silently rejected every real photo before co-img's own 300KB cap was reached.)
    if (raw.length > 400 * 1024) return json({ error: "body too large" }, 400);
    let body; try { body = JSON.parse(raw || "{}"); } catch { return json({ error: "bad JSON" }, 400); }
    const op = S(body.op, 20);
    if (op !== "co-img" && raw.length > 100 * 1024) return json({ error: "body over 100KB" }, 400);

    if (op === "setup") {
      const j = body.job || {};
      const name = S(j.name, 120); const pin = S(j.pin, 40);
      if (!name || !pin || pin.length < 4) return json({ error: "job name + a pin of 4+ characters required" }, 400);
      const jobs = (await store.get("jobs", { type: "json" })) || [];
      const id = S(j.id, 40) || ("cw" + Date.now().toString(36) + rid().slice(0, 3));
      const idx = jobs.findIndex((x) => x.id === id);
      if (idx >= 0 && jobs[idx].pin !== S(body.currentPin, 40)) return json({ error: "current pin required to modify this job" }, 403);
      const rec = { id, name, trade: S(j.trade, 40), pin, active: j.active !== false, estCost: N(j.estCost), estHours: N(j.estHours), createdAt: idx >= 0 ? jobs[idx].createdAt : new Date().toISOString() };
      if (idx >= 0) jobs[idx] = rec; else jobs.push(rec);
      await store.setJSON("jobs", jobs);
      return json({ job: pubJob(rec) });
    }

    if (op === "emp-set") {
      // Main-app crew management: create/update an employee (personal code + assigned jobs).
      // Same Phase-1 trust posture as `setup` (the store endpoint is open site-wide anyway).
      const e = body.employee || {};
      const name = S(e.name, 80); const pin = S(e.pin, 40);
      if (!name || pin.length < 4) return json({ error: "employee name + a personal code of 4+ characters required" }, 400);
      const emps = (await store.get("employees", { type: "json" })) || [];
      const jobsAll = (await store.get("jobs", { type: "json" })) || [];
      if (jobsAll.some((j) => j.pin === pin)) return json({ error: "that code is already a JOB code — pick a different personal code" }, 400);
      const id = S(e.id, 40) || ("em" + Date.now().toString(36) + rid().slice(0, 3));
      if (emps.some((x) => x.id !== id && x.pin === pin)) return json({ error: "another employee already has that code" }, 400);
      const idx = emps.findIndex((x) => x.id === id);
      const rec = { id, name, phone: S(e.phone, 30), pin, jobIds: Array.isArray(e.jobIds) ? e.jobIds.map((x) => S(x, 40)).slice(0, 100) : [], active: e.active !== false, createdAt: idx >= 0 ? emps[idx].createdAt : new Date().toISOString() };
      if (idx >= 0) emps[idx] = rec; else emps.push(rec);
      await store.setJSON("employees", emps);
      return json({ employee: rec });
    }

    if (op === "co-img") {
      // CO photos + signature images: their own key (cophoto:<jobId>) because the log's 8KB/entry
      // cap can't hold an image. Append-only like everything else; 300KB/call, 40 images/CO-set.
      const jobId = S(body.jobId, 40); const pin = S(body.pin, 40);
      const jobsI = (await store.get("jobs", { type: "json" })) || [];
      const empsI = (await store.get("employees", { type: "json" })) || [];
      const jobI = jobsI.find((j) => j.id === jobId);
      if (!canLog(jobI, empsI, pin)) return json({ error: "not found" }, 404);
      const img = body.image || {};
      const data = S(img.data, 300 * 1024);
      if (!data || !img.id) return json({ error: "image id + data required" }, 400);
      const key = "cophoto:" + jobId;
      const cur = (await store.get(key, { type: "json" })) || [];
      if (cur.some((x) => x.id === img.id)) return json({ ok: true, dup: true });
      const rec = { id: S(img.id, 40), coId: S(img.coId, 40), itemId: S(img.itemId, 40), kind: S(img.kind, 20) || "photo", caption: S(img.caption, 160), phase: S(img.phase, 12), visible: img.visible !== false, by: S(img.by, 80), at: new Date().toISOString(), data: data };
      await store.setJSON(key, cur.concat([rec]).slice(-200));
      return json({ ok: true, id: rec.id });
    }

    if (op === "close") {
      // CREW CLOSE-OUT: job's done — hide it from crew phones. Anyone who can LOG to the job can
      // close it. Dustin's Crew Activity panel still reads the log (op=log ignores active), and
      // re-linking from the main app reactivates the job.
      const jobId = S(body.jobId, 40); const pin = S(body.pin, 40);
      const jobs = (await store.get("jobs", { type: "json" })) || [];
      const empsC = (await store.get("employees", { type: "json" })) || [];
      const job = jobs.find((j) => j.id === jobId);
      // auth: the job's own code / an assigned employee — OR any JOB code (boss/foreman
      // credential, same gate as emp-list; cleans up stray test jobs from the main app).
      const bossCred = jobs.some((j) => j.pin === pin);
      if (!job || (!canLog(job, empsC, pin) && !bossCred)) return json({ error: "not found" }, 404);
      job.active = false;
      await store.setJSON("jobs", jobs);
      return json({ ok: true });
    }

    if (op === "join") {
      const pin = S(body.pin, 40); const name = S(body.name, 80); const phone = S(body.phone, 30);
      if (!pin || !name) return json({ error: "name and pin required" }, 400);
      const jobs = (await store.get("jobs", { type: "json" })) || [];
      const empsJ = (await store.get("employees", { type: "json" })) || [];
      const mine = jobsForPin(jobs, empsJ, pin).jobs;
      if (!mine.length) return json({ error: "no active job matches that code — if it's your personal code, ask the boss to assign you a job" }, 404);
      const crew = (await store.get("crew", { type: "json" })) || [];
      let member = crew.find((c) => c.name.toLowerCase() === name.toLowerCase() && c.phone === phone);
      if (!member) { member = { id: "cm" + rid(), name, phone, firstSeen: new Date().toISOString() }; crew.push(member); await store.setJSON("crew", crew); }
      return json({ crewId: member.id, jobs: mine.map(pubJob) });
    }

    if (op === "log") {
      const jobId = S(body.jobId, 40); const pin = S(body.pin, 40);
      const jobs = (await store.get("jobs", { type: "json" })) || [];
      const empsL = (await store.get("employees", { type: "json" })) || [];
      const job = jobs.find((j) => j.id === jobId);
      if (!canLog(job, empsL, pin)) return json({ error: "not found" }, 404);
      const incoming = Array.isArray(body.entries) ? body.entries.slice(0, 50) : [];
      if (!incoming.length) return json({ error: "no entries" }, 400);
      const key = "log:" + jobId;
      const existing = (await store.get(key, { type: "json" })) || [];
      const seen = new Set(existing.map((e) => e.id));
      const now = new Date().toISOString();
      const clean = [];
      for (const e of incoming) {
        if (!e || KINDS.indexOf(e.kind) < 0) continue;
        const s = JSON.stringify(e); if (s.length > 8 * 1024) continue; // photos live on-device, not here
        const id = S(e.id, 40) || ("ce" + rid());
        if (seen.has(id)) continue; // offline-queue retries are idempotent
        seen.add(id);
        clean.push(Object.assign({}, e, { id, kind: e.kind, crewName: S(e.crewName, 80), crewPhone: S(e.crewPhone, 30), at: S(e.at, 40) || now, receivedAt: now }));
      }
      if (!clean.length) return json({ ok: true, count: 0 });
      await store.setJSON(key, existing.concat(clean));
      return json({ ok: true, count: clean.length });
    }

    if (op === "inv-item") {
      // Create or edit an ITEM DEFINITION. Never sets qty — the count only ever moves through
      // the ledger, so an edit to a name or a threshold can't quietly change what's on the shelf.
      const pin = S(body.pin, 40);
      const jobsI = (await store.get("jobs", { type: "json" })) || [];
      const empsI = (await store.get("employees", { type: "json" })) || [];
      if (!anyCrewCred(jobsI, empsI, pin)) return json({ error: "a valid crew code is required" }, 403);
      const it = body.item || {};
      const name = S(it.name, 120);
      if (!name) return json({ error: "item name required" }, 400);
      const lane = INV_LANES.indexOf(S(it.lane, 10)) >= 0 ? S(it.lane, 10) : "count";
      const id = S(it.id, 40) || ("iv" + Date.now().toString(36) + rid().slice(0, 3));
      const empI = empByPin(empsI, pin);
      const who = empI ? empI.name : S(body.who, 80);
      const now = new Date().toISOString();
      const items = await rmw(store, "inv:items", (cur) => {
        const arr = cur.slice();
        const i = arr.findIndex((x) => x.id === id);
        const p = i >= 0 ? arr[i] : null;
        const keep = (v, prev, cast) => (v != null ? cast(v) : (p ? cast(prev) : cast(null)));
        const rec = {
          id, name, lane,
          aliases: Array.isArray(it.aliases) ? it.aliases.map((a) => S(a, 60)).filter(Boolean).slice(0, 12) : (p ? p.aliases || [] : []),
          unit: S(it.unit, 20) || (p && p.unit) || (lane === "roll" ? "roll" : "ea"),
          qty: p ? N(p.qty) : 0,
          reorder: keep(it.reorder, p && p.reorder, N),
          tare: keep(it.tare, p && p.tare, N),
          each: keep(it.each, p && p.each, N),
          tareUnit: it.tareUnit != null ? wUnit(it.tareUnit) : (p ? wUnit(p.tareUnit) : "lb"),
          eachUnit: it.eachUnit != null ? wUnit(it.eachUnit) : (p ? wUnit(p.eachUnit) : "lb"),
          perRoll: keep(it.perRoll, p && p.perRoll, N),
          bookRef: it.bookRef != null ? S(it.bookRef, 120) : (p ? p.bookRef || "" : ""),
          bookCost: keep(it.bookCost, p && p.bookCost, N),
          // Only an explicit `active` changes it. Omitting the field used to resurrect a retired
          // item, so saving a tare from the weigh screen would put it back on everyone's shelf.
          active: it.active != null ? it.active !== false : (p ? p.active !== false : true),
          createdAt: (p && p.createdAt) || now, updatedAt: now, by: (p && p.by) || who,
        };
        if (i >= 0) arr[i] = rec; else arr.push(rec);
        return arr;
      }, (back) => back.some((x) => x.id === id && x.name === name && x.lane === lane && (x.active !== false) === (it.active !== false)));
      const saved = (items || []).find((x) => x.id === id);
      return json({ item: saved ? pubItem(saved, jobsI.some((j) => j.pin === pin)) : null });
    }

    if (op === "inv-rebuild") {
      // Recompute EVERY balance from its ledger. The ledgers are append-only and never lost, so
      // this can always restore the truth — the answer to "the count looks wrong" is one tap,
      // not a recount of the whole warehouse.
      const pin = S(body.pin, 40);
      const jobsR = (await store.get("jobs", { type: "json" })) || [];
      const empsR = (await store.get("employees", { type: "json" })) || [];
      if (!anyCrewCred(jobsR, empsR, pin)) return json({ error: "a valid crew code is required" }, 403);
      const items = (await store.get("inv:items", { type: "json" })) || [];
      const real = {}; const fixed = [];
      for (const it of items) {
        const entries = (await store.get("inv:log:" + it.id, { type: "json" })) || [];
        real[it.id] = invFold(entries);
        if (N(it.qty) !== real[it.id]) fixed.push({ id: it.id, name: it.name, was: N(it.qty), now: real[it.id] });
      }
      if (fixed.length) await rmw(store, "inv:items", (cur) => cur.map((x) => (real[x.id] != null ? Object.assign({}, x, { qty: real[x.id] }) : x)),
        (back) => back.every((x) => real[x.id] == null || N(x.qty) === real[x.id]));
      return json({ ok: true, checked: items.length, fixed });
    }

    if (op === "inv-move") {
      // Every movement of material: log IN, claim OUT, recount. APPEND-ONLY and idempotent by
      // move id, so an offline phone can retry the same batch safely.
      const pin = S(body.pin, 40);
      const jobsM = (await store.get("jobs", { type: "json" })) || [];
      const empsM = (await store.get("employees", { type: "json" })) || [];
      if (!anyCrewCred(jobsM, empsM, pin)) return json({ error: "a valid crew code is required" }, 403);
      const defs = (await store.get("inv:items", { type: "json" })) || [];
      const moves = Array.isArray(body.moves) ? body.moves.slice(0, 50) : [];
      if (!moves.length) return json({ error: "no moves" }, 400);
      const now = new Date().toISOString();
      // WHO moved it. A personal code identifies a person, so the SERVER stamps that name and
      // ignores whatever the client claims — an audit trail you can type your way out of is
      // worth nothing for finding a leak. A job code is shared by the whole crew, so there the
      // name the app collected is genuinely all anyone has.
      const empM = empByPin(empsM, pin);
      const who = empM ? empM.name : (S(body.who, 80) || "crew");
      const byItem = {}; const clean = [];
      for (const m of moves) {
        if (!m) continue;
        const itemId = S(m.itemId, 40);
        const type = INV_TYPES.indexOf(S(m.type, 20)) >= 0 ? S(m.type, 20) : "";
        if (!itemId || !type || !defs.some((d) => d.id === itemId)) continue; // no ghost items
        const qty = Math.round(N(m.qty) * 100) / 100;
        if (qty < 0) continue;                                                // corrections are entries, not negatives
        if (qty === 0 && type !== "recountAdjust" && type !== "opening") continue; // a move of nothing is not a move
        const rec = { id: S(m.id, 40) || ("ie" + rid()), itemId, type, qty, method: S(m.method, 12) || "manual", who: empM ? empM.name : (S(m.who, 80) || who), jobId: S(m.jobId, 40), note: S(m.note, 200), at: S(m.at, 40) || now, receivedAt: now };
        (byItem[itemId] = byItem[itemId] || []).push(rec);
        clean.push(rec);
      }
      if (!clean.length) return json({ error: "nothing valid to record" }, 400);
      const balances = {};
      for (const itemId of Object.keys(byItem)) {
        const add = byItem[itemId];
        const after = await rmw(store, "inv:log:" + itemId, (cur) => {
          const arr = cur.slice(); const seen = new Set(arr.map((e) => e.id));
          add.forEach((e) => { if (!seen.has(e.id)) { seen.add(e.id); arr.push(e); } });
          return arr;
        }, (back) => add.every((e) => back.some((x) => x.id === e.id)));
        balances[itemId] = invFold(after);
      }
      // materialised balances: recomputed from each ledger, never decremented in place
      await rmw(store, "inv:items", (cur) => cur.map((x) => (balances[x.id] != null ? Object.assign({}, x, { qty: balances[x.id], updatedAt: now }) : x)),
        (back) => Object.keys(balances).every((id) => { const r = back.find((x) => x.id === id); return !r || N(r.qty) === balances[id]; }));
      await rmw(store, "inv:recent", (cur) => {
        const arr = cur.slice(); const seen = new Set(arr.map((e) => e.id));
        clean.forEach((e) => { if (!seen.has(e.id)) { seen.add(e.id); arr.push(e); } });
        return arr.slice(-500);
      }, (back) => clean.every((e) => back.some((x) => x.id === e.id)));

      // JOB ATTACH — a claim against a job also lands in that job's crew log as a `cost` entry,
      // so the main app's existing "pull crew activity into job costing" flow picks it up with
      // no new import path and no change to cjPullCrew. Only when a job was actually PICKED and
      // the material has a price on file; never guessed.
      const attached = []; const unpriced = [];
      for (const e of clean) {
        if (e.type !== "claimOut" || !e.jobId) continue;
        const d = defs.find((x) => x.id === e.itemId) || {};
        const amount = Math.round(N(d.bookCost) * e.qty * 100) / 100;
        const job = jobsM.find((j) => j.id === e.jobId);
        if (!canLog(job, empsM, pin)) continue;               // not their job — the ledger entry still stands
        if (!(amount > 0)) { unpriced.push(e.id); continue; }  // no price on file: don't invent one
        const ok = await rmw(store, "log:" + e.jobId, (cur) => {
          const arr = cur.slice();
          if (arr.some((x) => x.id === "wh-" + e.id)) return arr;
          arr.push({ id: "wh-" + e.id, kind: "cost", category: "Materials", amount, supplier: "Warehouse", note: e.qty + " " + (d.unit || "") + " " + (d.name || "material") + " pulled from the warehouse", date: String(e.at).slice(0, 10), source: "warehouse", crewName: e.who, crewPhone: "", at: e.at, receivedAt: now });
          return arr;
        }, (back) => back.some((x) => x.id === "wh-" + e.id));
        if (ok) attached.push(e.id);
      }
      return json({ ok: true, count: clean.length, balances, attached, unpriced });
    }

    return json({ error: "unknown op" }, 400);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
};

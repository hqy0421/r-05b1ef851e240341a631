import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createApp } from "../src/http/server.ts";
import { Journal } from "../src/journal/store.ts";
import { sample } from "../src/tournament/sample.ts";
import { overview } from "../src/tournament/stages.ts";
import { project } from "../src/scoring/race.ts";

function session(journal = new Journal(sample())) {
  const read = (id: string) => overview(journal.read()).stages.find((item) => item.rule.id === id)!;
  const send = (stage: string, kind: string, actor: string, data = {}) =>
    journal.submit({ kind, stage, actor, baseVersion: journal.read().version, ...data }).result as any;
  function evidence(stage: string, entrant: string, lap: number, ms: number, role = "supplement") {
    const item = send(stage, "observe", "Timing A", { entrant, lap, ms, role, source: "Review camera" });
    send(stage, "verify", "Timing B", { id: item.id });
    return item.id;
  }
  return { journal, read, send, evidence };
}

test("disqualification removes the placing but keeps actual lap times and evidence", () => {
  const { read, send } = session();
  const semi = read("semi");
  const before = semi.live.rows;
  const target = before.find((row) => row.entrant === "C21")!;
  assert.equal(target.rank, 3);

  const ruling = send("semi", "disqualify", "Steward of the course",
    { entrant: "C21", reason: "Post-race technical inspection failed" });
  assert.match(ruling.id, /^D\d+$/);

  const live = read("semi").live;
  const dsq = live.rows.find((row) => row.entrant === "C21")!;
  assert.equal(dsq.disqualified, true);
  assert.equal(dsq.rank, null);
  assert.equal(dsq.disqualificationId, ruling.id);
  // actual recorded time survives untouched
  assert.equal(dsq.rawMs, target.rawMs);
  assert.deepEqual(dsq.evidence, target.evidence);
  // other placings are re-numbered with no gap, and no DSQ driver qualifies
  const classified = live.rows.filter((row) => !row.disqualified);
  assert.deepEqual(classified.map((row) => row.rank), [1, 2]);
  assert.equal(live.advance.includes("C21"), false);
});

test("a disqualified entrant with a missing lap still lets the stage be published", () => {
  const { read, send } = session();
  // plate: K02 has no readings at all; add complete data for L14 and M09 so only the ruled entrant is incomplete
  for (const entrant of ["L14", "M09"]) {
    for (let lap = 1; lap <= 2; lap++) {
      const item = send("plate", "observe", "Timing A", { entrant, lap, ms: 40000 + lap, role: "primary", source: "Loop" });
      send("plate", "verify", "Timing B", { id: item.id });
    }
  }
  assert.throws(() => send("plate", "publish", "Results", { reason: "x" }), /Every starter/);
  const ruling = send("plate", "disqualify", "Steward", { entrant: "K02", reason: "Weight check failed" });
  const published = send("plate", "publish", "Results desk", { reason: "Classification after ruling" });
  const row = published.rows.find((item: any) => item.entrant === "K02");
  assert.equal(row.rank, null);
  assert.equal(row.disqualified, true);
  assert.equal(row.disqualificationId, ruling.id);
  assert.deepEqual(row.missing, [1, 2]);
  assert.deepEqual(published.advance, ["L14", "M09"]);
  // the starter is still recorded — a ruling must not read as "never started"
  assert.deepEqual(published.starters, ["K02", "L14", "M09"]);
  // classified rows keep dense placings despite the unclassified row above them
  const classified = published.rows.filter((item: any) => item.rank !== null);
  assert.deepEqual(classified.map((item: any) => item.rank), [1, 2]);
});

test("republishing a ruling re-ranks the field and backfills a downstream stage that has not started", () => {
  const { read, send } = session();
  const heatEdition1 = read("heat").official!;
  const winner = heatEdition1.rows[0].entrant;
  assert.equal(winner, "B07");

  send("heat", "disqualify", "Steward", { entrant: "B07", reason: "Illegal fuel sample" });
  const edition2 = send("heat", "publish", "Results desk", { reason: "Winner excluded after inspection" });

  // new edition: B07 keeps times but no placing; others move up densely; fourth-place takes the last slot
  const b07 = edition2.rows.find((row: any) => row.entrant === "B07");
  assert.equal(b07.rank, null);
  assert.ok(b07.rawMs > 0);
  assert.deepEqual(edition2.advance, ["A12", "C21", "D05"]);
  const ranks = Object.fromEntries(edition2.rows.filter((row: any) => row.rank !== null)
    .map((row: any) => [row.entrant, row.rank]));
  assert.deepEqual(ranks, { A12: 1, C21: 2, D05: 3, E18: 4 });

  // the original edition stays exactly as first printed and remains reviewable
  const original = read("heat").history[0];
  assert.equal(original.rows.find((row: any) => row.entrant === "B07").rank, 1);
  assert.equal(original.rows.find((row: any) => row.entrant === "B07").disqualified, false);
  assert.equal(original.disqualifications, undefined);

  // scheduled downstream backfills from the current valid classification
  assert.deepEqual(read("semi").expected, edition2.advance);
});

test("a downstream stage already started keeps its recorded grid and surfaces the difference", () => {
  const { read, send } = session();
  // final starts from semi edition 1 qualifiers B07, A12
  send("final", "start", "Grid desk");
  const frozenGrid = read("final").starters;
  assert.deepEqual(frozenGrid, ["B07", "A12"]);

  send("semi", "disqualify", "Steward", { entrant: "B07", reason: "Technical infringement" });
  send("semi", "publish", "Results desk", { reason: "Exclusion confirmed" });

  const finalView = read("final");
  assert.deepEqual(finalView.starters, frozenGrid, "actual starters are frozen");
  assert.deepEqual(finalView.discrepancy, { missing: ["C21"], extra: ["B07"] });
  assert.deepEqual(finalView.expected, ["A12", "C21"]);
  assert.deepEqual(finalView.startBasis, [{ stage: "semi", publication: 1 }]);
});

test("withdrawing a ruling restores the original classification through the same publish flow", () => {
  const { read, send } = session();
  const ruling = send("heat", "disqualify", "Steward", { entrant: "A12", reason: "Protest under review" });
  send("heat", "publish", "Results desk", { reason: "Provisional exclusion" });
  assert.equal(read("heat").live.rows.find((row: any) => row.entrant === "A12").rank, null);

  send("heat", "reinstate", "Appeals panel", { id: ruling.id, reason: "Protest rejected on review" });
  const restored = send("heat", "publish", "Results desk", { reason: "Ruling withdrawn, classification restored" });
  const a12 = restored.rows.find((row: any) => row.entrant === "A12");
  assert.equal(a12.disqualified, false);
  assert.equal(a12.rank, 2);
  assert.equal(a12.disqualificationId, null);

  // while a ruling is active, the same entrant cannot be ruled out again
  const active = send("heat", "disqualify", "Steward", { entrant: "C21", reason: "parallel matter" });
  assert.throws(() => send("heat", "disqualify", "Steward", { entrant: "C21", reason: "again" }), /already disqualified/);
  // a withdrawn ruling cannot be withdrawn again
  assert.throws(() => send("heat", "reinstate", "Panel", { id: ruling.id, reason: "old ruling" }), /already withdrawn/);
  // after reinstatement a fresh ruling on the same entrant is allowed (rulings are corrected often)
  const fresh = send("heat", "disqualify", "Steward", { entrant: "A12", reason: "new matter" });
  assert.match(fresh.id, /^D\d+$/);
  send("heat", "reinstate", "Panel", { id: fresh.id, reason: "cleared" });
  send("heat", "reinstate", "Panel", { id: active.id, reason: "also cleared" });
  assert.equal(read("heat").disqualifications.every((item: any) => item.reinstated), true);
});

test("rulings require a recorded start and cannot target unknown drivers", () => {
  const { send } = session();
  assert.throws(() => send("final", "disqualify", "Steward", { entrant: "B07", reason: "early" }), /recorded starter/);
  assert.throws(() => send("heat", "disqualify", "Steward", { entrant: "ZZ9", reason: "unknown" }), /did not start/);
  assert.throws(() => send("heat", "reinstate", "Steward", { id: "D999", reason: "x" }), /Unknown disqualification/);
});

test("ruling trail report records active rulings, withdrawals and the editions carrying each ruling", async (context) => {
  const app = createApp(new Journal(sample()));
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  context.after(() => new Promise<void>((resolve, reject) => app.close((error) => error ? reject(error) : resolve())));
  const address = app.address();
  assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (body: object) => fetch(base + "/api/commands", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let version = (await (await fetch(base + "/api/meet")).json() as any).version;
  const d = await (await post({ kind: "disqualify", stage: "heat", actor: "Steward", baseVersion: version,
    entrant: "C21", reason: "Infringement" })).json() as any;
  version++;
  await post({ kind: "publish", stage: "heat", actor: "Results", baseVersion: version, reason: "Ruling published" });
  version++;
  const trail = await (await fetch(`${base}/api/reports/disqualifications?stage=heat`)).json() as any;
  assert.equal(trail.rows[0].ruling.id, d.result.id);
  assert.equal(trail.rows[0].active, true);
  assert.deepEqual(trail.rows[0].carriedEditions, [2]);
  assert.equal(trail.counts.active, 1);
  await post({ kind: "reinstate", stage: "heat", actor: "Panel", baseVersion: version, id: d.result.id, reason: "Overturned" });
  const withdrawn = await (await fetch(`${base}/api/reports/disqualifications?stage=heat&status=withdrawn`)).json() as any;
  assert.equal(withdrawn.rows.length, 1);
  assert.equal(withdrawn.counts.active, 0);
  assert.equal(withdrawn.counts.withdrawn, 1);
  const activeOnly = await (await fetch(`${base}/api/reports/disqualifications?stage=heat&status=active`)).json() as any;
  assert.equal(activeOnly.rows.length, 0);
  assert.equal((await fetch(`${base}/api/reports/disqualifications?stage=heat&status=bogus`)).status, 400);
});

test("edition comparison flags the disqualification and the gained qualification", async () => {
  const { journal, send } = session();
  send("semi", "disqualify", "Steward", { entrant: "B07", reason: "Technical" });
  const state = journal.read();
  const semi = state.stages.find((stage) => stage.rule.id === "semi")!;
  const { compareEditions } = await import("../src/scoring/editions.ts");
  const diff = compareEditions(state, { stage: "semi", before: semi.history.at(-1)!.number, after: "live" });
  const b07 = diff.changed.find((row) => row.entrant === "B07")!;
  assert.ok(b07.changes.includes("disqualification"));
  assert.ok(b07.changes.includes("placing"));
  assert.deepEqual(diff.lostQualification, ["B07"]);
  assert.deepEqual(diff.gainedQualification, ["C21"]);
});

test("readiness no longer waits on a disqualified entrant's missing laps", async () => {
  const { journal, send } = session();
  for (const entrant of ["L14", "M09"]) {
    for (let lap = 1; lap <= 2; lap++) {
      const item = send("plate", "observe", "Timing A", { entrant, lap, ms: 40000 + lap, role: "primary", source: "Loop" });
      send("plate", "verify", "Timing B", { id: item.id });
    }
  }
  const { stageReadiness } = await import("../src/tournament/readiness.ts");
  assert.equal(stageReadiness(journal.read(), "plate").results[0].state, "waiting");
  send("plate", "disqualify", "Steward", { entrant: "K02", reason: "Technical" });
  const view = stageReadiness(journal.read(), "plate");
  const timing = view.results.find((item) => item.kind === "timing")!;
  assert.equal(timing.state, "ready");
  const ruling = view.results.find((item) => item.kind === "disqualifications")!;
  assert.equal(ruling.state, "review");
  assert.deepEqual(ruling.ids, ["K02"]);
  assert.equal(view.mayPublish, true);
});

test("snapshot persistence keeps rulings and dense ranks survive a reload", () => {
  const folder = mkdtempSync(join(tmpdir(), "scoreappeal-dsq-"));
  try {
    const file = join(folder, "meet.json");
    const journal = new Journal(sample(), file);
    const send = (stage: string, kind: string, actor: string, data = {}) =>
      journal.submit({ kind, stage, actor, baseVersion: journal.read().version, ...data }).result as any;
    send("heat", "disqualify", "Steward", { entrant: "B07", reason: "Technical" });
    const published = send("heat", "publish", "Results", { reason: "Ruling" });
    const reloaded = new Journal(sample(), file).read();
    assert.equal(reloaded.disqualifications.length, 1);
    const stage = reloaded.stages.find((item) => item.rule.id === "heat")!;
    assert.deepEqual(stage.history.at(-1)!.advance, published.advance);
    const rows = stage.history.at(-1)!.rows;
    assert.equal(rows.find((row) => row.entrant === "B07")!.rank, null);
    const places = rows.filter((row) => row.rank !== null).map((row) => row.rank);
    assert.deepEqual(places, [1, 2, 3, 4]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("integrity audit validates ruling references inside official editions", () => {
  const { journal, send } = session();
  send("heat", "disqualify", "Steward", { entrant: "B07", reason: "Technical" });
  send("heat", "publish", "Results", { reason: "Ruling" });
  return import("../src/journal/integrity.ts").then(({ integrityReport }) => {
    const report = integrityReport(journal.read());
    const rulingIssues = report.issues.filter((issue) => issue.key.startsWith("ruling"));
    assert.equal(rulingIssues.length, 0);
    // tamper with an edition to prove the audit catches it
    const state = journal.read();
    const heat = state.stages.find((stage) => stage.rule.id === "heat")!;
    const row = heat.history.at(-1)!.rows.find((item) => item.entrant === "B07")!;
    row.rank = 1;
    const tampered = integrityReport(state);
    assert.ok(tampered.issues.some((issue) => issue.key === "ruled-rank"));
  });
});

test("live projection is a pure function of rulings and stays independent of publications", () => {
  const { journal, send } = session();
  send("semi", "disqualify", "Steward", { entrant: "C21", reason: "Technical" });
  const state = journal.read();
  const semi = state.stages.find((stage) => stage.rule.id === "semi")!;
  const first = project(state, semi);
  const second = project(state, semi);
  assert.deepEqual(first, second);
  assert.equal(first.rows.find((row) => row.entrant === "C21")!.rank, null);
  // the frozen official edition still ranks C21 — live and official differ by design
  assert.equal(semi.history.at(-1)!.rows.find((row) => row.entrant === "C21")!.rank, 3);
});

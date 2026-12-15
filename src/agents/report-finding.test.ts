import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, TestContext } from "node:test";

import { FindingsStore } from "./codex/findings-store";
import { reportFinding } from "./report-finding";

const bug = {
  name: "Label",
  expected: "Shown",
  actual: "Hidden",
  summary: "Missing",
  reproSteps: ["Open labels"],
};

async function setup(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "qa-bench-findings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FindingsStore(dir);
  await store.initialize();
  return store;
}

test("the same local ID can be updated and removed independently by concurrent agents", async (t) => {
  const store = await setup(t);
  const submit = (caller: string, name: string) =>
    reportFinding(store, caller, "submit_bug", {
      id: "1",
      bug: { ...bug, name },
    });
  const names = async () => (await store.collect()).bugs.map((bug) => bug.name);
  await Promise.all([submit("a", "Create"), submit("b", "Delete")]);
  assert.deepEqual(await names(), ["Create", "Delete"]);
  await submit("a", "Rename");
  assert.deepEqual(await names(), ["Rename", "Delete"]);
  await reportFinding(store, "b", "remove_bug", { id: "1" });
  assert.deepEqual(await names(), ["Rename"]);
});

test("a mistyped report ID cannot create or retract a finding", async (t) => {
  const store = await setup(t);
  await reportFinding(store, "worker", "submit_bug", { id: "12", bug });
  const id = "@worker:21";
  await Promise.all([
    assert.rejects(
      reportFinding(store, "parent", "remove_bug", { id, scope: "report" }),
      /unknown report ID/i,
    ),
    assert.rejects(
      reportFinding(store, "parent", "submit_bug", {
        id,
        scope: "report",
        bug,
      }),
      /unknown report ID/i,
    ),
  ]);
  assert.deepEqual((await store.collect()).bugs, [bug]);
});

test("a queued correction cannot recreate a finding that was just retracted", async (t) => {
  const store = await setup(t);
  await reportFinding(store, "worker", "submit_bug", { id: "12", bug });
  const [{ id }] = await store.submissions();
  await Promise.all([
    reportFinding(store, "worker", "remove_bug", { id: "12" }),
    assert.rejects(
      reportFinding(store, "parent", "submit_bug", {
        id,
        scope: "report",
        bug,
      }),
      /unknown report ID/i,
    ),
  ]);
  assert.deepEqual((await store.collect()).bugs, []);
});

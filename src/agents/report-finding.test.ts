import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FindingsStore } from "./codex/findings-store";
import { reportFinding } from "./report-finding";

test("the same local ID can be updated and removed independently by concurrent agents", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "qa-bench-findings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FindingsStore(dir);
  await store.initialize();
  const submit = (caller: string, name: string) =>
    reportFinding(store, caller, "submit_bug", {
      id: "1",
      bug: {
        name,
        expected: "Shown",
        actual: "Hidden",
        summary: "Missing",
        reproSteps: ["Open labels"],
      },
    });
  const names = async () => (await store.collect()).bugs.map((bug) => bug.name);
  await Promise.all([submit("a", "Create"), submit("b", "Delete")]);
  assert.deepEqual(await names(), ["Create", "Delete"]);
  await submit("a", "Rename");
  assert.deepEqual(await names(), ["Rename", "Delete"]);
  await reportFinding(store, "b", "remove_bug", { id: "1" });
  assert.deepEqual(await names(), ["Rename"]);
});

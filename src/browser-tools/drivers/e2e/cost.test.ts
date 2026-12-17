import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getE2EModelCost } from "./cost";

test("Haiku prices each e2e request by its full prompt including cached tokens", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "qa-bench-cost-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = path.join(dir, "calls.jsonl");
  const calls = [100_000, 100_001].map((total) =>
    JSON.stringify({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      usage: {
        inputTokens: { total, cacheRead: 50_000, cacheWrite: 10_000 },
        outputTokens: { total: 1_000 },
      },
    }),
  );
  await writeFile(journal, calls.join("\n"));
  const cost = await getE2EModelCost(journal);
  assert.equal(cost.calls, 2);
  assert.ok(Math.abs(cost.estimatedUsd - 0.0375005) < 1e-10);
});

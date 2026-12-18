import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getCodexCost } from "./cost";

test("Astra prices each turn by total input, including cache reads and writes", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-cost-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessions = path.join(home, "sessions");
  await mkdir(sessions);
  const events = [
    { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
    ...[272_000, 272_001].map((input_tokens) => ({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens,
            cached_input_tokens: 120_000,
            cache_write_input_tokens: 20_000,
            output_tokens: 1_000,
          },
        },
      },
    })),
  ];
  await writeFile(
    path.join(sessions, "rollout.jsonl"),
    events.map((event) => JSON.stringify(event)).join("\n"),
  );
  const { estimatedUsd } = await getCodexCost(home);
  assert.ok(Math.abs(estimatedUsd - 4.012016) < 1e-10);
});

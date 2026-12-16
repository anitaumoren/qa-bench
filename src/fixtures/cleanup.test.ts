import { Sandbox, SandboxNotFoundError } from "@e2b/code-interpreter";
import assert from "node:assert/strict";
import test from "node:test";

import { FixtureExecution } from "./execution";

test("a fixture that disappeared before release fails the evaluation", async (t) => {
  t.mock.method(Sandbox, "kill", async () => false);
  t.mock.method(Sandbox, "getInfo", async () => {
    throw new SandboxNotFoundError("already gone");
  });
  await using execution = new FixtureExecution();
  const sandbox = new Sandbox({
    sandboxId: "lost-fixture",
    envdVersion: "0.4.0",
  });
  await assert.rejects(
    execution.release(sandbox),
    /E2B sandbox lost-fixture disappeared/,
  );
});

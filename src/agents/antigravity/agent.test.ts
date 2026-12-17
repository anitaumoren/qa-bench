import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, TestContext } from "node:test";

import { addE2ECost } from "../../browser-tools/drivers/e2e/workspace";
import { DISABLED_BROWSER_TOOL } from "../../browser-tools/drivers/playwright-mcp";
import { selectComparisonFixtures } from "../../evals/fixture-selection";
import { runAgent } from "../../evals/run-agent";
import { selectFullAppAgent } from "../../tasks/full-app/agent";
import { parseFullAppOptions } from "../../tasks/full-app/options";
import { FindingsStore } from "../codex/findings-store";
import { startReporting } from "./reporting";

test("each child gets a separate browser connection, with restricted tools and shared coverage", async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "qa-bench-mcp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // Echo the stdio server PID so that reusing a browser across conversations is observable.
  const program = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const {id, method} = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "tools/list"
        ? {tools:["browser_navigate", "${DISABLED_BROWSER_TOOL}"].map(name => ({name, inputSchema:{type:"object"}}))}
        : {content:[{type:"text", text:String(process.pid)}]};
      console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
    });`;
  const store = new FindingsStore(cwd);
  await store.initialize();
  const mcp = await startReporting(store, {
    command: process.execPath,
    args: ["-e", program],
    cwd,
    env: {},
  });
  t.after(() => mcp.close());
  const request = async (agent: string, name: string, args?: object) => {
    const config = args ? mcp.config : mcp.playwright;
    assert.ok(config);
    const response = await fetch(config.serverUrl, {
      method: "POST",
      headers: { ...config.headers, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: name ? "tools/call" : "tools/list",
        params: {
          name,
          arguments: args ?? {},
          _meta: {
            "antigravity.google/conversation_id": agent,
            "antigravity.google/root_conversation_id": "parent",
            "antigravity.google/parent_conversation_id":
              agent === "parent" ? undefined : "parent",
          },
        },
      }),
    });
    return (await response.json()).result;
  };
  const list = await request("parent", "");
  assert.deepEqual(
    list.tools.map((tool: { name: string }) => tool.name),
    ["browser_navigate"],
  );
  const pids = await Promise.all(
    ["parent", "one", "two", "one"].map(
      async (agent) =>
        (await request(agent, "browser_navigate")).content[0].text,
    ),
  );
  assert.equal(new Set(pids).size, 3);
  assert.equal(pids[1], pids[3]);
  assert.equal((await request("one", DISABLED_BROWSER_TOOL)).isError, true);
  await request("one", "record_coverage", {
    areasExplored: ["Labels"],
    limitations: [],
  });
  assert.deepEqual((await store.collect()).areasExplored, ["Labels"]);
  assert.ok(mcp.playwright);
  await fetch(mcp.playwright.serverUrl, {
    method: "DELETE",
    headers: { ...mcp.playwright.headers, "X-Conversation-Id": "one" },
  });
  assert.notEqual(
    (await request("one", "browser_navigate")).content[0].text,
    pids[1],
  );
  assert.equal(
    (await request("two", "browser_navigate")).content[0].text,
    pids[2],
  );
});

test("workers and the parent share findings until the cutoff", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "qa-bench-reporting-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FindingsStore(dir);
  await store.initialize();
  const mcp = await startReporting(store);
  t.after(() => mcp.close());
  const call = async (agent: string, name: string, args: object) => {
    const response = await fetch(mcp.config.serverUrl, {
      method: "POST",
      headers: {
        ...mcp.config.headers,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "antigravity.google/conversation_id": agent,
            "antigravity.google/parent_conversation_id":
              agent === "parent" ? undefined : "parent",
          },
        },
      }),
    });
    return (await response.json()).result;
  };
  const bug = {
    name: "Label",
    expected: "Shown",
    actual: "Hidden",
    summary: "Missing",
    reproSteps: ["Open labels"],
  };
  const id = "@checkout:empty-cart";
  const other = { ...bug, name: "Description" };
  const first = await call("one", "submit_bug", { id, bug });
  await call("two", "submit_bug", { id, bug: other });
  assert.deepEqual((await store.collect()).bugs, [bug, other]);
  const reportId = first.content[0].text.split("Report ID: ")[1];
  assert.ok(reportId);
  const corrected = { ...bug, actual: "Clipped" };
  await call("parent", "submit_bug", {
    id: reportId,
    scope: "report",
    bug: corrected,
  });
  assert.deepEqual((await store.collect()).bugs, [corrected, other]);
  await call("two", "remove_bug", { id: reportId, scope: "report" });
  assert.deepEqual((await store.collect()).bugs, [other]);
  await call("two", "remove_bug", { id });
  assert.deepEqual((await store.collect()).bugs, []);
  store.seal();
  assert.equal((await call("one", "submit_bug", { id, bug })).isError, true);
  assert.deepEqual((await store.collect()).bugs, []);
});

test("e2e adds Gemini explorer usage to the parent bill without charging twice for cached input", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "qa-bench-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = path.join(directory, "journal.jsonl");
  await writeFile(
    journal,
    JSON.stringify({
      provider: "google",
      model: "gemini-4-neon",
      usage: {
        inputTokens: { total: 3000, cacheRead: 2000 },
        outputTokens: { total: 100 },
      },
    }),
  );
  const cost = await addE2ECost(
    { estimatedUsd: 1, costComplete: true },
    journal,
  );
  assert.equal(cost.estimatedUsd, 1.0048);
  assert.equal(cost.costComplete, true);
});

async function runWithCli(
  t: TestContext,
  outcome:
    | "report"
    | "no-browser"
    | "redirect"
    | "denied"
    | "e2e-model-only"
    | "delegate"
    | "child-missing",
  signal = AbortSignal.timeout(10_000),
) {
  const directory = await mkdtemp(path.join(tmpdir(), "qa-bench-test-"));
  const scratch = "/tmp/" + path.basename(directory) + ".log";
  if (outcome === "e2e-model-only" && process.platform === "linux") {
    await writeFile(scratch, "host", { flag: "wx" });
    t.after(() => rm(scratch, { force: true }));
  }
  const previousPath = process.env.PATH;
  const previousKey = process.env.GEMINI_API_KEY;
  t.after(async () => {
    process.env.PATH = previousPath;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
    await rm(directory, { recursive: true, force: true });
  });
  const bin = path.join(directory, "run");
  await mkdir(bin);
  process.env.PATH = bin + path.delimiter + previousPath;
  process.env.GEMINI_API_KEY = "test-only";
  // Exercise the process boundary without an installed CLI, provider or browser.
  await writeFile(
    path.join(bin, "agy"),
    `#!/usr/bin/env node
const { readFileSync, mkdirSync, writeFileSync } = require("node:fs");
const config = JSON.parse(readFileSync(process.env.HOME + "/.gemini/config/mcp_config.json"));
const artifacts = process.env.HOME + "/.gemini/antigravity-cli/brain/session";
mkdirSync(artifacts + "/.system_generated/steps/2", {recursive:true});
writeFileSync(artifacts + "/.system_generated/steps/2/output.txt", "full tool output");
writeFileSync(artifacts + "/labels.png", "screenshot");
writeFileSync(artifacts + "/private.log", "private");
const outcome = ${JSON.stringify(outcome)};
const emit = (event) => console.log(JSON.stringify(event));
const usage = { input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 100, thinking_tokens: 60 };
emit({event: "init", conversation_id: "session", init: { model: process.argv[process.argv.indexOf("--model")+1] }});
emit({event: "step_update", step_update: {state: "DONE", step_type: "agent_response", usage}});
if (outcome === "delegate" || outcome === "child-missing") {
  const subagent_info = {subagents: [{conversation_id: "worker"}]};
  for (const state of ["ACTIVE", "DONE"])
    emit({event:"step_update", step_update:{state, tool_name:"invoke_subagent", subagent_info}});
  if (outcome === "delegate") {
    const logs = artifacts + "/../worker/.system_generated/logs";
    mkdirSync(logs, {recursive: true});
    writeFileSync(logs + "/transcript.jsonl", [
      {type:"PLANNER_RESPONSE",status:"DONE",model:"gemini-4-neon-medium",...usage,
       content:"private planner text",tool_calls:[{name:"run_command",args:{CommandLine:JSON.stringify("agent-browser open https://fixture.test/labels")}}]},
      {type:"GENERIC",status:"DONE",exit_code:0,content:"Command exited with code 0.\\nCommand output:\\nhttps://fixture.test/labels"},
      {type:"PLANNER_RESPONSE",status:"DONE",model:"gemini-4-neon-medium",...usage,
       tool_calls:[{name:"send_message",args:{Message:'"long message... [truncated]'}}]},
      {type:"GENERIC",status:"DONE",content:"Sent."},
      {type:"PLANNER_RESPONSE",status:"DONE",model:"gemini-4-neon-medium",...usage},
    ].map(line => JSON.stringify(line)).join("\\n"));
  }
}
if (outcome === "e2e-model-only") {
  const { journal } = JSON.parse(process.env.QA_BENCH_E2E);
  if (process.platform === "linux") {
    const scratch = ${JSON.stringify(scratch)};
    require("node:child_process").execFileSync("sh", ["-c", 'echo trial > "$1"', "sh", scratch]);
    writeFileSync(journal + ".observed", readFileSync(scratch));
  }
  writeFileSync(journal, JSON.stringify({
    provider: "google", model: "gemini-4-neon",
    usage: { inputTokens: { total: 10 }, outputTokens: { total: 2 } }
  }));
} else if (outcome !== "no-browser" && outcome !== "delegate") emit({event: "step_update", step_update: {
  state: "DONE", tool_name: "call_mcp_tool", tool_info: {
    parameters: { ServerName: "playwright", ToolName: "browser_navigate", Arguments: {url: "https://fixture.test/labels"} },
    output: "### Ran Playwright code\\nawait page.goto('https://fixture.test/labels');\\n### Page\\n- Page URL: " +
      (outcome === "redirect" ? "https://fixture.test.example.org/" : "https://fixture.test/labels")
  }
}});
const { serverUrl, headers } = config.mcpServers.reporting;
const parameters = {id: "1", bug: {name: "Label", expected: "Shown", actual: "x".repeat(543), summary: "Missing", reproSteps: ["Open labels"]}};
fetch(serverUrl, {
  method: "POST", headers: {...headers, "content-type":"application/json"},
  body: JSON.stringify({jsonrpc:"2.0", id: 1, method: "tools/call", params: {
    name: "submit_bug", arguments: parameters, _meta: {"antigravity.google/conversation_id":"session"}
  }})
}).then(response => response.json()).then(({result}) => {
  if (!result || result.isError) throw new Error("Reporting failed");
  parameters.bug.actual = "x".repeat(512) + "…";
  emit({event:"step_update",step_update:{state:"DONE",conversation_id:"session",tool_name:"mcp_reporting_submit_bug",tool_info:{parameters,output:result.content[0].text}}});
  emit({event: "result", result: {status: "SUCCESS", usage,
    denied_actions: outcome === "denied" ? [{action: "execute_url", display_name: "navigate"}] : undefined
  }});
});
`,
    { mode: 0o700 },
  );
  const [fixture] = await selectComparisonFixtures("gitea/areas/labels");
  const reportDirectory = path.join(directory, "report");
  const input = [
    "--agent",
    outcome === "e2e-model-only"
      ? "antigravity-e2e"
      : outcome === "delegate"
        ? "antigravity-agent-browser"
        : "antigravity-playwright-mcp",
    "--browser",
    "local",
    "--prevent-cheating",
  ];
  const selection = selectFullAppAgent(parseFullAppOptions(input), {});
  const definition = await selection.create();
  const agent = await definition.create(
    {
      fixture,
      targetUrl: new URL("https://fixture.test"),
      reportDirectory,
      runDirectory: path.join(directory, "run"),
    },
    signal,
  );
  const run = await runAgent({
    agent,
    signal,
    message: "Test labels",
    timeLimitMs: 5000,
  });
  return {
    run,
    scratch,
    selection,
    reportDirectory,
    runDirectory: path.join(directory, "run"),
  };
}

test("Antigravity preserves screenshots and truncated tool output but excludes private logs", async (t) => {
  const { runDirectory } = await runWithCli(t, "report");
  const saved = path.join(runDirectory, "antigravity-artifacts");
  assert.deepEqual((await readdir(saved).catch(() => [])).sort(), [
    ".system_generated",
    "labels.png",
  ]);
  assert.equal(
    await readFile(
      path.join(saved, ".system_generated/steps/2/output.txt"),
      "utf8",
    ),
    "full tool output",
  );
});

test("Antigravity reports through MCP and the grader reads the saved result and cumulative bill", async (t) => {
  const { run, selection, reportDirectory } = await runWithCli(t, "report");
  assert.deepEqual(run.errors, []);
  assert.equal(run.stopReason, "completed");
  assert.equal(run.results?.sessionId, "session");
  await writeFile(
    path.join(reportDirectory, "duration.json"),
    JSON.stringify({ duration: run.duration }),
  );
  const saved = await selection.reader.getReport(reportDirectory);
  const { bugs } = JSON.parse(
    await readFile(
      path.join(reportDirectory, "accepted-findings.json"),
      "utf8",
    ),
  );
  assert.equal(bugs[0].id, "@session:1");
  assert.equal(saved.bugs[0]?.name, "Label");
  assert.equal(saved.bugs[0]?.actual.length, 543);
  assert.equal(saved.costComplete, true);
  // CLI inputs exclude cache reads, outputs include thinking, and result is cumulative.
  assert.equal(saved.costUsd, 0.0048);
  assert.match(
    await readFile(path.join(reportDirectory, "transcript.jsonl"), "utf8"),
    /gemini-4-neon-medium/,
  );
});

test("a successful CLI exit after a denied action is a failed eval", async (t) => {
  const { run } = await runWithCli(t, "denied");
  assert.equal(run.stopReason, "failed");
  assert.match(String(run.errors[0]), /denied/i);
});

test("a child can visit the fixture and its tokens are counted once alongside the parent", async (t) => {
  const { run, reportDirectory } = await runWithCli(t, "delegate");
  assert.deepEqual(run.errors, []);
  assert.equal(run.stopReason, "completed");
  // One parent call and three child calls, including the one after a truncated message.
  assert.equal(run.results?.costUsd, 0.0192);
  const bill = JSON.parse(
    await readFile(path.join(reportDirectory, "cost.json"), "utf8"),
  );
  assert.equal(bill.costComplete, true);
  const trace = await readFile(
    path.join(reportDirectory, "subagents/worker.jsonl"),
    "utf8",
  );
  assert.match(trace, /agent-browser open/);
  assert.doesNotMatch(trace, /private planner text/);
});

test("missing child usage leaves a successful parent bill incomplete", async (t) => {
  const { run, reportDirectory } = await runWithCli(t, "child-missing");
  assert.equal(run.stopReason, "completed");
  const bill = JSON.parse(
    await readFile(path.join(reportDirectory, "cost.json"), "utf8"),
  );
  assert.equal(bill.costComplete, false);
});

test("submitting a report without visiting the fixture fails the eval", async (t) => {
  const { run } = await runWithCli(t, "no-browser");
  assert.equal(run.stopReason, "failed");
  assert.match(String(run.errors[0]), /playwright-mcp/);
});

test("a navigation redirected off the fixture cannot establish a successful visit", async (t) => {
  const { run } = await runWithCli(t, "redirect");
  assert.equal(run.stopReason, "failed");
  assert.match(String(run.errors[0]), /playwright-mcp/);
});

test("a billed e2e model call without a fixture visit fails the eval", async (t) => {
  const { run } = await runWithCli(t, "e2e-model-only");
  assert.equal(run.stopReason, "failed");
  assert.match(
    String(run.errors[0]),
    /No successful fixture interaction with e2e/,
  );
});

test(
  "e2e shell children share the agent's private /tmp and leave host files untouched",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { runDirectory, scratch } = await runWithCli(t, "e2e-model-only");
    assert.equal(
      await readFile(
        path.join(runDirectory, "e2e-model-calls.jsonl.observed"),
        "utf8",
      ),
      "trial\n",
    );
    assert.equal(await readFile(scratch, "utf8"), "host");
  },
);

test("cancellation while the reporting server binds closes the listener", async (t) => {
  const controller = new AbortController();
  const listen = Server.prototype.listen;
  let server: Server | undefined;
  t.after(() => {
    server?.close();
  });
  t.mock.method(
    Server.prototype,
    "listen",
    function (this: Server, ...args: unknown[]) {
      server = Reflect.apply(listen, this, args);
      controller.abort();
      return server;
    },
  );
  const { run } = await runWithCli(t, "report", controller.signal);
  assert.equal(run.stopReason, "cancelled");
  assert.equal(server?.listening, false);
});

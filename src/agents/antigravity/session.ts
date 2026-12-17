import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

import { E2E_VISIT_FILE } from "../../browser-tools/drivers/e2e/harness";
import { BrowserTool, SpawnAgent } from "../../browser-tools/testing-browser";
import { AgentContext } from "../types";
import { UsageSchema, price, readSubagent, visitedFixture } from "./subagents";

const ConversationId = z.string().regex(/^[\w-]+$/);
const EventSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("init"),
    conversation_id: ConversationId,
    init: z.object({ model: z.string() }),
  }),
  z.object({
    event: z.literal("step_update"),
    step_update: z.object({
      state: z.string(),
      tool_name: z.string().optional(),
      subagent_info: z
        .object({
          subagents: z
            .array(z.object({ conversation_id: ConversationId.optional() }))
            .nullish(),
        })
        .optional(),
      tool_info: z
        .object({
          parameters: z.record(z.string(), z.unknown()).optional(),
          output: z.string().optional(),
        })
        .optional(),
      usage: UsageSchema.optional(),
    }),
  }),
  z.object({
    event: z.literal("result"),
    result: z.object({
      status: z.string(),
      error: z.string().optional(),
      denied_actions: z.array(z.unknown()).optional(),
      usage: UsageSchema.optional(),
    }),
  }),
]);

export class AntigravitySession {
  id?: string;
  readonly subagents = new Set<string>();
  private children: Awaited<ReturnType<typeof readSubagent>>[] = [];
  private home: string;
  private child: ChildProcessWithoutNullStreams;
  private exit: Promise<number | null>;
  private stderr = "";
  private usage: z.infer<typeof UsageSchema> | undefined;
  private complete = false;

  constructor(
    private model: string,
    private workspace: string,
    env: NodeJS.ProcessEnv & { HOME: string },
    brief: string,
    unsandboxedShell: boolean,
    spawnAgent: SpawnAgent = spawn,
  ) {
    this.home = env.HOME;
    this.child = spawnAgent(
      "agy",
      [
        "--agent",
        "qa-bench",
        // The CLI drivers need unattended shell and file access, including
        // e2e's symlinked packages. Playwright MCP keeps its scoped permissions.
        ...(unsandboxedShell ? ["--dangerously-skip-permissions"] : []),
        "--model",
        `${model}-medium`,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
      ],
      {
        cwd: workspace,
        env,
        detached: process.platform !== "win32",
      },
    );
    this.exit = new Promise((resolve) => this.child.once("close", resolve));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (text: string) => {
      this.stderr = (this.stderr + text).slice(-4000);
    });
    this.child.on("error", (err) => {
      this.stderr = err.message;
    });
    this.child.stdin.on("error", (err) => {
      this.stderr = err.message;
    });
    // Keep the brief (including fixture credentials) out of the command line.
    this.child.stdin.end(
      JSON.stringify({ event: "user", message: { content: brief } }) + "\n",
    );
  }

  async observe(context: AgentContext, tool: BrowserTool, host: string) {
    const file = await open(
      path.join(context.reportDirectory, "transcript.jsonl"),
      "w",
      0o600,
    );
    const lines = createInterface({ input: this.child.stdout });
    let success = false;
    let failure: Error | undefined;
    let visited = false;
    try {
      for await (const line of lines) {
        await file.write(line + "\n");
        const message = EventSchema.parse(JSON.parse(line));
        if (message.event === "init") {
          this.id = message.conversation_id;
          if (message.init.model !== `${this.model}-medium`)
            throw new Error(
              `Unexpected Antigravity model: ${message.init.model}`,
            );
          process.stdout.write(
            `${context.fixture.name}: Antigravity session ${this.id} (${message.init.model})\n`,
          );
        } else if (message.event === "step_update") {
          const { state, tool_name, tool_info, usage } = message.step_update;
          for (const child of message.step_update.subagent_info?.subagents ??
            [])
            if (child.conversation_id && child.conversation_id !== this.id)
              this.subagents.add(child.conversation_id);
          if (state !== "DONE") continue;
          const params = tool_info?.parameters;
          const output = tool_info?.output ?? "";
          const toolName =
            tool_name === "call_mcp_tool" &&
            typeof params?.ToolName === "string"
              ? params.ToolName
              : tool_name;
          if (toolName)
            process.stdout.write(`${context.fixture.name}: ${toolName}\n`);
          visited ||= visitedFixture(tool, host, toolName, params, output);
          if (usage) {
            // Preserve completed requests even when the deadline cuts off a turn.
            this.usage ??= {
              input_tokens: 0,
              cache_read_tokens: 0,
              output_tokens: 0,
            };
            this.usage.input_tokens += usage.input_tokens;
            this.usage.cache_read_tokens += usage.cache_read_tokens;
            this.usage.output_tokens += usage.output_tokens;
          }
        } else {
          const { status, error, usage, denied_actions } = message.result;
          // The final usage replaces, rather than adds to, per-step usage.
          if (usage) this.usage = usage;
          this.complete = !!usage;
          // Collect child logs and usage even if the parent ended in error.
          if (status !== "SUCCESS")
            failure = new Error(
              `Antigravity ${status}: ${error || "no response"}`,
            );
          // Headless agy can return SUCCESS even when a permission prompt
          // stopped the turn before the agent could test anything.
          else if (denied_actions?.length)
            failure = new Error(
              "Antigravity stopped on a denied action. See transcript.jsonl.",
            );
          else success = true;
        }
      }
      const code = await this.exit;
      this.children = await Promise.all(
        Array.from(this.subagents, (id) =>
          readSubagent(this.home, context.reportDirectory, id, tool, host),
        ),
      );
      visited ||= this.children.some((child) => child.visited);
      if (failure) throw failure;
      if (code !== 0 || !success || !this.id)
        throw new Error(
          `Antigravity exited without a successful result (${code}): ${this.stderr.trim()}`,
        );
      if (tool === "e2e") {
        const pageHost = await readFile(
          path.join(this.workspace, E2E_VISIT_FILE),
          "utf8",
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        visited = pageHost === host;
      }
      if (!visited)
        throw new Error(
          `No successful fixture interaction with ${tool}. See transcript.jsonl.`,
        );
    } finally {
      lines.close();
      await file.close();
    }
  }

  cost() {
    const { usage } = this;
    // agy separates cached tokens from inputs and includes thinking in outputs.
    const parent = usage && price(this.model, usage);
    if (!parent) return { cost: null, complete: false };
    const estimatedUsd = this.children.reduce(
      (sum, child) => sum + (child.estimatedUsd ?? 0),
      parent,
    );
    return {
      cost: {
        model: this.model,
        usage,
        estimatedUsd,
        ...(this.children.length ? { subagents: this.children } : {}),
      },
      complete: this.complete && this.children.every((child) => child.complete),
    };
  }

  async stop() {
    const { child } = this;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "ESRCH"))
          throw err;
      }
    };
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), 1000);
    try {
      await this.exit;
    } finally {
      clearTimeout(timer);
      kill("SIGKILL");
    }
  }
}

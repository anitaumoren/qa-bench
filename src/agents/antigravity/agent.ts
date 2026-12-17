import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { DISABLED_BROWSER_TOOL } from "../../browser-tools/drivers/playwright-mcp";
import {
  BrowserTool,
  PreparedBrowser,
} from "../../browser-tools/testing-browser";
import { writeJson } from "../../shared/json-file";
import { CodingAgent } from "../coding-agent";
import {
  ANTIGRAVITY_MODELS,
  AgentExecution,
  AntigravityModel,
  Browser,
  EvalAgentDefinition,
  GeminiEnvironment,
} from "../types";
import { startReporting } from "./reporting";
import { AntigravitySession } from "./session";

// agy puts large tool results behind file:// links in the transcript. Preserve
// just those steps and user-facing screenshots before removing its private home.
async function saveArtifacts(home: string, id: string, destination: string) {
  const source = path.join(home, ".gemini/antigravity-cli/brain", id);
  if (!existsSync(source)) return;
  await cp(source, destination, {
    recursive: true,
    async filter(entry) {
      const relative = path.relative(source, entry).split(path.sep).join("/");
      const info = await lstat(entry);
      if (info.isDirectory())
        return (
          !relative ||
          /^\.system_generated(?:\/steps(?:\/\d+)?)?$/.test(relative)
        );
      return (
        info.isFile() &&
        (/^[^/]+\.(?:png|jpe?g|webp)$/i.test(relative) ||
          /^\.system_generated\/steps\/\d+\/(?:output\.txt|media_\d+\.(?:png|jpe?g|webp))$/.test(
            relative,
          ))
      );
    },
  });
}

// agy uses an isolated HOME. Keep e2e's Playwright-managed FFmpeg and
// Chromium discoverable there, including when Chromium itself is remote.
function playwrightBrowsersPath() {
  const configured = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (configured)
    return configured === "0" ? configured : path.resolve(configured);
  const cache =
    process.platform === "darwin"
      ? path.join(homedir(), "Library", "Caches")
      : process.platform === "win32"
        ? process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local")
        : process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(cache, "ms-playwright");
}

class AntigravityAgent extends CodingAgent {
  static family = "antigravity" as const;
  static apiKey = "GEMINI_API_KEY";
  static skillOwner = ".agents" as const;
  static e2eProvider = "google" as const;
  protected findingsToolPrefix = "mcp_reporting_";
  private startup?: Promise<AgentExecution>;
  private home?: string;
  private reporting?: Awaited<ReturnType<typeof startReporting>>;
  private session?: AntigravitySession;
  private completion?: Promise<void>;

  static override async validate() {
    try {
      await promisify(execFile)("agy", ["--version"], { timeout: 10_000 });
    } catch (cause) {
      throw new Error(
        "Install Google Antigravity CLI (agy) on PATH before running the benchmark.",
        { cause },
      );
    }
  }

  override start(...args: Parameters<CodingAgent["start"]>) {
    this.startup = super.start(...args);
    return this.startup;
  }

  protected async launch(
    brief: string,
    setup: PreparedBrowser,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const host = this.context.targetUrl?.host;
    if (!host) throw new Error("Agent fixture URL is missing.");
    // Keep credentials and customization separate from the archived browser workspace.
    this.home = await mkdtemp(path.join(tmpdir(), "qa-bench-agy-"));
    this.reporting = await startReporting(this.findings, setup.playwright);
    const config = path.join(this.home, ".gemini/config");
    const { playwright } = this.reporting;
    const driver = playwright ? undefined : this.browser.options.tool;
    const delegate = setup.subagents !== false;
    const tools = [
      "read_file",
      "manage_task",
      "update_steps",
      ...(driver ? ["run_command"] : []),
      ...(driver === "e2e" ? ["write_file", "edit_file"] : []),
      ...(this.browser.options.preventCheating ? [] : ["search_web"]),
    ];
    const profile = (main: boolean) =>
      [
        "---",
        `name: ${main ? "qa-bench" : "qa-worker"}`,
        "description: QA Bench",
        `mainAgent: ${main}`,
        `subagent: ${!main}`,
        ...(!main ? ["inheritMcp: true"] : []),
        "tools:",
        ...tools.map((tool) => `  - ${tool}`),
        ...(main && delegate
          ? ["  - invoke_subagent", "  - manage_subagents", "  - send_message"]
          : []),
        "---",
        "",
      ].join("\n");
    await mkdir(path.join(config, "agents"), { recursive: true });
    await Promise.all([
      writeFile(path.join(config, "agents/qa-bench.md"), profile(true)),
      delegate &&
        writeFile(path.join(config, "agents/qa-worker.md"), profile(false)),
      writeJson(path.join(this.home, ".gemini/antigravity-cli/settings.json"), {
        modelProvider: "gemini",
        agentMode: "",
        trustedWorkspaces: [this.workspace],
        permissions: {
          allow: [
            "mcp(reporting/*)",
            ...(playwright
              ? ["mcp(playwright/*)", `read_file(${this.browser.artifacts})`]
              : []),
            // agy checks navigation destinations even for third-party MCP tools.
            ...(playwright ? [`execute_url(${host})`] : []),
          ],
          deny: ["read_url(*)", `mcp(playwright/${DISABLED_BROWSER_TOOL})`],
        },
      }),
      writeJson(path.join(config, "mcp_config.json"), {
        mcpServers: {
          reporting: this.reporting.config,
          playwright,
        },
      }),
      // stream-json queues follow-ups behind the entire running turn. Inject
      // the budget reminder once, before its next model request instead.
      writeJson(path.join(config, "hooks.json"), {
        reminder: {
          // Stop fires per conversation. Release a finished worker's paid
          // browser now. A later message can wake it with a fresh browser.
          Stop:
            playwright && delegate
              ? [
                  {
                    type: "command",
                    command: `node -e '
              const fs = require("node:fs");
              const { conversationId, rootConversationId } = JSON.parse(fs.readFileSync(0, "utf8"));
              if (rootConversationId && conversationId !== rootConversationId) {
                const { playwright } = require(process.env.HOME + "/.gemini/config/mcp_config.json").mcpServers;
                fetch(playwright.serverUrl, {
                  method: "DELETE",
                  headers: { ...playwright.headers, "X-Conversation-Id": conversationId },
                  signal: AbortSignal.timeout(3000)
                }).then(() => console.log("{}"));
              } else console.log("{}");
            '`,
                  },
                ]
              : undefined,
          PreInvocation: [
            {
              type: "command",
              command: `if [ -f "$HOME/reminder.json" ]; then node -e '
                  const fs = require("node:fs");
                  const { conversationId, rootConversationId } = JSON.parse(fs.readFileSync(0, "utf8"));
                  if (rootConversationId && conversationId !== rootConversationId) console.log("{}");
                  else {
                    const file = process.env.HOME + "/reminder.json";
                    console.log(fs.readFileSync(file, "utf8"));
                    fs.unlinkSync(file);
                  }
                '; else echo '{}'; fi`,
            },
          ],
        },
      }),
    ]);
    signal.throwIfAborted();
    this.session = new AntigravitySession(
      this.model,
      this.workspace,
      {
        PATH: process.env.PATH,
        ...setup.env,
        HOME: this.home,
        ...(driver === "e2e"
          ? { PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath() }
          : {}),
        GEMINI_API_KEY: this.modelEnv.GEMINI_API_KEY,
        GOOGLE_GEMINI_BASE_URL: this.modelEnv.GOOGLE_GEMINI_BASE_URL,
        DO_NOT_TRACK: "1",
      },
      brief,
      setup.unsandboxedShell,
      setup.spawnAgent,
    );
    this.completion = this.session.observe(
      this.context,
      this.browser.options.tool,
      host,
    );
    return { completion: this.completion };
  }

  async send(message: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.home) throw new Error("Antigravity session did not start.");
    await writeJson(path.join(this.home, "reminder.json"), {
      injectSteps: [{ userMessage: message }],
    });
  }

  protected async stop() {
    // Cancellation can race workspace creation or the reporting server binding.
    // Wait for startup to hand off its resources, never for the running turn.
    await this.startup?.catch(() => {});
    try {
      await this.session?.stop();
      await this.completion?.catch(() => {});
      this.sessionId = this.session?.id;
      const home = this.home;
      if (home && this.sessionId && this.session) {
        const destination = path.join(
          this.context.runDirectory,
          "antigravity-artifacts",
        );
        await mkdir(destination, { recursive: true });
        await Promise.all([
          saveArtifacts(home, this.sessionId, destination),
          ...Array.from(this.session.subagents, (id) =>
            saveArtifacts(home, id, path.join(destination, id)),
          ),
        ]);
      }
    } finally {
      await Promise.all([
        this.reporting?.close(),
        this.home &&
          rm(this.home, { recursive: true, force: true, maxRetries: 3 }),
      ]);
    }
  }

  protected async modelCost() {
    return this.session?.cost() ?? { cost: null, complete: false };
  }
}

export function antigravityAgent(
  browser: Browser,
  browserTool: BrowserTool,
  model: AntigravityModel = ANTIGRAVITY_MODELS[0],
  preventCheating = false,
  recordBugs = false,
  gemini?: GeminiEnvironment,
): EvalAgentDefinition {
  const definition = AntigravityAgent.definition(
    browser,
    browserTool,
    model,
    preventCheating,
    recordBugs,
    gemini,
  );
  return {
    ...definition,
    config: { ...definition.config, effort: "medium" },
  };
}

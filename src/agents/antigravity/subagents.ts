import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

import { BrowserTool } from "../../browser-tools/testing-browser";
import { googlePrices } from "../model-pricing";

export const UsageSchema = z.object({
  input_tokens: z.number().nonnegative(),
  cache_read_tokens: z.number().nonnegative(),
  output_tokens: z.number().nonnegative(),
});

export function price(model: string, usage: z.infer<typeof UsageSchema>) {
  const rate = googlePrices[model];
  if (!rate) return null;
  return (
    (usage.input_tokens * rate.input +
      usage.cache_read_tokens * rate.cachedInput +
      usage.output_tokens * rate.output) /
    1_000_000
  );
}

// Navigation output also echoes the requested URL on redirects. Check the
// resulting page, including the port, for either the parent or a child.
export function visitedFixture(
  tool: BrowserTool,
  host: string,
  name: string | undefined,
  params: Record<string, unknown> | undefined,
  output: string,
) {
  if (
    tool === "playwright-mcp" &&
    params?.ServerName === "playwright" &&
    name === "browser_navigate"
  ) {
    const page = output.match(/^- Page URL: (\S+)/m)?.[1];
    return (
      !!page && URL.parse(page)?.host === host && !/^### Error/m.test(output)
    );
  }
  if (
    tool === "agent-browser" &&
    name === "run_command" &&
    typeof params?.CommandLine === "string" &&
    /\bagent-browser\b/.test(params.CommandLine) &&
    output.includes("Command exited with code 0.")
  ) {
    for (const [, page] of output.matchAll(
      /(?:^[ \t]*|"url":\s*")(https?:\/\/[^\s"]+)/gm,
    ))
      if (URL.parse(page)?.host === host) return true;
  }
  return false;
}

const Step = UsageSchema.partial().extend({
  type: z.string(),
  status: z.string(),
  step_index: z.number().optional(),
  model: z.string().optional(),
  tool_calls: z
    .array(
      z.object({
        name: z.string(),
        args: z.record(z.string(), z.string()).optional(),
      }),
    )
    .optional(),
  content: z.string().optional(),
});

// agy streams only the parent. The per-conversation log has the child's tool
// calls, results and incremental token counts. Never archive planner text.
export async function readSubagent(
  home: string,
  report: string,
  id: string,
  tool: BrowserTool,
  host: string,
) {
  const source = path.join(
    home,
    ".gemini/antigravity-cli/brain",
    id,
    ".system_generated/logs/transcript.jsonl",
  );
  const directory = path.join(report, "subagents");
  await mkdir(directory, { recursive: true });
  const file = await open(path.join(directory, id + ".jsonl"), "w", 0o600);
  let calls: NonNullable<z.infer<typeof Step>["tool_calls"]> = [];
  let visited = false;
  let complete = true;
  let estimatedUsd: number | null = null;
  try {
    const lines = createInterface({ input: createReadStream(source) });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const { content, ...step } = Step.parse(JSON.parse(line));
      if (step.type === "PLANNER_RESPONSE") {
        await file.write(JSON.stringify(step) + "\n");
        calls = step.tool_calls ?? [];
        const usage = UsageSchema.safeParse(step);
        const model = step.model?.replace(
          /-(?:none|low|medium|high|xhigh|max)$/,
          "",
        );
        const cost = model && usage.success ? price(model, usage.data) : null;
        if (cost === null) complete = false;
        else estimatedUsd = (estimatedUsd ?? 0) + cost;
      } else if (step.type === "GENERIC") {
        await file.write(JSON.stringify({ ...step, content }) + "\n");
        const call = calls.shift();
        if (!call || step.status !== "DONE" || visited) continue;
        // Long arguments (including send_message) can be truncated mid-JSON.
        // Decode only the fields needed for a visit. Never lose later usage.
        const field = (key: string) => {
          const raw = call.args?.[key];
          if (!raw) return;
          try {
            const value: unknown = JSON.parse(raw);
            return typeof value === "string" ? value : undefined;
          } catch {
            return;
          }
        };
        visited ||= visitedFixture(
          tool,
          host,
          call.name === "call_mcp_tool" ? field("ToolName") : call.name,
          {
            CommandLine: field("CommandLine"),
            ServerName: field("ServerName"),
          },
          content ?? "",
        );
      }
    }
  } catch {
    // A forced shutdown can leave a partial log. Keep the known charges.
    complete = false;
  } finally {
    await file.close();
  }
  return {
    id,
    estimatedUsd,
    complete: complete && estimatedUsd !== null,
    visited,
  };
}

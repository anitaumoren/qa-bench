import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { z } from "zod";

import { DISABLED_BROWSER_TOOL } from "../../browser-tools/drivers/playwright-mcp";
import { PreparedBrowser } from "../../browser-tools/testing-browser";
import { BrowserProxy } from "../claude/browser-proxy";
import { FINDINGS_TOOLS, FindingsStore } from "../codex/findings-store";
import { reportFinding } from "../report-finding";

const RequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
const CallSchema = z.object({
  name: z.string(),
  arguments: z.unknown().optional(),
  _meta: z.object({
    "antigravity.google/conversation_id": z.string().min(1),
    "antigravity.google/parent_conversation_id": z.string().optional(),
  }),
});

export async function startReporting(
  store: FindingsStore,
  playwright?: PreparedBrowser["playwright"],
) {
  const authorization = `Bearer ${randomUUID()}`;
  // agy shares one MCP connection across conversations. Use the same per-agent
  // Playwright processes as Claude, keyed by agy's native conversation metadata.
  const browsers =
    playwright &&
    new BrowserProxy({
      ...playwright,
      env: {
        PATH: process.env.PATH || "",
        HOME: process.env.HOME || "",
        ...playwright.env,
      },
      disabledTools: [DISABLED_BROWSER_TOOL],
    });
  const server = createServer(async (request, response) => {
    const browser = request.url === "/playwright" ? browsers : undefined;
    if (
      (!browser && request.url !== "/mcp") ||
      request.headers.authorization !== authorization
    ) {
      response.writeHead(404).end();
      return;
    }
    if (browser && request.method === "DELETE") {
      const id = request.headers["x-conversation-id"];
      if (typeof id !== "string" || !id || id === "parent") {
        response.writeHead(400).end();
        return;
      }
      try {
        await browser.release(id);
        response.writeHead(204).end();
      } catch {
        response.writeHead(500).end();
      }
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    try {
      const { id, method, params } = RequestSchema.parse(await json(request));
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const reply = (message: object) =>
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, ...message }));
      switch (method) {
        case "initialize":
          reply({
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: {
                name: browser ? "playwright" : "reporting",
                version: "1.0.0",
              },
            },
          });
          break;
        case "ping":
          reply({ result: {} });
          break;
        case "tools/list":
          reply({
            result: {
              tools: browser
                ? await browser.listTools()
                : FINDINGS_TOOLS.map(({ type: _, ...tool }) => tool),
            },
          });
          break;
        case "tools/call":
          try {
            const call = CallSchema.parse(params);
            const agent = call._meta["antigravity.google/conversation_id"];
            if (browser) {
              const child =
                call._meta["antigravity.google/parent_conversation_id"];
              reply({
                result: await browser.callTool(call, child ? agent : undefined),
              });
              break;
            }
            const text = await reportFinding(
              store,
              agent,
              call.name,
              call.arguments,
            );
            reply({ result: { content: [{ type: "text", text }] } });
          } catch (error) {
            reply({
              result: {
                isError: true,
                content: [{ type: "text", text: String(error) }],
              },
            });
          }
          break;
        default:
          reply({ error: { code: -32601, message: "Method not found" } });
      }
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing Antigravity reporting address.");
  const headers = { Authorization: authorization };
  return {
    playwright: browsers && {
      serverUrl: `http://127.0.0.1:${address.port}/playwright`,
      headers,
    },
    config: {
      serverUrl: `http://127.0.0.1:${address.port}/mcp`,
      headers,
      tools: Object.fromEntries(
        FINDINGS_TOOLS.map(({ name }) => [name, { eager: true }]),
      ),
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await Promise.all([closed, browsers?.close()]);
    },
  };
}

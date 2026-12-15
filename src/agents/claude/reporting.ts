import { FindingsStore } from "../codex/findings-store";
import { reportFinding } from "../report-finding";

export function claudeReporting(store: FindingsStore) {
  // Match concurrent MCP requests to their PreToolUse hook, just as the browser proxy does.
  const callers = new Map<string, string>();
  return {
    assign(toolUseId: string, agentId?: string) {
      callers.set(toolUseId, agentId ?? "parent");
    },
    callTool(call: {
      name: string;
      arguments?: unknown;
      _meta?: { "claudecode/toolUseId"?: string };
    }) {
      const id = call._meta?.["claudecode/toolUseId"];
      const caller = id && callers.get(id);
      if (!id || !caller) throw new Error("Missing Claude reporting caller.");
      callers.delete(id);
      return reportFinding(store, caller, call.name, call.arguments);
    },
  };
}

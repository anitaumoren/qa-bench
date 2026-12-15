import { z } from "zod";

import { FindingScope, FindingsStore } from "./codex/findings-store";

const FindingId = z
  .object({ id: z.string().min(1), scope: FindingScope })
  .passthrough();

/** Local IDs belong to one agent. Report IDs can be shared for corrections and retractions. */
export async function reportFinding(
  store: FindingsStore,
  caller: string,
  tool: string,
  args: unknown,
) {
  if (tool !== "submit_bug" && tool !== "remove_bug") {
    await store.handleTool(tool, args);
    return "Saved.";
  }
  const { id, scope, ...rest } = FindingId.parse(args);
  const shared = scope === "report";
  const reportId = shared ? id : `@${encodeURIComponent(caller)}:${id}`;
  await store.handleTool(
    tool,
    { ...rest, id: reportId },
    { requireExisting: shared },
  );
  return tool === "submit_bug"
    ? `Saved. Use scope "report" with this ID for corrections or retractions. Report ID: ${reportId}`
    : "Saved.";
}

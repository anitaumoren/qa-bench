import { GeminiEnvironment, isAntigravityAgent } from "../../agents/types";
import { ExtraAgents } from "./agent";
import { gradeFullAppEval } from "./grade";
import { FullAppDefaults, parseFullAppOptions } from "./options";
import { runFullAppEval } from "./run";

export type FullAppCliOptions = FullAppDefaults & {
  agents?: ExtraAgents;
  /** Optional caller-managed Gemini endpoint, shared by agents for this run. */
  connectGemini?: () => Promise<
    (AsyncDisposable & { env: GeminiEnvironment }) | undefined
  >;
};

/** Runs, or with --grade-only regrades, a full-app eval from command-line arguments. */
export async function runFullAppCli(
  args: string[],
  { agents = {}, connectGemini, ...defaults }: FullAppCliOptions = {},
): Promise<void> {
  const options = parseFullAppOptions(args, defaults, Object.keys(agents));
  if (options.gradeOnly) {
    await gradeFullAppEval(options, agents);
  } else {
    await using gemini = isAntigravityAgent(options.agent)
      ? await connectGemini?.()
      : undefined;
    await runFullAppEval({ ...options, gemini: gemini?.env }, agents);
  }
}

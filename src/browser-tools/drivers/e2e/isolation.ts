import { spawn } from "node:child_process";
import path from "node:path";

import { runCommand } from "../../../shared/command";
import type { SpawnAgent } from "../../testing-browser";

// Agents write to literal /tmp paths, ignoring TMPDIR. Keep only this
// trial's existing directories visible across the mount and close the old
// directory handle before executing the agent. Mounts die with the namespace.
const script = `
exec 3</tmp
/usr/bin/mount -i -t tmpfs -o nodev,nosuid tmpfs /tmp
while [ "$1" != -- ]; do
  /usr/bin/mkdir -p -- "$1"
  /usr/bin/mount -i --no-canonicalize --bind "/proc/self/fd/3/\${1#/tmp/}" "$1"
  shift
done
exec 3<&-
shift
export TMPDIR=/tmp TMP=/tmp TEMP=/tmp
exec /usr/bin/setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"
`;

function args(directories: string[], processes: string[]) {
  return [
    "--map-current-user",
    "--mount",
    "--keep-caps",
    ...processes,
    "/bin/sh",
    "-ec",
    script,
    "qa-bench-e2e",
    ...directories
      .map((dir) => path.resolve(dir))
      .filter((dir) => dir.startsWith("/tmp/")),
    "--",
  ];
}

// Some containers allow private mounts but disallow remounting /proc.
// Probe before launching anything that could interact with the fixture.
async function probe() {
  const processes = ["--pid", "--fork", "--kill-child", "--mount-proc"];
  const check = (flags: string[]) =>
    runCommand("/usr/bin/unshare", [...args([], flags), "/bin/true"], {});
  try {
    await check(processes);
    return processes;
  } catch {
    // Both paths require a private /tmp. Propagate any failure here.
    await check([]);
    process.stderr.write(
      "e2e will use a private /tmp with the host process list.\n",
    );
    return [];
  }
}

let capability: Promise<string[]> | undefined;

export async function validateIsolation(): Promise<string[]> {
  if (process.platform !== "linux") {
    process.stderr.write(
      "e2e has no private /tmp on this platform. Use a separate VM or container per trial.\n",
    );
    return [];
  }
  if (import.meta.dirname.startsWith("/tmp/")) {
    throw new Error(
      "Run e2e from a checkout outside /tmp so the agent can load its dependencies.",
    );
  }
  return (capability ??= probe());
}

export async function isolatedAgent(
  workspace: string,
  runDirectory: string,
): Promise<SpawnAgent> {
  if (process.platform !== "linux") return spawn;
  const processes = await validateIsolation();
  return (command, argv, options) => {
    // Antigravity uses a separate temporary HOME for its configuration.
    const dirs = [workspace, runDirectory];
    if (options.env?.HOME) dirs.push(options.env.HOME);
    return spawn(
      "/usr/bin/unshare",
      [...args(dirs, processes), command, ...argv],
      options,
    );
  };
}

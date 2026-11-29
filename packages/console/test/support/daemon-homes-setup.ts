import { finishDaemonHomes, isolateDaemonHomes, leakMessage } from "../../../../scripts/daemon-homes.mjs";

/**
 * vitest globalSetup: every daemon a test starts (in-process supervisors, real `serve`) registers its home in a temp
 * registry, never the owner's `~/.viewport/daemon-homes`. The run fails if anything appeared there anyway.
 */
export default function setup(): () => void {
  isolateDaemonHomes();
  return () => {
    const leaked = finishDaemonHomes();
    if (leaked.length > 0) throw new Error(leakMessage(leaked));
  };
}

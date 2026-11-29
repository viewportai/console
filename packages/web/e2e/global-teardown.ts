import { finishDaemonHomes, leakMessage } from "../../../scripts/daemon-homes.mjs";

/** After the run: remove the temp daemon-home registry, and fail if a fixture daemon wrote to the real one. */
export default async function globalTeardown() {
  const leaked = finishDaemonHomes();
  if (leaked.length > 0) throw new Error(leakMessage(leaked));
}

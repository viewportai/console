/** Console's Node floor: node:sqlite is unflagged from 22.13. No imports, so the CLI can check before loading it. */
export const NODE_FLOOR = "22.13";

/** The message to print when `version` is too old for Console, else undefined. */
export function nodeTooOld(version: string): string | undefined {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major < 22 || (major === 22 && minor < 13)
    ? `Console needs Node ${NODE_FLOOR} or later for node:sqlite; you have ${version}`
    : undefined;
}

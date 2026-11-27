import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import { forgetKeychain, type KeyringEntry } from "../src/store/identity.js";

/** A throwaway --home leaves its keys in the OS keychain after `rm -rf`; `forget` removes them, never files. */
describe("forgetting a home's keychain entries", () => {
  it("removes the identity and review key entries for that home only", async () => {
    const store = new Map<string, string>([
      ["viewport-console|/tmp/a", "id"],
      ["viewport-console-review|/tmp/a", "rk"],
      ["viewport-console|/tmp/b", "other"],
    ]);
    const open = async (service: string, account: string): Promise<KeyringEntry> => {
      const key = `${service}|${account}`;
      return {
        getPassword: async () => store.get(key) ?? null,
        setPassword: async (v) => void store.set(key, v),
        deletePassword: async () => store.delete(key),
      };
    };
    expect(await forgetKeychain("/tmp/a", open)).toEqual(["viewport-console", "viewport-console-review"]);
    expect([...store.keys()]).toEqual(["viewport-console|/tmp/b"]);
    expect(await forgetKeychain("/tmp/a", open)).toEqual([]);
    expect(await forgetKeychain("/tmp/a", async () => undefined)).toEqual([]);
  });

  it("needs an explicit --home, refuses a running home, and leaves files alone", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => errors.push(l), env: {}, cwd: os.homedir() };
    expect(await runCli(["forget"], io)).toBe(2);
    expect(errors[0]).toMatch(/explicit --home/);
    const home = fs.mkdtempSync(path.join(os.homedir(), ".vpc-forget-"));
    try {
      fs.writeFileSync(path.join(home, "server.json"), "{}");
      expect(await runCli(["--home", home, "forget"], io)).toBe(1);
      fs.rmSync(path.join(home, "server.json"));
      fs.writeFileSync(path.join(home, "console.db"), "");
      expect(await runCli(["--home", home, "forget"], io)).toBe(0);
      expect(lines.join("\n")).toMatch(/Files are left as they are/);
      expect(fs.existsSync(path.join(home, "console.db"))).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from "vitest";
import { nodeTooOld } from "../src/cli/node-version.js";

describe("the CLI's Node floor", () => {
  it("names the floor on older Nodes and lets 22.13 and newer through", () => {
    expect(nodeTooOld("22.12.0")).toBe("Console needs Node 22.13 or later for node:sqlite; you have 22.12.0");
    expect(nodeTooOld("20.18.1")).toMatch(/needs Node 22\.13 or later/);
    for (const ok of ["22.13.0", "22.22.2", "24.15.0", "25.0.0"]) expect(nodeTooOld(ok)).toBeUndefined();
  });
});

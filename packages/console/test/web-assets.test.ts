import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createConsole } from "../src/console.js";
import { memoryVault } from "../src/store/identity.js";

const web = fs.mkdtempSync(path.join(os.homedir(), ".vpc-web-"));
afterAll(() => fs.rmSync(web, { recursive: true, force: true }));

/** A rebuilt web UI removes old chunk names: a page still holding them must get a 404, never index.html. */
describe("serving the built web UI", () => {
  it("serves assets immutably, 404s missing files, and falls back to index.html only for routes", async () => {
    fs.mkdirSync(path.join(web, "assets"));
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>Console</title>");
    fs.writeFileSync(path.join(web, "assets", "SessionPage-new.js"), "export {};");
    fs.writeFileSync(path.join(web, "favicon.svg"), "<svg/>");
    const app = await createConsole({ home: false, env: {}, identityVault: memoryVault(), webRoot: web });
    try {
      const get = (p: string) => app.fetch(new Request(`http://127.0.0.1:7071${p}`));
      const chunk = await get("/assets/SessionPage-new.js");
      expect(chunk.status).toBe(200);
      expect(chunk.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(chunk.headers.get("content-type")).toMatch(/javascript/);

      for (const missing of ["/assets/SessionPage-CxF9_Cf-.js", "/assets/gone", "/assets/x/y.map", "/theme-boot.js"]) {
        const res = await get(missing);
        expect(res.status, missing).toBe(404);
        expect(res.headers.get("content-type"), missing).toMatch(/^text\/plain/);
        expect(res.headers.get("x-content-type-options"), missing).toBe("nosniff");
        expect(res.headers.get("cache-control"), missing).toBe("no-store");
      }

      // Client routes, including ids with dots: inbox keys, run ids, evals paths.
      for (const route of [
        "/",
        "/sessions/x/y",
        "/inbox",
        "/inbox/d.x.y",
        "/inbox/h.src.apr.b64",
        "/runs/hsrc_1/run.2026.json",
        "/evals/src_1/runs/evr_1/cases/refund.v2",
      ]) {
        const res = await get(route);
        expect(res.status, route).toBe(200);
        expect(res.headers.get("content-type"), route).toMatch(/^text\/html/);
        expect(res.headers.get("cache-control"), route).toBe("no-cache");
      }
      expect((await get("/favicon.svg")).headers.get("cache-control")).toBe("no-cache");
      expect((await get("/.env")).status).toBe(404);
    } finally {
      await app.close();
    }
  });
});

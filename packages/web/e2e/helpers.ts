import fs from "node:fs";
import { expect, type Page } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 7391);
export const CONTROL = `http://127.0.0.1:${PORT + 1}`;

/** The last lines of the fixture's own log (its errors and why it stopped). */
export function fixtureLogTail(lines = 40): string {
  const file = process.env.E2E_FIXTURE_LOG;
  if (!file || !fs.existsSync(file)) return "(no fixture log)";
  return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
}

/** Fail with the fixture's last words when its server is gone, instead of a vague timeout in the test. */
export async function assertFixtureAlive(): Promise<void> {
  try {
    const response = await fetch(`${CONTROL}/health`);
    if (response.ok) return;
    throw new Error(`status ${response.status}`);
  } catch (error) {
    throw new Error(
      `The e2e fixture server is not answering (${String(error)}). Its log ends with:\n${fixtureLogTail()}`,
    );
  }
}

export async function control<T = Record<string, unknown>>(path: string): Promise<T> {
  const response = await fetch(`${CONTROL}${path}`).catch(async (error) => {
    await assertFixtureAlive();
    throw error;
  });
  if (!response.ok) throw new Error(`control ${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

/** Record CSP violations and any script an XSS payload manages to run, from the first byte of every page. */
export async function watchPage(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && /Content Security Policy|Trusted Type/i.test(m.text())) errors.push(m.text());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  return {
    errors,
    async assertClean() {
      const csp = await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
      const xss = await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss);
      expect(csp, "CSP violations").toEqual([]);
      expect(xss, "an XSS payload ran").toBeUndefined();
      expect(errors, "page errors").toEqual([]);
    },
  };
}

/** Sign in with a fresh one-time link (DESIGN 3.5) and wait for the app. */
export async function signIn(page: Page, then?: string) {
  const { url } = await control<{ url: string }>("/link");
  await page.goto(url);
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole("navigation", { name: "Main" }).first()).toBeVisible();
  if (then) await page.goto(then);
}

/** Use a named token as the browser's bearer (scopes decide what the UI shows). */
export async function signInWithToken(page: Page, scopes: string, then = "/") {
  const { token } = await control<{ token: string }>(`/token?scopes=${scopes}`);
  await page.goto("/login");
  await page.evaluate((t) => localStorage.setItem("viewport.console.session", t), token);
  await page.goto(then);
}

export async function noHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `horizontal overflow on ${page.url()}`).toBeLessThanOrEqual(0);
}

/**
 * Open an inbox row by its text. The inbox shows at most six rows per source until "Show N more" is clicked, so a
 * row may be hidden behind its group's cap: expand the groups until the row is there.
 */
export async function openRow(page: Page, text: string) {
  const list = page.getByTestId("inbox-list");
  const row = list.getByText(text).first();
  await expect(async () => {
    if (!(await row.isVisible())) {
      for (const more of await list.getByRole("button", { name: /^Show \d+ more from/ }).all()) await more.click();
    }
    await expect(row).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await row.click();
}

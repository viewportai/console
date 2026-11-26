import { expect, type Page } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 7391);
export const CONTROL = `http://127.0.0.1:${PORT + 1}`;

export async function control<T = Record<string, unknown>>(path: string): Promise<T> {
  const response = await fetch(`${CONTROL}${path}`);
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

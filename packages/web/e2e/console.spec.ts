import { expect, test } from "@playwright/test";
import { control, noHorizontalOverflow, signIn, signInWithToken, watchPage } from "./helpers";

test("signs in with a one-time link: the token leaves the URL and lives in localStorage, no cookies", async ({
  page,
  context,
}) => {
  const w = await watchPage(page);
  const { url } = await control<{ url: string }>("/link");
  await page.goto(url);
  await expect(page).toHaveURL(/\/(inbox|sessions)$/);
  expect(page.url()).not.toContain("#");
  expect(await page.evaluate(() => localStorage.getItem("viewport.console.session"))).toMatch(/^vcs_/);
  expect(await context.cookies()).toEqual([]);
  // The link is single use.
  const second = await context.newPage();
  await second.goto(url);
  await expect(second.getByText("Sign in", { exact: true })).toBeVisible();
  await w.assertClean();
});

test("a signed-out browser lands on the sign-in page", async ({ page }) => {
  await page.goto("/sessions");
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText("viewport-console open")).toBeVisible();
});

test("sessions are live: a new session appears without a reload", async ({ page }) => {
  const w = await watchPage(page);
  await signIn(page, "/sessions");
  await expect(page.getByTestId("sessions-table").getByText("fix the build")).toBeVisible();
  const name = `live-${Date.now()}`;
  await control(`/shell?name=${name}`);
  await expect(page.getByTestId("sessions-table").getByText(name)).toBeVisible();
  await page.getByTestId("sessions-table").getByText("fix the build").click();
  await expect(page.getByTestId("conversation").getByText("All 42 tests pass. Publishing.")).toBeVisible();
  await expect(page.getByTestId("approval")).toBeVisible();
  await page.getByRole("tab", { name: /Events/ }).click();
  await expect(page.getByTestId("events")).toContainText("tool_call");
  await page.getByRole("tab", { name: "Timeline" }).click();
  await expect(page.getByTestId("timeline")).toContainText("Read");
  await w.assertClean();
});

test("answers a daemon approval from the inbox with the keyboard, and the receipt records it", async ({ page }) => {
  const w = await watchPage(page);
  const file = `src/e2e-answer-${Date.now()}.ts`;
  await control(`/agent?file=${encodeURIComponent(file)}`);
  await signIn(page, "/inbox");
  const row = page.getByTestId("inbox-list").getByText(file);
  await expect(row).toBeVisible();
  await row.click();
  const detail = page.getByTestId("inbox-detail");
  await expect(detail.getByTestId("args")).toContainText(file);
  await expect(page).toHaveTitle(/^\(\d+\) Inbox/);
  await page.getByLabel("Reason (optional, kept in the receipt)").fill("e2e approve");
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("a");
  await expect(page.locator('[data-armed="true"]')).toContainText("Approve");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("inbox-list").getByText(file)).toHaveCount(0);
  await page.goto("/receipts/console?kind=approval_response");
  await expect(page.getByTestId("receipts-table")).toContainText("console:local");
  await page.getByTestId("receipts-table").getByText("approval_response").first().click();
  await expect(page.getByTestId("canonical")).toContainText('"answer":"approve"');
  await page.goto("/receipts");
  await expect(page.getByTestId("chains")).toContainText("Verified");
  await w.assertClean();
});

test("Enter on a focused Deny never approves, even with Approve armed", async ({ page }) => {
  const file = `src/e2e-h1-${Date.now()}.ts`;
  await control(`/agent?file=${encodeURIComponent(file)}`);
  await signIn(page, "/inbox");
  await page.getByTestId("inbox-list").getByText(file).click();
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("a");
  await expect(page.locator('[data-armed="true"]')).toContainText("Approve");
  await page.getByRole("button", { name: /Deny/ }).focus();
  await expect(page.locator('[data-armed="true"]')).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("inbox-list").getByText(file)).toHaveCount(0);
  await page.goto("/inbox?view=recent");
  await page.getByTestId("inbox-list").getByText(file).click();
  await expect(page.getByTestId("inbox-detail")).toContainText("Denied by");
  await expect(page.getByTestId("inbox-detail")).not.toContainText("Approved by");
});

for (const [focusOn, key, expected, never] of [
  ["Approve", "d", "Denied by", "Approved by"],
  ["Deny", "a", "Approved by", "Denied by"],
] as const) {
  test(`with ${focusOn} focused, pressing ${key} then Enter never sends the other answer`, async ({ page }) => {
    const file = `src/e2e-mirror-${key}-${Date.now()}.ts`;
    await control(`/agent?file=${encodeURIComponent(file)}`);
    await signIn(page, "/inbox");
    await page.getByTestId("inbox-list").getByText(file).click();
    await page.getByRole("button", { name: new RegExp(focusOn) }).focus();
    await page.keyboard.press(key);
    // Arming moves focus to the armed button: what is armed, focused and said all agree.
    const armed = page.locator('[data-armed="true"]');
    await expect(armed).toHaveAttribute("data-answer", key === "a" ? "approve" : "deny");
    await expect(armed).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("inbox-list").getByText(file)).toHaveCount(0);
    await page.goto("/inbox?view=recent");
    await page.getByTestId("inbox-list").getByText(file).click();
    await expect(page.getByTestId("inbox-detail")).toContainText(expected);
    await expect(page.getByTestId("inbox-detail")).not.toContainText(never);
  });
}

test("approve-and-next opens the next item with nothing armed or focused to answer", async ({ page }) => {
  const stamp = Date.now();
  const first = `src/e2e-next-a-${stamp}.ts`;
  const second = `src/e2e-next-b-${stamp}.ts`;
  await control(`/agent?file=${encodeURIComponent(first)}`);
  await control(`/agent?file=${encodeURIComponent(second)}`);
  await signIn(page, "/inbox");
  await page.getByTestId("inbox-list").getByText(first).click();
  await page.keyboard.press("a");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("inbox-list").getByText(first)).toHaveCount(0);
  const detail = page.getByTestId("inbox-detail");
  await expect(detail.getByTestId("args")).not.toContainText(first);
  await expect(page.locator('[data-armed="true"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.closest("[data-answer]") ?? null)).toBeNull();
  // A stray Enter now sends nothing.
  const key = await detail.getAttribute("data-item");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await expect(detail).toHaveAttribute("data-item", key ?? "");
  await expect(page.getByTestId("answer-bar")).toBeVisible();
});

test("Escape after arming disarms and takes focus off the button, so Enter sends nothing", async ({ page }) => {
  const file = `src/e2e-esc-${Date.now()}.ts`;
  await control(`/agent?file=${encodeURIComponent(file)}`);
  await signIn(page, "/inbox");
  await page.getByTestId("inbox-list").getByText(file).click();
  await page.keyboard.press("a");
  await expect(page.locator('[data-armed="true"]')).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-armed="true"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.closest("[data-answer]") ?? null)).toBeNull();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await expect(page.getByTestId("inbox-list").getByText(file)).toHaveCount(1);
  await expect(page.getByTestId("answer-bar").getByRole("button", { name: /Approve/ })).toBeEnabled();
});

test("focus moving to Edit while Deny is armed disarms, so the hint never names another action", async ({ page }) => {
  const file = `src/e2e-edit-${Date.now()}.ts`;
  await control(`/agent?file=${encodeURIComponent(file)}`);
  await signIn(page, "/inbox");
  await page.getByTestId("inbox-list").getByText(file).click();
  await page.keyboard.press("d");
  await expect(page.locator('[data-armed="true"]')).toHaveAttribute("data-answer", "deny");
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: /Edit/ })).toBeFocused();
  await expect(page.locator('[data-armed="true"]')).toHaveCount(0);
  await expect(page.getByText(/to deny/)).toHaveCount(0);
});

test("answers a HITL gate's approval, with the policy reason shown as policy", async ({ page }) => {
  const order = `A-${Date.now()}`;
  await control(`/refund?order=${order}&amount=75`);
  await signIn(page, "/inbox");
  await page.getByTestId("inbox-list").getByText(order).click();
  await expect(page.locator('[data-reason="policy"]')).toContainText("Refunds over $50 need finance");
  await page.getByRole("button", { name: /Deny/ }).click();
  await expect(page.getByTestId("inbox-list").getByText(order)).toHaveCount(0);
});

test("a read-only token sees approvals but cannot answer, and the terminal is not interactive", async ({ page }) => {
  await control(`/agent?file=${encodeURIComponent(`src/viewer-${Date.now()}.ts`)}`);
  await signInWithToken(page, "read", "/inbox");
  await expect(page.getByTestId("inbox-list").locator("[data-key]").first()).toBeVisible();
  await page.keyboard.press("j");
  await expect(page.getByTestId("answer-bar")).toContainText("Your role can read approvals but not answer them");
  await expect(page.getByRole("button", { name: /Approve/ })).toHaveCount(0);
  const { session_id, daemon_id } = await control<{ session_id: string; daemon_id: string }>("/shell?name=viewer-term");
  await page.goto(`/sessions/${daemon_id}/${session_id}?view=terminal`);
  await expect(page.getByTestId("terminal")).not.toHaveAttribute("data-interactive", "true");
  await expect(page.getByText("Read only.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Settings" })).toHaveCount(0);
});

test("the terminal renders under the strict CSP and never forwards the emulator's query replies", async ({ page }) => {
  const w = await watchPage(page);
  const { session_id, daemon_id } = await control<{ session_id: string; daemon_id: string }>("/shell?name=term-safety");
  await signIn(page, `/sessions/${daemon_id}/${session_id}?view=terminal`);
  const term = page.getByTestId("terminal");
  await expect(term).toContainText("42 passed");
  // The output asked for device attributes and a cursor position report; the replies must not have been sent.
  await page.waitForTimeout(800);
  await expect(page.getByText("waiting for input").first()).toBeVisible();
  await w.assertClean();
  // A real keystroke from the operator does go through.
  await term.click();
  await page.keyboard.type("y");
  await expect(page.getByText(/exited|bye/).first()).toBeVisible({ timeout: 10_000 });
});

test("pairs a daemon from a link: the fragment is stripped, fingerprints confirmed in groups of 4", async ({
  page,
}) => {
  const w = await watchPage(page);
  const name = `ci-${Date.now() % 100000}`;
  const { fragment } = await control<{ fragment: string }>(`/offer?name=${name}&confirm=1`);
  await signIn(page);
  await page.goto(`/pair#${fragment}`);
  await expect(page).toHaveURL(/\/pair$/);
  const confirm = page.getByTestId("pair-confirm");
  await expect(confirm).toContainText(name);
  await expect(confirm).toContainText("unverified");
  await confirm.getByText("was started with").click();
  const groups = page.getByTestId("fingerprint-groups").getByRole("checkbox");
  expect(await groups.count()).toBe(7);
  const pair = page.getByRole("button", { name: "Pair", exact: true });
  await expect(pair).toBeDisabled();
  for (const box of await groups.all()) await box.check();
  await expect(pair).toBeEnabled();
  await pair.click();
  await expect(page.getByTestId("pair-waiting")).toBeVisible();
  await expect(page.getByTestId("pair-result")).toContainText("Paired", { timeout: 15_000 });
  await expect(page.getByTestId("pair-result")).toContainText("controller");
  await page.goto("/daemons");
  await expect(page.getByTestId("daemons")).toContainText(name);
  await expect(page.getByTestId("daemons").locator('[data-isolation="none"]').first()).toContainText(
    "run without isolation",
  );
  await w.assertClean();
});

test("a used pair link explains itself", async ({ page }) => {
  const { fragment, link } = await control<{ fragment: string; link: string }>(`/offer?name=used-${Date.now() % 1000}`);
  await signIn(page);
  await page.goto(`/pair#${fragment}`);
  await page.getByRole("button", { name: "Pair", exact: true }).click();
  await expect(page.getByTestId("pair-result")).toBeVisible({ timeout: 15_000 });
  await page.goto(`/pair#${link.split("#")[1]}`);
  await page.getByRole("button", { name: "Pair", exact: true }).click();
  await expect(page.getByText(/used or expired|Pairing failed/)).toBeVisible({ timeout: 15_000 });
});

test("the evals route embeds the viewer over Console's authenticated files route", async ({ page }) => {
  const w = await watchPage(page);
  await signIn(page, "/evals");
  await page.getByText("support-agent").click();
  const embed = page.getByTestId("evals-embed");
  await expect(embed).toContainText("Eval runs");
  await embed.getByText("failed").first().click();
  await expect(page).toHaveURL(/\/evals\/src_[^/]+\/.+/);
  await w.assertClean();
});

test("stored runs stitch episodes with the suspend gap collapsed", async ({ page }) => {
  await signIn(page, "/runs");
  await page.getByTestId("runs-table").getByText("run_01JDQ7K2").click();
  await expect(page.getByTestId("run-timeline")).toContainText("Suspended");
  await expect(page.getByTestId("episode")).toHaveCount(2);
});

test("XSS payloads in every agent-controlled field stay text", async ({ page }) => {
  const w = await watchPage(page);
  const { session_id } = await control<{ session_id: string }>("/xss");
  const { daemons } = await control<{ daemons: { build_box: string } }>("/state");
  await signIn(page, `/sessions/${daemons.build_box}/${session_id}`);
  const conversation = page.getByTestId("conversation");
  await expect(conversation).toContainText("<img src=x onerror=");
  await expect(conversation.locator("img, script, svg[onload], a[href^='javascript']")).toHaveCount(0);
  await conversation.getByTestId("tool-call").first().click();
  await expect(conversation).toContainText("RLO");
  for (const view of ["events", "timeline", "terminal"]) {
    await page.goto(`/sessions/${daemons.build_box}/${session_id}?view=${view}`);
    await page.waitForTimeout(400);
  }
  await page.goto("/inbox");
  await page.getByTestId("inbox-list").getByText("~/build").first().click();
  await expect(page.getByTestId("args").locator("[data-hidden-char]").first()).toHaveText("RLO");
  await expect(page.getByText("These args contain bidi controls")).toBeVisible();
  await page.goto("/sessions");
  await page.goto("/receipts/console");
  expect(await page.locator("main img").count()).toBe(0);
  await w.assertClean();
});

test("tenant switcher filters every list and stays in the URL", async ({ page }) => {
  await signIn(page, "/sessions");
  await page.getByTestId("tenant-switcher").click();
  await page.getByRole("menuitem", { name: "globex" }).click();
  await expect(page).toHaveURL(/tenant=globex/);
  await expect(page.getByTestId("sessions-table")).toContainText("deploy");
  await expect(page.getByTestId("sessions-table")).not.toContainText("fix the build");
  await page.getByRole("link", { name: "Inbox" }).first().click();
  await expect(page).toHaveURL(/\/inbox\?tenant=globex/);
});

test.describe("phone width", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("every screen fits 390 px without horizontal scrolling", async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page);
    const { daemons } = await control<{ daemons: { build_box: string } }>("/state");
    for (const path of [
      "/inbox",
      "/sessions",
      "/runs",
      "/evals",
      "/receipts",
      "/receipts/console",
      "/daemons",
      `/daemons/${daemons.build_box}`,
      "/pair",
      "/settings/sources",
      "/settings/tokens",
      "/settings/doctor",
      "/sessions/new",
    ]) {
      await page.goto(path);
      await page.waitForTimeout(350);
      await noHorizontalOverflow(page);
    }
    await page.goto("/sessions");
    await page.getByText("fix the build").filter({ visible: true }).first().click();
    await page.waitForTimeout(400);
    await noHorizontalOverflow(page);
  });

  test("an approval on a phone pins Deny and Approve to the bottom", async ({ page }) => {
    const file = `src/phone-${Date.now()}.ts`;
    await control(`/agent?file=${encodeURIComponent(file)}`);
    await signIn(page, "/inbox");
    await page.getByText(file).filter({ visible: true }).first().click();
    const bar = page.getByTestId("answer-bar");
    await expect(bar.getByRole("button", { name: /Approve/ })).toBeInViewport();
    await expect(bar.getByRole("button", { name: /Deny/ })).toBeInViewport();
    await noHorizontalOverflow(page);
  });
});

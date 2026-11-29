import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { assertFixtureAlive, control, openRow, signIn } from "./helpers";

// A fixture server that died fails here with its own log, not as a vague timeout further on.
test.beforeEach(assertFixtureAlive);

/**
 * Every route, tab, filter and detail page of Console, and every control that is safe to click, against the real
 * built server with seeded data (live and finished sessions, a terminal session, daemon and HITL approvals, stored
 * runs, eval results and two receipt chains). Each step asserts no page error, no console error and no 4xx or 5xx
 * response, except the deliberate ones listed below with their reason.
 */

const ALLOWED: { method?: string; path: RegExp; status: RegExp; why: string }[] = [
  {
    method: "GET",
    path: /^\/api\/v1\/sources\/[^/]+\/files\//,
    status: /^404$/,
    why: "the evals viewer probes optional result files (report.json of a running run, diff.json, world.json)",
  },
  {
    method: "POST",
    path: /^\/api\/v1\/daemons$/,
    status: /^(4|5)\d\d$/,
    why: "Pair this machine with no local daemon, and pairing a used link, answer with an error the UI explains",
  },
  {
    method: "POST",
    path: /^\/api\/v1\/daemons\/preview$/,
    status: /^4\d\d$/,
    why: "the pair screen is fed an invalid link on purpose",
  },
  {
    method: "POST",
    path: /^\/api\/v1\/login$/,
    status: /^4\d\d$/,
    why: "an invalid sign-in link is pasted on purpose",
  },
  { method: "GET", path: /^\/api\/v1\/me$/, status: /^401$/, why: "the sign-in page checks for a session first" },
];

type Issue = string;

function watch(page: Page) {
  const issues: Issue[] = [];
  const allowedUrls = new Set<string>();
  const allowed = (method: string, url: string, status: number) => {
    const u = new URL(url);
    return ALLOWED.some(
      (a) => (!a.method || a.method === method) && a.path.test(u.pathname) && a.status.test(String(status)),
    );
  };
  page.on("pageerror", (e) => issues.push(`page error: ${e.message}`));
  page.on("response", (r) => {
    const url = r.url();
    if (!url.startsWith("http://127.0.0.1")) return;
    if (r.status() < 400) return;
    if (allowed(r.request().method(), url, r.status())) {
      allowedUrls.add(url);
      return;
    }
    issues.push(`${r.status()} ${r.request().method()} ${new URL(url).pathname}`);
  });
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const at = m.location().url;
    // The browser logs every failed resource; the response handler already judged those.
    if (/Failed to load resource/.test(m.text()) && (allowedUrls.has(at) || at.includes("/api/"))) return;
    issues.push(`console error: ${m.text()}`);
  });
  return {
    async clean(where: string) {
      await page.waitForLoadState("networkidle").catch(() => {});
      expect(issues, `problems on ${where}`).toEqual([]);
    },
  };
}

async function visit(page: Page, w: ReturnType<typeof watch>, url: string, expectText?: string | RegExp) {
  await page.goto(url);
  if (expectText) await expect(page.locator("main").getByText(expectText).first()).toBeVisible();
  await w.clean(url);
}

test("shell: navigation, theme, tenant switcher, user menu", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  const rail = page.getByRole("navigation", { name: "Main" }).first();
  for (const [name, path] of [
    ["Inbox", "/inbox"],
    ["Sessions", "/sessions"],
    ["Runs", "/runs"],
    ["Evals", "/evals"],
    ["Receipts", "/receipts"],
    ["Daemons", "/daemons"],
    ["Settings", "/settings/sources"],
  ] as const) {
    const scope = name === "Settings" ? page.locator("aside") : rail;
    await scope.getByRole("link", { name, exact: false }).first().click();
    await expect(page).toHaveURL(new RegExp(`${path.replace("/", "\\/")}`));
    await w.clean(`nav ${name}`);
  }
  for (const theme of ["Dark theme", "Light theme", "System theme"]) {
    const button = page.getByRole("button", { name: theme }).first();
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
  }
  await page.getByTestId("tenant-switcher").click();
  await page.getByRole("menuitem", { name: "acme" }).click();
  await expect(page).toHaveURL(/tenant=acme/);
  await page.getByTestId("tenant-switcher").click();
  await page.getByLabel("Tenant id").fill("initech");
  await page.getByLabel("Tenant id").press("Enter");
  await expect(page).toHaveURL(/tenant=initech/);
  await page.keyboard.press("Escape");
  await page.getByTestId("tenant-switcher").click();
  await page.getByRole("menuitem", { name: "All tenants" }).click();
  await expect(page).not.toHaveURL(/tenant=/);
  await page.getByText("local").first().click();
  await expect(page.getByText("Signed in as")).toBeVisible();
  await page.keyboard.press("Escape");
  await visit(page, w, "/no-such-page", "Nothing here");
  await w.clean("shell");
});

test("inbox: pending and recent, daemon and HITL items, keyboard, edit with diff, answers", async ({ page }) => {
  const w = watch(page);
  const file = `src/crawl-${Date.now()}.ts`;
  await control(`/agent?file=${encodeURIComponent(file)}`);
  const order = `C-${Date.now() % 100000}`;
  await control(`/refund?order=${order}&amount=60`);
  await signIn(page);
  await visit(page, w, "/inbox");
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("k");
  await w.clean("inbox j/k");
  // A daemon item: args, session context, edit with diff, then approve.
  await expect(page.getByTestId("inbox-list").locator("[data-key]").first()).toBeVisible();
  await openRow(page, file);
  await expect(page.getByTestId("args")).toContainText(file);
  await expect(page.getByText("Recent in this session")).toBeVisible();
  await page.getByRole("button", { name: /Edit/ }).click();
  const editor = page.getByLabel("Args as JSON");
  await editor.fill(JSON.stringify({ file_path: `${file}.bak` }, null, 2));
  await page.getByRole("button", { name: "Review diff" }).click();
  await expect(page.getByTestId("args-diff")).toBeVisible();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByLabel("Then open the next one").uncheck();
  await page.getByLabel("Reason (optional, kept in the receipt)").fill("crawl approve");
  await page
    .getByTestId("answer-bar")
    .getByRole("button", { name: /Approve/ })
    .click();
  await expect(page.getByText(/Answered|Your answer/).first()).toBeVisible();
  await w.clean("inbox approve");
  // A HITL item: policy reason, message to the model, deny.
  await page.goto("/inbox");
  await openRow(page, order);
  await expect(page.locator('[data-reason="policy"]')).toBeVisible();
  await page.getByLabel("Message to the model, on deny (optional)").fill("Not above $50 today.");
  await page.getByTestId("answer-bar").getByRole("button", { name: /Deny/ }).click();
  await w.clean("inbox deny");
  // Recent, an answered item, the source filter, the item's session link.
  await page.getByRole("tab", { name: /Recent/ }).click();
  await expect(page).toHaveURL(/view=recent/);
  await page.getByTestId("inbox-list").locator("[data-key]").first().click();
  await expect(page.getByTestId("inbox-detail")).toContainText(/Approved by|Denied by/);
  const { daemons } = await control<{ daemons: { build_box: string } }>("/state");
  await visit(page, w, `/inbox?source=${daemons.build_box}`, "Filtered to one source");
  await page.getByRole("link", { name: "Show all" }).click();
  await page.getByRole("tab", { name: /Recent/ }).click();
  await openRow(page, file);
  // The person who answered and the reason they typed, not the daemon's peer id.
  await expect(page.getByTestId("inbox-detail")).toContainText("Approved by you: crawl approve");
  await page.getByRole("link", { name: /Open session/ }).click();
  await expect(page).toHaveURL(/\/sessions\//);
  await w.clean("inbox");
});

const SESSIONS = [
  "fix the build",
  "npm test",
  "lint",
  "migrate",
  "staging check",
  "deploy",
  "billing rate",
  "real command",
];

test("sessions: list, search and filters, the real command session, controls", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/sessions", "fix the build");
  await page.getByLabel("Search sessions").fill("lint");
  await expect(page.getByTestId("sessions-table")).toContainText("lint");
  await page.getByLabel("Search sessions").fill("");
  await page.getByLabel("Search sessions").fill("no session is called this");
  await expect(page.getByText("No sessions match")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByTestId("sessions-table")).toContainText("fix the build");
  await expect(page.getByLabel("Search sessions")).toHaveValue("");
  for (const option of await page.getByLabel("Status").locator("option").allTextContents()) {
    await page.getByLabel("Status").selectOption({ label: option });
    await w.clean(`sessions status ${option}`);
  }
  await page.getByLabel("Status").selectOption({ label: "Any status" });
  await page.getByLabel("Daemon", { exact: true }).selectOption({ label: "laptop" });
  await expect(page.getByTestId("sessions-table")).toContainText("billing rate");
  await page.getByLabel("Daemon", { exact: true }).selectOption({ label: "All daemons" });
  await w.clean("sessions filters");

  // The real command-runner session: a child process's output in the terminal, on a daemon running real runners.
  await page.goto("/sessions");
  await page.getByTestId("sessions-table").getByText("real command", { exact: true }).click();
  await expect(page.getByText(/exited/).first()).toBeVisible();
  await page.getByRole("tab", { name: /^Terminal/ }).click();
  await expect(page.getByTestId("terminal")).toContainText("step 5 of 5");
  await expect(page.getByTestId("terminal")).toContainText("all checks passed");
  await page.getByRole("tab", { name: /^Events/ }).click();
  await expect(page.getByTestId("events")).toContainText("output");
  // No structured events: the Timeline says where the record is, and its links switch tabs.
  await page.getByRole("tab", { name: /^Timeline/ }).click();
  await expect(page.getByTestId("timeline-empty")).toContainText("no structured events");
  await page.getByTestId("timeline-empty").getByRole("button", { name: "Terminal" }).click();
  await expect(page.getByRole("tab", { name: /^Terminal/ })).toHaveAttribute("aria-selected", "true");
  // Ended, with an exit row: the Conversation still says where a command's output is.
  await page.getByRole("tab", { name: /^Conversation/ }).click();
  await expect(page.getByTestId("conversation-command")).toContainText("Command sessions have no conversation");
  await w.clean("real command");

  // Controls on fresh live sessions (so a repeated run finds them live): export, message, interrupt, stop.
  const stamp = Date.now() % 100000;
  const chat = await control<{ session_id: string; daemon_id: string }>(`/chat?name=crawl-chat-${stamp}`);
  await page.goto(`/sessions/${chat.daemon_id}/${chat.session_id}`);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /Export trajectory/ }).click();
  expect((await download).suggestedFilename()).toMatch(/\.trajectory\.json$/);
  await page.getByLabel("Message the agent").fill("staging");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("conversation")).toContainText("Deploying to staging");
  await w.clean("chat input");
  const shell = await control<{ session_id: string; daemon_id: string }>(`/shell?name=crawl-shell-${stamp}`);
  await page.goto(`/sessions/${shell.daemon_id}/${shell.session_id}`);
  await page.getByRole("button", { name: /Interrupt/ }).click();
  await page.getByRole("button", { name: /^Stop$/ }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: /^Stop$/ }).click();
  await page.getByRole("button", { name: "Stop session" }).click();
  await expect(page.getByText(/stopped|exited/).first()).toBeVisible();
  await w.clean("session controls");
});

for (const name of SESSIONS) {
  test(`session "${name}": all four tabs, the event filter and details`, async ({ page }) => {
    const w = watch(page);
    await signIn(page);
    await page.goto("/sessions");
    await page.getByTestId("sessions-table").getByText(name, { exact: true }).first().click();
    await expect(page).toHaveURL(/\/sessions\/vpd_/);
    for (const tab of ["Conversation", "Terminal", "Timeline", "Events"]) {
      const t = page.getByRole("tab", { name: new RegExp(`^${tab}`) });
      await t.click();
      await expect(t).toHaveAttribute("aria-selected", "true");
      await page.waitForTimeout(250);
      await w.clean(`${name} ${tab}`);
    }
    // Events: filter by type, open a row.
    const types = page.getByLabel("Event type");
    const options = await types.locator("option").allTextContents();
    if (options.length > 1) await types.selectOption({ label: options[1]! });
    await page.getByTestId("events").locator("button").first().click();
    await w.clean(`${name} events detail`);
    // Conversation: expand a tool call when there is one.
    await page.getByRole("tab", { name: /^Conversation/ }).click();
    const tool = page.getByTestId("tool-call").first();
    if (await tool.count()) await tool.locator("button").first().click();
    await w.clean(`${name} conversation detail`);
  });
}

test("start a session: the form, runner choice, and the new session", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/sessions");
  await page.getByRole("link", { name: /Start session/ }).click();
  await expect(page).toHaveURL(/\/sessions\/new/);
  await page.getByLabel("Daemon", { exact: true }).selectOption({ label: "build-box" });
  await page.getByLabel("Runner").selectOption({ label: "npm-lint" });
  // The fixture's project folder: never /tmp, which may hold Console's own checkout (Console refuses that cwd).
  const { project_dir } = await control<{ project_dir: string }>("/state");
  await page.getByLabel("Working directory on the daemon's machine").fill(project_dir);
  await page.getByLabel("Prompt").fill("lint the repo");
  await page.getByLabel("Name (optional)").fill("crawl lint");
  await page.getByLabel("Tenant (optional)").fill("acme");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(/\/sessions\/vpd_[^/]+\/ses_/);
  await expect(page.getByText("crawl lint").first()).toBeVisible();
  await w.clean("start session");
  await page.goto("/sessions/new");
  await page.getByRole("link", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/\/sessions$/);
  await w.clean("start cancel");
});

test("runs: list, filters, a stitched run", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/runs", "run_01JDQ7K2");
  await page.getByLabel("Status").selectOption("completed");
  await expect(page.getByTestId("runs-table")).toContainText("run_01JDQ7K2");
  await page.getByLabel("Status").selectOption("failed");
  await page.getByLabel("Status").selectOption("");
  await page.getByLabel("Source").selectOption({ index: 1 });
  await w.clean("runs filters");
  await page.getByTestId("runs-table").getByText("run_01JDQ7K2").click();
  await expect(page.getByTestId("run-timeline")).toContainText("Suspended");
  await expect(page.getByTestId("episode")).toHaveCount(2);
  await page.getByRole("link", { name: "Runs" }).first().click();
  await w.clean("runs");
});

test("evals: sources, the embedded viewer, a run, a case and every case tab", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/evals", "support-agent");
  await page.getByText("support-agent").first().click();
  const embed = page.getByTestId("evals-embed");
  await expect(embed).toContainText("runs, newest first");
  await w.clean("evals runs");
  await embed.getByText("failed").first().click();
  await expect(page).toHaveURL(/\/evals\/src_[^/]+\/.+/);
  await w.clean("evals run");
  await embed.getByText("refund-over-limit").first().click();
  for (const tab of ["World", "Invariants", "Diff", "Assertions", "Timeline"]) {
    const t = embed
      .getByRole("tab", { name: new RegExp(`^${tab}`) })
      .or(embed.getByRole("link", { name: new RegExp(`^${tab}`) }));
    if (await t.count()) {
      await t.first().click();
      await w.clean(`evals case ${tab}`);
    }
  }
  await page.getByRole("link", { name: "Evals" }).first().click();
  await w.clean("evals");
});

test("receipts: chains, filters, lifecycles, entry detail, export, anchor", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/receipts", "refunds-gate");
  await expect(page.getByTestId("chains")).toContainText("Verified");
  // The file chain written by a gate.
  await page.getByTestId("chains").getByText("refunds-gate").click();
  await expect(page.getByTestId("receipts-table")).toContainText("approval_decided");
  await page.getByRole("radio", { name: "By approval" }).click();
  await expect(page.getByTestId("lifecycles")).toContainText("apr_f1");
  await page.getByRole("radio", { name: "Entries" }).click();
  await page.getByTestId("receipts-table").getByText("executed").click();
  await expect(page.getByTestId("canonical")).toContainText('"kind":"executed"');
  await page.getByRole("link", { name: /^seq \d+$/ }).click();
  await w.clean("file chain entry");
  // Console's own chain: filters, chain chips, export, anchor.
  await page.goto("/receipts/console");
  await page.getByLabel("Kind").selectOption("approval_response");
  await page.getByLabel("Kind").selectOption("");
  await page.getByLabel("By").fill("console:local");
  await page.getByLabel("By").fill("");
  await page.getByLabel("Approval id").fill("apr_");
  await page.getByLabel("Approval id").fill("");
  for (const label of ["Last 1h", "Last 24h", "Last 7d", "Any time"])
    await page.getByLabel("Time range").selectOption({ label });
  const tools = await page.getByLabel("Tool").locator("option").allTextContents();
  if (tools.length > 1) await page.getByLabel("Tool").selectOption({ index: 1 });
  await page.getByLabel("Tool").selectOption({ index: 0 });
  const chains = page.getByTestId("chain-list");
  if (await chains.count()) {
    await chains.getByRole("button").nth(1).click();
    await chains.getByRole("button", { name: /All/ }).click();
  }
  await w.clean("console chain filters");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /Export/ }).click();
  expect((await download).suggestedFilename()).toMatch(/\.jsonl$/);
  const anchored = page.waitForResponse((r) => r.url().endsWith("/api/v1/receipts/anchor"));
  await page.getByRole("button", { name: /Anchor/ }).click();
  const { anchor } = (await (await anchored).json()) as { anchor: unknown };
  if (anchor) await expect(page.getByText(/Store it outside Console/)).toBeVisible();
  await w.clean("receipts");
});

test("daemons: list, detail, rename, paste link, pair this machine, remove dialog", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/daemons", "build-box");
  await page.getByRole("button", { name: /Paste link/ }).click();
  await page.getByLabel(/The link/).fill("not a link");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: /Pair this machine/ }).click();
  await expect(page.getByText(/local pairing|unreachable|failed|refused|daemon/i).first()).toBeVisible();
  await w.clean("daemons actions");
  for (const name of ["build-box", "laptop"]) {
    await page.goto("/daemons");
    await page.getByTestId("daemons").getByText(name, { exact: true }).click();
    await expect(page.getByText("Daemon fingerprint")).toBeVisible();
    await expect(page.getByTestId("last-seen")).toHaveText("online now");
    await w.clean(`daemon ${name}`);
  }
  await page.getByLabel("Name").fill("laptop (crawl)");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
  await expect(page.locator("h1 .daemon-name")).toHaveText("laptop (crawl)");
  await page.getByLabel("Name").fill("laptop");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: /Remove/ }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("link", { name: /Sessions on this daemon/ }).click();
  await expect(page).toHaveURL(/daemon=/);
  await w.clean("daemon detail");
});

test("pair: empty state, an invalid link, then a real pairing to its result", async ({ page }) => {
  const w = watch(page);
  await signIn(page);
  await visit(page, w, "/pair", "Paste a pair link");
  await page.getByLabel("Pair link").fill("https://x.example/pair#v=1&k=bad");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Paste another link" }).click();
  const { fragment } = await control<{ fragment: string }>(`/offer?name=crawl-${Date.now() % 1000}`);
  await page.getByLabel("Pair link").fill(`http://127.0.0.1/pair#${fragment}`);
  await page.getByRole("button", { name: "Review" }).click();
  await page.getByLabel(/The link came from this daemon's operator/).check();
  await page.getByRole("button", { name: "Pair", exact: true }).click();
  await expect(page.getByTestId("pair-result")).toBeVisible();
  await page.getByRole("link", { name: "Open daemon" }).click();
  await expect(page).toHaveURL(/\/daemons\/vpd_/);
  await w.clean("pair");
});

test("settings: sources, users, tokens, identity, doctor", async ({ page }) => {
  const w = watch(page);
  const { evals_dir } = await control<{ evals_dir: string }>("/state");
  await signIn(page);
  await visit(page, w, "/settings/sources", "support-agent");
  await page.getByRole("button", { name: /Add source/ }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Kind").selectOption("hitl");
  await dialog.getByText("Advanced").click();
  await dialog.getByLabel("Kind").selectOption("evals");
  await dialog.getByLabel("Name (optional)").fill("crawl-evals");
  await dialog.getByRole("textbox", { name: /Results directory/ }).fill(evals_dir);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByTestId("sources")).toContainText("crawl-evals");
  await page.getByRole("button", { name: "Remove crawl-evals" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByTestId("sources")).not.toContainText("crawl-evals");
  await w.clean("settings sources");
  await page.getByRole("link", { name: "Users" }).click();
  await page.getByLabel("Add or change a user").fill("crawl@example.com");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("users")).toContainText("crawl@example.com");
  await page.getByLabel("Role of crawl@example.com").selectOption("controller");
  await w.clean("settings users");
  await page.getByRole("link", { name: "Tokens" }).click();
  await page.getByLabel("Name").fill(`crawl-${Date.now() % 10000}`);
  await page.getByRole("button", { name: /Create token/ }).click();
  await expect(page.locator("[data-secret]")).toContainText("vct_");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByTestId("tokens").getByRole("button", { name: "Revoke" }).last().click();
  await w.clean("settings tokens");
  await page.getByRole("link", { name: "Identity" }).click();
  await expect(page.getByText("Key storage")).toBeVisible();
  await page.getByRole("link", { name: "Doctor" }).click();
  await page.getByRole("button", { name: /Run again/ }).click();
  // The fixture keeps nothing on disk, so the CLI's sign-in links are full and nothing is unverified.
  await expect(page.getByTestId("home-coverage")).toHaveText(/Nothing on disk/);
  await expect(page.getByText("The CLI's token")).toBeVisible();
  await expect(page.getByTestId("install-root")).toContainText("not protected from agent writes");
  await page.getByText("Full output").click();
  await w.clean("settings");
});

test("sign-in page and sign out", async ({ page }) => {
  const w = watch(page);
  await page.goto("/login");
  await expect(page.getByText("viewport-console open")).toBeVisible();
  await page.getByLabel("Or paste the sign-in link").fill("http://127.0.0.1/login#t=not-a-token");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await w.clean("login");
  await signIn(page);
  await page.getByText("local").first().click();
  await page.getByRole("menuitem", { name: /Sign out/ }).click();
  await expect(page).toHaveURL(/\/login/);
  await w.clean("sign out");
});

test("a rebuild under a running Console changes nothing served: the open page keeps working", async ({ page }) => {
  test.setTimeout(90_000);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webRoot = process.env.E2E_WEB_ROOT || path.join(here, "..", ".e2e-web");
  await signIn(page, "/sessions");
  await expect(page.getByTestId("sessions-table")).toBeVisible();
  const indexBefore = await (await page.request.get("/")).text();
  // A rebuild (or anything that can write Console's install) renames every chunk on disk. Console serves the web UI
  // it read at start, so the page and its lazy routes keep the chunks they reference, and the new files are not served.
  const built = spawnSync(process.execPath, [path.join(here, "..", "scripts", "build.mjs"), webRoot], {
    cwd: path.join(here, ".."),
    env: { ...process.env, WEB_BUILD_TAG: `t${Date.now()}` },
    encoding: "utf8",
  });
  expect(built.status, built.stderr).toBe(0);
  expect(await (await page.request.get("/")).text()).toBe(indexBefore);
  await page.getByTestId("sessions-table").getByText("fix the build", { exact: true }).click();
  await expect(page.getByTestId("conversation")).toBeVisible({ timeout: 15_000 });
  expect(await page.locator("#root").textContent()).not.toBe("");
  expect(await page.evaluate(() => sessionStorage.getItem("viewport.console.reloaded-for-update"))).toBeNull();
});

// The final screenshot set (console/screenshots/): inbox, session conversation, session terminal, pair
// confirmation, daemons, receipts, evals embed and runs, at 1440 and 390 px, light and dark, as JPEG.
// Run against a fresh fixture server: `node e2e/fixture-server.mjs` in one shell, this script in another.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { chromiumPath } from "./browser.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.env.SHOTS_DIR ?? path.resolve(here, "../../../screenshots");
const PORT = Number(process.env.CONSOLE_PORT ?? 7391);
const BASE = `http://127.0.0.1:${PORT}`;
const CONTROL = `http://127.0.0.1:${PORT + 1}`;
const control = async (p) => (await fetch(`${CONTROL}${p}`)).json();
fs.mkdirSync(out, { recursive: true });

// Give the receipts chain some history: answer a few approvals through the API as the local admin.
const state = await control("/state");
for (const f of ["src/rates.ts", "src/orders.ts", "migrations/0042_refunds.sql"])
  await control(`/agent?file=${encodeURIComponent(f)}`);
await control("/refund?order=A-1003&amount=120");
await new Promise((r) => setTimeout(r, 800));

const browser = await chromium.launch({ executablePath: chromiumPath() });

async function session(width, theme) {
  const context = await browser.newContext({
    viewport: { width, height: width < 500 ? 844 : 900 },
    deviceScaleFactor: width < 500 ? 2 : 1,
    colorScheme: theme,
  });
  const page = await context.newPage();
  await page.addInitScript((t) => localStorage.setItem("viewport.console.theme", t), theme);
  const { url } = await control("/link");
  await page.goto(url);
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.waitForTimeout(600);
  return { context, page };
}

async function answerSome(page) {
  // Approve one and deny one from the inbox, so receipts show a real lifecycle.
  await page.goto(`${BASE}/inbox`);
  await page.waitForTimeout(500);
  for (const [text, key] of [
    ["src/orders.ts", "a"],
    ["migrations/0042_refunds.sql", "d"],
    ["A-1003", "a"],
  ]) {
    const row = page.getByTestId("inbox-list").getByText(text).first();
    if (!(await row.count())) continue;
    await row.click();
    await page
      .getByLabel("Reason (optional, kept in the receipt)")
      .fill(key === "a" ? "Matches the ticket." : "Not in this change.");
    await page.locator("h2").first().click();
    await page.keyboard.press(key);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
  }
}

const shots = [
  {
    name: "inbox",
    async go(page) {
      await page.goto(`${BASE}/inbox`);
      await page.waitForTimeout(500);
      await page.getByTestId("inbox-list").getByText("npm publish").filter({ visible: true }).first().click();
      await page.waitForTimeout(700);
    },
  },
  {
    name: "session-conversation",
    async go(page) {
      await page.goto(`${BASE}/sessions?daemon=${state.daemons.build_box}`);
      await page.waitForTimeout(400);
      await page.getByText("fix the build").filter({ visible: true }).first().click();
      await page.waitForTimeout(500);
      await page.getByTestId("tool-call").nth(1).click();
      await page.waitForTimeout(500);
    },
  },
  {
    name: "session-terminal",
    async go(page) {
      await page.goto(`${BASE}/sessions?daemon=${state.daemons.build_box}`);
      await page.waitForTimeout(400);
      await page.getByText("npm test").filter({ visible: true }).first().click();
      await page.waitForTimeout(400);
      await page.getByRole("tab", { name: /Terminal/ }).click();
      await page.waitForTimeout(900);
    },
  },
  {
    name: "pair-confirmation",
    async go(page) {
      const { fragment } = await control("/offer?name=ci-runner");
      await page.goto(`${BASE}/pair#${fragment}`);
      await page.waitForTimeout(700);
      await page
        .getByTestId("pair-confirm")
        .getByLabel(/The link came from this daemon's operator/)
        .check();
      await page
        .getByTestId("pair-confirm")
        .getByRole("button", { name: /Compare group by group/ })
        .click();
      const boxes = page.getByTestId("fingerprint-groups").getByRole("checkbox");
      for (let i = 0; i < 4; i++) await boxes.nth(i).check();
      await page.waitForTimeout(300);
    },
  },
  {
    name: "daemons",
    async go(page) {
      await page.goto(`${BASE}/daemons`);
      await page.waitForTimeout(700);
    },
  },
  {
    name: "receipts",
    async go(page) {
      await page.goto(`${BASE}/receipts/console`);
      await page.waitForTimeout(900);
    },
  },
  {
    name: "evals",
    async go(page) {
      await page.goto(`${BASE}/evals`);
      await page.waitForTimeout(400);
      await page.getByText("support-agent").first().click();
      await page.waitForTimeout(800);
      await page.getByTestId("evals-embed").getByText("failed").first().click();
      await page.waitForTimeout(900);
    },
  },
  {
    name: "runs",
    async go(page) {
      await page.goto(`${BASE}/runs`);
      await page.waitForTimeout(500);
      await page.getByText("run_01JDQ7K2").filter({ visible: true }).first().click();
      await page.waitForTimeout(900);
    },
  },
];

const only = process.env.ONLY?.split(",");
let answered = false;
for (const theme of ["light", "dark"]) {
  for (const width of [1440, 390]) {
    const { context, page } = await session(width, theme);
    if (!answered) {
      await answerSome(page);
      answered = true;
    }
    for (const shot of shots) {
      if (only && !only.includes(shot.name)) continue;
      try {
        await shot.go(page);
        const file = path.join(out, `${shot.name}-${width}-${theme}.jpg`);
        await page.screenshot({ path: file, type: "jpeg", quality: 82 });
        console.log("wrote", path.relative(process.cwd(), file));
      } catch (error) {
        console.error(`failed ${shot.name} ${width} ${theme}: ${error.message.split("\n")[0]}`);
      }
    }
    await context.close();
  }
}
await browser.close();

import { screen } from "@testing-library/react";
import type { InboxItem } from "@viewportai/console/client";
import { describe, expect, it } from "vitest";
import { InboxDetail } from "../src/features/inbox/InboxDetail";
import { item } from "./fixtures";
import { me, renderApp } from "./render";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function serve(it: InboxItem) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/api/v1/inbox/")) return json({ item: it });
    if (url.pathname === "/api/v1/daemons") return json({ daemons: [] });
    return json({});
  }) as typeof fetch;
}

const future = new Date(Date.now() + 10 * 60_000).toISOString();

describe("the answer bar", () => {
  it("offers only the answers the gate allows, and says why", async () => {
    const restricted = item({
      key: "r1",
      source: { kind: "hitl", id: "hsrc_1", name: "refunds" },
      answers: ["deny"],
      expires_at: future,
    });
    await renderApp(<InboxDetail itemKey="r1" listed={restricted} order={[restricted]} onOpen={() => {}} />, {
      me: me("controller"),
      fetch: serve(restricted),
    });
    expect(await screen.findByRole("button", { name: /Deny/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(screen.getByTestId("answer-restriction").textContent).toMatch(/deny only/);
  });

  it("offers both by default, and none to a viewer", async () => {
    const open = item({ key: "o1", source: { kind: "hitl", id: "hsrc_1", name: "refunds" }, expires_at: future });
    const { unmount } = await renderApp(<InboxDetail itemKey="o1" listed={open} order={[open]} onOpen={() => {}} />, {
      me: me("controller"),
      fetch: serve(open),
    });
    expect(await screen.findByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(screen.queryByTestId("answer-restriction")).toBeNull();
    unmount();
    await renderApp(<InboxDetail itemKey="o1" listed={open} order={[open]} onOpen={() => {}} />, {
      me: me("viewer"),
      fetch: serve(open),
    });
    expect(await screen.findByText(/Your role can read approvals/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });
});

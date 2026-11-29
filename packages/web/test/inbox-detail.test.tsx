import { screen, waitFor } from "@testing-library/react";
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

describe("approving with hidden values", () => {
  const hiddenItem = () =>
    item({
      key: "h1",
      source: { kind: "hitl", id: "hsrc_1", name: "payments" },
      expires_at: future,
      redacted: true,
      args_fetched: true,
      action: { tool_name: "issue_refund", args: { amount: 900, card: "[redacted hmac:0123456789ab]" } },
      ...({ hidden: { count: 1, paths: ["card"] }, hidden_by: "gate" } as object),
    } as Partial<InboxItem>);

  it("names what is hidden and by whom, and never puts a check mark next to it", async () => {
    const h = hiddenItem();
    await renderApp(<InboxDetail itemKey="h1" listed={h} order={[h]} onOpen={() => {}} />, {
      me: me("controller"),
      fetch: serve(h),
    });
    expect((await screen.findByTestId("hidden-values")).textContent).toMatch(
      /1 value hidden by the gate's policy before they reached Console.*card/,
    );
    expect(screen.getByTestId("args-verified").textContent).toMatch(/also covers the hidden values/);
    expect(screen.getByTestId("args-verified").textContent).not.toMatch(/verified/);
  });

  it("keeps Approve disabled until the approver acknowledges, then sends acknowledge_hidden", async () => {
    const h = hiddenItem();
    const bodies: unknown[] = [];
    const base = serve(h);
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/answer")) {
        bodies.push(JSON.parse(String(init?.body)));
        return json({ outcome: "decided", item: { ...h, status: "approved" } });
      }
      return base(input, init);
    }) as typeof globalThis.fetch;
    await renderApp(<InboxDetail itemKey="h1" listed={h} order={[h]} onOpen={() => {}} />, {
      me: me("controller"),
      fetch,
    });
    const approve = (await screen.findByRole("button", { name: /Approve/ })) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    // The keyboard path cannot arm it either: `a` goes to the acknowledgement.
    const ack = screen.getByLabelText(/Approve with 1 hidden value: I accept that I cannot see it/) as HTMLInputElement;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(document.activeElement).toBe(ack);
    expect(screen.queryByText(/to approve, /)).toBeNull();
    ack.click();
    expect(approve.disabled).toBe(false);
    approve.click();
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies).toEqual([expect.objectContaining({ answer: "approve", acknowledge_hidden: true })]);
  });
});

describe("hidden values in the model", () => {
  it("reads the item, or a refusal that reports more, and words each source", async () => {
    const { hiddenOf, hiddenNotice, approveReady } = await import("../src/features/inbox/model");
    expect(hiddenOf({})).toEqual({ count: 0, paths: [] });
    const refusal = {
      code: "console.not_answerable",
      details: {
        blocked: "hidden_unacknowledged",
        hidden: { count: 2, paths: ["token", 'env["API-KEY"]'] },
        hidden_by: "both",
      },
    };
    expect(hiddenOf({ hidden: { count: 0, paths: [] } }, refusal)).toEqual({
      count: 2,
      paths: ["token", 'env["API-KEY"]'],
      by: "both",
    });
    expect(hiddenNotice({ count: 1, paths: [], by: "console" })).toBe(
      "1 value hidden by Console as likely credentials",
    );
    expect(hiddenNotice({ count: 2, paths: [], by: "both" })).toMatch(/gate's policy and by Console/);
    expect(approveReady({ count: 0, paths: [] }, false)).toBe(true);
    expect(approveReady({ count: 1, paths: [] }, false)).toBe(false);
  });
});

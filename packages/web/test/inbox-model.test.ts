import { describe, expect, it } from "vitest";
import {
  allowedAnswers,
  answerBlock,
  filterInbox,
  flatOrder,
  GROUP_CAP,
  groupInbox,
  newestCopy,
  nextAfter,
  personLabel,
  restrictionNote,
  step,
  upsertItem,
} from "../src/features/inbox/model";
import { isInteractive, isTyping } from "../src/lib/hooks";
import { item } from "./fixtures";

describe("inbox ordering (DESIGN 6.4)", () => {
  it("groups by source, sorts by expiry within a group, and orders groups by their most urgent item", () => {
    const a1 = item({ key: "a1", expires_at: "2026-11-25T10:05:00Z" });
    const a2 = item({ key: "a2", expires_at: "2026-11-25T10:01:00Z" });
    const h1 = item({
      key: "h1",
      source: { kind: "hitl", id: "hsrc_1", name: "refunds" },
      expires_at: "2026-11-25T10:00:30Z",
    });
    const groups = groupInbox([a1, a2, h1]);
    expect(groups.map((g) => g.source.id)).toEqual(["hsrc_1", "vpd_a"]);
    expect(groups[1]!.items.map((i) => i.key)).toEqual(["a2", "a1"]);
    expect(groups[1]!.total).toBe(2);
    expect(flatOrder(groups).map((i) => i.key)).toEqual(["h1", "a2", "a1"]);
  });

  it("caps a noisy source so it cannot push the others off the screen, until expanded", () => {
    const noisy = Array.from({ length: GROUP_CAP + 4 }, (_, i) =>
      item({ key: `n${i}`, expires_at: `2026-11-25T10:${String(10 + i).padStart(2, "0")}:00Z` }),
    );
    const quiet = item({ key: "q", source: { id: "vpd_b", name: "laptop" }, expires_at: "2026-11-25T11:00:00Z" });
    const groups = groupInbox([...noisy, quiet]);
    expect(groups[0]!.items).toHaveLength(GROUP_CAP);
    expect(groups[0]!.hidden).toBe(4);
    expect(groups[1]!.items.map((i) => i.key)).toEqual(["q"]);
    expect(groupInbox([...noisy, quiet], { expanded: new Set(["vpd_a"]) })[0]!.items).toHaveLength(GROUP_CAP + 4);
  });

  it("orders recent answers newest first", () => {
    const old = item({
      key: "old",
      status: "approved",
      decision: { answer: "approve", by: "console:a", at: "2026-11-25T09:00:00Z" },
    });
    const fresh = item({
      key: "new",
      status: "denied",
      decision: { answer: "deny", by: "console:a", at: "2026-11-25T09:30:00Z" },
    });
    expect(flatOrder(groupInbox([old, fresh], { recent: true })).map((i) => i.key)).toEqual(["new", "old"]);
  });

  it("j and k step through the order and clamp at the ends", () => {
    const order = [item({ key: "a" }), item({ key: "b" }), item({ key: "c" })];
    expect(step(order, undefined, 1)).toBe("a");
    expect(step(order, "a", 1)).toBe("b");
    expect(step(order, "c", 1)).toBe("c");
    expect(step(order, "a", -1)).toBe("a");
    expect(step(order, "gone", 1)).toBe("a");
    expect(step([], undefined, 1)).toBeUndefined();
  });

  it("approve-and-next opens the next pending item, else the previous, else nothing", () => {
    const order = [item({ key: "a" }), item({ key: "b" }), item({ key: "c" })];
    expect(nextAfter(order, "b", new Set(["a", "c"]))).toBe("c");
    expect(nextAfter(order, "c", new Set(["a"]))).toBe("a");
    expect(nextAfter(order, "b", new Set())).toBeUndefined();
    expect(nextAfter(order, "zzz", new Set(["b"]))).toBe("b");
  });

  it("applies live updates by key", () => {
    const a = item({ key: "a" });
    const list = upsertItem([a], { ...a, status: "approved" });
    expect(list).toHaveLength(1);
    expect(list[0]!.status).toBe("approved");
    expect(upsertItem(list, item({ key: "b" }))).toHaveLength(2);
  });
});

describe("tenant and source filters (DESIGN 3.6)", () => {
  const acme = item({ key: "acme", tenant: "acme" });
  const globex = item({ key: "globex", tenant: "globex", source: { id: "hsrc_1", kind: "hitl", name: "refunds" } });
  const none = item({ key: "none", tenant: null });
  const done = item({ key: "done", tenant: "acme", status: "approved" });
  const all = [acme, globex, none, done];
  it("shows one tenant's items only, never untenanted ones", () => {
    expect(filterInbox(all, { tenant: "acme", view: "pending" }).map((i) => i.key)).toEqual(["acme"]);
    expect(filterInbox(all, { view: "pending" }).map((i) => i.key)).toEqual(["acme", "globex", "none"]);
  });
  it("filters by source and by pending or decided", () => {
    expect(filterInbox(all, { source: "hsrc_1", view: "pending" }).map((i) => i.key)).toEqual(["globex"]);
    expect(filterInbox(all, { view: "recent" }).map((i) => i.key)).toEqual(["done"]);
  });
});

describe("why an item cannot be answered", () => {
  const ctx = { canApprove: true, sourceOnline: true, sourceName: "build-box", expiresLabel: "10:42" };
  it("is answerable when nothing blocks it", () => {
    expect(answerBlock(item(), ctx)).toBeUndefined();
  });
  it("hides answers from a role without approve", () => {
    expect(answerBlock(item(), { ...ctx, canApprove: false })?.code).toBe("role");
  });
  it("blocks while the full action loads, on a digest mismatch, and says the server's words otherwise", () => {
    expect(answerBlock(item({ blocked: { code: "loading", message: "" }, answerable: false }), ctx)?.code).toBe(
      "loading",
    );
    expect(answerBlock(item({ blocked: { code: "digest_mismatch", message: "" }, answerable: false }), ctx)?.code).toBe(
      "digest_mismatch",
    );
    expect(answerBlock(item({ blocked: { code: "action_changed", message: "" }, answerable: false }), ctx)?.code).toBe(
      "action_changed",
    );
    const mine = item({
      blocked: {
        code: "answered_by_you" as never,
        message: "Already answered by you; another person must answer this one.",
      },
      answerable: false,
    });
    expect(answerBlock(mine, ctx)?.text).toBe("Already answered by you; another person must answer this one.");
    expect(
      answerBlock(item({ blocked: { code: "no_reply_channel", message: "Answer in Slack." }, answerable: false }), ctx)
        ?.text,
    ).toBe("Answer in Slack.");
  });
  it("says when the daemon is offline and when it times out", () => {
    expect(answerBlock(item(), { ...ctx, sourceOnline: false })?.text).toBe(
      "build-box is offline; the approval times out and denies at 10:42.",
    );
  });
  it("treats decided items and server-side refusals as unanswerable", () => {
    expect(answerBlock(item({ status: "approved" }), ctx)?.code).toBe("decided");
    expect(answerBlock(item({ answerable: false }), ctx)?.code).toBe("not_answerable");
  });
});

describe("an item never goes back to an older copy", () => {
  it("a late pending copy never replaces a decided one", () => {
    const decided = item({ key: "a", status: "approved" });
    expect(upsertItem([decided], { ...decided, status: "pending" })[0]!.status).toBe("approved");
  });
  it("after a digest mismatch the refetched copy, received later, wins", () => {
    const stale = item({ key: "a", digest: "sha256:old", action: { tool_name: "Bash", args: { command: "ls" } } });
    const fresh = { ...stale, digest: "sha256:new", action: { tool_name: "Bash", args: { command: "rm -rf /" } } };
    expect(newestCopy(stale, fresh, 100, 200)?.digest).toBe("sha256:new");
    expect(newestCopy(stale, fresh, 300, 200)?.digest).toBe("sha256:old");
    expect(newestCopy(undefined, fresh)?.digest).toBe("sha256:new");
    expect(newestCopy(stale, undefined)?.digest).toBe("sha256:old");
    const decided = { ...stale, status: "denied" as const };
    expect(newestCopy(decided, fresh, 0, 999)?.status).toBe("denied");
    expect(newestCopy(fresh, decided, 999, 0)?.status).toBe("denied");
  });
});

describe("Enter belongs to the focused control", () => {
  it("Enter belongs to buttons, links and fields, not to the page", () => {
    const button = document.createElement("button");
    const inner = document.createElement("span");
    button.appendChild(inner);
    const input = document.createElement("input");
    const checkbox = Object.assign(document.createElement("input"), { type: "checkbox" });
    const div = document.createElement("div");
    expect(isInteractive(button)).toBe(true);
    expect(isInteractive(inner)).toBe(true);
    expect(isInteractive(input)).toBe(true);
    expect(isInteractive(checkbox)).toBe(true);
    expect(isInteractive(div)).toBe(false);
    expect(isInteractive(null)).toBe(false);
    expect(isTyping(checkbox)).toBe(false);
    expect(isTyping(document.createElement("textarea"))).toBe(true);
  });
});

describe("answers the gate allows (hitl `answers`)", () => {
  it("offers both unless restricted, and says why one is missing", () => {
    expect(allowedAnswers(item())).toEqual(["approve", "deny"]);
    expect(allowedAnswers(item({ answers: [] }))).toEqual(["approve", "deny"]);
    expect(allowedAnswers(item({ answers: ["deny"] }))).toEqual(["deny"]);
    expect(restrictionNote(item())).toBeUndefined();
    expect(restrictionNote(item({ answers: ["deny"] }))).toMatch(/deny only/);
    expect(restrictionNote(item({ answers: ["approve"] }))).toMatch(/approve only/);
  });
});

describe("who decided, as a person", () => {
  it("names you, users, tokens and Console's own peer plainly", () => {
    expect(personLabel("console:local", "console:local")).toBe("you");
    expect(personLabel("console:dana", "console:local")).toBe("dana");
    expect(personLabel("console:token:ci")).toBe("token ci");
    expect(personLabel("peer:vpp_a71c0dk2")).toBe("this Console");
    expect(personLabel("slack:U01ABC")).toBe("slack:U01ABC");
  });
});

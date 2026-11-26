import type { InboxItem } from "@viewportai/console/client";

let n = 0;
/** An inbox item with sensible defaults. */
export function item(
  over: Omit<Partial<InboxItem>, "source"> & { source?: Partial<InboxItem["source"]> } = {},
): InboxItem {
  n++;
  const { source, ...rest } = over;
  return {
    key: `k${n}`,
    source: { kind: "daemon", id: "vpd_a", name: "build-box", ...(source ?? {}) },
    approval_id: `apr_${n}`,
    action: { tool_name: "Bash", args: { command: "ls" } },
    digest: `sha256:${n}`,
    redacted: false,
    tenant: null,
    expires_at: "2026-11-25T10:00:00.000Z",
    can_edit: false,
    status: "pending",
    answerable: true,
    ...rest,
  } as InboxItem;
}

import type { DaemonView, SessionView } from "@viewportai/console/client";
import { relativeTime } from "../lib/time";
import { StatusLabel, type Tone } from "./kit";

/** Session statuses as the wire names them, with the dot tone and the words the UI uses. */
export const SESSION_STATUS: Record<string, { tone: Tone; label: string; live?: boolean }> = {
  starting: { tone: "muted", label: "starting", live: true },
  running: { tone: "ok", label: "running", live: true },
  waiting_input: { tone: "ink", label: "waiting for input", live: true },
  waiting_approval: { tone: "warn", label: "waiting for approval", live: true },
  exited: { tone: "muted", label: "exited" },
  failed: { tone: "danger", label: "failed" },
  stopped: { tone: "off", label: "stopped" },
};

export function SessionStatus({
  session,
  className,
}: {
  session: Pick<SessionView, "status" | "exit_code">;
  className?: string;
}) {
  const s = SESSION_STATUS[session.status] ?? { tone: "muted" as Tone, label: session.status };
  const label =
    session.status === "exited" && typeof session.exit_code === "number" && session.exit_code !== 0
      ? `exited ${session.exit_code}`
      : s.label;
  return (
    <StatusLabel
      tone={session.status === "exited" && session.exit_code ? "danger" : s.tone}
      pulse={s.live}
      className={className}
    >
      {label}
    </StatusLabel>
  );
}

/** Connection states (DESIGN 4.6): connecting, online (direct|relay), offline with last seen, refused. */
export function connectionInfo(d: Pick<DaemonView, "connection" | "last_seen_at">): {
  tone: Tone;
  label: string;
  detail?: string;
} {
  const c = d.connection;
  switch (c.status) {
    case "online":
      return { tone: "ok", label: `online · ${c.path}` };
    case "connecting":
      return { tone: "muted", label: "connecting" };
    case "refused":
      // The claimed code is advisory and unauthenticated (DESIGN 4.6): always labeled unverified.
      return {
        tone: "danger",
        label: "refused (unverified)",
        detail: c.reason.details?.reject
          ? String((c.reason.details.reject as { code?: string }).code ?? "")
          : c.reason.code,
      };
    default:
      return {
        tone: "off",
        label: d.last_seen_at ? `offline · ${relativeTime(d.last_seen_at)}` : "offline",
      };
  }
}

export function ConnectionLabel({
  daemon,
  className,
}: {
  daemon: Pick<DaemonView, "connection" | "last_seen_at">;
  className?: string;
}) {
  const info = connectionInfo(daemon);
  return (
    <StatusLabel tone={info.tone} pulse={daemon.connection.status === "connecting"} className={className}>
      {info.label}
    </StatusLabel>
  );
}

export const isLiveSession = (status: string) => SESSION_STATUS[status]?.live === true;

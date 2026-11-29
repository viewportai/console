import { RiArrowRightLine, RiTerminalLine } from "@remixicon/react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ConsoleClient } from "@viewportai/console/client";
import { useEffect, useRef, useState } from "react";
import { LogoMark } from "../../components/brand";
import { CopyButton, ErrorState } from "../../components/kit";
import { createClient } from "../../lib/app";
import { clearCaptured, onFragment, readCaptured } from "../../lib/fragment";
import { writeSessionToken } from "../../lib/session-token";
import { whenVisible } from "../../lib/when-visible";
import { Button } from "../../ui/button";

type State = { step: "checking" } | { step: "exchanging" } | { step: "idle" } | { step: "error"; error: unknown };

/**
 * Local sign-in (DESIGN 3.5): `viewport-console open` opens `/login#t=<token>`. The fragment was read and stripped
 * before the router started; here it is exchanged once for a bearer session kept in `localStorage`. In proxy mode
 * no token is needed and this page moves on by itself.
 */
export function LoginPage() {
  const navigate = useNavigate();
  const { next } = useSearch({ from: "/login" });
  const [state, setState] = useState<State>({ step: "checking" });
  const [pasted, setPasted] = useState("");
  const started = useRef(false);

  const go = () =>
    void navigate({ to: next?.startsWith("/") && !next.startsWith("//") ? next : "/inbox", replace: true });

  const exchange = async (token: string) => {
    setState({ step: "exchanging" });
    // Only a visible, real navigation spends the single-use link (never a prerender or a background tab).
    await whenVisible();
    try {
      const { session } = await ConsoleClient.signIn(window.location.origin, token);
      writeSessionToken(session);
      clearCaptured("/login");
      go();
    } catch (error) {
      clearCaptured("/login");
      setState({ step: "error", error });
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once on mount
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = readCaptured("/login")?.params.get("t");
    if (token) {
      void exchange(token);
      return;
    }
    // Proxy mode (or a session still valid): already signed in.
    createClient(undefined)
      .session()
      .then(
        (s) => (s.signed_in ? go() : setState({ step: "idle" })),
        () => setState({ step: "idle" }),
      );
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: exchange is stable enough for an event handler
  useEffect(
    () =>
      onFragment((path) => {
        const token = path === "/login" ? readCaptured("/login")?.params.get("t") : undefined;
        if (token) void exchange(token);
      }),
    [],
  );

  const submitPasted = () => {
    const hash = pasted.trim().split("#")[1] ?? "";
    const token = new URLSearchParams(hash).get("t") ?? (pasted.trim().startsWith("vcl_") ? pasted.trim() : "");
    if (token) void exchange(token);
    else
      setState({
        step: "error",
        error: new Error("That is not a sign-in link. It looks like http://127.0.0.1:7071/login#t=..."),
      });
  };

  return (
    <div className="grid min-h-dvh place-items-center bg-bg px-4 py-10">
      <div className="w-full max-w-[420px]">
        <div className="mb-8 flex items-center gap-2.5">
          <LogoMark className="h-7 w-7 text-ink" />
          <div className="leading-tight">
            <p className="text-[15px] font-medium">Viewport Console</p>
            <p className="font-mono text-[11px] text-muted">{window.location.host}</p>
          </div>
        </div>
        <div className="rounded-lg border border-border bg-surface p-6 shadow-sm">
          {state.step === "checking" || state.step === "exchanging" ? (
            <div className="flex items-center gap-2.5 text-sm text-muted" aria-busy="true">
              <span className="dot" data-tone="muted" data-pulse />
              {state.step === "exchanging" ? "Signing in" : "Checking for a session"}
            </div>
          ) : (
            <>
              <h1 className="text-[17px] font-medium tracking-[-0.01em]">Sign in</h1>
              <p className="mt-1.5 text-sm leading-relaxed text-muted">
                Console signs you in with a one-time link from the machine it runs on. Run this there and open the link
                it prints:
              </p>
              <div className="mt-4 flex items-center justify-between gap-2 rounded-md border border-border bg-surface-2/60 py-1.5 pl-3 pr-1.5">
                <code className="flex items-center gap-2 font-mono text-[13px]">
                  <RiTerminalLine size={14} className="text-muted" />
                  viewport-console open
                </code>
                <CopyButton value="viewport-console open" label="Copy command" />
              </div>
              {state.step === "error" && <ErrorState error={state.error} className="mt-4" />}
              <form
                className="mt-5 border-t border-border pt-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitPasted();
                }}
              >
                <label htmlFor="link" className="label">
                  Or paste the sign-in link
                </label>
                <div className="flex gap-2">
                  <input
                    id="link"
                    className="field font-mono text-[12.5px]"
                    placeholder="http://127.0.0.1:7071/login#t=..."
                    value={pasted}
                    onChange={(e) => setPasted(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <Button type="submit" variant="primary" size="md" disabled={!pasted.trim()} aria-label="Sign in">
                    <RiArrowRightLine size={16} />
                  </Button>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-muted">
                  Links work once and expire after 10 minutes. Behind an identity-aware proxy, Console signs you in
                  through the proxy instead.
                </p>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

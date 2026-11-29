import os from "node:os";
import { PeerName } from "@viewportai/daemon/protocol";
import { ConsoleError } from "../errors.js";
import { daemonIdOf, groupFingerprint } from "../pairing/keys.js";
import { type PairingPreview, type PairLink, PairLinkError, parsePairLink, previewPairing } from "../pairing/link.js";
import { exportLine, type HomeGuard, unprotectedHomeMessage } from "../store/home-guard.js";
import type { ConsoleIdentity } from "../store/identity.js";
import type { DaemonHub } from "./hub.js";
import type { DaemonRecord, DaemonRegistry } from "./registry.js";
import { assertDialable, type Lookup } from "./ssrf.js";
import { type PairChannel, TransportError } from "./transport.js";

export interface PairingOptions {
  hub: DaemonHub;
  registry: DaemonRegistry;
  identity: ConsoleIdentity;
  /** Console's peer name as daemons show it: "Viewport Console (<host>)". */
  name?: string;
  lookup?: Lookup;
  /** The loopback direct target a local daemon is asked to offer (DESIGN 4.5 step 4). */
  localDirectUrl?: string;
  /** Whether the local daemon hides Console's home from its agents; local pairing refuses when it does not. */
  homeGuard?: HomeGuard;
}

export interface PairLocalOptions {
  /** On start: keep a working pairing with this daemon instead of pairing again. */
  keep?: boolean;
  /**
   * Pair even though the daemon does not hide Console's home from its agents (`--unprotected-home`). Console then
   * stays in its unprotected mode: the CLI token mints only read/control sign-in links.
   */
  allowUnprotectedHome?: boolean;
}

export interface PairResult {
  daemon: DaemonRecord;
  /** Both fingerprints again, for the result screen (DESIGN 4.4). */
  daemon_fingerprint: string[];
  console_fingerprint: string[];
  /** Set when the local daemon reports `child_isolation: "none"` (section 11 row 1). */
  warnings: string[];
  /** True when an existing, working pairing was kept instead of pairing again (`pairLocal({ keep: true })`). */
  kept?: boolean;
}

const claimedCode = (error: unknown): string | undefined =>
  error instanceof TransportError && error.code === "channel.rejected"
    ? ((error.details?.reject as { code?: string } | undefined)?.code ?? undefined)
    : undefined;

/**
 * What a failed pairing means (DESIGN 4.2, 4.7), each with its own status. A daemon's refusal arrives as an
 * unauthenticated `reject` frame (a relay could forge one), so every claimed reason is labeled unverified.
 */
/** The daemon's default Direct address, used for local pairing only when nothing better is known. */
const DEFAULT_LOCAL_DIRECT = "ws://127.0.0.1:7070/v1/connect";

/** `ws://0.0.0.0:7070` and `ws://[::]:7070` (listen on every interface) become the loopback address to dial. */
export function loopbackFor(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "0.0.0.0") u.hostname = "127.0.0.1";
    else if (u.hostname === "[::]") u.hostname = "[::1]";
    else return url;
    return u.toString();
  } catch {
    return url;
  }
}

export function pairFailure(error: unknown): ConsoleError {
  const code = claimedCode(error);
  if (code === "daemon.pair_offer_invalid")
    return new ConsoleError(
      "console.pair_link_used",
      "This pairing link was already used or has expired (the daemon says so; unverified). If you did not use it, run `viewport-daemon peers ls` on the daemon and revoke anything you don't recognize.",
      { details: { reject: { code }, unverified: true } },
    );
  if (code === "daemon.pair_not_confirmed")
    return new ConsoleError(
      "console.pair_not_confirmed",
      "The daemon's operator did not confirm the pairing (unverified). The link is still valid until it expires: try again.",
      { details: { reject: { code }, unverified: true, retry: true } },
    );
  if (code)
    return new ConsoleError("console.pair_refused", `The daemon refused the pairing (unverified claim: ${code}).`, {
      details: { reject: { code }, unverified: true },
    });
  if (error instanceof ConsoleError) return error;
  if (error instanceof TransportError && error.code !== "console.daemon_offline")
    return new ConsoleError("console.pair_failed", `The pairing handshake failed: ${error.message}`, {
      details: { reason: error.code },
    });
  return new ConsoleError("console.pair_unreachable", "The daemon is unreachable.", {
    details: { reason: "unreachable" },
  });
}
/** Pairing flows A, B and C (DESIGN 4.2 to 4.5) against the `DaemonNetwork` seam. */
export class Pairing {
  readonly name: string;

  constructor(private readonly o: PairingOptions) {
    const host =
      os
        .hostname()
        .replace(/[^\p{L}\p{N}._-]/gu, "")
        .slice(0, 64) || "host";
    const name = o.name ?? `Viewport Console (${host})`;
    this.name = PeerName.safeParse(name).success ? name : "Viewport Console";
  }

  /** Parse and validate a link locally (no network), for the confirmation screen. */
  /** The confirmation data, plus the existing pairing when this daemon is already paired (so the UI can ask). */
  async preview(text: string): Promise<PairingPreview & { already_paired?: { role: DaemonRecord["role"] } }> {
    const link = this.#parse(text);
    const preview = await previewPairing(link, this.o.identity.peerId);
    const existing = this.o.registry.get(await daemonIdOf(link.daemonPublicKey));
    return existing ? { ...preview, already_paired: { role: existing.role } } : preview;
  }

  #parse(text: string): PairLink {
    try {
      return parsePairLink(text);
    } catch (error) {
      throw new ConsoleError(
        "console.pair_link_invalid",
        error instanceof PairLinkError ? error.message : "Invalid link.",
      );
    }
  }

  /** Flow A and B: redeem a link. Direct first, aborted before relay is tried, so two handshakes never race. */
  async pair(text: string, options: { replace?: boolean } = {}): Promise<PairResult> {
    const link = this.#parse(text);
    const daemonId = await daemonIdOf(link.daemonPublicKey);
    // A link does not carry its role, and the daemon commits the pairing during the handshake. So an existing
    // pairing is replaced only on an explicit request, never silently by whatever role a new link grants.
    const existing = this.o.registry.get(daemonId);
    if (existing && options.replace !== true)
      throw new ConsoleError(
        "console.conflict",
        `${existing.label ?? existing.name ?? daemonId} is already paired as ${existing.role}. Pairing this link replaces that pairing with the role the link grants, which is known only after pairing (it may be lower). Pair again with replace to continue.`,
        { details: { reason: "already_paired", daemon_id: daemonId, role: existing.role } },
      );
    const targets = (["direct", "relay"] as const).filter((t) => (t === "direct" ? link.directUrl : link.relayUrl));
    let lastError: unknown;
    for (const target of targets) {
      let channel: PairChannel;
      try {
        // Checked per target, right before dialing it: a forbidden or unresolvable one is skipped, not fatal.
        await assertDialable((target === "direct" ? link.directUrl : link.relayUrl)!, this.o.lookup);
        channel = await this.o.hub.network.pair(link, { identity: this.o.identity, name: this.name, target });
      } catch (error) {
        lastError = error;
        if (claimedCode(error)) break; // the daemon (or something claiming to be it) answered: do not try another target
        continue;
      }
      const result = await this.#complete(link, daemonId, channel);
      if (existing && existing.role === "controller" && result.daemon.role === "viewer")
        result.warnings.push(
          `The role changed from controller to viewer: Console can no longer control ${result.daemon.name ?? daemonId}.`,
        );
      return result;
    }
    throw this.#failure(lastError);
  }

  async #complete(link: PairLink, daemonId: string, channel: PairChannel): Promise<PairResult> {
    if (channel.handshake.daemon.id !== daemonId)
      throw new ConsoleError("console.pair_failed", "The daemon's handshake names a different daemon than the link.");
    const fields = {
      daemon_id: daemonId,
      public_key_b64: link.daemonPublicKeyB64,
      peer_id: channel.handshake.peer_id,
      name: link.name ?? channel.handshake.daemon.name,
      role: channel.handshake.role,
      relay_url: link.relayUrl ?? null,
      relay_token: link.relayToken ?? null,
      direct_url: link.directUrl ?? null,
    };
    // A pairing that already works is never overwritten or deleted by an attempt that has not succeeded: an
    // unauthenticated reject (a relay can send one) must not destroy it (DESIGN 11 row 11). A new daemon is staged
    // as pending, so an ambiguous outcome can be checked, and resumed after a restart (DESIGN 3.7).
    const existed = this.o.registry.get(daemonId) !== undefined;
    if (!existed) {
      this.o.registry.addPending(daemonId, link.daemonPublicKeyB64, {
        ...(link.directUrl ? { direct: link.directUrl } : {}),
        ...(link.relayUrl ? { relay: link.relayUrl } : {}),
      });
      await this.o.registry.upsert(fields);
    }
    const forgetNew = async () => {
      if (existed) return;
      await this.o.hub.remove(daemonId);
      this.o.registry.remove(daemonId);
      this.o.registry.removePending(daemonId);
    };
    try {
      // The first transport message admits Console (wire 5.3 step 5); with `--confirm` it waits for the operator.
      await channel.transport.request({ type: "hello", protocols: ["viewport.daemon/v1"] });
    } catch (error) {
      await channel.transport.close().catch(() => {});
      if (claimedCode(error)) {
        await forgetNew();
        throw this.#failure(error);
      }
      // Ambiguous re-pair: the offer may be burned with the new role committed. Dial the link's
      // targets in session mode; only a daemon that answers there replaces the old record, which otherwise stays.
      if (existed) {
        const adopted = await this.#verifyNewTargets(link, daemonId, fields);
        if (!adopted) throw this.#failure(error);
        return this.#result(this.o.registry.get(daemonId)!, daemonId);
      }
      // Ambiguous: the offer may be burned with Console stored. One session-mode connect decides (DESIGN 4.2).
      if (!(await this.#verifyByConnect(daemonId))) {
        await forgetNew();
        throw this.#failure(error);
      }
      this.o.registry.removePending(daemonId);
      return this.#result(this.o.registry.get(daemonId)!, daemonId);
    }
    if (existed) await this.o.registry.upsert(fields);
    this.o.registry.update(daemonId, { last_target: channel.path });
    this.o.registry.removePending(daemonId);
    await this.o.hub.adopt(daemonId, channel.transport);
    return this.#result(this.o.registry.get(daemonId)!, daemonId);
  }

  async #verifyNewTargets(
    link: PairLink,
    daemonId: string,
    fields: Parameters<DaemonRegistry["upsert"]>[0],
  ): Promise<boolean> {
    // The probe dials the link's targets: only ones the SSRF guard allows.
    const allowed = async (url: string | undefined) =>
      url !== undefined &&
      (await assertDialable(url, this.o.lookup).then(
        () => true,
        () => false,
      ));
    const direct = (await allowed(link.directUrl)) ? link.directUrl : undefined;
    const relay = (await allowed(link.relayUrl)) ? link.relayUrl : undefined;
    if (!direct && !relay) return false;
    const probe = this.o.hub.network.connect(
      {
        daemonId,
        publicKeyB64: link.daemonPublicKeyB64,
        ...(direct ? { directUrl: direct } : {}),
        ...(relay ? { relayUrl: relay, ...(link.relayToken ? { relayToken: link.relayToken } : {}) } : {}),
        probe: true,
      },
      this.o.identity,
    );
    try {
      await probe.open();
      const hello = await probe.request({ type: "hello", protocols: ["viewport.daemon/v1"] });
      await this.o.registry.upsert({
        ...fields,
        role: hello.role === "viewer" || hello.role === "controller" ? hello.role : fields.role,
      });
      this.o.registry.update(daemonId, {
        last_target: probe.state.status === "online" && probe.state.path !== "local" ? probe.state.path : null,
      });
      await this.o.hub.adopt(daemonId, probe);
      return true;
    } catch {
      await probe.close().catch(() => {});
      return false;
    }
  }

  async #verifyByConnect(daemonId: string): Promise<boolean> {
    await this.o.hub.reconnect(daemonId);
    return this.o.hub.isOnline(daemonId);
  }

  /** Resume pairings whose outcome was ambiguous when Console stopped (DESIGN 3.7). */
  async resumePending(): Promise<void> {
    for (const pending of this.o.registry.pending()) {
      if (!this.o.registry.get(pending.daemon_id)) {
        this.o.registry.removePending(pending.daemon_id);
        continue;
      }
      const ok = await this.#verifyByConnect(pending.daemon_id);
      if (!ok) {
        await this.o.hub.remove(pending.daemon_id);
        this.o.registry.remove(pending.daemon_id);
      }
      this.o.registry.removePending(pending.daemon_id);
    }
  }

  #result(record: DaemonRecord, daemonId: string): PairResult {
    return {
      daemon: record,
      daemon_fingerprint: groupFingerprint(daemonId),
      console_fingerprint: groupFingerprint(this.o.identity.peerId),
      warnings: [],
    };
  }

  #failure(error: unknown): ConsoleError {
    return pairFailure(error);
  }

  /** Flow C (DESIGN 4.5): the daemon running as this OS user, over its local socket. */
  async pairLocal(options: PairLocalOptions = {}): Promise<PairResult> {
    const local = await this.o.hub.network.local?.();
    if (!local)
      throw new ConsoleError(
        "console.not_found",
        "No local daemon is running as this user (or its token is not 0600).",
      );
    try {
      const hello = await local.hello();
      const isolationWarning =
        hello.child_isolation === "none"
          ? [
              "This daemon reports no child isolation: agents on that machine running as the same OS user can read the daemon's home and Console's key, and act as Console.",
            ]
          : [];
      this.o.homeGuard?.noteLocal(hello.daemon.id);
      // A daemon that isolates its children hides only the homes it knows: Console's must be one of them.
      const guard = hello.child_isolation === "home" ? this.o.homeGuard : undefined;
      const homeCheck = guard?.check(hello);
      const homeWarning: string[] = [];
      const refuseHome = (verified: boolean) => {
        const message = unprotectedHomeMessage(guard!.home!, verified);
        if (!options.allowUnprotectedHome)
          throw new ConsoleError("console.home_unprotected", `${message} To pair anyway: --unprotected-home.`, {
            details: { home: guard!.home, fix: exportLine(guard!.home!), verified },
          });
        homeWarning.push(
          `${message} Paired anyway (--unprotected-home); sign-in links from the CLI token leave out approve.`,
        );
      };
      // An older daemon does not list its deny roots: the interim rule decides now.
      if (homeCheck && !homeCheck.verified && homeCheck.coverage === "unprotected") refuseHome(false);
      // An older daemon that does not list its deny roots, with Console's home in $VIEWPORT_CONSOLE_HOME: covered only
      // if the daemon was started with the same variable, which Console cannot see.
      if (homeCheck && !homeCheck.verified && homeCheck.coverage === "env")
        homeWarning.push(
          `This daemon's hello has no isolation list (the paths it hides from its agents), so Console cannot check that it hides ${guard!.home}; it assumes the daemon was started with the same VIEWPORT_CONSOLE_HOME. If it was not, agents can read Console's keys: restart the daemon from a shell with \`${exportLine(guard!.home!)}\`.`,
        );
      const recheckAfterOffer = homeCheck?.verified === true && homeCheck.coverage === "unprotected";
      // On start (`keep`): a daemon already paired with this Console and answering keeps its pairing and paired_at.
      // Only one that is not paired, or whose pairing no longer works, is paired again.
      if (options.keep && !recheckAfterOffer) {
        const existing = this.o.registry.get(hello.daemon.id);
        if (existing) {
          if (!this.o.hub.isOnline(existing.daemon_id)) await this.o.hub.reconnect(existing.daemon_id).catch(() => {});
          if (this.o.hub.isOnline(existing.daemon_id))
            return {
              ...this.#result(existing, existing.daemon_id),
              warnings: [...homeWarning, ...isolationWarning],
              kept: true,
            };
        }
      }
      // A daemon.json written by another daemon (a stale file, a different daemon on the socket) says nothing here.
      const recorded = local.daemonId && local.daemonId !== hello.daemon.id ? undefined : local.directUrl;
      // Where the daemon really listens: config first, then what the daemon recorded; the default only as a guess.
      if (this.o.localDirectUrl === undefined && recorded === null)
        throw new ConsoleError(
          "console.pair_unreachable",
          "The daemon on this machine runs with Direct off, and local pairing redeems its link over Direct. Start the daemon with Direct on, or pair through a relay link (viewport-daemon pair).",
          { details: { reason: "direct_off" } },
        );
      // A daemon listening on every interface (`--direct 0.0.0.0`) is reached on this machine over loopback.
      const directUrl = loopbackFor(this.o.localDirectUrl ?? recorded ?? DEFAULT_LOCAL_DIRECT);
      const guessed = this.o.localDirectUrl === undefined && recorded == null;
      let offer: { link: string };
      try {
        offer = await local.offer({
          role: "controller",
          direct_url: directUrl,
          name: hello.daemon.name,
          ttl_ms: 30_000,
          // A daemon that knows this field adds Console's home to its deny roots; older daemons ignore it.
          ...(guard?.realHome() ? { console_home: guard.realHome()! } : {}),
        });
      } catch (error) {
        if ((error as { code?: string }).code === "daemon.forbidden")
          throw new ConsoleError(
            "console.forbidden",
            "This daemon does not allow local pairing (local_pairing: false). Run `viewport-daemon pair` and paste the link.",
          );
        throw error;
      }
      // A daemon that lists its deny roots and did not cover Console's home at hello: ask again now that the offer
      // carried console_home. An offer left unredeemed simply expires.
      if (recheckAfterOffer && guard!.check(await local.hello()).coverage === "unprotected") refuseHome(true);
      const link = this.#parse(offer.link);
      if ((await daemonIdOf(link.daemonPublicKey)) !== hello.daemon.id)
        throw new ConsoleError("console.pair_failed", "The local daemon's link names a different daemon key.");
      // The local daemon always offers a controller pairing, so replacing an existing one never lowers it.
      const result = await this.pair(offer.link, { replace: true });
      if (guessed)
        result.warnings.push(
          `Could not read the daemon's Direct address (daemon.json in its home), so Console assumed ${DEFAULT_LOCAL_DIRECT}. Set daemon.local_direct_url in console.yaml if it listens elsewhere.`,
        );
      result.warnings.push(...homeWarning, ...isolationWarning);
      return result;
    } finally {
      await local.close();
    }
  }

  /** Unpair (DESIGN 4.7): `peer.leave` when reachable, then forget the record and its relay token. */
  async unpair(daemonId: string): Promise<{ left: boolean; command?: string }> {
    const record = this.o.registry.get(daemonId);
    if (!record) throw new ConsoleError("console.not_found", `No paired daemon ${daemonId}.`);
    let left = false;
    if (this.o.hub.isOnline(daemonId)) {
      left = await this.o.hub.request(daemonId, { type: "peer.leave" }).then(
        () => true,
        () => false,
      );
    }
    await this.o.hub.remove(daemonId);
    this.o.registry.remove(daemonId);
    return left ? { left } : { left, command: `viewport-daemon peers revoke ${record.peer_id}` };
  }
}

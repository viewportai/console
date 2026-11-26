/**
 * `@viewportai/console`: a local, self-hostable control plane for agents you run yourself.
 *
 *   const app = await createConsole();                                     // ~/.viewport/console by default
 *   await app.sources.add({ kind: "evals", dir: ".viewport/evals/runs" });
 *   await app.listen();                                                    // 127.0.0.1:7071; or mount app.fetch
 */

export type { AuthMode, TokenRecord, UserRecord } from "./auth/auth.js";
export type { ConsoleRole, Principal, Scope } from "./auth/principal.js";
export {
  type CloudflareAccessOptions,
  cloudflareAccessProof,
  type HeaderProofOptions,
  headerProof,
  type IdentityProof,
  type TailscaleLocalApi,
  tailscaleProof,
  tailscaleSocket,
} from "./auth/proxy.js";
export type { EventCacheOptions, Redactor } from "./cache/event-cache.js";
export { redactSecrets } from "./cache/redact.js";
export type { Clock, ClockTimer } from "./clock.js";
export type { ConfigFile } from "./config/config.js";
export { type ConsoleApp, type ConsoleOptions, type ConsoleServices, createConsole } from "./console.js";
export { type ClientNetworkOptions, clientNetwork } from "./daemons/client-network.js";
export {
  type InProcessDaemon,
  type InProcessDaemonOptions,
  type InProcessNetwork,
  inProcessDaemon,
  inProcessNetwork,
} from "./daemons/in-process.js";
export type { Lookup } from "./daemons/ssrf.js";
export {
  type ConnectionState,
  type DaemonNetwork,
  DaemonRequestError,
  type DaemonTarget,
  type DaemonTransport,
  type LocalDaemonAccess,
  type PairChannel,
  type RequestBody,
  TransportError,
} from "./daemons/transport.js";
export { CONSOLE_ERRORS, ConsoleError, type ConsoleErrorCode, type ErrorBody, isConsoleError } from "./errors.js";
export type { AnswerInput, AnswerResult, InboxItem, InboxStatus } from "./inbox/item.js";
export { formatFingerprint, groupFingerprint } from "./pairing/keys.js";
export { type PairingPreview, type PairLink, parsePairLink } from "./pairing/link.js";
export type { SourceInput, SourceKind, SourceRecord } from "./sources/registry.js";
export {
  jsonlTrajectories,
  type RunSummary,
  type StitchedRun,
  stitch,
  type TrajectoryStore,
} from "./trajectories/store.js";

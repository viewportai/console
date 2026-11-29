import { describe, expect, it } from "vitest";
import { pairFailure } from "../src/daemons/pairing.js";
import { TransportError } from "../src/daemons/transport.js";
import { CONSOLE_ERRORS } from "../src/errors.js";

/** Each way a pairing fails has its own code, status and plain words (DESIGN 4.2, 4.7). */
describe("pairing failures", () => {
  const rejected = (code: string) =>
    new TransportError("channel.rejected", "rejected", { reject: { code, message: "claimed" } });
  const cases: [string, unknown, string, number, RegExp][] = [
    [
      "a used or expired link",
      rejected("daemon.pair_offer_invalid"),
      "console.pair_link_used",
      410,
      /already used or has expired.*unverified/,
    ],
    [
      "an operator who did not confirm",
      rejected("daemon.pair_not_confirmed"),
      "console.pair_not_confirmed",
      409,
      /did not confirm.*unverified/,
    ],
    [
      "another refusal",
      rejected("daemon.forbidden"),
      "console.pair_refused",
      403,
      /refused.*unverified claim: daemon\.forbidden/,
    ],
    [
      "an unreachable daemon",
      new TransportError("console.daemon_offline", "no route"),
      "console.pair_unreachable",
      504,
      /unreachable/,
    ],
    ["any other failure to connect", new Error("ECONNREFUSED"), "console.pair_unreachable", 504, /unreachable/],
    [
      "a broken handshake",
      new TransportError("channel.protocol_error", "bad message 2"),
      "console.pair_failed",
      502,
      /handshake failed: bad message 2/,
    ],
  ];
  for (const [what, error, code, status, words] of cases)
    it(`maps ${what} to ${code} (${status})`, () => {
      const failure = pairFailure(error);
      expect(failure.code).toBe(code);
      expect(CONSOLE_ERRORS[failure.code as keyof typeof CONSOLE_ERRORS]).toBe(status);
      expect(failure.message).toMatch(words);
    });
});

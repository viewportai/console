import { UlidIds } from "@viewportai/core";
import type { Clock } from "./clock.js";

/** Produces `<prefix>_<ulid>` ids. Injectable so tests are deterministic. */
export interface IdGenerator {
  next(prefix: string): string;
}

export const ulidIds = (clock: Clock): IdGenerator => new UlidIds({ clock });

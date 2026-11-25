/**
 * Presence-based event bookkeeping (DESIGN 5.1), shared by the server cache and the browser client so ordering and
 * dedupe are identical on both sides. Browser-safe, no I/O.
 *
 * A session's seqs start at 1 and increase by 1 (wire 3.5). Console records which seqs it holds as merged ranges,
 * plus ranges the daemon compacted (permanent gaps). `contiguousThrough` is the highest n with every seq in 1..n held
 * or compacted; anything missing below the newest seen seq is a hole to fetch with `session.events`.
 */
export type SeqRange = [from: number, to: number];

function insert(ranges: SeqRange[], from: number, to: number): SeqRange[] {
  const out: SeqRange[] = [];
  let placed = false;
  let [a, b] = [from, to];
  for (const [x, y] of ranges) {
    if (y + 1 < a) out.push([x, y]);
    else if (b + 1 < x) {
      if (!placed) {
        out.push([a, b]);
        placed = true;
      }
      out.push([x, y]);
    } else {
      a = Math.min(a, x);
      b = Math.max(b, y);
    }
  }
  if (!placed) out.push([a, b]);
  return out;
}

const contains = (ranges: readonly SeqRange[], seq: number): boolean => ranges.some(([a, b]) => seq >= a && seq <= b);

export interface PresenceState {
  present: SeqRange[];
  compacted: SeqRange[];
  latest: number;
}

export class Presence {
  #present: SeqRange[];
  #compacted: SeqRange[];
  #latest: number;

  constructor(state: Partial<PresenceState> = {}) {
    this.#present = (state.present ?? []).map(([a, b]) => [a, b]);
    this.#compacted = (state.compacted ?? []).map(([a, b]) => [a, b]);
    this.#latest = state.latest ?? 0;
  }

  /** Held or compacted. */
  has(seq: number): boolean {
    return contains(this.#present, seq) || contains(this.#compacted, seq);
  }

  /** Record `seq` as held. Returns false when it already was (drop it: exactly-once by presence, wire 3.5). */
  add(seq: number): boolean {
    if (!Number.isInteger(seq) || seq < 1 || this.has(seq)) return false;
    this.#present = insert(this.#present, seq, seq);
    if (seq > this.#latest) this.#latest = seq;
    return true;
  }

  /** The daemon compacted `from..to` (`earliest_seq > after_seq + 1`, wire 3.5): a permanent gap, never fetched. */
  compact(from: number, to: number): void {
    if (to < from || to < 1) return;
    this.#compacted = insert(this.#compacted, Math.max(1, from), to);
    if (to > this.#latest) this.#latest = to;
  }

  /** The daemon reported seqs up to `seq` exist (`latest_seq`, `last_seq`, or a lag's `resume_from_seq - 1`). */
  observe(seq: number): void {
    if (seq > this.#latest) this.#latest = seq;
  }

  get latest(): number {
    return this.#latest;
  }

  /** Every seq in 1..n is held or compacted. */
  get contiguousThrough(): number {
    const covered = this.#compacted.reduce((acc, [a, b]) => insert(acc, a, b), this.#present);
    const first = covered[0];
    return first && first[0] === 1 ? first[1] : 0;
  }

  /** The lowest seq not yet held: where a resubscribe resumes (`after_seq` = this - 1). */
  get lowestUnfilled(): number {
    return this.contiguousThrough + 1;
  }

  /** Missing ranges up to `latest` (not held, not compacted). */
  holes(): SeqRange[] {
    const covered = this.#compacted.reduce((acc, [a, b]) => insert(acc, a, b), this.#present);
    const holes: SeqRange[] = [];
    let next = 1;
    for (const [a, b] of covered) {
      if (a > next) holes.push([next, Math.min(a - 1, this.#latest)]);
      next = Math.max(next, b + 1);
      if (next > this.#latest) break;
    }
    if (next <= this.#latest) holes.push([next, this.#latest]);
    return holes.filter(([a, b]) => a <= b);
  }

  /** How many events were compacted away (for "Earlier output was compacted by the daemon (N events)"). */
  get compactedCount(): number {
    return this.#compacted.reduce((n, [a, b]) => n + (b - a + 1), 0);
  }

  toJSON(): PresenceState {
    return { present: this.#present, compacted: this.#compacted, latest: this.#latest };
  }
}

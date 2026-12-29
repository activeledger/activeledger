import { ActiveOptions } from "@activeledger/activeoptions";

const DEFAULT_SECONDS = 15;

/** How long a node looks for the others after it starts, or its list of nodes is replaced, before it counts the missing ones as gone */
const DISCOVERY_MS = 60_000;

/** The value as a number of seconds, 0 or more, or undefined when it is not one. A command line flag gives text */
const seconds = (value: unknown): number | undefined => {
  const read = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof read === "number" && Number.isFinite(read) && read >= 0 ? read : undefined;
};

/**
 * How long fewer nodes than consensus needs have to have been available before
 * this node gives up on them (`tooFewNodesSeconds`), 0 for never
 */
export const tooFewNodesMs = (): number =>
  (seconds(ActiveOptions.get<unknown>("tooFewNodesSeconds", DEFAULT_SECONDS)) ?? DEFAULT_SECONDS) * 1000;

/** What is wrong with the `tooFewNodesSeconds` in the configuration, if anything */
export const tooFewNodesProblem = (): string | undefined => {
  const value = ActiveOptions.get<unknown>("tooFewNodesSeconds", DEFAULT_SECONDS);
  return seconds(value) === undefined
    ? `tooFewNodesSeconds is ${JSON.stringify(value)}, not a number of seconds of 0 or more, so ${DEFAULT_SECONDS} is used`
    : undefined;
};

interface Needed {
  /** There have been enough since this node began to look for them, so the ones missing now are gone, not still to be found */
  met: boolean;
  /** Since when there are too few */
  since?: number;
}

/**
 * Since when too few of the nodes have been available, as this node sees it:
 * fewer than consensus needs, or for a `$unanimous` transaction, not all of them.
 * It counts from when there were enough, or else from DISCOVERY_MS after the
 * node began to look for the others.
 *
 * A node this one cannot reach may still get its transactions from the others
 * and send its votes back. One that does is counted (`hear`), until a
 * transaction has waited in vain for its vote (`forget`). One transaction is let
 * through in every `tooFewNodesSeconds`, to find that out.
 */
export class NodesHome {
  private consensus: Needed = { met: false };
  private all: Needed = { met: false };
  /** When this node began to look for the others */
  private began: number;
  /** Nodes that sent this one something while it could not reach them, and when they last did */
  private heard = new Map<string, number>();
  /** When a transaction that needs votes was last let through */
  private tried = -Infinity;

  /**
   * @param quorum How many nodes there are, are home (this one and those in `heard` included) and are needed
   * @param now A clock that is not set back or forward
   */
  constructor(
    private quorum: (heard?: ReadonlyMap<string, number>) => { configured: number; home: number; needed: number },
    private now: () => number = () => performance.now()
  ) {
    this.began = this.now();
  }

  /** Looks at which nodes are home. Called every second, and before each answer below */
  public look(): void {
    const { configured, home, needed } = this.quorum();
    this.note(this.consensus, home >= needed);
    this.note(this.all, home >= configured);
  }

  private note(state: Needed, enough: boolean): void {
    if (enough) {
      state.met = true;
      state.since = undefined;
    } else if (state.met || this.now() - this.began >= DISCOVERY_MS) {
      state.since ??= this.now();
    }
  }

  /** Have too few been within reach for `tooFewNodesSeconds`? */
  public away(unanimous = false): boolean {
    this.look();
    const { since } = unanimous ? this.all : this.consensus;
    const limit = tooFewNodesMs();
    return limit > 0 && since !== undefined && this.now() - since >= limit;
  }

  /** The same, and there are still too few with the ones that were heard from */
  public tooFew(unanimous = false): boolean {
    if (!this.away(unanimous)) return false;
    const { configured, home, needed } = this.available();
    return home < (unanimous ? configured : needed);
  }

  /**
   * Is a transaction that needs votes refused? Not when none has been let through
   * for `tooFewNodesSeconds`. An `$instant` one is not let through for that: it is
   * answered before the votes
   */
  public refuses(unanimous = false, instant = false): boolean {
    if (this.tooFew(unanimous) && (instant || this.now() - this.tried < tooFewNodesMs())) return true;
    if (!instant) this.tried = this.now();
    return false;
  }

  /** How many there are, counting the ones that were heard from, and are needed */
  public available() {
    return this.quorum(this.heard);
  }

  /** A node this one cannot reach sent it something */
  public hear(reference: string): void {
    this.heard.set(reference, this.now());
  }

  /** A transaction has waited `tooFewNodesSeconds` for the vote of this node, which may have sent something else since */
  public forget(reference: string, since: number): void {
    if (this.heard.get(reference)! < since) this.heard.delete(reference);
  }

  /** The neighbourhood was replaced: its nodes are to be found again */
  public restart(): void {
    this.consensus = { met: false };
    this.all = { met: false };
    this.began = this.now();
    this.heard.clear();
  }
}

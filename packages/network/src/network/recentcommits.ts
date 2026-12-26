/**
 * Which id a transaction was committed under a short while ago, by its first
 * id: one that waited for its streams meanwhile, or comes again under another
 * id, is recognised without a read. It only ever says "committed as"; that it
 * holds nothing means nothing.
 */
export class RecentCommits {
  /** Every one is held as long, so the oldest come first */
  private readonly held = new Map<string, { umid: string; at: number }>();

  constructor(
    private readonly holdMs: number,
    private readonly max: number
  ) {}

  /**
   * @param {string} first The first id of the transaction
   * @param {string} umid The id it was committed under
   * @param {number} waitingSince Since when the longest waiting transaction
   * waits: what was committed after that is kept until it has had its turn
   */
  public note(first: string, umid: string, waitingSince = Infinity): void {
    const now = Date.now();
    this.held.delete(first);
    this.held.set(first, { umid, at: now });
    const until = Math.min(now, waitingSince) - this.holdMs;
    for (const [id, { at }] of this.held) {
      if (at > until && this.held.size <= this.max) break;
      this.held.delete(id);
    }
  }

  public get(first: string): string | undefined {
    return this.held.get(first)?.umid;
  }

  public get size(): number {
    return this.held.size;
  }
}

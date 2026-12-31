import { expect } from "chai";
import "mocha";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveOptions } from "@activeledger/activeoptions";
import { Provider } from "../packages/restore/src/modules/provider/provider";
import { UmidList } from "../packages/restore/src/modules/umid-list/umid-list";

/**
 * `activerestore --umid-list` against two in-memory databases that page and
 * answer as the node's store does.
 */
describe("activerestore --umid-list", () => {
  const keep: any = {};
  const START = 1700000000000;
  let opts: Record<string, any>;
  let logs: { level: string; text: string }[];
  let ledger: Map<string, any>;
  let events: Map<string, any>;
  let posts: number;
  let refuse: (id: string) => boolean;
  /** Called after each page the ledger answers */
  let onLedgerPage: () => void;

  const umid = (n: number) => n.toString(16).padStart(8, "0").repeat(8);
  const hold = (id: string, time: number) =>
    ledger.set(`${id}:umid`, { _id: `${id}:umid`, _rev: "1-a", umid: { $umid: id, $datetime: new Date(time).toISOString() } });
  const list = (id: string, time: number) => events.set(`umid:${time},${id}`, { _id: `umid:${time},${id}` });
  const listed = () => [...events.keys()].filter((id) => id.startsWith("umid:")).map((id) => id.split(",")[1]);
  const said = (text: string, level?: string) => logs.some((l) => l.text.includes(text) && (!level || l.level === level));

  const allDocs = (docs: Map<string, any>) => async (o: any) => {
    if (o.keys) return { rows: o.keys.filter((k: string) => docs.has(k)).map((k: string) => ({ doc: docs.get(k) })) };
    const end = o.endkey ? o.endkey.slice(0, -1) + "香" : "\uffff";
    const ids = [...docs.keys()].sort().filter((id) => id >= (o.startkey ?? "") && id < end);
    return { rows: ids.slice(0, o.limit).map((id) => ({ _id: id, id, key: id })) };
  };

  const run = () => new UmidList(0).run();

  beforeEach(() => {
    opts = { fast: true };
    logs = [];
    ledger = new Map();
    events = new Map();
    posts = 0;
    refuse = () => false;
    onLedgerPage = () => undefined;
    keep.get = (ActiveOptions as any).get;
    (ActiveOptions as any).get = (k: string, d: any) => (k in opts ? opts[k] : d);
    for (const level of ["info", "warn", "error"]) {
      keep[level] = (ActiveLogger as any)[level];
      (ActiveLogger as any)[level] = (...a: any[]) => logs.push({ level, text: String(a[a.length - 1]) });
    }
    keep.database = Provider.database;
    keep.eventDatabase = Provider.eventDatabase;
    // Only what the run may use: any other call, a write to the ledger included, throws
    (Provider as any).database = {
      allDocs: async (o: any) => {
        const answer = await allDocs(ledger)(o);
        onLedgerPage();
        return answer;
      },
    };
    (Provider as any).eventDatabase = {
      allDocs: allDocs(events),
      post: async (doc: any) => {
        posts++;
        if (refuse(doc._id)) return null;
        events.set(doc._id, doc);
        return { ok: true };
      },
    };
  });

  afterEach(() => {
    (ActiveOptions as any).get = keep.get;
    for (const level of ["info", "warn", "error"]) (ActiveLogger as any)[level] = keep[level];
    (Provider as any).database = keep.database;
    (Provider as any).eventDatabase = keep.eventDatabase;
  });

  it("adds a row for each held transaction without one, over several pages, and no other", async () => {
    // Listed in another order than the ids, as rows are kept by time
    for (let n = 0; n < 1300; n++) {
      hold(umid(n), START + 1300 - n);
      if (n % 3) list(umid(n), START + 1300 - n);
    }
    list(umid(5000), START);
    ledger.set(umid(1), { _id: umid(1) });
    ledger.set(`${umid(1)}:stream`, { _id: `${umid(1)}:stream` });
    ledger.set("short:umid", { _id: "short:umid" });
    events.set(`fail:${START},${umid(9999)}`, {});
    const before = Date.now();

    expect(await run()).to.equal(true);
    expect(posts).to.equal(434);
    expect(listed().sort()).to.deep.equal([...Array(1300).keys(), 5000].map(umid));
    const [added] = [...events.keys()].filter((id) => id.endsWith(`,${umid(0)}`));
    expect(Number(added.slice(5).split(",")[0]), "keyed by write time").to.be.within(before, Date.now());
    expect(events.get(added)).to.deep.equal({ _id: added });
    expect(said("1300 held, 434 not listed, 434 added")).to.equal(true);
  });

  it("adds nothing on a second run", async () => {
    list(umid(1), START);
    hold(umid(1), START);
    hold(umid(2), START + 1);
    expect(await run()).to.equal(true);
    expect(await run()).to.equal(true);
    expect(posts).to.equal(1);
    expect(said("2 held, 0 not listed, 0 added")).to.equal(true);
  });

  it("--dry-run counts and writes nothing", async () => {
    opts["dry-run"] = true;
    list(umid(1), START);
    hold(umid(1), START);
    hold(umid(2), START + 1);
    expect(await run()).to.equal(true);
    expect(posts).to.equal(0);
    expect(said("1 not listed, 1 would be added (dry run)")).to.equal(true);
  });

  it("leaves out what is dated before the oldest row, as prune may have removed its row, unless told", async () => {
    hold(umid(1), START - 1);
    hold(umid(2), START);
    hold(umid(3), START + 1);
    list(umid(2), START);
    expect(await run()).to.equal(true);
    expect(listed()).to.have.members([umid(2), umid(3)]);
    expect(said("1 transaction(s) dated before the oldest entry", "warn")).to.equal(true);

    opts["include-older"] = true;
    expect(await run()).to.equal(true);
    expect(listed()).to.have.members([umid(1), umid(2), umid(3)]);
  });

  it("with no rows at all everything counts as older", async () => {
    hold(umid(1), START);
    expect(await run()).to.equal(true);
    expect(posts).to.equal(0);
    opts["include-older"] = true;
    expect(await run()).to.equal(true);
    expect(listed()).to.deep.equal([umid(1)]);
  });

  it("gives a transaction committed during the run no second row", async () => {
    list(umid(1), START);
    hold(umid(1), START);
    hold(umid(2), START + 5);
    // Its document is in the first list, its row lands before the rows are read
    onLedgerPage = () => void list(umid(2), START + 5);
    expect(await run()).to.equal(true);
    expect(posts).to.equal(0);
  });

  it("is false when a row could not be written, and the rest are added", async function () {
    this.timeout(10000);
    list(umid(1), START);
    for (let n = 1; n < 5; n++) hold(umid(n), START + n);
    refuse = (id) => id.endsWith(umid(3));
    expect(await run()).to.equal(false);
    expect(listed()).to.have.members([1, 2, 4].map(umid));
    expect(said("1 transaction(s) could not be added", "error")).to.equal(true);
  });

  it("stops writing after three rows in a row fail, and still counts the rest", async function () {
    this.timeout(15000);
    list(umid(1), START);
    for (let n = 1; n < 10; n++) hold(umid(n), START + n);
    refuse = () => true;
    expect(await run()).to.equal(false);
    expect(new Set(logs.filter((l) => l.text.includes("not written")).map((l) => l.text)).size).to.equal(3);
    expect(said("8 transaction(s) could not be added", "error")).to.equal(true);
  });

  for (const name of ["database", "eventDatabase"] as const) {
    it(`is false, with nothing written, when the ${name} does not answer`, async () => {
      hold(umid(1), START);
      (Provider as any)[name].allDocs = async () => null;
      expect(await run()).to.equal(false);
      expect(posts).to.equal(0);
      expect(said("was not completed", "error")).to.equal(true);
    });
  }

  it("is refused together with --full", async () => {
    opts.full = true;
    expect(await run()).to.equal(false);
    expect(said("--umid-list and --full", "error")).to.equal(true);
  });
});

/**
 * What an entry node sends on for a fixed set of submissions, at a fixed time:
 * every entry given to Host.pending(), as the other nodes receive it. Takes the
 * modules, so the same submissions can be made to another checkout's code.
 */
export const AT = Date.UTC(2027, 0, 15, 10, 20, 30, 456);
const STREAM = "5a".repeat(32);
const $tx = { $namespace: "ns", $contract: "c0".repeat(32), $i: { [STREAM]: { b: 1, a: [1, 2.5, "\u00e9\u4e16"] } }, $o: { [STREAM]: { n: null } } };
const $expire = "2027-01-15T11:00:00.000Z";
const $sigs = { [STREAM]: "c2lnbmF0dXJl" };

export const SUBMISSIONS: Record<string, any> = {
  "no $expire": { $tx, $sigs },
  "with $expire": { $tx: { ...$tx, $expire }, $sigs },
  "keys in another order, self signed": { $selfsign: true, $sigs, $tx },
  "fields of its own": { $tx, $sigs, note: "x", $attempt: 7, $replaces: "e".repeat(64), $unanimous: true },
  "fields of its own, with $expire": { $tx: { ...$tx, $expire }, $sigs, note: "x", $attempt: 7 },
  "named territory": { $tx, $sigs, $territoriality: "me" },
};

export interface EntryModules {
  Endpoints: any;
  Home: any;
  ActiveOptions: any;
}

/** The entries sent on when the node's locks are busy the first `busy` times */
export async function sendEntries({ Endpoints, Home, ActiveOptions }: EntryModules, build: number, body: any, busy = 0, over: any = {}): Promise<any[]> {
  const RealDate = Date;
  const wasBuild = ActiveOptions.get("build", 0);
  const wasReference = Home.reference;
  const sent: any[] = [];
  const host: any = {
    reference: "me",
    resentAs: async () => undefined,
    mayBeStored: () => false,
    rememberResent: () => undefined,
    release: () => undefined,
    terriMap: () => "me",
    neighbourhood: { get: () => ({}), keys: () => [], count: () => 4 },
    pending: async (entry: any) => {
      sent.push(JSON.parse(JSON.stringify(entry)));
      if (sent.length <= busy) throw { status: 100, error: "Busy Locks" };
      return { status: 200, data: { ...entry, $nodes: { me: { vote: true, commit: true } } } };
    },
    ...over,
  };
  class FixedDate extends RealDate {
    constructor(...args: any[]) {
      super(...((args.length ? args : [AT]) as [any]));
    }
    static now() {
      return AT;
    }
  }
  try {
    ActiveOptions.set("build", build);
    Home.reference = "me";
    (global as any).Date = FixedDate;
    await Endpoints.ExternalInitalise(host, JSON.parse(JSON.stringify(body)), "10.0.0.9", { exists: async () => false, get: async () => { throw new Error("missing"); } });
  } finally {
    (global as any).Date = RealDate;
    Home.reference = wasReference;
    ActiveOptions.set("build", wasBuild);
  }
  return sent;
}

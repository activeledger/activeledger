/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as https from "https";
import * as path from "path";
import { X509Certificate, createHash, randomBytes } from "crypto";
import { ContractScope } from "@activeledger/activeutilities";
import * as net from "net";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { AgentConfig, HostAccess, PROCESS_ACCESS, addressList, bindRefusal, isLoopbackAddress, loginConfigRefusal, nodePath, nodeRefusal, startRefusal } from "./config";
import { OWNER_ROLES, Owner, OwnerAuth, OwnerRole, cleanLabel, loadOwners } from "./auth";
import { CLAIM_RESET, INVITE_HOURS, OwnerLogin, Reply, SESSION_MAX_MS, Session, addressKey, clientAddress, redactAddress, readSessionCookie, sessionCookie } from "./login";
import { Approvals, CONFIG_CHANGE, permissionText } from "./approve";
import { UpdatesClient } from "./updates";
import { ConfigChanges } from "./configchanges";
import { readConfigView } from "./configview";
import { AuditBudget, AuditEntry, AuditInput, AuditLog, ChainCheck, auditSegments, ownersFromLog } from "./audit";
import { Cached, Collectors } from "./collect";
import { History } from "./history";
import { HUB_LIMITS, HubLimits, LIVE_POLLING_NOTE, LiveHub, UpstreamOpener, Viewer, storageUpstream, viewUpstream } from "./live";
import { PROXY_PREFIX, filterProxied, proxyTarget, storeGet, storeList, withoutVolatile } from "./proxy";
import { NODE_MODE_HINT, nodeErrorText, storeErrorText } from "./storage";
import { readPlainFile } from "./safefile";
import { nextOpening, windowOpen } from "./windows";
import { TLS_CHECK_MS, TlsMaterial, loadTls, localCa, mobileconfig, ownerFiles, selfSigned, systemdListenFd, tlsFilesChanged, tlsHosts, tlsLogin, tlsOn } from "./tls";

const STATUS_NAMES = ["unrecognised", "pairing", "recognised", "unstable", "stable"];

/** A node status read older than this is not shown as up */

/** This agent's package version, answered by /o/hello so the updater can check a switched release runs */
const AGENT_VERSION: string = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version);
  } catch {
    return "unknown";
  }
})();
export const STATUS_STALE_MS = 15000;

/** What the page calls this node: the name in the agent's config, or the host's name. The host's name is for signed-in owners only */
export const nodeName = (config: Pick<AgentConfig, "name">, host = os.hostname()): string => config.name.trim() || cleanLabel(host).trim() || "node";

/**
 * When a datum was read from its source and how old it is now. `asOf` on a
 * response is the time of the answer; this is the time of the data.
 */
const readTime = (c: Cached<unknown>, now = Date.now()) =>
  c.readAt ? { readAt: new Date(c.readAt).toISOString(), ageSeconds: Math.round((now - c.readAt) / 1000) } : { readAt: null, ageSeconds: null };

/** Static files of the page, served without auth: they hold no node data */
const UI_FILES: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/config.js": "config.js",
  "/login.js": "login.js",
  "/views.js": "views.js",
  "/updates.js": "updates.js",
  "/owners.js": "owners.js",
  "/neighbours.js": "neighbours.js",
  "/graphs.js": "graphs.js",
  "/audithead.js": "audithead.js",
  "/app.css": "app.css",
  "/logo.png": "logo.png",
  "/favicon.png": "favicon.png",
};
const UI_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
};

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Sent in "files" mode only: a self-signed certificate that changes would lock browsers out */
const HSTS = "max-age=31536000";

/** Refusals of authenticated owners written per minute, counted apart from the unauthenticated ones */
const OWNER_REFUSALS_PER_MINUTE = 120;
/** Owner-file changes entered in the audit log per read of the owners file */
const OWNER_CHANGES_PER_BATCH = 128;
/** How often an owners file that cannot be used is written to the audit log again, for one reason */
const OWNERS_UNREADABLE_REPEAT_MS = 10 * 60 * 1000;
/** How often the owners file is read */
const OWNERS_INTERVAL_MS = 2000;
/** Distinct owner, route and reason combinations a minute's volatile refusals are collapsed under */
const COLLAPSED_PER_MINUTE = 120;
/** Entry copies one owner may make in a minute (each one is written to the audit log) */
const ENTRY_COPIES_PER_MINUTE = 10;
/** A live viewer that has this much unsent is skipped until it catches up */
const LIVE_BACKLOG_BYTES = 256 * 1024;
/** Live sessions one owner key may start in a minute (each one is written to the audit log) */
const LIVE_WATCHES_PER_MINUTE = 10;
/** A blank line to each live viewer this often, so a quiet feed is not taken for a dead one */
const LIVE_HEARTBEAT_MS = 15000;



/** Request buckets kept at once (see rateLimited) */
const MAX_BUCKETS = 4096;
/** Shared buckets for new sources while the table is full, chosen by aggregate prefix */
const OVERFLOW_BUCKETS = 64;
/** Exact addresses remembered as holding a live passkey session (see markKnown) */
const MAX_KNOWN = 1024;
/** The largest JSON body a passkey or approval route reads */
const MAX_POST_BYTES = 64 * 1024;
/** A host break-glass file may open the action windows at most this far ahead */
const BREAK_GLASS_MAX_MS = 24 * 3600_000;

/** Routes that take a JSON body by POST: passkey login, claim, invite, and step-up approvals */
export const POST_ROUTES = new Set([
  "/o/auth/claim/begin",
  "/o/auth/claim/finish",
  "/o/auth/invite/begin",
  "/o/auth/invite/finish",
  "/o/auth/login/begin",
  "/o/auth/login/finish",
  "/o/auth/logout",
  "/o/approve/begin",
  "/o/approve/finish",
  "/o/approve/cancel",
  "/o/approve/apply",
  "/o/updates/propose",
  "/o/updates/link",
  "/o/updates/start",
  "/o/updates/cancel",
  "/o/owners/invite/revoke",
  "/o/config/propose",
  "/o/config/cancel",
]);

/** Name of the file holding the agent id, in the audit log's folder */
export const AGENT_ID_FILE = "agent-id";
/** The file holding the readings for the graphs, in the audit log's folder */
export const HISTORY_FILE = "history.json";
const AGENT_ID = /^[0-9a-f]{32,128}$/;

/**
 * This agent's id: 16 random bytes as hex, made at the first start and kept
 * in `file`. Not secret: it is sent to anyone who asks (`/o/hello`), and a
 * version 2 signature covers it, so a request signed for one agent is
 * refused by another.
 */
export const agentIdAt = (file: string): string => {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, `${randomBytes(16).toString("hex")}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  const id = readPlainFile(file, 1024).trim();
  if (!AGENT_ID.test(id)) throw new Error(`the agent id in ${file} must be 32 to 128 lower-case hex characters`);
  return id;
};

/** The role each GET route needs; every other one needs `read` (view) */
const READ_PERMISSION: Record<string, OwnerRole> = { "/o/entry": "entry", "/o/owners": "owners", "/o/neighbours": "config" };

/** Test seams: the live upstream and its limits, and the clock for passkeys and approvals */
export interface AgentOptions {
  liveUpstream?: UpstreamOpener;
  hubLimits?: HubLimits;
  now?: () => number;
  /** The environment socket activation is read from (LISTEN_PID, LISTEN_FDS); process.env by default */
  env?: NodeJS.ProcessEnv;
}

/**
 * The read-only agent. Every `/o/*` route needs an owner-signed request
 * (OwnerAuth) and answers GET only. The audit log gets each owner's first
 * read of a route (and result) in each hour, every volatile read, and
 * refusals: unauthenticated ones as the AuditBudget decides (per reason,
 * address and pinned key), authenticated owners' up to
 * OWNER_REFUSALS_PER_MINUTE. Volatile refusals are
 * collapsed: the first of each owner, route and reason in a minute is
 * written, and a later entry carries the count of the repeats (at most
 * COLLAPSED_PER_MINUTE combinations a minute). A minute that dropped
 * refusals gets one "refusals not logged" entry with the count.
 */
export class AgentServer {
  public readonly auth: OwnerAuth;
  public readonly audit: AuditLog;
  public readonly collect: Collectors;
  /** A reading a minute for the Graphs tab */
  public readonly history: History;
  private server?: http.Server | https.Server;
  /** The certificate served when tls is on: never the key outside the TLS context */
  public tlsMaterial?: TlsMaterial;
  /** In local-ca mode, the CA certificate's two downloads, made once when the certificate is loaded */
  private caDownloads?: { crt: Buffer; mobileconfig: Buffer };
  private tlsTimer?: NodeJS.Timeout;
  private env: NodeJS.ProcessEnv;
  private owners: Owner[] = [];
  private ownersRead = 0;
  private ownersError = { at: 0, reason: "" };
  /** Pinned keys (hash to label) as the audit log last records them; read from the log on first use */
  private logged?: Map<string, string>;
  /** Passkey owners whose host confirmation the audit log records (`owner.confirm`) */
  private loggedConfirms?: Set<string>;
  /** Passkey owners this agent enrolled (claim or invite), until their owner.add is written: any other is marked as found in the file */
  private enrolled = new Map<string, string>();
  /** The UTC day of the last owners.snapshot entry this process wrote */
  private snapshotDay = -1;
  /** The last full check of the audit log, run at start and each hour */
  public fullVerify?: { time: string; chain: ChainCheck };
  private verifyTimer?: NodeJS.Timeout;
  private ownersTimer?: NodeJS.Timeout;
  private refusals = {
    minute: 0,
    ownerCount: 0,
    dropped: 0,
    collapsed: new Map<string, { owner: AuditInput["owner"]; route: string; status: number; reason: string; repeats: number; action: string; method: string }>(),
  };
  private readsLogged = { hour: 0, keys: new Set<string>() };
  /** The chain check made at start */
  public startChain?: ChainCheck;
  /** The live feed, shared by every viewer of the Live tab */
  public readonly live: LiveHub;
  private entryCopies = { minute: 0, keys: new Map<string, number>() };
  private watchStarts = { minute: 0, keys: new Map<string, number>() };
  private volatileCache = { at: 0, value: false };
  /** Passkey owners, sessions, the claim and invites */
  public readonly login: OwnerLogin;
  /** The daily budget for refusals and failed sign-ins anyone can cause (see AuditBudget) */
  public readonly auditBudget: AuditBudget;
  /** Step-up approvals */
  public readonly approvals: Approvals;
  /** The updater, over its socket */
  public readonly updates: UpdatesClient;
  /** Changes to the node's config, proposed here and applied on the host */
  public readonly changes: ConfigChanges;
  /** Sessions whose first look at the neighbours is in the audit log */
  private neighboursSeen = new Set<string>();
  private allowFrom?: net.BlockList;
  /** Open connections by client address key, and in all (see limitConnection) */
  private connections = new Map<string, number>();
  private pools = { general: 0, local: 0 };
  /** Open connections by IPv6 aggregate prefix (see ipv6AggregateBits) */
  private aggregates = new Map<string, number>();
  /** The audit log's total size (segments and current file) at the last check, and whether it is past auditWarnBytes */
  public auditSize = { bytes: 0, warnBytes: 0, over: false, checkedAt: null as string | null };
  /** Listening on an address other than loopback with allowFrom unset (see listenExposed) */
  public exposed = false;
  /** A request from loopback carried proxy headers while trustedProxies is empty (see address) */
  public undeclaredProxy = false;
  private auditSizeChecked = { minute: -1, warnedDay: -1 };
  /** Request tokens by client address key (see rateLimited) */
  private buckets = new Map<string, { tokens: number; at: number }>();
  /** The same, for loopback, trusted proxies and exact addresses with a live passkey session */
  private knownBuckets = new Map<string, { tokens: number; at: number }>();
  private bucketSweep = 0;
  /** Admitted connections by remote address and port (the same for a TLS socket and the one under it) */
  private sockets = new Map<string, { opened: number; inFlight: number; streaming: boolean; expired: boolean; end: () => void }>();
  /** Exact client addresses with live passkey sessions, by session id hash (see markKnown) */
  private known = new Map<string, Set<string>>();
  /** Set by listen(): see agentIdAt */
  public agentId = "";
  private clock: () => number;

  constructor(
    private config: AgentConfig,
    private uiDir: string = __dirname,
    private access: HostAccess = PROCESS_ACCESS,
    options: AgentOptions = {}
  ) {
    this.env = options.env ?? process.env;
    this.clock = options.now ?? Date.now;
    this.auth = new OwnerAuth(() => this.currentOwners(), config.windowSeconds, Date.now, config.acceptSignatureV1 === true, {
      perKey: config.signatureChecksPerKeyPerSecond,
      all: config.signatureChecksPerSecond,
    });
    this.audit = new AuditLog(nodePath(config, config.audit), { lockTimeoutMs: 0 });
    this.collect = new Collectors(config);
    this.history = new History(path.join(path.dirname(nodePath(config, config.audit)), HISTORY_FILE), this.collect);
    this.live = new LiveHub(options.liveUpstream ?? this.storeEvents(), () => this.volatileForLive(), options.hubLimits ?? HUB_LIMITS);
    if (this.config.storage?.mode === "node") this.live.note = LIVE_POLLING_NOTE;
    this.auditBudget = new AuditBudget(this.audit, options.now ?? Date.now);
    this.login = new OwnerLogin(config, this.audit, {
      budget: this.auditBudget,
      ownersChanged: (enrolled) => {
        if (enrolled) this.enrolled.set(enrolled.keyHash, enrolled.how);
        this.ownersRead = 0;
        this.currentOwners();
        // A new passkey is in the updater's copy at once, so the host operator can pin it (activeupdate approver-add)
        try {
          if (this.config.updater || this.config.configChanges) this.updates.writePasskeyCopy();
        } catch {
          // Written again at the agent's next start and before each update start
        }
      },
      now: options.now,
      knownSource: (address) => this.knownSource(address),
      // A live viewer opened in a session ends with it: logout, idle, 8 hours, or its owner removed
      sessionEnded: (idHash) => {
        this.live.endWhere((_key, _until, session) => session === idHash);
        this.forgetSession(idHash);
        this.neighboursSeen.delete(idHash);
      },
    });
    this.approvals = new Approvals(config, this.audit, this.login, {
      chainBroken: () => this.chainBroken(),
      nodeId: () => {
        const self = this.collect.publicConfig()?.self;
        return self ? ActiveCrypto.keyHash(self.identity.public) : "unknown";
      },
      breakGlass: () => this.breakGlass(),
      configChange: (id, keyHash) => this.changes.forApproval(id, keyHash),
      now: options.now,
    });
    this.updates = new UpdatesClient(config, this.audit, this.approvals, this.login);
    this.changes = new ConfigChanges(config, this.audit, this.approvals, options.now);
  }

  /**
   * The host's break-glass file next to the agent config: `{until, reason}`,
   * honoured while `until` is ahead and at most 24 hours ahead, and only
   * when the agent's user cannot write the file.
   */
  private breakGlass(): { until: string; reason: string } | undefined {
    if (!this.config.configFile || !this.config.actionWindowsBreakGlass) return undefined;
    const file = path.resolve(path.dirname(this.config.configFile), this.config.actionWindowsBreakGlass);
    try {
      if (!fs.existsSync(file) || this.access.canWrite(file)) return undefined;
      const raw = JSON.parse(readPlainFile(file, 4096));
      const until = Date.parse(String(raw?.until));
      const now = Date.now();
      if (!Number.isFinite(until) || until <= now || until - now > BREAK_GLASS_MAX_MS) return undefined;
      return { until: new Date(until).toISOString(), reason: cleanLabel(raw?.reason) || "no reason given" };
    } catch {
      return undefined;
    }
  }

  /**
   * The events database's live stream on the store's port (see storage.ts),
   * both read when it opens. In node mode, the rows the node holds from that
   * stream, asked for through its store view every few seconds (see
   * viewUpstream). A failure carries its reason to the viewers and is
   * written to the agent's output (rate limited).
   */
  private storeEvents(): UpstreamOpener {
    const eventsDb = () => {
      const store = this.collect.publicConfig()?.store;
      return store?.events ?? store?.databases?.[1];
    };
    const viaNode = viewUpstream((path) => this.collect.viewGet(path), eventsDb);
    return (row, state, lost) => {
      const events = eventsDb();
      const at = this.collect.storeAddress();
      if (at.mode === "node") {
        const where = `the node's store view at ${this.config.node}`;
        return viaNode(row, (s, reason) => {
          if (s === "open") this.collect.storeLog.ok(where);
          else this.collect.storeLog.failed({ error: reason ?? `${where} failed` });
          state(s, reason);
        }, lost);
      }
      if (at.mode !== "direct" || !events) {
        const reason = at.mode === "none" ? at.reason : "no events database in the public config";
        setImmediate(() => state("error", reason));
        return { close: () => {} };
      }
      return storageUpstream(at.port, events, undefined, at.host)(row, (s, reason) => {
        if (s === "open") this.collect.storeLog.ok(at.address);
        else this.collect.storeLog.failed({ error: reason ?? `the store at ${at.address} failed`, hint: reason?.includes("refused") ? NODE_MODE_HINT : undefined });
        state(s, reason);
      });
    };
  }

  /** The volatile setting for the live feed, read at most once a second */
  private volatileForLive(): boolean {
    const now = Date.now();
    if (now - this.volatileCache.at > 1000) this.volatileCache = { at: now, value: this.volatileExposed() };
    return this.volatileCache.value;
  }

  /** The owners file, read again at most every 2 s so a change at the node applies without a restart */
  private currentOwners(): Owner[] {
    const now = Date.now();
    if (now - this.ownersRead > 2000) {
      try {
        const ownersFile = nodePath(this.config, this.config.owners);
        this.owners = loadOwners(ownersFile);
        // Ended before the owner changes are entered, so a busy audit log cannot keep a removed key's session open
        this.endLiveSessions();
        // No owners file pins no one: written like an unusable one
        if (!fs.existsSync(ownersFile)) this.ownersUnreadable(now, "missing");
        this.recordOwnerChanges();
      } catch (e: any) {
        // A busy audit log is retried at the next read; a file that cannot be read pins no one
        if (/audit log is locked/.test(String(e?.message))) {
          this.ownersRead = 0;
          throw e;
        }
        this.owners = [];
        this.ownersUnreadable(now, String(e?.code ?? e?.message ?? e).slice(0, 120));
      }
      this.ownersRead = now;
      // A key removed from the owners file loses its live sessions at once
      this.endLiveSessions();
    }
    return this.owners;
  }

  /**
   * An owners file that is missing or cannot be used (a link, not a plain
   * file, too large, not JSON) pins no one; that is written to the audit log once for each
   * reason, and again at most every OWNERS_UNREADABLE_REPEAT_MS.
   */
  private ownersUnreadable(now: number, reason: string): void {
    if (this.ownersError.reason === reason && now - this.ownersError.at < OWNERS_UNREADABLE_REPEAT_MS) return;
    this.ownersError = { at: now, reason };
    try {
      this.audit.append({ owner: { label: "agent", keyHash: null }, action: "owners.unreadable", result: "no owners pinned", detail: reason });
    } catch {
      // Written at the next read
      this.ownersError = { at: 0, reason: "" };
    }
  }

  /**
   * The audit log is written by the agent alone, so a key pinned or removed
   * at the node (which writes only the owners file) is entered here, from
   * the difference between the pinned keys and those the log last records
   * (each entry's `subject`). At most OWNER_CHANGES_PER_BATCH entries are
   * written per read; the rest follow at the next.
   */
  private recordOwnerChanges(): void {
    if (!this.logged) {
      // From the log's most recent owner snapshot forward, so the start reads only back to it
      const { logged, confirms } = ownersFromLog(nodePath(this.config, this.config.audit));
      this.logged = logged;
      this.loggedConfirms = confirms;
    }
    const logged = this.logged;
    const confirms = this.loggedConfirms!;
    const pinned = new Map([...this.owners, ...this.login.owners()].map((o) => [o.keyHash, o.label]));
    const passkeys = new Set(this.login.owners().map((o) => o.keyHash));
    let written = 0;
    const write = (action: string, keyHash: string, label: string, detail?: string): boolean => {
      if (written >= OWNER_CHANGES_PER_BATCH) return false;
      this.audit.append({ owner: { label: "agent", keyHash: null }, action, result: "ok", subject: { label: cleanLabel(label), keyHash }, ...(detail ? { detail } : {}) });
      written++;
      return true;
    };
    // How a key came: a passkey this agent enrolled, one found in passkeys.json with no enrolment here (written by
    // someone with the agent user's access), or a key in the owners file
    const how = (hash: string): string =>
      logged.has(hash) ? "label changed" : !passkeys.has(hash) ? "owners file" : this.enrolled.has(hash) ? `enrolled (${this.enrolled.get(hash)})` : "found in file, no enrolment";
    for (const [hash, label] of pinned) {
      if (logged.get(hash) !== label && write("owner.add", hash, label, how(hash))) {
        logged.set(hash, label);
        this.enrolled.delete(hash);
      }
    }
    for (const [hash, label] of [...logged]) {
      if (!pinned.has(hash) && write("owner.remove", hash, label)) logged.delete(hash);
    }
    // An invited owner the host confirmed (activeagent owner-confirm) as another person
    for (const o of this.login.owners()) {
      if (o.confirmedAt && !confirms.has(o.keyHash) && write("owner.confirm", o.keyHash, o.label)) confirms.add(o.keyHash);
    }
    // Once a UTC day (and at the first read after a start), the owners the log records are restated in one entry,
    // so the next start reads back only to it
    const day = Math.floor(Date.now() / 86_400_000);
    if (this.snapshotDay !== day) {
      this.audit.append({
        owner: { label: "agent", keyHash: null },
        action: "owners.snapshot",
        result: "ok",
        summary: { owners: [...logged].map(([keyHash, label]) => ({ keyHash, label: cleanLabel(label) })), confirms: [...confirms] },
      });
      this.snapshotDay = day;
    }
  }

  public listen(): Promise<http.Server> {
    const refusal = !this.config.enabled
      ? 'the agent is off; set "enabled": true in its config file'
      : (bindRefusal(this.config) ?? nodeRefusal(this.config) ?? loginConfigRefusal(this.config) ?? startRefusal(this.config, this.access));
    if (refusal) return Promise.reject(new Error(refusal));
    this.allowFrom = this.config.allowFrom.length ? addressList(this.config.allowFrom) : undefined;
    const auditFile = nodePath(this.config, this.config.audit);
    // The agent id is read first: a bad id file stops the start before anything is logged
    this.agentId = agentIdAt(path.join(path.dirname(auditFile), AGENT_ID_FILE));
    this.startChain = this.audit.start(new Date(), `${auditFile}.verified`);
    this.enterClaimReset();
    // The updater and `activeledger config apply` read the passkey owners' public keys from this copy
    if (this.config.updater || this.config.configChanges) this.updates.writePasskeyCopy();
    this.changes.load();
    this.fullVerify = { time: new Date().toISOString(), chain: this.startChain };
    this.verifyTimer = setInterval(() => this.runFullVerify(), 60 * 60 * 1000);
    this.verifyTimer.unref();
    // The owners file is read here as well as on requests, so a key pinned or removed between requests is entered at once
    this.ownersTimer = setInterval(() => {
      // First, and on its own: what may no longer be applied is taken back even when the rest fails
      this.changes.withdraw();
      try {
        this.ownersRead = 0;
        this.currentOwners();
        // Sessions past their time, or of an owner removed, end here
        this.login.sweep();
        // The minute's summary of entries not written in full
        this.auditBudget.flush();
        this.checkAuditSize();
        this.changes.tick();
      } catch {
        // Retried at the next tick
      }
    }, OWNERS_INTERVAL_MS);
    this.ownersTimer.unref();
    // Keys pinned while the agent was off are entered now
    this.ownersRead = 0;
    this.currentOwners();
    // The certificate is read or made before the port opens: one that cannot be used stops the start
    if (tlsOn(this.config.tls)) {
      const { material, made, caMade } = loadTls(this.config.tls, nodePath(this.config, this.config.tls.dir));
      this.useTls(material);
      if (caMade) this.caAudit(caMade);
      if (made) this.tlsAudit("made", made);
    }
    const fd = systemdListenFd(this.env);
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      this.trackRequest(req, res);
      this.handle(req, res).catch((e) => {
        // An answer already started cannot be replaced: the connection is closed
        if (res.headersSent) return void res.destroy();
        try {
          // The audit log is held by a writer that is not this process: answer at once, wait for none
          if (/audit log is locked/.test(String(e?.message))) this.send(res, 503, { error: "audit log is busy" });
          // Another writer (the CLI) holds passkeys.json: the agent does not wait for it
          else if (/passkey store is locked/.test(String(e?.message))) {
            res.setHeader("Retry-After", "1");
            this.send(res, 503, { error: "busy, try again" });
          }
          else this.send(res, 500, { error: "internal error" });
        } catch {
          res.destroy();
        }
      });
    };
    this.server = this.tlsMaterial
      ? https.createServer({ cert: this.tlsMaterial.certPem, key: this.tlsMaterial.keyPem, minVersion: "TLSv1.2", handshakeTimeout: 10000 }, handler)
      : http.createServer(handler);
    // A slow or idle client cannot hold a connection open
    this.server.headersTimeout = 5000;
    this.server.requestTimeout = 10000;
    // Nor can one address, or all together, hold every connection: past a cap a new one is closed before its TLS handshake
    this.server.maxConnections = this.config.maxConnections;
    // Nor keep one forever: after maxRequestsPerSocket requests, or its lifetime, it is closed and the client opens another
    this.server.maxRequestsPerSocket = this.config.maxRequestsPerSocket;
    this.server.on("connection", (socket: net.Socket) => void this.limitConnection(socket));
    if (this.tlsMaterial) {
      this.tlsTimer = setInterval(() => this.checkTls(false), TLS_CHECK_MS);
      this.tlsTimer.unref();
    }
    return new Promise((resolve, reject) => {
      const server = this.server!;
      server.once("error", reject);
      const listening = () => {
        const addr = server.address();
        // A socket systemd passed is judged by where it listens, as the config's host is
        const refusal =
          addr === null || typeof addr === "string"
            ? "the socket systemd passed is not a TCP socket"
            : fd !== undefined
              ? bindRefusal({ host: addr.address, allowPrivateBind: this.config.allowPrivateBind, tls: this.config.tls })
              : undefined;
        if (refusal || addr === null || typeof addr === "string") {
          this.close().finally(() => reject(new Error(refusal)));
          return;
        }
        // Passkeys follow the name and port the page is reached on, unless the config names them
        if (this.tlsMaterial && !this.config.rpId) Object.assign(this.config, tlsLogin(this.config.tls, addr.port));
        this.listenExposed(addr.address);
        // A store the agent cannot read is written to its output at start, not only once a page asks
        if (this.collect.storeAddress().mode === "direct") this.collect.store.get().catch(() => {});
        this.history.start();
        resolve(server);
      };
      if (fd === undefined) return void server.listen(this.config.port, this.config.host, listening);
      try {
        if (!fs.fstatSync(fd).isSocket()) throw new Error(`fd ${fd} from systemd is not a socket`);
      } catch (e: any) {
        return reject(new Error(`socket activation: ${e.message}`));
      }
      // Not passed on to anything this process starts (sd_listen_fds with unset_environment)
      delete this.env.LISTEN_PID;
      delete this.env.LISTEN_FDS;
      delete this.env.LISTEN_FDNAMES;
      server.listen({ fd }, listening);
    });
  }

  /**
   * Admits or closes a new connection, before its TLS handshake. Two pools:
   *
   * - general (maxConnections - localConnections), for anyone, at most
   *   maxConnectionsPerAddress from one address key (an IPv6 client by its
   *   ipv6PrefixBits prefix), four times that for an exact address with a
   *   live passkey session, and maxConnectionsPerAggregate from one IPv6
   *   ipv6AggregateBits prefix;
   * - local (localConnections), used only when general is full, and only
   *   by loopback and trusted proxies, which nothing else can take.
   *
   * Loopback and a trusted proxy (whose clients the proxy limits) are
   * bounded by the general and local pools, not by the per-address cap.
   */
  public limitConnection(socket: Pick<net.Socket, "remoteAddress" | "remotePort" | "destroy" | "end" | "once">): boolean {
    const raw = String(socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
    const key = addressKey(raw, this.config.ipv6PrefixBits);
    const c = this.config;
    const local = isLoopbackAddress(raw) || c.trustedProxies.includes(raw);
    const known = !local && (this.known.get(raw)?.size ?? 0) > 0;
    const held = this.connections.get(key) ?? 0;
    const aggregate = !local && !known && net.isIPv6(raw) ? addressKey(raw, c.ipv6AggregateBits) : undefined;
    const generalFree = this.pools.general < c.maxConnections - c.localConnections;
    let pool: "general" | "local" | undefined;
    if (local) pool = generalFree ? "general" : this.pools.local < c.localConnections ? "local" : undefined;
    else if (generalFree && held < (known ? 4 : 1) * c.maxConnectionsPerAddress && (!aggregate || (this.aggregates.get(aggregate) ?? 0) < c.maxConnectionsPerAggregate)) pool = "general";
    if (!pool) {
      socket.destroy();
      return false;
    }
    const counts: [Map<string, number>, string][] = [[this.connections, key]];
    if (aggregate) counts.push([this.aggregates, aggregate]);
    this.pools[pool]++;
    for (const [m, k] of counts) m.set(k, (m.get(k) ?? 0) + 1);
    const id = `${raw}|${socket.remotePort}`;
    const state = { opened: this.clock(), inFlight: 0, streaming: false, expired: false, end: () => socket.end() };
    this.sockets.set(id, state);
    const timer = setTimeout(() => this.expireConnection(id), c.connectionLifetimeSeconds * 1000);
    timer.unref?.();
    socket.once("close", () => {
      clearTimeout(timer);
      if (this.sockets.get(id) === state) this.sockets.delete(id);
      this.pools[pool!]--;
      for (const [m, k] of counts) {
        const left = (m.get(k) ?? 1) - 1;
        if (left > 0) m.set(k, left);
        else m.delete(k);
      }
    });
    return true;
  }

  /**
   * A connection reached connectionLifetimeSeconds: it is closed once its
   * request in hand is answered, unless it carries a Live stream (checked again a lifetime later), or its
   * exact address has a live passkey session and is within
   * sessionConnectionLifetimeSeconds (it is checked again then).
   */
  public expireConnection(id: string): void {
    const state = this.sockets.get(id);
    if (!state) return;
    if (state.streaming) {
      setTimeout(() => this.expireConnection(id), this.config.connectionLifetimeSeconds * 1000).unref?.();
      return;
    }
    const raw = id.slice(0, id.lastIndexOf("|"));
    const left = state.opened + this.config.sessionConnectionLifetimeSeconds * 1000 - this.clock();
    if ((this.known.get(raw)?.size ?? 0) > 0 && left > 0) {
      setTimeout(() => this.expireConnection(id), left).unref?.();
      return;
    }
    state.expired = true;
    if (state.inFlight === 0) state.end();
  }

  /** Counts a request on its connection, which is closed after the answer if the connection has expired */
  private trackRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const state = this.sockets.get(`${String(req.socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "")}|${req.socket.remotePort}`);
    if (!state) return;
    state.inFlight++;
    if (state.expired) res.shouldKeepAlive = false;
    res.once("close", () => {
      state.inFlight--;
      if (state.expired && state.inFlight === 0 && !state.streaming) state.end();
    });
  }

  /**
   * At most once a minute: adds up the audit log's segments and current
   * file; past auditWarnBytes, an `audit.size` entry is written once a UTC
   * day and status carries the flag. Nothing is deleted: the host archives
   * segments (after `activeagent audit-verify`) with its own tools.
   */
  public checkAuditSize(): void {
    const now = this.clock();
    const minute = Math.floor(now / 60_000);
    if (minute === this.auditSizeChecked.minute) return;
    this.auditSizeChecked.minute = minute;
    const file = nodePath(this.config, this.config.audit);
    let bytes = 0;
    for (const f of [...auditSegments(file), file]) {
      try {
        bytes += fs.statSync(f).size;
      } catch {
        // Gone since it was listed
      }
    }
    const warnBytes = this.config.auditWarnBytes;
    this.auditSize = { bytes, warnBytes, over: bytes > warnBytes, checkedAt: new Date(now).toISOString() };
    const day = Math.floor(now / 86_400_000);
    if (bytes > warnBytes && this.auditSizeChecked.warnedDay !== day) {
      this.audit.append({ owner: { label: "agent", keyHash: null }, action: "audit.size", result: "warning", detail: `audit log is ${bytes} bytes, over auditWarnBytes (${warnBytes}); archive verified segments` });
      this.auditSizeChecked.warnedDay = day;
    }
  }

  /** A claim-reset the host ran while the agent was stopped is entered in the audit log, then its record removed */
  private enterClaimReset(): void {
    const file = path.join(path.dirname(nodePath(this.config, this.config.passkeys)), CLAIM_RESET);
    let raw: any;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e: any) {
      if (e?.code === "ENOENT") return;
      raw = {};
    }
    this.audit.append({
      owner: { label: "host", keyHash: null },
      action: "claim.reset",
      result: "ok",
      detail: "the host reset the claim after the passkey owners were lost",
      summary: { oldHash: String(raw.oldHash ?? ""), newHash: String(raw.newHash ?? ""), at: String(raw.at ?? ""), uid: raw.uid ?? null },
    });
    fs.rmSync(file, { force: true });
  }

  /** Loopback, a trusted proxy, or an exact address with a live passkey session */
  private knownSource(address: string): boolean {
    return isLoopbackAddress(address) || this.config.trustedProxies.includes(address) || (this.known.get(address)?.size ?? 0) > 0;
  }

  /**
   * Takes a token from the address key's bucket (requestBurst, refilled at
   * requestsPerSecond), and for an IPv6 client also from its
   * ipv6AggregateBits prefix's bucket (four times both); true when one is
   * empty. Both are checked before either is taken from or created, so a
   * refused request leaves nothing behind. Known sources (knownSource) have
   * a table of their own. Only buckets that have refilled are evicted (they
   * hold nothing), at most once a second; while the table is still full, a
   * new source shares one of OVERFLOW_BUCKETS buckets chosen by its
   * aggregate prefix, never one bucket for all.
   */
  private rateLimited(address: string): boolean {
    const now = this.clock();
    const c = this.config;
    const known = this.knownSource(address);
    const table = known ? this.knownBuckets : this.buckets;
    const v6 = net.isIPv6(address) && !/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(address);
    const aggregate = v6 ? addressKey(address, c.ipv6AggregateBits) : addressKey(address, c.ipv6PrefixBits);
    const keys: [string, number][] = [[addressKey(address, c.ipv6PrefixBits), 1]];
    if (!known && v6) keys.push([`agg ${aggregate}`, 4]);
    const level = (b: { tokens: number; at: number }, scale: number) => Math.min(c.requestBurst * scale, b.tokens + ((now - b.at) / 1000) * c.requestsPerSecond * scale);
    if (!known && keys.some(([k]) => !table.has(k)) && table.size + keys.length > MAX_BUCKETS && now - this.bucketSweep >= 1000) {
      this.bucketSweep = now;
      for (const [k, b] of table) {
        if (level(b, k.startsWith("agg ") || k.startsWith("overflow ") ? 4 : 1) >= c.requestBurst * (k.startsWith("agg ") || k.startsWith("overflow ") ? 4 : 1)) {
          table.delete(k);
          this.auditBudget.evictedBuckets++;
        }
      }
    }
    const resolved = keys.map(([k, scale]): [string, number] => {
      if (known || table.has(k) || table.size + keys.length <= MAX_BUCKETS) return [k, scale];
      return [`overflow ${createHash("sha256").update(aggregate).digest().readUInt32BE(0) % OVERFLOW_BUCKETS}`, 4];
    });
    const unique = [...new Map(resolved).entries()];
    const levels = unique.map(([k, scale]) => {
      const b = table.get(k);
      return b ? level(b, scale) : c.requestBurst * scale;
    });
    if (levels.some((l) => l < 1)) return true;
    unique.forEach(([k], i) => table.set(k, { tokens: levels[i] - 1, at: now }));
    return false;
  }

  /**
   * Records the exact client address of a sign-in that set a session, while that session lives (at most MAX_KNOWN
   * addresses): the one meaning of a known address, for connections, request buckets, signature checks and sign-in
   * limits. Behind a trusted proxy it is the client's address, not the proxy's.
   */
  private markKnown(address: string, cookie: string): void {
    const raw = address;
    const value = /^[^=]+=([^;]*)/.exec(cookie)?.[1];
    if (!value) return;
    const sessions = this.known.get(raw) ?? new Set<string>();
    if (!this.known.has(raw) && this.known.size >= MAX_KNOWN) return;
    sessions.add(createHash("sha256").update(value).digest("hex"));
    this.known.set(raw, sessions);
  }

  /** A session ended: its address is no longer known through it */
  private forgetSession(idHash: string): void {
    for (const [address, sessions] of this.known) {
      if (sessions.delete(idHash) && sessions.size === 0) this.known.delete(address);
    }
  }

  /**
   * Off loopback with allowFrom unset, the general connection pool, the sign-in budgets and the audit budget can be
   * filled by a distributed source: say so once at start (stderr and a `listen.exposed` entry) and in /o/status.
   */
  private listenExposed(address: string): void {
    this.exposed = !isLoopbackAddress(address) && !this.allowFrom;
    if (!this.exposed) return;
    const detail = `listening on ${address} with tls ${this.config.tls.mode} and allowFrom not set; set allowFrom, or a firewall or front proxy, on any address others can reach`;
    console.error(`WARNING: activeagent is ${detail}`);
    this.audit.append({ owner: { label: "agent", keyHash: null }, action: "listen.exposed", result: "warning", detail });
  }

  /** The certificate in use, and in local-ca mode the CA's downloads, built here once rather than at each request */
  private useTls(material: TlsMaterial): void {
    this.tlsMaterial = material;
    this.caDownloads = material.ca ? { crt: new X509Certificate(material.ca.certPem).raw, mobileconfig: Buffer.from(mobileconfig(material.ca.certPem, this.config.tls.hostnames[0])) } : undefined;
  }

  /** The port the agent listens on: from the socket when it is open */
  public port(): number {
    return (this.server?.address() as net.AddressInfo | null)?.port ?? this.config.port;
  }

  /** Where the agent listens, `host:port` (IPv6 in brackets), from the socket when it is open */
  public listenAddress(): string {
    const a = this.server?.address() as net.AddressInfo | null;
    const host = a?.address ?? this.config.host;
    return `${host.includes(":") ? `[${host}]` : host}:${a?.port ?? this.config.port}`;
  }

  /** A local CA made, in the audit log with its fingerprint (never its key), and said loudly: every device must trust it again */
  private caAudit(reason: string): void {
    const ca = this.tlsMaterial!.ca!;
    const detail = `CA sha256 ${ca.fingerprint}; valid until ${ca.notAfter}; devices must trust it; ${reason}`;
    try {
      this.audit.append({ owner: { label: "agent", keyHash: null }, action: "tls.ca", result: "made", detail: detail.slice(0, 400) });
    } catch {
      // The log line below still says it
    }
    console.error(`NEW LOCAL CA for HTTPS: ${detail}. Every device must trust this CA, and should remove an older one of this node: activeagent tls-info shows how.`);
  }

  /** A certificate made, reloaded or refused, in the audit log with its fingerprint; never the key */
  private tlsAudit(result: string, reason: string): void {
    const m = this.tlsMaterial!;
    // Fingerprints first: the audit log keeps 256 characters of a detail
    const detail = m.ca ? `sha256 ${m.fingerprint}; issued by local CA sha256 ${m.ca.fingerprint}; valid until ${m.notAfter}; ${reason}` : `${reason}; sha256 ${m.fingerprint}; valid until ${m.notAfter}`;
    try {
      this.audit.append({ owner: { label: "agent", keyHash: null }, action: "tls.certificate", result, detail: detail.slice(0, 400) });
    } catch {
      // The log line below still says it
    }
    console.log(`tls certificate ${result}: ${detail}`);
  }

  /**
   * Checks the certificate while the agent runs (each hour, and on SIGHUP with
   * `force`): a self-signed one is made again within 30 days of its expiry or
   * when the names changed; the owner's files are read again when they
   * changed (or on `force`). A new one is used for new connections at once. Files
   * that cannot be used are refused, written to the audit log, and the
   * certificate in use is kept.
   */
  public checkTls(force: boolean): void {
    const m = this.tlsMaterial;
    const server = this.server as https.Server | undefined;
    if (!m || !server) return;
    if (m.mode === "self-signed" || m.mode === "local-ca") {
      try {
        const dir = nodePath(this.config, this.config.tls.dir);
        const { material, made, caMade }: ReturnType<typeof localCa> = m.mode === "local-ca" ? localCa(this.config.tls, dir) : selfSigned(this.config.tls, dir);
        const caChanged = material.ca?.fingerprint !== m.ca?.fingerprint;
        if (!made && !caMade && !caChanged && material.fingerprint === m.fingerprint) return;
        server.setSecureContext({ cert: material.certPem, key: material.keyPem });
        this.useTls(material);
        // A CA replaced by tls-rotate-ca shows here as changed on disk
        if (caMade || caChanged) this.caAudit(caMade ?? "changed on disk (tls-rotate-ca)");
        if (made || material.fingerprint !== m.fingerprint) this.tlsAudit("made", made ?? "changed on disk");
      } catch (e: any) {
        console.error(`tls certificate not renewed: ${String(e?.message ?? e).slice(0, 300)}`);
      }
      return;
    }
    if (!force && !tlsFilesChanged(m)) return;
    try {
      const material = ownerFiles(this.config.tls);
      server.setSecureContext({ cert: material.certPem, key: material.keyPem });
      this.useTls(material);
      this.tlsAudit("reloaded", force ? "reload asked for (SIGHUP)" : "the files changed");
    } catch (e: any) {
      const reason = String(e?.message ?? e).slice(0, 300);
      // Not read again until the files change again
      m.stamp = "";
      try {
        this.audit.append({ owner: { label: "agent", keyHash: null }, action: "tls.certificate", result: "refused", detail: `${reason}; still serving sha256 ${m.fingerprint}` });
      } catch {
        // The log line below still says it
      }
      console.error(`tls certificate refused, the one in use is kept: ${reason}`);
    }
  }

  /** Checks every link of the audit log, reading only the current file and any segment that changed; `/o/audit` reports the result */
  public runFullVerify(): ChainCheck {
    let chain: ChainCheck;
    try {
      chain = this.audit.verifyIncremental(`${nodePath(this.config, this.config.audit)}.verified`);
    } catch (e: any) {
      // A segment that cannot be read as a plain file with one link is a broken chain
      chain = { ok: false, count: 0, breaks: [{ file: path.basename(this.config.audit), line: 0, reason: `not checked: ${String(e?.message ?? e).slice(0, 120)}` }] };
    }
    this.fullVerify = { time: new Date().toISOString(), chain };
    return chain;
  }

  public close(): Promise<void> {
    if (this.tlsTimer) clearInterval(this.tlsTimer);
    if (this.verifyTimer) clearInterval(this.verifyTimer);
    if (this.ownersTimer) clearInterval(this.ownersTimer);
    this.history.stop();
    this.live.shutdown();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Host header values this agent answers (DNS names that resolve here are not enough) */
  private allowedHosts(): Set<string> {
    const port = this.port();
    const host = this.config.host.includes(":") ? `[${this.config.host}]` : this.config.host;
    return new Set(
      [
        `${host}:${port}`,
        `localhost:${port}`,
        `127.0.0.1:${port}`,
        `[::1]:${port}`,
        ...this.config.allowHosts,
        ...this.config.origins.map((o) => new URL(o).host),
        ...(this.tlsMaterial ? tlsHosts(this.config.tls, port) : []),
      ].map((h) => h.toLowerCase())
    );
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  /**
   * Refusals of authenticated owners are written up to
   * OWNER_REFUSALS_PER_MINUTE (`limit` "owner"); "collapse" writes the first
   * of an owner, route and reason in the minute and counts the repeats;
   * those past a limit are summarised once the minute has passed. A failed
   * request naming a pinned key ("pinned") and other unauthenticated
   * refusals are written as the AuditBudget decides, by reason, key and
   * `address`; what it does not write is in its minute's
   * `refused.summary`.
   */
  private refused(
    owner: AuditInput["owner"],
    method: string,
    url: string,
    status: number,
    reason: string,
    limit: "anonymous" | "owner" | "pinned" | "collapse" = "anonymous",
    address = "",
    action = "refused"
  ): void {
    this.flushDropped();
    // The log never names volatile data the node does not expose, even as a path someone asked for
    if (!this.volatileExposed()) url = withoutVolatile(url);
    if (limit === "collapse") {
      const route = url.split("?")[0].slice(0, 256);
      const key = `${owner.keyHash}|${method}|${route}|${reason}`;
      const seen = this.refusals.collapsed.get(key);
      if (seen) {
        seen.repeats++;
        return;
      }
      if (this.refusals.collapsed.size >= COLLAPSED_PER_MINUTE) return void this.refusals.dropped++;
      this.refusals.collapsed.set(key, { owner, route, status, reason, repeats: 0, action, method });
    } else if (limit === "owner") {
      if (++this.refusals.ownerCount > OWNER_REFUSALS_PER_MINUTE) return void this.refusals.dropped++;
    } else {
      // Unauthenticated (a pinned key is named, not proven)
      const why = `refused ${status}: ${reason.slice(0, 120)}`;
      const key = limit === "pinned" ? String(owner.keyHash) : undefined;
      const who = { address: address ? addressKey(address, this.config.ipv6PrefixBits) : undefined, key };
      if (!this.auditBudget.take(why, who)) return;
    }
    const client = address && limit !== "owner" && limit !== "collapse" ? { client: { address, newAddress: !this.login.seenBefore(address) } } : {};
    this.audit.append({ owner, action, request: { method, path: url.slice(0, 256) }, result: status, detail: reason, ...client });
  }

  /**
   * A signed-in owner asked for what its roles do not allow: 403 with the
   * reason, and `permission.denied` in the audit log, collapsed as volatile
   * refusals are (the first of an owner, route and reason in a minute, then
   * the count of repeats).
   */
  private denied(res: http.ServerResponse, owner: AuditInput["owner"], method: string, url: string, allowed: OwnerRole[]): void {
    const reason = permissionText(allowed);
    this.refused(owner, method, url, 403, reason, "collapse", "", "permission.denied");
    this.send(res, 403, { error: reason, permission: allowed });
  }

  /**
   * Starts a new minute's budgets. Writes the count of collapsed repeats and
   * the summary for refusals the last minute dropped.
   */
  private flushDropped(): void {
    const minute = Math.floor(Date.now() / 60000);
    if (this.refusals.minute === minute) return;
    const { dropped, collapsed } = this.refusals;
    this.refusals = { minute, ownerCount: 0, dropped: 0, collapsed: new Map() };
    for (const c of collapsed.values()) {
      if (c.repeats > 0) {
        this.audit.append({
          owner: c.owner,
          action: c.action,
          request: { method: c.method, path: c.route },
          result: c.status,
          detail: `${c.reason}, ${c.repeats} more in the minute`,
        });
      }
    }
    if (dropped > 0) {
      this.audit.append({ owner: { keyHash: null }, action: "refused", result: dropped, detail: `${dropped} refusals not logged` });
    }
  }

  /** True the first time in this hour that an owner reads a route with this result */
  private firstReadThisHour(keyHash: string, route: string, status: number): boolean {
    const hour = Math.floor(Date.now() / 3600000);
    if (this.readsLogged.hour !== hour) this.readsLogged = { hour, keys: new Set() };
    const key = `${keyHash} ${route} ${status}`;
    if (this.readsLogged.keys.has(key)) return false;
    this.readsLogged.keys.add(key);
    return true;
  }

  /** An Origin header, when sent, must be this agent as the browser reached it: over https when the agent serves it */
  private originRefused(req: http.IncomingMessage, host: string): boolean {
    const origin = header(req, "origin");
    if (origin === undefined) return false;
    try {
      const u = new URL(origin);
      const schemeOk = this.tlsMaterial ? u.protocol === "https:" : u.protocol === "http:" || u.protocol === "https:";
      return !(schemeOk && u.host.toLowerCase() === host);
    } catch {
      return true;
    }
  }

  /** The last chain check `/o/audit` made, apart from the full check */
  public lastChain?: ChainCheck;

  /**
   * True while the audit log's chain is broken, by the full check (start and
   * hourly) or the last check, made again whenever the file changed in a way
   * this agent did not record. Volatile reads are refused while
   * it is, and so is any approval route a later slice adds.
   */
  public chainBroken(): boolean {
    // Changed since this agent last read or wrote it (an edit in place keeps the inode and size): check again now
    if (this.audit.changedOutside()) {
      try {
        this.lastChain = this.audit.check();
      } catch {
        return true;
      }
    }
    return this.fullVerify?.chain.ok === false || this.lastChain?.ok === false;
  }

  /** The node's name for a signed-in owner: the host's name when none is set */
  public shownName(): string {
    return nodeName(this.config);
  }

  /** The name for a report, which leaves this machine: one the owner set, and none that could be an address or a host name */
  public reportName(): string {
    const name = this.config.name.trim();
    return /[.:]/.test(name) ? "" : name;
  }

  /** Volatile data is shown only when the node's own config says so in a public config written since the node started, and the audit chain is intact */
  public volatileExposed(): boolean {
    return this.collect.publicConfig()?.dashboard?.exposeVolatile === true && !this.collect.publicConfigStale() && !this.chainBroken();
  }

  /** The host's action windows as the page shows them: they are changed on the host only */
  public windowsView(): any {
    const w = this.config.actionWindows;
    if (!w) return { configured: false };
    const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    const now = new Date();
    const glass = this.breakGlass();
    return {
      configured: true,
      timezone: w.timezone,
      windows: w.windows.map((x) => ({ days: x.days, hours: `${hhmm(x.start)}-${hhmm(x.end)}` })),
      actions: w.actions,
      openNow: windowOpen(w, now),
      next: windowOpen(w, now) ? null : (nextOpening(w, now)?.toISOString() ?? null),
      breakGlassUntil: glass?.until ?? null,
    };
  }

  /** The client address: the socket's, or X-Forwarded-For's when the socket is a trusted proxy */
  private address(req: http.IncomingMessage): string {
    const forwarded = header(req, "x-forwarded-for");
    if (
      !this.undeclaredProxy &&
      !this.config.trustedProxies.length &&
      isLoopbackAddress(req.socket.remoteAddress ?? "") &&
      (forwarded !== undefined || header(req, "forwarded") !== undefined || header(req, "x-real-ip") !== undefined)
    ) {
      this.proxyUndeclared();
    }
    return clientAddress(req.socket.remoteAddress, forwarded, this.config.trustedProxies);
  }

  /**
   * A proxy on this machine forwards requests but is not in trustedProxies:
   * every client behind it counts as the proxy's one loopback address for
   * sign-in and request limits. Said once (stderr and a `proxy.undeclared`
   * entry) and in /o/status; nothing else changes.
   */
  private proxyUndeclared(): void {
    this.undeclaredProxy = true;
    const detail = "requests from loopback carry X-Forwarded-For, Forwarded or X-Real-IP and trustedProxies is empty: every client behind the proxy shares the proxy's address for sign-in and request limits; add the proxy's address to trustedProxies";
    console.error(`WARNING: activeagent ${detail}`);
    this.audit.append({ owner: { label: "agent", keyHash: null }, action: "proxy.undeclared", result: "warning", detail });
  }

  private reply(res: http.ServerResponse, r: Reply): void {
    if (r.cookie) res.setHeader("Set-Cookie", r.cookie);
    this.send(res, r.status, r.status < 300 ? { asOf: new Date().toISOString(), ...r.body } : r.body);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = String(req.method ?? "GET").toUpperCase();
    const url = String(req.url ?? "/");
    const host = String(req.headers.host ?? "").toLowerCase();
    const address = this.address(req);
    if (this.tlsMaterial?.mode === "files") res.setHeader("Strict-Transport-Security", HSTS);
    // Not on the host's allowFrom list: closed before anything is read or answered
    if (this.allowFrom && !(net.isIP(address) && this.allowFrom.check(address, net.isIPv4(address) ? "ipv4" : "ipv6"))) {
      req.socket.destroy();
      return;
    }
    if (!this.allowedHosts().has(host)) {
      return this.send(res, 421, { error: "unknown host" });
    }

    if (method === "OPTIONS") {
      // No CORS: nothing is allowed cross-origin, and nothing here is written to the audit log
      res.writeHead(204, SECURITY_HEADERS);
      res.end();
      return;
    }

    const pathname = url.split("?")[0];
    // The local CA's certificate: public, unauthenticated, over this HTTPS listener in local-ca mode only. Fetched over a
    // connection the device does not trust yet, so the fingerprint from tls-info on the host is what proves it
    const ca = this.caDownloads;
    if (ca && method === "GET" && (pathname === "/ca.crt" || pathname === "/ca.mobileconfig")) {
      // Unauthenticated, so the same per-address request bucket as every other request
      if (this.rateLimited(address)) {
        res.setHeader("Retry-After", "1");
        return this.send(res, 429, { error: "too many requests; slow down" });
      }
      const crt = pathname === "/ca.crt";
      const body = crt ? ca.crt : ca.mobileconfig;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": crt ? "application/x-x509-ca-cert" : "application/x-apple-aspen-config",
        "Content-Disposition": `attachment; filename="${crt ? "node-ca.crt" : "node-ca.mobileconfig"}"`,
      });
      res.end(body);
      return;
    }
    const ui = UI_FILES[pathname];
    if (ui && method === "GET") {
      const file = path.join(this.uiDir, "ui", ui);
      // Read before the head is written, so a read error can still be answered
      const content = fs.readFileSync(file);
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": UI_TYPES[path.extname(file)] });
      res.end(content);
      return;
    }
    if (!pathname.startsWith("/o/")) {
      return this.send(res, 404, { error: "not found" });
    }

    // A page from another origin gets nothing, and is not written to the audit log
    if (this.originRefused(req, host)) {
      return this.send(res, 403, { error: "forbidden" });
    }
    // The page's sign-in state: needs no session, and says only whether one is open
    if (pathname === "/o/auth/state" && method === "GET") {
      const r = this.login.state(header(req, "cookie"), activity(req));
      // Public: a browser is shown the same certificate in the handshake
      (r.body as any).certificateFingerprint = this.tlsMaterial?.fingerprint ?? null;
      // A name set in the config is public: the sign-in page says which node it is. The host's name needs a session
      (r.body as any).nodeName = (r.body as any).signedIn ? this.shownName() : this.config.name.trim();
      return this.reply(res, r);
    }
    if (POST_ROUTES.has(pathname)) return this.post(req, res, method, pathname, host, address);
    // Every other route is a GET: a request body is refused unread
    if ((req.headers["content-length"] ?? "0") !== "0" || req.headers["transfer-encoding"] !== undefined) {
      this.refused({ keyHash: null }, method, url, 413, "request body", "anonymous", address);
      res.setHeader("Connection", "close");
      return this.send(res, 413, { error: "request bodies are not accepted" });
    }

    // Unsigned and not written to the audit log: only what a page needs before it signs
    res.setHeader("x-agent-id", this.agentId);
    if (pathname === "/o/hello") {
      if (method !== "GET") return this.send(res, 405, { error: "read only" });
      const time = Date.now();
      res.setHeader("x-agent-time", String(time));
      return this.send(res, 200, { agentId: this.agentId, time, version: AGENT_VERSION });
    }

    this.flushDropped();
    // Before the session or signature is checked: one address cannot make the agent check without end
    if (this.rateLimited(address)) {
      this.refused({ keyHash: null }, method, url, 429, "request rate", "anonymous", address);
      res.setHeader("Retry-After", "1");
      return this.send(res, 429, { error: "too many requests; slow down" });
    }
    // A passkey session (the cookie) when the request is not signed
    if (header(req, "x-owner-key") === undefined && readSessionCookie(header(req, "cookie"))) {
      const s = this.login.session(header(req, "cookie"), activity(req));
      if (!s) {
        this.refused({ keyHash: null }, method, url, 401, "session not valid", "anonymous", address);
        res.setHeader("Set-Cookie", sessionCookie("", 0));
        return this.send(res, 401, { error: "unauthorised" });
      }
      return this.serve(req, res, method, url, pathname, OwnerLogin.asOwner(s.owner), { label: s.owner.label, keyHash: s.owner.keyHash, via: "session" }, s.session);
    }
    // Authenticate before anything else, so an unsigned caller learns nothing
    const result = this.auth.check(
      {
        key: header(req, "x-owner-key"),
        timestamp: header(req, "x-owner-timestamp"),
        signature: header(req, "x-owner-request-signature"),
        version: header(req, "x-owner-signature-version"),
      },
      // Version 2 covers this agent's id: a request signed for another agent is refused
      { method, host, path: url, body: "", audience: this.agentId },
      "read",
      { address, prefix: addressKey(address, this.config.ipv6PrefixBits), known: this.knownSource(address) }
    );
    if (!result.ok) {
      // The key hash only when it is pinned here; never a value the caller chose
      this.refused(
        result.unpinned ? { keyHash: null, claimed: "unpinned" } : { keyHash: result.keyHash ?? null },
        method,
        url,
        result.status,
        result.reason,
        result.keyHash && !result.unpinned ? "pinned" : "anonymous",
        address
      );
      res.setHeader("x-agent-time", String(Date.now()));
      if (result.status === 503) {
        res.setHeader("Retry-After", "1");
        return this.send(res, 503, { error: "busy; try again in a second" });
      }
      return this.send(res, result.status, { error: result.status === 403 ? "forbidden" : "unauthorised" });
    }
    return this.serve(req, res, method, url, pathname, result.owner, { label: result.owner.label, keyHash: result.owner.keyHash, sigVersion: result.sigVersion });
  }

  /** An authenticated read: by a signed request or a passkey session */
  private async serve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    url: string,
    pathname: string,
    authOwner: Owner,
    owner: AuditInput["owner"] & { keyHash: string },
    session?: Session
  ): Promise<void> {
    const proxied = pathname.startsWith(PROXY_PREFIX);
    if (method !== "GET" && !(method === "HEAD" && proxied)) {
      this.refused(owner, method, url, 405, "read only", "owner");
      return this.send(res, 405, { error: "read only" });
    }
    const needed = READ_PERMISSION[pathname] ?? "read";
    if (!authOwner.roles.includes(needed)) return this.denied(res, owner, method, url, [needed]);

    if (ContractScope.mentionsVolatileSquashed(url)) {
      if (this.chainBroken()) {
        this.refused(owner, method, url, 403, "audit chain broken", "collapse");
        return this.send(res, 403, { error: "volatile data is not shown while the audit log's chain is broken" });
      }
      if (!this.volatileExposed()) {
        this.refused(owner, method, url, 403, "volatile data is not exposed", "collapse");
        return this.send(res, 403, { error: "volatile data is not exposed on this node" });
      }
      this.audit.append({ owner, action: "volatile.read", request: { method, path: url.slice(0, 256) }, result: "allowed" });
    }

    if (proxied) return this.proxy(res, method, url, owner);
    if (pathname === "/o/live") return this.watch(req, res, url, owner, session);
    if (pathname === "/o/entry") return this.entry(res, url, owner);
    if (pathname === "/o/neighbours") return this.neighbours(res, url, owner, session);

    const query = new URL(url, "http://agent").searchParams;
    const route = ROUTES[pathname];
    if (!route) {
      // One route key for every unknown path, so distinct paths cannot grow the set or the log
      if (this.firstReadThisHour(owner.keyHash, "(unknown)", 404)) {
        this.audit.append({ owner, action: "read", request: { method, path: url.slice(0, 256) }, result: 404 });
      }
      return this.send(res, 404, { error: "not found" });
    }
    let status = 200;
    let content: any;
    try {
      content = await route(this, query, authOwner, session);
    } catch (e: any) {
      status = 502;
      content = { error: "source not readable", detail: String(e?.message ?? e).slice(0, 120) };
    }
    if (this.firstReadThisHour(owner.keyHash, pathname, status)) {
      this.audit.append({ owner, action: "read", request: { method, path: url.slice(0, 256) }, result: status });
    }
    this.send(res, status, { asOf: new Date().toISOString(), ...content });
  }

  /**
   * The roles, any one of which lets a signed-in owner use a POST route with
   * this body. Empty only for the sign-in routes and logout, which change no
   * more than the caller's own session.
   */
  public postPermission(pathname: string, body: any): OwnerRole[] {
    if (pathname.startsWith("/o/approve/")) return this.approvals.permission(pathname, body);
    if (pathname.startsWith("/o/updates/")) return ["update"];
    if (pathname.startsWith("/o/owners/")) return ["owners"];
    if (pathname.startsWith("/o/config/")) return ["config"];
    return [];
  }

  /**
   * The passkey and approval routes: POST with a JSON body of at most
   * MAX_POST_BYTES, sent with a Content-Length, from a page of this agent
   * (an Origin header is required). Login, claim and invite need no
   * session; logout and approvals need one.
   */
  private async post(req: http.IncomingMessage, res: http.ServerResponse, method: string, pathname: string, host: string, address: string): Promise<void> {
    if (method !== "POST") {
      this.refused({ keyHash: null }, method, pathname, 405, "POST only", "anonymous", address);
      return this.send(res, 405, { error: "POST only" });
    }
    if (header(req, "origin") === undefined || this.originRefused(req, host)) return this.send(res, 403, { error: "forbidden" });
    if (!/^application\/json\s*(;|$)/i.test(header(req, "content-type") ?? "")) return this.send(res, 415, { error: "send application/json" });
    const length = Number(req.headers["content-length"]);
    if (req.headers["transfer-encoding"] !== undefined || !Number.isInteger(length) || length > MAX_POST_BYTES) {
      res.setHeader("Connection", "close");
      return this.send(res, 413, { error: `a JSON body of at most ${MAX_POST_BYTES} bytes, with a Content-Length` });
    }
    let body: any;
    try {
      body = JSON.parse((await readBody(req, length)) || "{}");
    } catch {
      return this.send(res, 400, { error: "the body is not JSON" });
    }
    this.flushDropped();
    // A sign-in that set a session marks its address as known
    const signIn = (r: Reply) => {
      if (r.status === 200 && r.cookie) this.markKnown(address, r.cookie);
      return this.reply(res, r);
    };
    switch (pathname) {
      case "/o/auth/claim/begin":
        return this.reply(res, this.login.claimBegin(body, address));
      case "/o/auth/claim/finish":
        return signIn(this.login.claimFinish(body, address));
      case "/o/auth/invite/begin":
        return this.reply(res, this.login.inviteBegin(body, address));
      case "/o/auth/invite/finish":
        return signIn(this.login.inviteFinish(body, address));
      case "/o/auth/login/begin":
        return this.reply(res, this.login.loginBegin(address));
      case "/o/auth/login/finish":
        return signIn(this.login.loginFinish(body, address));
    }
    // A POST is always the owner's own action
    const s = this.login.session(header(req, "cookie"), true);
    if (!s) {
      this.refused({ keyHash: null }, method, pathname, 401, "no valid session", "anonymous", address);
      return this.send(res, 401, { error: "sign in with a passkey first" });
    }
    // One gate for every route that begins, grants, cancels or runs an approval or an update, or manages invites
    const allowed = this.postPermission(pathname, body);
    if (allowed.length && !allowed.some((r) => s.owner.roles.includes(r))) {
      return this.denied(res, { label: s.owner.label, keyHash: s.owner.keyHash, via: "session" }, method, pathname, allowed);
    }
    switch (pathname) {
      case "/o/auth/logout":
        return this.reply(res, this.login.logout(s.session));
      case "/o/approve/begin":
        return this.reply(res, this.approvals.begin(s.session, s.owner, body));
      case "/o/approve/finish": {
        const r = this.approvals.finish(s.session, s.owner, body);
        const record = r.status === 200 ? this.approvals.get((r.body as any)?.approval?.id) : undefined;
        // The updater's own cancel window for an update or rollback runs from when it first sees the approval
        if (record?.state === "approved") await this.updates.seen(record);
        if (record?.action === CONFIG_CHANGE) this.changes.approvalChanged(record);
        return this.reply(res, r);
      }
      case "/o/approve/cancel": {
        let r: Reply;
        try {
          r = this.approvals.cancel(s.owner, body);
        } finally {
          this.changes.withdraw();
        }
        const record = r.status === 200 ? this.approvals.get(body?.id) : undefined;
        if (record?.action === CONFIG_CHANGE) this.changes.approvalChanged(record);
        // The updater refuses a cancelled update or rollback approval from now on
        if (record) {
          const told = await this.updates.revoke(record, s.owner);
          (r.body as any).updaterNotified = told !== false;
          // Whether the updater had already started a run on it, and whether that run was stopped
          if (typeof told === "object") (r.body as any).updater = { used: told.used, runId: told.runId, runCancelled: told.runCancelled };
        }
        return this.reply(res, r);
      }
      case "/o/updates/propose":
      case "/o/updates/link":
      case "/o/updates/start":
      case "/o/updates/cancel":
        return this.reply(res, await this.updates.post(pathname, s.owner, body));
      case "/o/owners/invite/revoke": {
        const gone = this.login.revokeInvite(body?.id);
        if (!gone) return this.send(res, 404, { error: "no open invite has this id" });
        this.audit.append({ owner: { label: s.owner.label, keyHash: s.owner.keyHash, via: "session" }, action: "invite.revoke", result: "ok", detail: `invite ${gone.id} for ${gone.label}` });
        return this.reply(res, { status: 200, body: { revoked: true, id: gone.id } });
      }
      case "/o/config/propose":
        return this.reply(res, this.changes.propose(s.owner, body));
      case "/o/config/cancel":
        return this.reply(res, this.changes.cancel(s.owner, body));
      default:
        return this.reply(res, this.approvals.apply(s.owner, body));
    }
  }

  /**
   * The explorer view's reads: only the routes proxyTarget mounts, to the
   * store on loopback, answers capped at MAX_RESPONSE_BYTES, volatile rows
   * taken out unless the node shows them. Written to the audit log as the
   * owner's first read of each kind in the hour.
   */
  private async proxy(res: http.ServerResponse, method: string, url: string, owner: AuditInput["owner"] & { keyHash: string }): Promise<void> {
    const target = proxyTarget(url);
    if ("refusal" in target) {
      this.refused(owner, method, url, 404, target.refusal, "owner");
      return this.send(res, 404, { error: target.refusal });
    }
    const store = this.collect.publicConfig()?.store;
    const at = this.collect.storeAddress();
    // Only the databases the node lists as its own (ledger, events, errors)
    const listed = new Set(Array.isArray(store?.databases) ? store!.databases : []);
    if (target.db !== undefined && !listed.has(target.db)) {
      this.refused(owner, method, url, 404, "not one of this node's databases", "owner");
      return this.send(res, 404, { error: "not one of this node's databases" });
    }
    let status: number;
    let body: any;
    if (at.mode === "none") {
      status = 503;
      body = { error: at.reason };
    } else {
      try {
        // The same allow-listed, rebuilt path either way: to the store's port, or through the node's signed read-only view
        const r =
          at.mode === "node"
            ? await this.collect.viewGet(target.path)
            : target.kind === "list" && !this.volatileExposed()
              ? await storeList(at.port, target.path, at.host)
              : await storeGet(at.port, target.path, undefined, at.host);
        if (at.mode === "node" && r.status >= 500) {
          // The node's view says why (off, no key): passed on as this agent's 503
          status = 503;
          body = { error: r.body?.error ?? "the node's store view is not available" };
        } else if ("tooLarge" in r) {
          // Too large to send, measured while the page was read (as the node's view answers it)
          status = 502;
          body = { error: "answer too large" };
        } else if (r.status >= 500) {
          // The store's own failure is not passed on as this agent's
          status = 502;
          body = { error: "store not readable", detail: `status ${r.status}` };
        } else {
          status = r.status;
          body = filterProxied(target.kind, r.body, this.volatileExposed());
          if (target.kind === "dbs" && Array.isArray(body)) body = body.filter((n: unknown) => typeof n === "string" && listed.has(n));
        }
      } catch (e: any) {
        const text: { error: string; hint?: string } = at.mode === "node" ? nodeErrorText(e, this.config.node) : storeErrorText(e, at.address);
        this.collect.storeLog.failed(text);
        status = 502;
        body = { error: "store not readable", detail: text.error, ...(text.hint ? { hint: text.hint } : {}) };
      }
    }
    const route = `${PROXY_PREFIX}${target.kind}`;
    if (this.firstReadThisHour(owner.keyHash, route, status)) {
      this.audit.append({ owner, action: "read", request: { method, path: url.slice(0, 256) }, result: status });
    }
    if (method === "HEAD") {
      res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
      return void res.end();
    }
    this.send(res, status, body);
  }

  /**
   * The Live tab: one streamed response a viewer, a JSON message a line,
   * while the viewer stays. One audit entry per viewer session.
   */
  private watch(req: http.IncomingMessage, res: http.ServerResponse, url: string, owner: AuditInput["owner"] & { keyHash: string }, session?: Session): void {
    const refusal = this.live.refusal(owner.keyHash) ?? (this.countPerMinute(this.watchStarts, owner.keyHash) > LIVE_WATCHES_PER_MINUTE ? "live sessions started too often" : undefined);
    if (refusal) {
      this.refused(owner, "GET", url, 429, refusal, "owner");
      return this.send(res, 429, { error: `${refusal}; try again later` });
    }
    // Entered before the head is written, so a busy audit log is still answered with 503
    this.audit.append({ owner, action: "live.watch", request: { method: "GET", path: url.slice(0, 256) }, result: 200 });
    // Not buffered, transformed or compressed by a proxy in front (nginx reads X-Accel-Buffering)
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    const stream = this.sockets.get(`${String(req.socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "")}|${req.socket.remotePort}`);
    if (stream) stream.streaming = true;
    const viewer: Viewer = {
      send: (m) => {
        if (res.writableLength > LIVE_BACKLOG_BYTES) return false;
        res.write(`${JSON.stringify(m)}\n`);
        return true;
      },
      end: () => res.end(),
    };
    this.live.join(viewer, owner.keyHash, session ? { id: session.idHash, until: session.createdAt + SESSION_MAX_MS } : undefined);
    const beat = setInterval(() => res.writableLength <= LIVE_BACKLOG_BYTES && res.write("\n"), LIVE_HEARTBEAT_MS);
    beat.unref();
    const gone = () => {
      clearInterval(beat);
      this.live.leave(viewer);
    };
    req.on("close", gone);
    res.on("close", gone);
  }

  /** Counts one more for `key` in the current minute and returns the count */
  private countPerMinute(counter: { minute: number; keys: Map<string, number> }, key: string): number {
    const minute = Math.floor(Date.now() / 60000);
    if (counter.minute !== minute) {
      counter.minute = minute;
      counter.keys.clear();
    }
    const n = (counter.keys.get(key) ?? 0) + 1;
    counter.keys.set(key, n);
    return n;
  }

  /** Ends live viewers whose key is no longer pinned, whose time has run, or whose passkey session has ended */
  private endLiveSessions(): void {
    const pinned = new Set([...this.owners, ...this.login.owners()].map((o) => o.keyHash));
    const now = Date.now();
    this.live.endWhere((key, until, session) => until <= now || !pinned.has(key) || (session !== undefined && !this.login.hasSession(session)));
  }

  /**
   * "Copy our entry": this node's own neighbourhood entry, from the public
   * config. Asked for on a tap only; every copy is written to the audit log
   * as `entry.copy`, at most ENTRY_COPIES_PER_MINUTE an owner.
   */
  private entry(res: http.ServerResponse, url: string, owner: AuditInput["owner"] & { keyHash: string }): void {
    if (this.countPerMinute(this.entryCopies, owner.keyHash) > ENTRY_COPIES_PER_MINUTE) {
      this.refused(owner, "GET", url, 429, "entry copies at the limit", "owner");
      return this.send(res, 429, { error: "too many copies in a minute" });
    }
    const pub = this.collect.publicConfig();
    if (pub && this.collect.publicConfigStale()) {
      this.audit.append({ owner, action: "entry.copy", request: { method: "GET", path: url.slice(0, 256) }, result: 409 });
      return this.send(res, 409, { asOf: new Date().toISOString(), error: "the public config is from before the node's last start, or the node is not running; start the node and try again" });
    }
    const self = pub?.self ?? null;
    this.audit.append({ owner, action: "entry.copy", request: { method: "GET", path: url.slice(0, 256) }, result: self ? 200 : 404 });
    if (!self) {
      return this.send(res, 404, {
        asOf: new Date().toISOString(),
        error: pub ? "this node's own entry was not found in its neighbourhood" : "no public config; set dashboard.enabled in the node config",
      });
    }
    this.send(res, 200, { asOf: new Date().toISOString(), writtenAt: pub!.writtenAt, entry: self });
  }

  /**
   * Other nodes' addresses are shown to an owner with the `config` role. A
   * session's first look is written to the audit log as `config.view`; a
   * signed key's, once an hour.
   */
  public addressesShown(url: string, owner: AuditInput["owner"] & { keyHash: string }, session?: Session): void {
    if (session ? this.neighboursSeen.has(session.idHash) : !this.firstReadThisHour(owner.keyHash, "/o/neighbours", 200)) return;
    this.audit.append({ owner, action: "config.view", request: { method: "GET", path: url.slice(0, 256) }, result: 200 });
    if (session) this.neighboursSeen.add(session.idHash);
  }

  /** The Nodes card of the Network tab, for owners with the `config` role */
  private async neighbours(res: http.ServerResponse, url: string, owner: AuditInput["owner"] & { keyHash: string }, session?: Session): Promise<void> {
    this.addressesShown(url, owner, session);
    this.send(res, 200, { asOf: new Date().toISOString(), ...(await this.changes.view(() => this.collect.node.get(), owner.keyHash, (reference) => this.collect.p2pDown.long(reference))) });
  }

  /**
   * The Owners page: passkey owners with their roles, whether the host
   * confirmed them, each passkey's id and key hash (what `activeagent
   * approver-pin` asks for), and their last sign-in since the agent started
   * (address redacted); keys pinned in the owners file (changed on the host only);
   * and invites not yet used, without their codes.
   */
  public ownersView(): any {
    const owners = this.login.owners();
    const labelOf = (k: string | null) => (k ? (owners.find((o) => o.keyHash === k)?.label ?? null) : null);
    const lastUsed = (o: (typeof owners)[number]) => o.credentials.map((c) => c.lastUsed ?? "").sort().at(-1) || null;
    return {
      roles: OWNER_ROLES,
      inviteHours: INVITE_HOURS,
      // The copy `activeagent approver-pin` reads on the host, written when config changes or an updater are set up
      passkeysCopy: this.config.updaterPasskeys && (this.config.configChanges || this.config.updater) ? path.resolve(nodePath(this.config, this.config.updaterPasskeys)) : null,
      owners: owners.map((o) => ({
        label: o.label,
        keyHash: o.keyHash,
        roles: o.roles,
        created: o.created,
        invitedBy: o.invitedBy,
        invitedByLabel: labelOf(o.invitedBy),
        confirmed: !o.invitedBy || !!o.confirmedAt,
        passkeys: o.credentials.length,
        credentials: o.credentials.map((c) => ({ id: c.id, label: c.label, publicKeyHash: ActiveCrypto.keyHash(c.publicPem), created: c.created, lastUsed: c.lastUsed })),
        backedUp: o.credentials.some((c) => c.backedUp),
        lastUsed: lastUsed(o),
        lastSeen: this.login.lastSeen(o.keyHash),
      })),
      keys: this.currentOwners().map((o) => ({ label: o.label, keyHash: o.keyHash, roles: o.roles, type: o.type })),
      invites: this.login.pendingInvites().map((i) => ({ ...i, invitedByLabel: labelOf(i.invitedBy) })),
    };
  }

  /** `/a/status` reduced: never the node's key, only what the page shows */
  public async status(): Promise<any> {
    let s: any;
    try {
      s = await this.collect.node.get();
    } catch (e: any) {
      return { up: false, reason: String(e?.message ?? e), ...readTime(this.collect.node), sentence: "The node is not answering on this machine." };
    }
    const read = readTime(this.collect.node);
    if (!this.collect.node.readAt || Date.now() - this.collect.node.readAt > STATUS_STALE_MS) {
      return { up: false, reason: "no recent status read", ...read, sentence: "The node has not answered a status read recently." };
    }
    const pub = this.collect.publicConfig();
    const detail = !!s.node;
    const quorum = s.quorum ?? null;
    const statusName = STATUS_NAMES[s.status] ?? "unknown";
    // Home, yet with no P2P connection from this node for more than a moment: it is sent everything over HTTP, and may not accept P2P connections
    const homeUnconnected = Object.entries<any>(s.neighbourhood?.neighbours ?? {}).filter(([ref, n]) => ref !== s.reference && n?.isHome && this.collect.p2pDown.long(ref)).length;
    return {
      up: true,
      ...read,
      status: s.status,
      statusName,
      reference: s.reference,
      version: s.node?.version ?? null,
      build: s.node?.build ?? pub?.node?.build ?? null,
      chain: s.node?.chain ?? pub?.node?.chain ?? null,
      uptimeSeconds: s.node?.uptimeSeconds ?? null,
      quorum,
      homeUnconnected,
      pending: s.pending ?? null,
      detail,
      sentence: !detail
        ? "The node is up. Details need the node to allow local status reads."
        : quorum?.reached && homeUnconnected
          ? `The node is up and ${quorum.home} of ${quorum.configured} nodes are home; ${quorum.needed} are needed for consensus. This node has no P2P connection to ${homeUnconnected} of them and uses HTTP instead: ${homeUnconnected === 1 ? "it" : "they"} may not accept P2P connections.`
          : quorum?.reached
            ? `The node is up and ${quorum.home} of ${quorum.configured} nodes are home, enough for consensus.`
            : `The node is up but only ${quorum?.home ?? 0} of ${quorum?.configured ?? 0} nodes are home; ${quorum?.needed ?? "?"} are needed. Until more are, transactions that need consensus fail or are refused.`,
    };
  }
}

const header = (req: http.IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
};

/** The page marks a request made after the owner's click, key or touch; only those keep a passkey session from going idle */
const activity = (req: http.IncomingMessage): boolean => header(req, "x-owner-activity") === "1";

/** Reads exactly `length` bytes of a request body; more is refused */
const readBody = (req: http.IncomingMessage, length: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > length) {
        req.destroy();
        return reject(new Error("body longer than its Content-Length"));
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

type Route = (agent: AgentServer, query: URLSearchParams, owner: Owner, session?: Session) => Promise<any>;

/** An entry with a part that may be redacted, which the page folds only with the one before it; it folds reads by what was read */
const foldsOnHidden = (e: AuditEntry): boolean => e.action !== "read" && !!(e.client || e.summary);

/** What an entry says, without its time and place in the log */
const entryText = ({ seq: _seq, time: _time, prev: _prev, hash: _hash, ...what }: AuditEntry): string => JSON.stringify(what);

/**
 * An audit entry with the client addresses it holds redacted (redactAddress), and without its hash and prev.
 * `previous` is the entry before it in the log that is not a read. `repeat` says whether the two are the same in
 * all but their time and place, hidden parts included, so the page can fold them; false when there is no
 * `previous` to compare with. It says nothing about any other entry.
 */
export const redactEntry = (e: AuditEntry, previous?: AuditEntry): Omit<AuditEntry, "hash" | "prev"> & { repeat?: boolean } => {
  const { hash: _hash, prev: _prev, ...rest } = e;
  const out: typeof rest & { repeat?: boolean } = rest;
  if (foldsOnHidden(e)) out.repeat = !!previous && entryText(previous) === entryText(e);
  if (e.client) out.client = { ...e.client, address: redactAddress(e.client.address) };
  if (e.summary) {
    const s: Record<string, any> = { ...e.summary };
    if (Array.isArray(s.top)) s.top = s.top.map((a: any) => (a && typeof a.address === "string" ? { ...a, address: redactAddress(a.address) } : a));
    if (Array.isArray(s.recentAddresses)) s.recentAddresses = s.recentAddresses.map((a: unknown) => redactAddress(String(a)));
    out.summary = s;
  }
  return out;
};

/** What each route reads is documented on Collectors and in the package README */
const ROUTES: Record<string, Route> = {
  "/o/whoami": async (agent, _q, owner) => ({
    label: owner.label,
    keyHash: owner.keyHash,
    roles: owner.roles,
    via: owner.type === "passkey" ? "session" : "key",
    serverTime: Date.now(),
    nodeName: agent.shownName(),
    volatileExposed: agent.volatileExposed(),
    chainBroken: agent.chainBroken(),
  }),

  "/o/status": async (agent) => ({ ...(await agent.status()), chainBroken: agent.chainBroken(), certificateFingerprint: agent.tlsMaterial?.fingerprint ?? null, auditSize: agent.auditSize, exposedWithoutAllowFrom: agent.exposed, undeclaredProxy: agent.undeclaredProxy }),

  "/o/version": async (agent) => {
    const s = await agent.status();
    const pub = agent.collect.publicConfig();
    return {
      version: s.version ?? null,
      build: s.build ?? null,
      configBuild: pub?.node?.build ?? null,
      chain: s.chain ?? null,
    };
  },

  "/o/role": async (agent) => {
    const pub = agent.collect.publicConfig();
    if (!pub) return { known: false, reason: "no public config; set dashboard.enabled in the node config" };
    return { known: true, ...pub.role, consensusReached: pub.fields["consensus.reached"] ?? null };
  },

  "/o/connections": async (agent, _q, owner, session) => {
    const s = await agent.collect.node.get();
    const listed = agent.changes.listed();
    const config = owner.roles.includes("config");
    const neighbours = Object.entries(s.neighbourhood?.neighbours ?? {}).map(([reference, n]: [string, any]) => ({
      reference,
      self: reference === s.reference,
      // A name that holds an address is shown as the address is
      name: listed.get(reference)?.name && (config || !listed.get(reference)!.namesAddress) ? listed.get(reference)!.name : null,
      ...(config && listed.has(reference) ? { address: listed.get(reference)!.address } : {}),
      isHome: !!n.isHome,
      state: n.state ?? null,
      reason: n.reason ?? null,
      since: n.since ?? null,
      p2p: n.p2p ?? null,
      p2pDown: agent.collect.p2pDown.long(reference),
      // The node says its own version and build once, not in its list
      version: (reference === s.reference ? s.node?.version : n.peer?.version) ?? null,
      build: (reference === s.reference ? s.node?.build : n.peer?.build) ?? null,
    }));
    if (neighbours.some((n) => n.address)) agent.addressesShown("/o/connections", { label: owner.label, keyHash: owner.keyHash, ...(session ? { via: "session" as const } : {}) }, session);
    return {
      ...readTime(agent.collect.node),
      left: s.left ?? null,
      right: s.right ?? null,
      home: neighbours.filter((n) => n.isHome).length,
      configured: neighbours.length,
      neighbours,
      knocks: s.neighbourhood?.knocks ?? null,
    };
  },

  "/o/sync": async (agent) => {
    let locks: any = null;
    try {
      const l = await agent.collect.locks.get();
      const queue = (q: any) => (Array.isArray(q) ? q : []);
      const internal = queue(l.Q?.internal);
      const external = queue(l.Q?.external);
      const now = Date.now();
      const oldest = [...internal, ...external]
        .map((e: any) => Number(e.queuedAt))
        .filter((n) => Number.isFinite(n) && n > 0)
        .reduce((a, b) => Math.min(a, b), Infinity);
      locks = {
        held: l.L && typeof l.L === "object" ? Object.keys(l.L).length : 0,
        queued: { internal: internal.length, external: external.length },
        running: [...internal, ...external].filter((e: any) => e.running).length,
        oldestQueuedSeconds: Number.isFinite(oldest) ? Math.round((now - oldest) / 1000) : null,
      };
    } catch (e: any) {
      locks = { error: String(e?.message ?? e) };
    }
    const log = await agent.collect.log.get();
    return { locks, logMentions: log.sync, logSource: log.source };
  },

  "/o/store": async (agent) => {
    const report = await agent.collect.store.get();
    return { ...report, ...readTime(agent.collect.store) };
  },

  "/o/resources": async (agent) => agent.collect.resources(),

  /** The readings for the graphs: numbers any owner sees on Status, the store as one total */
  "/o/history": async (agent, q) => agent.history.view(q.get("hours") === "24" ? 24 : 1),

  "/o/transactions": async (agent) => {
    const s = await agent.collect.node.get();
    return {
      ...readTime(agent.collect.node),
      pending: s.pending ?? null,
      counters: s.transactions ?? null,
      reason: s.transactions ? undefined : "the node does not report transaction counters to this caller",
    };
  },

  "/o/config": async (agent, _q, owner, session) => {
    const pub = agent.collect.publicConfig();
    if (!pub) return { known: false, reason: "no public config; set dashboard.enabled in the node config" };
    const config = owner.roles.includes("config");
    const view = readConfigView(pub.view, config ? agent.collect.configAddresses() : undefined);
    if (view?.addresses && (view.addresses.nodes.length || Object.keys(view.addresses.lists).length)) {
      agent.addressesShown("/o/config", { label: owner.label, keyHash: owner.keyHash, ...(session ? { via: "session" as const } : {}) }, session);
    }
    return {
      // Null: the node has not read its settings from the ledger; undefined: an older node, which has only the fields and fingerprint
      view: view ?? (pub.view === null ? null : undefined),
      ...(view && config && !view.addresses ? { addressesUnread: true } : {}),
      reportName: agent.reportName(),
      known: true,
      writtenAt: pub.writtenAt,
      fingerprint: pub.fingerprint,
      fields: pub.fields,
      role: pub.role,
      node: pub.node,
      store: pub.store,
      storage: (() => {
        const at = agent.collect.storeAddress();
        return { mode: at.mode, ...(at.mode === "direct" ? { address: at.address } : {}) };
      })(),
      volatileExposed: pub.dashboard?.exposeVolatile === true,
    };
  },

  "/o/logs/summary": async (agent) => agent.collect.log.get(),

  /** Open step-up approvals, and those ended in the last minutes; visible to every owner */
  "/o/approve/pending": async (agent) => agent.approvals.list(),

  /** Installed and available releases, the catalog's verification, the running update and the updater's log */
  "/o/updates": async (agent) => agent.updates.view(),

  /** The host's action windows, read only */
  "/o/windows": async (agent) => agent.windowsView(),

  /** Owners, their roles and open invites: for owners with the owners role */
  "/o/owners": async (agent) => agent.ownersView(),

  "/o/audit": async (agent, q, owner) => {
    const after = q.has("after") ? Math.max(0, Number(q.get("after")) || 0) : undefined;
    const limit = Math.min(500, Math.max(1, Number(q.get("limit")) || 100));
    const before = q.has("before") ? Math.max(1, Number(q.get("before")) || 1) : undefined;
    // `events=1` leaves out owners' reads; `next` in the answer is the `before` of the page further back
    const read = after !== undefined ? agent.audit.read(after, limit) : agent.audit.page(before, limit, q.get("events") === "1");
    agent.lastChain = read.chain;
    const base = { chainBroken: agent.chainBroken(), auditSize: agent.auditSize };
    // Owners with the owners role get the entries as written, with their hashes, so the page can keep the head
    if (owner.roles.includes("owners")) return { ...read, addressesRedacted: false, fullVerify: agent.fullVerify, ...base };
    // Others get client addresses with their end hidden, as on the Owners card, and no hash, prev or head: each hash
    // covers the full address (and every entry before it), so with it the hidden part could be found by trying each
    // value. They get the agent's own chain check instead
    const chain = (c: ChainCheck) => ({ ok: c.ok, count: c.count, breaks: c.breaks });
    // The first entry's previous one is not in the answer
    const first = read.entries.find((e) => e.action !== "read");
    let previous = first && foldsOnHidden(first) ? agent.audit.page(first.seq, 1, true).entries[0] : undefined;
    const entries = read.entries.map((e) => {
      const out = redactEntry(e, previous);
      if (e.action !== "read") previous = e;
      return out;
    });
    return {
      entries,
      ...("next" in read ? { next: read.next } : {}),
      chain: chain(read.chain),
      addressesRedacted: true,
      verifiedBy: "agent",
      fullVerify: agent.fullVerify ? { time: agent.fullVerify.time, chain: chain(agent.fullVerify.chain) } : undefined,
      ...base,
    };
  },
};

export const ROUTE_NAMES = Object.keys(ROUTES);

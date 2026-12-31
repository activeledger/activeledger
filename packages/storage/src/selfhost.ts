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
import * as http from "http";
import * as net from "net";
import * as path from "path";
import * as os from "os";
import { promises as fsPromises } from "fs";
import { ActiveHttpd, IActiveHttpIncoming } from "@activeledger/httpd";
import { StorageSocket } from "@activeledger/activeutilities";
import { serveStorageSocket } from "./storagesocket";
import { LevelMe } from "./levelme";
//import { Socket } from "net";
import { SSE } from "./sse";
import { EVENT_PREFIX, eventsSince } from "./events";
import { checkPruneRequest } from "./prune";
import {
  backupFilePath,
  checkDoc,
  dataSize,
  filterPrefix,
  isValidDbName,
  chooseDataDirPrefix,
  prepareAllDocs,
} from "./selfhost-helpers";
import { ActiveLogger } from "@activeledger/activelogger";
import { IActiveHttpResponse } from "@activeledger/httpd/lib/httpd";
import type { IStorageStartMessage } from "./datastore";

(function () {
  // The explorer page, read once
  const pageCache: { [key: string]: { mime: string; data: Buffer } } = {};
  const EXPLORER_PATH = __dirname + "/explorer";

  // Directory Prefix. An absolute folder is used as given, unless it holds
  // no databases and the place 5.12 and earlier kept them (under the working
  // folder) does: then that place is kept, with a warning.
  const DATA_DIR = chooseDataDirPrefix(process.argv[2]);
  const DIR_PREFIX = DATA_DIR.prefix;
  if (DATA_DIR.legacy) {
    ActiveLogger.warn(
      `db.selfhost.dir is absolute (${DATA_DIR.legacy.given}) but holds no databases, while ` +
        `${DATA_DIR.legacy.used} (where 5.12 and earlier kept them, under the working folder) does: ` +
        `using ${DATA_DIR.legacy.used}. Nothing was moved. To use the absolute folder, move the ` +
        `databases there while the node is stopped, or set db.selfhost.dir to the folder in use.`
    );
  }

  // Listening Port
  const PORT = process.argv[3];

  // Data Storage Engine Provider, level provides backwards compatiblility
  const DS_PROVIDER = process.argv[4] || "level";

  // Which interface to listen on. This store has no authentication of any
  // kind - _bulk_docs will set any document to any revision, DELETE removes
  // a stream or the whole database - so it should be reachable only by the
  // node that owns it unless someone has deliberately decided otherwise.
  //
  // Local by default. An SSH tunnel still works (it connects from on the
  // host), and so does a container sharing the node's network namespace,
  // which is how the gateways reach it. Set db.selfhost.host to widen it.
  const BIND_HOST = process.argv[5] || "127.0.0.1";

  // Name of the one database given a read cache, or empty for none. Set
  // from db.selfhost.cache and only ever the ledger database: the events
  // and errors databases are written and scanned, never read by key, so a
  // cache there is filled and expired for nothing.
  const CACHED_DB = process.argv[6] || "";

  // Database Connection Cache
  let dbCache: { [index: string]: LevelMe } = {};

  // Track if we are shutting down
  let isShuttingDown = false;

  // How long to keep serving once the node that started this process is gone.
  // Longer than the workers take, at most, to send their last event rows
  // before they end: StreamUpdater.flushEventPosts (activeprotocol), 3000 ms.
  const PARENT_GONE_MS = 3500;

  // How long a start waits for another process to close the databases or the
  // port. The storage of the node's previous run may still be closing them.
  const START_WAIT_MS = 15000;
  const START_RETRY_MS = 250;
  // How often a start says that a database is still opening
  const OPENING_LOG_MS = 10000;

  /**
   * Graceful Shutdown
   *
   * @param {ActiveHttpd} httpd host
   */
  const terminate = async (host: ActiveHttpd) => {
    if (!isShuttingDown) {
      isShuttingDown = true;
      host.shutdown();
      
      // Close all databases
      const dbNames = Object.keys(dbCache);
      for (const name of dbNames) {
        try {
          await dbCache[name].close();
          ActiveLogger.info(`Closed database: ${name}`);
        } catch (err) {
          ActiveLogger.error(`Error closing database ${name}:`, err);
        }
      }
      process.exit(0);
    }
  }

  /**
   * Manages Pouch Connections
   *
   * @param {string} name
   * @returns
   */
  const getDB = (name: string): LevelMe => {
    // Must start with activeledger (will cause problem with config need to resolve).
    // And nothing but a plain name after it: every distinct name opens (and
    // creates) its own LevelDB directory, so an unchecked suffix let any
    // request create databases on disk without limit.
    if (!isValidDbName(name)) {
      throw new Error(`invalid database - ${name}`);
    }
    if (!dbCache[name]) {
      try {
        dbCache[name] = new LevelMe(
          DIR_PREFIX,
          name,
          DS_PROVIDER,
          CACHED_DB !== "" && name === CACHED_DB
        );
      } catch (err) {
        throw err;
      }
    } else {
    }
    return dbCache[name];
  };

  // Create Light Server
  let http = new ActiveHttpd();
  // Largest request body (db.selfhost.maxBodyBytes, passed by the node)
  const maxBody = Number(process.env.ACTIVE_STORAGE_MAX_BODY_BYTES);
  if (Number.isFinite(maxBody) && maxBody > 0) http.maxBodyBytes = maxBody;

  // Host names this store answers: loopback, the address or name it binds
  // to, this machine's host name, and the db.url host name and any listed in
  // db.selfhost.allowHosts (passed as ACTIVE_STORAGE_HOSTS).
  // Browsers may call it only from a page it served itself (the explorer).
  const hostName = (h: string) => {
    h = h.trim().toLowerCase();
    return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  };
  // Bound to every interface on purpose: each of this host's own addresses.
  const ownAddresses =
    BIND_HOST === "0.0.0.0" || BIND_HOST === "::"
      ? Object.values(os.networkInterfaces())
          .flat()
          .map((i) => (i ? i.address : ""))
      : [];
  http.allowedHosts = ["127.0.0.1", "localhost", "[::1]", BIND_HOST, os.hostname()]
    .concat(ownAddresses)
    .concat((process.env.ACTIVE_STORAGE_HOSTS || "").split(","))
    .filter((h) => h.trim())
    .map(hostName);

  // Attempt better shutdown
  process.on("SIGINT", () => {
    terminate(http);
  });
  process.on("SIGTERM", () => {
    terminate(http);
  });
  process.on("SIGQUIT", () => {
    terminate(http);
  });
  // The node that started this process is gone, however it ended (SIGKILL
  // included: the channel closes with the process). Its workers end the same
  // way and first send the event rows they still hold, so stay up for those.
  process.on("disconnect", () => {
    setTimeout(() => terminate(http), PARENT_GONE_MS);
  });


  // A hand-rolled PID-file "already running" check used to live here:
  // record our PID on start, and on the next start, if a previous PID file
  // exists and `process.kill(pid, 0)` finds *any* live process with that
  // PID, refuse to start. That's unreliable the moment PIDs get reused,
  // which happens on every container restart (each gets a fresh, small PID
  // namespace) and eventually on bare metal too - a stale recorded PID
  // just needs to coincide with some unrelated process for this to produce
  // a false "Instance already running" that no amount of restarting fixes,
  // since the file was also never cleaned up except on a graceful
  // SIGINT/SIGTERM/SIGQUIT (see terminate() above) - a SIGKILL or crash
  // left it behind for good. Reproduced live: two nodes' storage refused
  // to restart after being recreated mid-session, in full isolation, with
  // no other process touching the same data - deleting the stale PID file
  // was the only fix.
  //
  // Removed rather than patched to clean up more reliably: LevelDB (via
  // LevelMe below) already takes a real OS-level advisory lock on its own
  // LOCK file per database when opened, which the kernel releases
  // automatically no matter how the holding process dies - no cleanup
  // logic needed, and it actually enforces single-writer correctness
  // instead of approximating it by PID. This custom check was redundant
  // with that at best, actively wrong at worst.

  http.use("/", "GET", () => {
    return {
      activeledger: "Welcome to Activeledger data!",
      adapters: ["levelme"],
      engine: DS_PROVIDER,
    };
  });

  // List all databases
  http.use("_all_dbs", "GET", async () => {
    // Check to see if it is a directory and not a special directory
    const files = await fsPromises.readdir(DIR_PREFIX);
    // Same pattern deleteDb() below already uses - stat every entry
    // concurrently instead of one at a time.
    const stats = await Promise.all(
      files.map((file) => fsPromises.lstat(DIR_PREFIX + file))
    );
    const dbs = files.filter(
      (file, i) =>
        stats[i].isDirectory() &&
        file !== process.argv[2] &&
        file !== "pouch__all_dbs__" &&
        file !== "_replicator" &&
        !file.includes("-mrview-")
    );

    // Return directories
    return dbs;
  });

  // The node's own databases (db.database, db.error, db.event), which a read
  // of their info creates as before; the node reads them at start-up. The
  // default names are always included, for a store started on its own.
  const NODE_DBS = ["activeledger", "activeledgererrors", "activeledgerevents"].concat(
    (process.env.ACTIVE_STORAGE_DATABASES || "").split(",").filter((n) => n)
  );

  // A read does not create a database. Create it with PUT (or by writing a
  // document to it).
  const isMissing = async (name: string): Promise<boolean> =>
    isValidDbName(name) &&
    !dbCache[name] &&
    !NODE_DBS.includes(name) &&
    !(await fsPromises.stat(DIR_PREFIX + name).catch(() => null));

  // Its info is a 404, as in CouchDB
  const mustExist = async (name: string): Promise<void> => {
    if (await isMissing(name)) {
      throw { status: 404, error: "not_found", reason: "Database does not exist." };
    }
  };

  // Listing one gives what listing an empty database gives, and reading a
  // document from one gives what reading a missing document gives: what
  // 5.12 answered (it created the database on the read), so a contract
  // reading a database nothing has written yet sees no change
  const EMPTY_LIST = () => ({ total_rows: 0, offset: 0, rows: [] });
  const NO_DOCUMENT = { notFound: true, code: "LEVEL_NOT_FOUND" };

  // Get Database Info
  http.use("*", "GET", async (incoming: IActiveHttpIncoming) => {
    const name = incoming.url[0];
    await mustExist(name);
    // Get Database
    let db = getDB(name);
    let info = await db.info();

    // Now add data_size: the bytes the data is kept in (see dataSize)
    info.data_size = await dataSize(DIR_PREFIX + incoming.url[0]);
    return info;
  });

  // Create Database
  http.use("*", "PUT", async (incoming: IActiveHttpIncoming) => {
    // Get Database: named in the body, or in the path as CouchDB does
    let db = getDB(incoming.body?.name || incoming.url[0]);

    // Create Database
    await db.info();
    return { ok: true };
  });

  // Delete Database Local Var
  const deleteDb = async (dir: string) => {
    // Read all files and delete
    const files = await fsPromises.readdir(dir);
    await Promise.all(files.map(source => fsPromises.unlink(dir + "/" + source)));

    // Delete the folder
    await fsPromises.rmdir(dir);
  };

  // Delete Database
  http.use("*", "DELETE", async (incoming: IActiveHttpIncoming) => {
    // Only valid database names map to folders
    if (!isValidDbName(incoming.url[0])) {
      throw { status: 400, error: "Invalid database name" };
    }
    // Can just delete the folder, It shouldn't have nested so can delete all the files first
    let dir = DIR_PREFIX + incoming.url[0];

    // Check Folder
    try {
      await fsPromises.access(dir);
    } catch {
      // Directory doesn't exist, so we're good.
      return { ok: true };
    }
    // If we have this db open we need to close it
    if (dbCache[incoming.url[0]]) {
      await dbCache[incoming.url[0]].close();
      delete dbCache[incoming.url[0]];
    }
    // Delete Database
    await deleteDb(dir);
    return { ok: true };
  });

  // Get all docs from a database
  http.use("*/_all_docs", "GET", async (incoming: IActiveHttpIncoming) => {
    if (await isMissing(incoming.url[0])) return EMPTY_LIST();
    // Get Database
    let db = getDB(incoming.url[0]);
    return await db.allDocs(prepareAllDocs(incoming.query));
  });

  // Get all docs filtered from a database
  http.use("*/_all_docs", "POST", async (incoming: IActiveHttpIncoming) => {
    if (await isMissing(incoming.url[0])) return EMPTY_LIST();
    // Get Database
    let db = getDB(incoming.url[0]);
    return await db.allDocs(
      prepareAllDocs(Object.assign(incoming.query, incoming.body))
    );
  });

  // Bit of a proxy call to focus on umids
  http.use("*/umids", "GET", async (incoming: IActiveHttpIncoming) => {
    return getTransactionUmids(incoming);
  });

  // The same listing under its other name, for third party applications that
  // navigate transactions by time (see "new: Umid Events")
  http.use("*/transactions", "GET", async (incoming: IActiveHttpIncoming) => {
    return getTransactionUmids(incoming);
  });

  // Filters the call to  focus on umid transaction (assuming right database!)
  const getTransactionUmids = async (incoming: IActiveHttpIncoming) => {
    if (await isMissing(incoming.url[0])) return EMPTY_LIST();
    // Get Database
    let db = getDB(incoming.url[0]);
    // Lets make sure it starts with umid:
    if (incoming.query["from"].startsWith("umid:")) {
      incoming.query["startkey"] = incoming.query["from"];
    } else {
      incoming.query["startkey"] = `umid:${incoming.query["from"]}`;
    }
    const options = prepareAllDocs(incoming.query);
    // Stop at the first key past every "umid:" id (";" follows ":"), as the
    // events reader does, or documents sorting after the prefix come back as
    // garbage rows
    if (!options.endkey) {
      options.endkey = "umid;";
    }
    const txs = (await db.allDocs(options)) as any;
    for (let i = txs.rows.length; i--;) {
      const [timestamp, umid] = txs.rows[i]._id.split(",");
      txs.rows[i] = {
        umid,
        timestamp: timestamp.replace("umid:", ""),
      };
    }
    return txs;
  };

  /**
   * Reusable Get for mutliple paths
   *
   * @param {string} dbLoc
   * @param {string} path
   * @returns {Promise<any>}
   */
  const genericGet = async (dbLoc: string, path: string): Promise<any> => {
    if (await isMissing(dbLoc)) throw NO_DOCUMENT;
    // Get Database
    const db = getDB(dbLoc);
    // Filter
    return await db.get(filterPrefix(decodeURIComponent(path), dbLoc));
  };

  /**
   * Reusable delete (purge like) for mutliple paths
   * TODO: Allow recusive delete docName []
   *
   * @param {string} dbLoc
   * @param {string} path
   * @returns {Promise<any>}
   */
  const genericDelete = async (dbLoc: string, docName: string): Promise<any> => {
    // Get Database
    const db = getDB(dbLoc);
    await db.del(filterPrefix(docName, dbLoc));
    return { success: "ok" };
  };

  // TODO : Verify request source
  http.use("*/*", "DELETE", async (incoming: IActiveHttpIncoming) => {
    return await genericDelete(
      incoming.url[0],
      decodeURIComponent(incoming.url[1])
    );
  });

  // Start compacting process. POST: a GET (an image tag on any page) must
  // not start work on the store
  http.use("*/_compact", "POST", async (incoming: IActiveHttpIncoming) => {
    await mustExist(incoming.url[0]);
    const db = getDB(incoming.url[0]);
    await db.compact();
    return { ok: true };
  });

  // Remove rows older than a time from a node's own stores (the events
  // database, the errors database and its archive): one page, which the
  // `activeledger prune` command asks for until it is done. A page is bounded
  // so the request ends well inside the server's idle timeout. Like every
  // route here it is reachable from this host only. It never creates a
  // database, and a cutoff newer than an hour ago is refused.
  http.use("*/_prune", "POST", async (incoming: IActiveHttpIncoming) => {
    const name = incoming.url[0];
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.includes("..")) {
      throw { status: 400, error: "Invalid database name" };
    }
    const checked = checkPruneRequest(incoming.body);
    if (!checked.ok) {
      throw { status: 400, error: checked.error };
    }
    try {
      await fsPromises.access(DIR_PREFIX + name);
    } catch {
      throw { status: 404, error: "No such database" };
    }
    return await getDB(name).prune(checked.request);
  });

  // Backups are written to and restored from this folder of the node only.
  // The filename comes from the request body; LevelMe.backup()/restore() use
  // the path they are given as it is, so the name is checked here, at the
  // boundary where it is untrusted input (see backupFilePath).
  const BACKUP_DIR = path.resolve("_backups");
  const backupFile = async (filename: unknown, label: string): Promise<string> => {
    const file = backupFilePath(BACKUP_DIR, filename);
    if (!file) {
      throw new Error(`Invalid ${label} filename`);
    }
    await fsPromises.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
    return file;
  };

  // Runs a backup/restore and turns a failure into an HTTP error answer. It
  // used to be fired without await or catch, so a missing restore file was an
  // unhandled rejection that killed the whole storage process. A missing file
  // is the caller's mistake (404); anything else is a server-side failure (500).
  const runFileJob = async (label: string, job: () => Promise<unknown>) => {
    try {
      await job();
    } catch (e: any) {
      ActiveLogger.error(e, `${label} failed`);
      throw {
        status: e?.code === "ENOENT" ? 404 : e?.code === "EEXIST" ? 409 : 500,
        error: `${label} failed: ${e?.message ?? String(e)}`,
      };
    }
  };

  http.use("*/_backup", "POST", async (incoming: IActiveHttpIncoming) => {
    await mustExist(incoming.url[0]);
    const filename = incoming.body?.filename;
    const file = await backupFile(filename === undefined ? `${Date.now()}.alb` : filename, "backup");
    await runFileJob("Backup", () => getDB(incoming.url[0]).backup(file));
    return { status: "started" };
  });

  http.use("*/_restore", "POST", async (incoming: IActiveHttpIncoming) => {
    const file = await backupFile(incoming.body?.filename, "restore");
    await runFileJob("Restore", () => getDB(incoming.url[0]).restore(file));
    return { status: "started" };
  });

  // Get specific docs from a database
  http.use("*/*", "GET", async (incoming: IActiveHttpIncoming) => {
    return await genericGet(incoming.url[0], incoming.url[1]);
  });

  // Gets raw unparsed document straight from leveldb
  // Document Store http://localhost:5259/activeledger/_raw/[document._id]
  // Sequence (data) http://localhost:5259/activeledger/_raw/[document._id]@[revision] (revision Example = 10-f0b21ef22ec86f7c6d71c250b4563bba)
  http.use("*/_raw/*", "GET", async (incoming: IActiveHttpIncoming) => {
    // Getting revision?
    const [root, revision] = incoming.url[2].split("@");
    if (await isMissing(incoming.url[0])) throw NO_DOCUMENT;

    // Get Database
    const db = getDB(incoming.url[0]);

    // Get Main Doc
    const rootDoc = await db.get(decodeURIComponent(root), true);

    // If getting revision we need sequence
    if (revision) {
      try {
        return await db.getSeq(
          // Sequence keys are 16 digit padded; rev_map holds the plain number
          String(rootDoc.rev_map[revision]).padStart(16, "0")
        );
      } catch (e) {
        throw new Error("Revision Fetch Failed");
      }
    }
    return rootDoc;
  });

  // Add new / updated document to the database
  http.use("*/**", "PUT", async (incoming: IActiveHttpIncoming) => {
    // Archive Document?
    //await markAsArchived(incoming);
    return genericPut(incoming.url[0], incoming.body);
  });

  /**
   * Detects if root pouch document needs to be archived and archives
   *
   * @param {IActiveHttpIncoming} incoming
   * @returns {Promise<boolean>}
   */
  // const markAsArchived = async (
  //   incoming: IActiveHttpIncoming
  // ): Promise<boolean> => {
  //   // No more btree archives, return false for now
  //   return false;

  //   const position = isArchivable(incoming.body._rev);
  //   if (position) {
  //     try {
  //       // Get Database
  //       const db = getDB(incoming.url[0]);

  //       // Raw meta doc
  //       const metaDoc = await db.get(decodeURIComponent(incoming.url[1]), true);

  //       // Make sure archive database exists
  //       const archDb = await getCreateArchiveDb(incoming.url[0]);

  //       // Time to modify!
  //       const newMetaDoc = prepareArchiveDoc(metaDoc, position);

  //       // Prevent clashes
  //       metaDoc._id += ":" + position;

  //       // We could add to existing but then we would archive the archive
  //       // Write document to archive
  //       await archDb.post(checkDoc(metaDoc));

  //       // Rewrite meta root document
  //       await db.writeRaw(newMetaDoc._id, JSON.stringify(newMetaDoc));
  //       return true;
  //     } catch (e) {
  //       // Any errors continue
  //       return false;
  //     }
  //   }
  //   return false;
  // };

  /**
   * Create Archive Database
   *
   * @param {string} name
   * @returns
   */
  // const getCreateArchiveDb = async (name: string): Promise<LevelMe> => {
  //   const archDb = getDB(name + "_archive");
  //   await archDb.info();
  //   return archDb;
  // };

  /**
   * Gets the last 2 leafs in the tree (parent, current)
   *
   * @param {any[]} tree
   * @param {any[]} [prevTree]
   * @returns {*}
   */
  // const getLastInTree = (tree: any[], prevTree?: any[]): any => {
  //   if (tree[2].length) {
  //     return getLastInTree(tree[2][0], tree);
  //   }
  //   return prevTree ? prevTree : tree;
  // };

  /**
   * Should we Archive the document
   *
   * @param {string} revString
   * @returns {number}
   */
  // const isArchivable = (revString: string): number => {
  //   if (revString) {
  //     const position = parseInt(revString.split("-")[0]);

  //     // Set at 300 to have 3 attempts before default 1000 id failure error triggered above
  //     //return position % 300 === 0 ? position : 0;
  //     return position % 15 === 0 ? position : 0;
  //   }
  //   return 0;
  // };

  /**
   * Reusable Get for mutliple paths
   *
   * @param {string} dbLoc
   * @param {string} path
   * @returns {Promise<any>}
   */
  const genericPut = async (dbLoc: string, body: string): Promise<any> => {
    // Get Database
    let db = getDB(dbLoc);
    try {
      return await db.put(body);
    } catch (e) {
      e.reason = e.message;
      throw e;
    }
  };

  // Add new / updated document to the database with auto id
  http.use("*", "POST", async (incoming: IActiveHttpIncoming) => {
    // Get Database
    let db = getDB(incoming.url[0]);

    // Archive Document?
    //await markAsArchived(incoming);

    try {
      return await db.post(checkDoc(incoming.body));
    } catch (e) {
      e.reason = e.message;
      throw e;
    }
  });

  http.use(
    "*/events",
    "GET",
    async (
      incoming: IActiveHttpIncoming,
      req: http.IncomingMessage,
      res: IActiveHttpResponse
    ) => {
      // Get Database
      let db = getDB(incoming.url[0]);

      const sse = new SSE(res);

      // ?also=umid,fail asks for those rows as well as the events, live only
      // (ids that are not event ids cannot be resumed, so Last-Event-ID is
      // ignored). Only these prefixes can be asked for; without it the stream
      // is the events alone, as it always was.
      const also = new Set(
        String(incoming.query?.["also"] ?? "")
          .split(",")
          .filter((kind) => ["umid", "fail", "resent"].includes(kind))
      );
      const lastEventId = also.size
        ? undefined
        : (req.headers["Last-Event-ID"] as string | undefined);

      // Ids the replay sent, so a live event that raced it is not sent twice.
      // Matched exactly: event ids do not sort by time as strings (the
      // counter is not zero-padded), so "anything before the last one sent"
      // would drop real events.
      let replayed: Set<string> | null = null;

      const send = (id: string, event: unknown): boolean => {
        if (replayed && replayed.has(id)) {
          return true;
        }
        return sse.write(id, event);
      };

      // Live events that arrive while a replay is still being read. Held
      // back and sent after it, in order, so the client never sees an event
      // before the ones it missed.
      let pending: Array<[string, unknown]> | null = lastEventId ? [] : null;

      // Listener Process event (to turn off)
      const listener = (change: any) => {
        if (also.size && also.has(String(change.id).split(":")[0])) {
          // Sent with its whole id and _id, so the reader can tell what it is
          const doc = { ...change.doc };
          delete doc._rev;
          if (!send(change.id, doc)) {
            cancelChanges();
          }
        } else if (change.id.startsWith(EVENT_PREFIX)) {
          const id = change.id.slice(EVENT_PREFIX.length);
          delete change.doc._id;
          delete change.doc._rev;
          if (pending) {
            pending.push([id, change.doc]);
          } else if (!send(id, change.doc)) {
            cancelChanges();
          }
        }
      };

      // Stop listening for changes
      const cancelChanges = () => {
        changes.off("change", listener);
      };

      // Run on disconnect immediately, rather than only being discovered
      // reactively the next time a change event fires and listener() sees
      // sse.write() return false - on a quiet database that could be a long
      // time (or never) after the client actually disconnects.
      sse.onDisconnect(cancelChanges);

      // Listening for changes. Attached BEFORE the replay is read: attached
      // after, an event committed during the read was in neither.
      let changes = db.changes().on("change", listener);

      // Resuming: send everything after the client's last event, then
      // whatever arrived meanwhile.
      if (lastEventId) {
        const missed = await eventsSince(db, lastEventId);
        for (const [id, event] of missed) {
          sse.write(id, event);
        }
        replayed = new Set(missed.map(([id]) => id));
        const held = pending || [];
        pending = null;
        for (const [id, event] of held) {
          if (!send(id, event)) {
            cancelChanges();
            break;
          }
        }
        // Only a live event that raced the replay can be a duplicate.
        replayed = null;
      }

      return "handled";
    }
  );

  // Add new / updated BULK document to the database
  http.use("*/_bulk_docs", "POST", async (incoming: IActiveHttpIncoming) => {
    // Can no longer be an array
    if (!Array.isArray(incoming.body)) {
      // Must have docs
      if (incoming.body.docs) {
        // Get Database
        let db = getDB(incoming.url[0]);

        // Prepare Archive database
        // Make sure archive database exists
        //const archDb = await getCreateArchiveDb(incoming.url[0]);

        // We need to see if the docs need archiving
        // for (let i = incoming.body.docs.length; i--; ) {
        //   const doc = incoming.body.docs[i];
        //   const position = isArchivable(doc._rev);
        //   if (position) {
        //     try {
        //       // Raw meta doc
        //       const metaDoc = await db.get(doc._id, true);

        //       // Time to modify!
        //       const newMetaDoc = prepareArchiveDoc(metaDoc, position);

        //       // Prevent clashes
        //       metaDoc._id += ":" + position;

        //       // We could add to existing but then we would archive the archive
        //       // Write document to archive
        //       await archDb.post(checkDoc(metaDoc));

        //       // Rewrite meta root document
        //       await db.writeRaw(newMetaDoc._id, JSON.stringify(newMetaDoc));
        //     } catch (e) {
        //       // Ignore errors and continue
        //     }
        //   }
        // }

        // Bulk Insert
        let written: { ok: boolean; revs: { [id: string]: string } };
        try {
          written = await db.bulkDocsRevs(
            incoming.body.docs,
            incoming.body.options
          );
        } catch (e: any) {
          // An exception inside the store (a revision that no longer matches, say) used to reach the caller as {},
          // which says nothing, and was not logged here either. The writer reads it as a failed save either way;
          // now it, and this node's log, say why.
          const why = e && e.message ? e.message : String(e);
          ActiveLogger.error(`Bulk write failed: ${why}`);
          // Still a 500 (it is a fault), with the reason in the body
          throw { status: 500, ok: false, error: why };
        }
        if (written.ok) {
          // The revisions the store assigned, so the caller need not read
          // them back
          return {
            ok: true,
            revs: written.revs,
          };
        } else {
          return {
            ok: false,
          };
        }
      }
    }
  });

  // The page that used to be served here was the CouchDB admin UI, which this
  // store never was. Anything still pointing at /_utils goes to the explorer.
  const toExplorer = async (_incoming: IActiveHttpIncoming, _req: unknown, res: any) => {
    res.cork(() => {
      res.writeStatus("302 Found");
      res.writeHeader("Location", "/_explorer");
      res.end();
      res.writable = false;
    });
    return "handled";
  };
  http.use("_utils", "GET", toExplorer);
  http.use("_utils/**", "GET", toExplorer);

  // Explorer: one static page that reads this server's own API. Nothing is
  // resolved from the request path, so there is no file lookup to escape
  // from; every path under /_explorer answers with the same page.
  const explorer = async () => {
    const file = EXPLORER_PATH + "/index.html";
    if (pageCache[file]) return pageCache[file];
    try {
      const response = {
        mime: ActiveHttpd.mimeType[".html"] || "text/html",
        data: (await fsPromises.readFile(file)) as Buffer,
      };
      pageCache[file] = response;
      return response;
    } catch {
      // Not found, will result in a 404 from httpd
    }
  };
  http.use("_explorer", "GET", explorer);
  http.use("_explorer/**", "GET", explorer);

  // Tell the node that launched us (over the channel it opened, if it did)
  const tellNode = (message: IStorageStartMessage): Promise<void> =>
    new Promise((resolve) => {
      if (process.send && process.connected) {
        process.send(message, () => resolve());
      } else {
        resolve();
      }
    });

  // Runs attempt until it returns no reason to wait, or throws that reason
  // once it has waited START_WAIT_MS
  const untilFree = async (attempt: () => Promise<string | undefined>): Promise<void> => {
    let deadline = 0;
    for (;;) {
      const reason = await attempt();
      if (!reason) return;
      if (!deadline) {
        deadline = Date.now() + START_WAIT_MS;
        ActiveLogger.warn(`${reason}. Waiting up to ${START_WAIT_MS / 1000} seconds for it`);
      } else if (Date.now() >= deadline) {
        throw new Error(reason);
      }
      await new Promise((resolve) => setTimeout(resolve, START_RETRY_MS));
    }
  };

  // Opens one of the node's databases. Any of them being open in another
  // process stops the start. Otherwise only the ledger has to open: without
  // the events or errors database the node still runs.
  const openDatabase = async (name: string): Promise<string | undefined> => {
    const began = Date.now();
    const progress = setInterval(
      () => ActiveLogger.info(`Database ${name} is still opening (${Math.round((Date.now() - began) / 1000)} seconds)`),
      OPENING_LOG_MS
    );
    try {
      await getDB(name)["open"]();
    } catch (e: any) {
      if (e?.cause?.code === "LEVEL_LOCKED") {
        return `Database ${name} in ${DIR_PREFIX} is open in another process`;
      }
      const reason = `Database ${name} in ${DIR_PREFIX} cannot be opened: ${e?.cause?.message ?? e?.message ?? e}`;
      if (name === process.env.ACTIVE_STORAGE_LEDGER) throw new Error(reason);
      ActiveLogger.error(
        `${reason}. The node carries on without it. To repair it, stop the node and move the folder ` +
          `${path.resolve(DIR_PREFIX, name)} aside (keep it): the next start makes a new, empty one`
      );
    } finally {
      clearInterval(progress);
    }
    return undefined;
  };

  // Why the port cannot be bound, as an error code, or undefined when it can
  // (uWebSockets only says that it did not listen)
  const bindError = (): Promise<string | undefined> =>
    new Promise((resolve) => {
      const probe = net.createServer();
      probe.once("error", (e: any) => resolve(e.code || e.message));
      probe.listen(parseInt(PORT), BIND_HOST, () => probe.close(() => resolve(undefined)));
    });

  // Why the local socket must not be taken: a storage process is serving on
  // it. One that a killed process left behind refuses the connection. Only a
  // socket the node's own processes would connect to is asked; what becomes of
  // any other is up to serveStorageSocket.
  const socketInUse = (): Promise<string | undefined> =>
    new Promise((resolve) => {
      const socketPath = process.env.ACTIVE_STORAGE_SOCKET;
      if (!socketPath || !StorageSocket.trusted(socketPath)) return resolve(undefined);
      const reason = `another storage process answers on the local socket ${socketPath}`;
      const probe = net.connect(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        resolve(reason);
      });
      // EAGAIN: it is there, with more connections waiting than it takes
      probe.once("error", (e: any) => resolve(e.code === "EAGAIN" ? reason : undefined));
    });

  // Start Server. The node's databases are opened first and the port is not
  // shared, so a store that answers is one that can read and write them.
  const start = async (): Promise<void> => {
    const databases = (process.env.ACTIVE_STORAGE_DATABASES || "").split(",").filter(isValidDbName);
    for (const name of databases) {
      await untilFree(() => openDatabase(name));
      // Told to stop while it was opening: it is being closed again
      if (isShuttingDown) return;
    }

    // Set when the address itself is the problem, which waiting does not change
    let notListening: string | undefined;
    const listen = () => http.listen(parseInt(PORT), false, BIND_HOST, true);
    await untilFree(async () => {
      if (listen()) return undefined;
      const code = await bindError();
      if (code === "EADDRINUSE") {
        return `Cannot listen on ${BIND_HOST}:${PORT}, the port is in use by another process`;
      }
      // Free after all: it was let go in between
      if (!code && listen()) return undefined;
      notListening = `Cannot listen on ${BIND_HOST}:${PORT} (db.selfhost.host and port): ${code || "the address cannot be used"}`;
      return undefined;
    }).catch((e: Error) => {
      // Not over the local socket alone: what does not go over the socket
      // would go to that other process
      throw new Error(`${e.message}. Give this node's storage a free port (db.selfhost.port), or stop that process`);
    });

    // Never take the socket of another node, which would then write to this
    // one's databases. A previous run may be about to let go of it.
    await untilFree(socketInUse).catch((e: Error) => {
      throw new Error(notListening ? `${notListening}, and ${e.message}` : e.message);
    });

    // Local socket for this node's own processes (db.selfhost.socket). The same
    // routes, without HTTP. The path comes from the node that launched us.
    const onSocket =
      !!process.env.ACTIVE_STORAGE_SOCKET &&
      serveStorageSocket(http, process.env.ACTIVE_STORAGE_SOCKET).listening;
    if (notListening) {
      if (!onSocket) {
        throw new Error(`${notListening}, and there is no local socket (db.selfhost.socket) to use instead`);
      }
      ActiveLogger.warn(
        `${notListening}. The node reaches its storage over the local socket; nothing else can. ` +
          `Set db.selfhost.host to an address of this machine, such as 127.0.0.1, and restart`
      );
    }
    await tellNode({ storage: "ready" });
  };

  start().catch(async (e: any) => {
    if (isShuttingDown) return;
    ActiveLogger.fatal(`Storage not started: ${e.message}`);
    await tellNode({ storage: "failed", reason: e.message });
    process.exit(1);
  });
})();

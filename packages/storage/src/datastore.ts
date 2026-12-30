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
import { promises as fsPromises } from "fs";
import * as child from "child_process";
import { ActiveOptions } from "@activeledger/activeoptions";
import { ActiveLogger } from "@activeledger/activelogger";
import { StorageSocket } from "@activeledger/activeutilities";

// Maximum restarts allowed
const MAX_RESTARTS = 5;

// How long until the restart counter is allowed to be reset.
const MAX_RESTART_RESET_HOURS = 24;

/** What the storage process tells the node about its start */
export type IStorageStartMessage =
  | { storage: "ready" }
  | { storage: "failed"; reason: string };

/**
 * Manage the self hosted data storage engine
 *
 * @export
 * @class DataStore
 */
export class ActiveDataStore {
  /**
   * The host names in db.selfhost.allowHosts: a list, or one name as a
   * string. An entry with a port (`name:5259`, `[::1]:5259`) is taken as
   * its host name, as the store compares names only. An entry that can
   * never match a Host header is logged and left out.
   */
  public static allowHosts(value: unknown): string[] {
    const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    if (!Array.isArray(value) && typeof value !== "string") {
      ActiveLogger.warn(`db.selfhost.allowHosts: expected a list of host names, ignored`);
    }
    const out: string[] = [];
    for (const entry of list) {
      let host = typeof entry === "string" ? entry.trim() : "";
      const bracketed = /^(\[[^\]]+\])(?::\d+)?$/.exec(host);
      if (bracketed) {
        host = bracketed[1];
      } else if (/^[^:]+:\d+$/.test(host)) {
        host = host.slice(0, host.indexOf(":"));
      }
      if (!host || /[\s,\/]/.test(host)) {
        ActiveLogger.warn(`db.selfhost.allowHosts: ${JSON.stringify(entry)} cannot match a host name, ignored`);
        continue;
      }
      out.push(host);
    }
    return out;
  }

  /**
   * The host names, besides loopback and the bind address, that the store
   * answers: the host name of db.url (how this node reaches its store, for
   * example a container or service name) and db.selfhost.allowHosts.
   */
  public static storageHosts(dbInfo: any): string[] {
    const hosts: string[] = [];
    try {
      const name = new URL(dbInfo.url).hostname;
      if (name) {
        hosts.push(name);
      }
    } catch {
      // No db.url, or not a URL: nothing to add
    }
    return dbInfo.selfhost.allowHosts !== undefined
      ? hosts.concat(ActiveDataStore.allowHosts(dbInfo.selfhost.allowHosts))
      : hosts;
  }

  // Flag to prevent restart loop
  public isShuttingDown = false;

  /**
   * Folder location
   *
   * @private
   * @type {string}
   */
  private dsLocation: string;

  /**
   * Running process
   *
   * @private
   * @type {child.ChildProcess}
   */
  private process: child.ChildProcess;

  /**
   * Keeps track how many time database restart has occured
   * This wont solve the restart problem just reduce the logs
   *
   * @private
   */
  private restartCounter = 0;

  /**
   * Keeps track the last time it has restarted. This is used
   * as part of the counter and max retries so long running instances are not
   * effected by this new restriction
   *
   * @private
   * @type {Date}
   */
  private lastRestart: number = Date.now();

  /** Settles once: the first start is serving its databases, or will not */
  private started!: { resolve: () => void; reject: (reason: Error) => void };
  private startup = new Promise<void>((resolve, reject) => {
    this.started = { resolve, reject };
  });

  /** Whether a storage process of this node has served its databases yet */
  private hasServed = false;

  /**
   * Creates an instance of DataStore.
   */
  constructor() {
    // A caller that does not wait for whenReady() sees the failure in the log
    this.startup.catch(() => undefined);

    // Set Folder Location
    this.dsLocation = ActiveOptions.get<any>("db", {}).selfhost.dir || "./.ds";

    // Check folder exists. A new one is the node's user's only (0700); an
    // existing one is left as it is (it may be mounted from elsewhere, owned
    // by another user) and only warned about when others can write to it.
    if (!fs.existsSync(this.dsLocation)) {
      fs.mkdirSync(this.dsLocation, { mode: 0o700 });
    } else if (process.platform !== "win32") {
      // For information only: nothing is changed. A folder any user can
      // write to is a warning; one only its group can write to (common for
      // a folder mounted into a container) is logged at debug level.
      const mode = fs.statSync(this.dsLocation).mode;
      const text =
        `Data folder ${this.dsLocation} can be written by ` +
        `${mode & 0o002 ? "any user" : "its group"} ` +
        `(mode ${(mode & 0o777).toString(8)}); for information, 700 is recommended`;
      if (mode & 0o002) {
        ActiveLogger.warn(text);
      } else if (mode & 0o020) {
        ActiveLogger.debug(text);
      }
    }

    // Start Server, Can't block as server wont return
    ActiveLogger.info(
      "Self-hosted data engine @ http://127.0.0.1:" +
        ActiveOptions.get<any>("db", {}).selfhost.port
    );
  }

  /**
   * Resolves when the storage process has its databases open and serves them,
   * on its port or over the local socket alone. Rejects, with the reason, when it cannot get there.
   */
  public whenReady(): Promise<void> {
    return this.startup;
  }

  /** Pid of the storage process launched last */
  public childPid(): number | undefined {
    return this.process?.pid;
  }

  /**
   * Launch data store process
   *
   * @private
   * @returns {string}
   */
  public launch(): string {
    const dbInfo = ActiveOptions.get<any>("db", {});
    // Launch Background Database Process
    // Why this process could not start, when it has said so
    let failure: string | undefined;
    this.process = child.spawn(
      // This same node binary, not one found on PATH, which may be a wrapper
      // that does not pass the channel below on
      process.execPath,
      [
        __dirname + "/selfhost.js",
        this.dsLocation,
        `${dbInfo.selfhost.port}`,
        `${dbInfo.selfhost.engine || "level"}`,
        // db.selfhost.host has always existed and was only ever used as a
        // client connection string; the server ignored it and bound every
        // interface. Now it does what it looks like it does.
        `${dbInfo.selfhost.host || "127.0.0.1"}`,
        // Read cache, off unless db.selfhost.cache is true. Only the ledger
        // database is ever cached, so the store is told which one.
        ...(dbInfo.selfhost.cache === true
          ? [`${dbInfo.database || "activeledger"}`]
          : []),
      ],
      {
        // The channel tells the storage process when this one is gone, even by
        // SIGKILL, and brings back how its start went
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        // LevelDB memory (db.selfhost.writeBufferMb, db.selfhost.cacheMb),
        // when set; the storage process has its own larger defaults
        env: {
          ...process.env,
          ...(dbInfo.selfhost.writeBufferMb > 0
            ? { ACTIVE_LEVEL_WRITE_BUFFER_MB: `${dbInfo.selfhost.writeBufferMb}` }
            : {}),
          // Local socket for this node's own processes, on unless
          // db.selfhost.socket is false
          ...(dbInfo.selfhost.socket !== false
            ? { ACTIVE_STORAGE_SOCKET: StorageSocket.defaultPath(dbInfo.selfhost.port) }
            : {}),
          // Extra host names the store answers (db.url, db.selfhost.allowHosts)
          ACTIVE_STORAGE_HOSTS: ActiveDataStore.storageHosts(dbInfo).join(","),
          // The node's own databases, which a read of their info still creates
          ACTIVE_STORAGE_DATABASES: [dbInfo.database, dbInfo.error, dbInfo.event]
            .filter((n) => typeof n === "string" && n)
            .join(","),
          // The one of them the node cannot run without
          ACTIVE_STORAGE_LEDGER: `${dbInfo.database || ""}`,
          ...(dbInfo.selfhost.cacheMb > 0
            ? { ACTIVE_LEVEL_CACHE_MB: `${dbInfo.selfhost.cacheMb}` }
            : {}),
          // Largest request body the store reads (db.selfhost.maxBodyBytes)
          ...(dbInfo.selfhost.maxBodyBytes > 0
            ? { ACTIVE_STORAGE_MAX_BODY_BYTES: `${dbInfo.selfhost.maxBodyBytes}` }
            : {}),
        },
      }
    );

    ActiveLogger.info(
      `Self-hosted data engine (${
        dbInfo.selfhost.engine || "level"
      })  : Starting Up (${this.process.pid})`
    );

    // Store the PID for stop command
    this.storePid(this.process.pid || 0);

    this.process.on("message", (message: IStorageStartMessage) => {
      if (message?.storage === "ready") {
        this.hasServed = true;
        this.started.resolve();
      } else if (message?.storage === "failed") {
        failure = message.reason;
      }
    });

    const ended = (code: number | null, signal: string | null) => {
      // Just restart as we need the database up
      ActiveLogger.error(
        `Self-hosted data engine has shutdown (${code} : ${
          signal || "No Signal"
        })`
      );
      // Can we reset the counter? A day since the last restart
      if (
        Date.now() >
        this.lastRestart + MAX_RESTART_RESET_HOURS * 60 * 60 * 1000
      ) {
        this.restartCounter = 0;
      }

      // As its an attached process killing activeledger will prevent this restart
      // If killed via activeledger --stop check for SIGTERM signal and don't restart if it is
      // A first start that said why it cannot is not tried again here: it has
      // already waited, and the node must not run without its database
      if (
        !this.isShuttingDown &&
        !(failure && !this.hasServed) &&
        signal !== "SIGTERM" &&
        MAX_RESTARTS > this.restartCounter
      ) {
        this.restartCounter++;
        this.lastRestart = Date.now();
        this.launch();
      } else {
        ActiveLogger.error(
          "Not attempting to restart either due to signal or counters reached"
        );
        this.started.reject(
          new Error(failure || `The storage process ended (${code} : ${signal || "No Signal"})`)
        );
      }
    };

    // Listen for possible exits
    this.process.on("exit", ended);

    const launched = this.process;
    this.process.on("error", (error: Error) => {
      ActiveLogger.error(error, "Self-hosted data engine process error");
      // Never started, so there is no exit to follow
      if (launched.pid === undefined) {
        failure = `The storage process could not be started: ${error.message}`;
        ended(null, null);
      }
    });

    // Return running location
    return "http://127.0.0.1:" + ActiveOptions.get<any>("db", {}).selfhost.port;
  }

  private async storePid(pid: number): Promise<void> {
    const pidPath = ".PID";
    let pidData: {
      activeledger: number;
      activestorage: number;
      activecore?: number;
      activerestore: number;
    };

    try {
      pidData = JSON.parse((await fsPromises.readFile(pidPath)).toString());
      pidData.activestorage = pid;

      await fsPromises.writeFile(pidPath, JSON.stringify(pidData));
    } catch (error) {
      ActiveLogger.warn(
        "Error storing PID, activeledger --stop may not work correctly"
      );
      ActiveLogger.warn(error.message);
    }
  }
}

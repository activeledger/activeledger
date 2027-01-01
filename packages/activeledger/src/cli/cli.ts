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

import * as child from "child_process";
import * as path from "path";
import * as fs from "fs";
import { ActiveLogger, JsonLog } from "@activeledger/activelogger";
import { ActiveCrypto } from "@activeledger/activecrypto";
import { ActiveDataStore } from "@activeledger/activestorage";
import { ActiveNetwork } from "@activeledger/activenetwork";
import {
  ActiveDSConnect,
  ActiveOptions,
  ActiveRequest,
  HybridConfig,
  ActiveChain,
} from "@activeledger/activeoptions";
import { TestnetHandler } from "./testnet";
import { Startup } from "./startup";
import { PIDHandler, EPIDChild, IPID } from "./pid";
import { alive, waitForExit } from "./health";
import { StatsHandler } from "./stats";
import {
  CONTRACTS_PACKAGE,
  DEFAULT_CONTRACT_PACKAGES,
  findModulesDir,
  linkContractModules,
  linkDefaultContractModules,
} from "./modules";
import { STATE_FILE, startCheck, writeConfigState } from "./config";

/**
 * Finds the node_modules directory that a smart contract will resolve
 * @activeledger/* through.
 *
 * This is symlinked into contracts/ and default_contracts/ so the contracts
 * copied there - which require @activeledger/activecontracts and friends -
 * can load them at runtime.
 *
 * It used to be hardcoded as `${__dirname}/../../node_modules`, the
 * package's own folder. npm only creates that when a dependency cannot be
 * hoisted, so the guess held for the layouts this had been run in and not
 * for others; converting the repository to npm workspaces hoists
 * everything to the workspace root and the path stops existing, at which
 * point the CLI dies at startup with ENOENT.
 *
 * Rather than guess again, ask Node. require.resolve.paths() returns the
 * exact ordered list of node_modules directories Node would search for
 * that specifier, so the first one actually containing the package is by
 * definition the one a contract will resolve through - in a package
 * folder, a workspace root, or a global install alike.
 */
function resolveModulesDir(pkg: string = CONTRACTS_PACKAGE): string {
  return findModulesDir(pkg, require.resolve.paths(pkg) || []);
}

/**
 * Absolute path to a sibling service's entry script, or null.
 *
 * The autostart block used to spawn the bare command name - "activerestore"
 * - which works only when npm has put its shim on PATH. A global install
 * does; running `node lib/index.js` directly does not, and neither does a
 * local install outside an npm script. So a node could have
 * autostart.restore set correctly, log "Auto starting - Restore Engine",
 * and then fail, leaving "restore is enabled" and "restore is running" as
 * two different things.
 *
 * Asking Node where the package actually is removes the guess. Same fix as
 * resolveModulesDir() above, for the same reason: resolve it rather than
 * assume where it landed.
 *
 * Returns null rather than throwing, because PATH is still a legitimate
 * route - a global install may not have the service resolvable from this
 * package's own location, and the caller falls back to the old behaviour.
 */
function resolveServiceScript(pkg: string): string | null {
  try {
    const searched = require.resolve.paths(pkg) || [];
    for (const dir of searched) {
      const root = path.join(dir, pkg);
      const manifest = path.join(root, "package.json");
      if (!fs.existsSync(manifest)) {
        continue;
      }
      const bin = JSON.parse(fs.readFileSync(manifest, "utf8")).bin;
      // bin is either a string or { name: path }; take whichever is there
      const rel =
        typeof bin === "string" ? bin : bin && Object.values(bin)[0];
      if (typeof rel !== "string") {
        continue;
      }
      const entry = path.join(root, rel);
      if (fs.existsSync(entry)) {
        return fs.realpathSync(entry);
      }
    }
  } catch {
    // Fall through - the caller still has PATH to try
  }
  return null;
}

export class CLIHandler {
  private static readonly pidHandler: PIDHandler = new PIDHandler();
  private static readonly statsHandler: StatsHandler = new StatsHandler();
  private static version: string;
  /** What .PID held before this start wrote its own pids into it */
  private static pidsFound?: IPID;
  /** The storage this start launched */
  private static datastore?: ActiveDataStore;

  /**
   * Start the local node
   *
   * @static
   */
  public static async start(version:string): Promise<void> {
    this.statsHandler.init();
    CLIHandler.version = version;
    await CLIHandler.pidHandler.init();
    // These run once and exit. Recording their pid would replace the running
    // node's, and status and stop would then look for a process that is gone.
    const oneShot = [
      "assert",
      "assert-network",
      "sign",
      "public",
      "setup-only",
    ].some((flag) => ActiveOptions.get<boolean>(flag, false));
    if (!oneShot) {
      CLIHandler.pidsFound = await CLIHandler.pidHandler.getPids().catch(() => undefined);
      await CLIHandler.pidHandler.addPid(EPIDChild.LEDGER, process.pid);
      await CLIHandler.statsHandler.resetUptime();
      // The real handlers need the host, which does not exist until the
      // database is up. A signal before then used to end the process with
      // its database still running, so until boot takes over, stop the
      // children and go.
      for (const signal of CLIHandler.earlySignals) {
        process.on(signal, CLIHandler.earlyShutdown);
      }
    }
    this.normalStart();
  }

  /**
   * Stop the local node
   *
   * @static
   */
  public static async stop(isRestart?: boolean): Promise<boolean> {
    let ended = true;
    try {
      await CLIHandler.pidHandler.init();
      const pids = await CLIHandler.pidHandler.getPids();

      // A process that has already gone (a node that was interrupted or
      // crashed) must not stop the others being stopped
      const kill = (pid: number) => {
        try {
          process.kill(pid);
        } catch (error: any) {
          if (error?.code !== "ESRCH") throw error;
        }
      };

      // The node goes first, and needs its storage until it has. It ends the
      // storage and restore processes as it goes.
      if (pids.activeledger && pids.activeledger !== 0) {
        kill(pids.activeledger);
        if (pids.activeledger !== process.pid) {
          ended = await waitForExit(pids.activeledger, Number(ActiveOptions.get<number>("timeout", 30)) || 30);
        }
      } else {
        ActiveLogger.warn("No PID for Activeledger process");
      }

      pids.activestorage && pids.activestorage !== 0
        ? kill(pids.activestorage)
        : ActiveLogger.warn("No PID for Activestorage process");

      // ActiveCore was removed in 5.0.0, but a node upgraded while it was
      // running still has its PID recorded. Stop it rather than leave an
      // orphaned process holding its port.
      if (pids.activecore) {
        try {
          process.kill(pids.activecore);
        } catch {
          // Already gone.
        }
      }

      pids.activerestore && pids.activerestore !== 0
        ? kill(pids.activerestore)
        : ActiveLogger.warn("No PID for Activerestore process");

      ActiveLogger.info("Shutdown complete, reseting PID file");
      try {
        // Wait for it: a restart writes its own pids the moment this returns, and a
        // reset still in flight would overwrite them (and a failed write could not
        // be caught here at all)
        await CLIHandler.pidHandler.resetPidFile();
        // Still there: `status` and another `stop` must go on finding it
        if (!ended) await CLIHandler.pidHandler.addPid(EPIDChild.LEDGER, pids.activeledger);
      } catch (error) {
        ActiveLogger.error(error, "Error reseting PID file");
      }

      if (!isRestart) {
        await CLIHandler.resetAutoRestartCount();
      }
    } catch (error) {
      ActiveLogger.error(error, "Error stopping activeledger");
    }
    return ended;
  }

  /**
   * Restart the local node
   *
   * @static
   */
  public static async restart(auto?: boolean, version?: string): Promise<void> {
    // A restart is its own process, so nothing has set the version yet
    if (version) CLIHandler.version = version;
    ActiveLogger.info("Restarting");
    // The old process holds its ports until it has ended
    if (!(await this.stop(true))) {
      ActiveLogger.error("The node did not exit in time, it was not started again");
      process.exit(1);
    }
    await this.start(CLIHandler.version);
    await CLIHandler.statsHandler.updateRestartCount(auto);
    ActiveLogger.info("Restart complete");
  }

  public static async getStats(version: string): Promise<void> {
    CLIHandler.version = version;
    await this.statsHandler.init(CLIHandler.version);
    const stats = await this.statsHandler.getStats();
    ActiveLogger.info(JSON.stringify(stats, null, 4));
  }

  public static async resetAutoRestartCount(): Promise<void> {
    await CLIHandler.statsHandler.resetAutoRestartCount();
  }

  /**
   * Initialise the creation of a testnet
   *
   * @static
   */
  public static setupTestnet(): void {
    TestnetHandler.setup();
  }

  /**
   * Merge configuration
   *
   * @static
   */
  public static merge(): void {
    //#region Merge Configs
    // A single --merge comes through as a string, not a list
    const asked: string[] = ([] as string[]).concat(
      ActiveOptions.get<string | string[]>("merge", [])
    );
    if (asked.length) {
      if (asked.length < 2) {
        ActiveLogger.fatal(
          "--merge needs two or more configuration files, one per node, e.g. --merge a/config.json --merge b/config.json"
        );
        process.exit(1);
      }
      // Cache merge
      let merge = asked;
      // Holds the object to write back
      let neighbourhood: Array<any> = [];
      // Loop array build network object up and loop again (Speed not important)
      for (let index = 0; index < merge.length; index++) {
        const configFile = merge[index];

        // Check file exists
        if (fs.existsSync(configFile)) {
          // Read File
          const config: any = JSON.parse(fs.readFileSync(configFile, "utf8"));

          // Check only 1 entry to merge
          if (config.neighbourhood.length == 1) {
            // Add to array
            neighbourhood.push(config.neighbourhood[0]);
          } else {
            ActiveLogger.fatal(
              `${configFile} has multiple entries in neighbourhood`
            );
            process.exit();
          }
        } else {
          ActiveLogger.fatal(`Configuration file "${configFile}" not found`);
          process.exit();
        }
      }

      // Loop again and write config
      for (let index = 0; index < merge.length; index++) {
        const configFile = merge[index];

        // Check file still exists
        if (fs.existsSync(configFile)) {
          // Read File
          const config: any = JSON.parse(fs.readFileSync(configFile, "utf8"));
          // Update Neighbourhood
          config.neighbourhood = neighbourhood;
          // Write File
          fs.writeFileSync(configFile, JSON.stringify(config));
        }
      }
      ActiveLogger.info("Local neighbourhood configuration has been merged");
    } else {
      ActiveLogger.fatal("Mutiple merge arguments needed to continue.");
    }
    process.exit();
    //#endregion
  }

  /**
   * Throws unless the store answered that a backup or restore was done
   *
   * @private
   * @static
   */
  private static confirmFileJob(reply: any): void {
    const data = reply?.data;
    // A connection that failed or was dropped has no data
    if (!data) throw new Error("No answer from the database");
    // Sent when the job is done
    if (data.status === "started" && !data.error) return;
    const reason = data.error ?? data.code ?? (reply.status ? `HTTP status ${reply.status}` : "unexpected answer");
    throw new Error(typeof reason === "string" ? reason : JSON.stringify(reason));
  }

  /**
   * Create file backup
   *
   * @static
   * @returns {Promise<boolean>} Whether it was made
   */
  public static async startBackup(filename?: string): Promise<boolean> {
    this.checkConfig();

    // Now we can parse configuration
    ActiveOptions.parseConfig();

    const dbConfig = ActiveOptions.get<any>("db", {});

    if (dbConfig.selfhost) {
      const compactDb = new ActiveDSConnect(
        `http://${dbConfig.selfhost.host}:${dbConfig.selfhost.port}/${dbConfig.database}`
      );

      try {
        ActiveLogger.info("Starting Backup Process");
        // "--backup" alone parses as true and "--backup 2026" as a number
        const name = typeof filename === "string" || typeof filename === "number" ? String(filename) : undefined;
        const reply: any = await compactDb.backup(name);
        this.confirmFileJob(reply);
        ActiveLogger.info("Backup Finished");
        return true;
      } catch (e) {
        ActiveLogger.error(`Backup Failed: ${(e as Error)?.message ?? e}`);
      }
    } else {
      ActiveLogger.fatal("Backup only works using self hosted database");
    }
    return false;
  }

  /**
   * Restore
   *
   * @static
   * @returns {Promise<boolean>} Whether every document was restored
   */
  public static async startRestore(filename: string): Promise<boolean> {
    this.checkConfig();

    // Now we can parse configuration
    ActiveOptions.parseConfig();

    const dbConfig = ActiveOptions.get<any>("db", {});

    if (dbConfig.selfhost) {
      const compactDb = new ActiveDSConnect(
        `http://${dbConfig.selfhost.host}:${dbConfig.selfhost.port}/${dbConfig.database}`
      );

      try {
        ActiveLogger.info("Starting Restore Process");
        const reply: any = await compactDb.restore(String(filename));
        this.confirmFileJob(reply);
        ActiveLogger.info("Restore Finished");
        return true;
      } catch (e) {
        ActiveLogger.error(`Restore Failed: ${(e as Error)?.message ?? e}`);
      }
    } else {
      ActiveLogger.fatal("Restore only works using self hosted database");
    }
    return false;
  }

  // #region Startup handling
  /**
   * Run startup code
   *
   * @private
   * @static
   */
  private static normalStart(): void {
    // Only a real boot draws the start-up display, not assert, sign, public or setup-only
    const booting = !(
      ActiveOptions.get<boolean>("assert", false) ||
      ActiveOptions.get<boolean>("assert-network", false) ||
      ActiveOptions.get<boolean>("sign", false) ||
      ActiveOptions.get<boolean>("public", false) ||
      ActiveOptions.get<boolean>("setup-only", false) ||
      ActiveOptions.get<boolean>("db-only", false)
    );
    if (booting) {
      Startup.init(CLIHandler.version);
      Startup.begin("config");
    }

    try {
      // Continue Normal Boot
      this.checkConfig();

      // Now we can parse configuration
      ActiveOptions.parseConfig();

      // JSON log lines when log.format is "json"; otherwise nothing changes. From the config file only, never a command line flag
      JsonLog.configure(ActiveOptions.fetch(false)?.log);
    } catch (e: any) {
      Startup.fail(e.message, "config");
      throw e;
    }

    if (booting) {
      // Not while other nodes' keys are missing from a first setup: it would run as a network of its own
      const nodes = startCheck(ActiveOptions.fetch(false));
      if (nodes.refuse) {
        Startup.fail(nodes.refuse, "config");
        process.exit(1);
      }
      if (nodes.warn) ActiveLogger.warn(nodes.warn);

      // The chain id must be configured, and must not change under a node
      try {
        const chainId = ActiveChain.fromConfig({
          chain: ActiveOptions.get<any>("chain", null),
        });
        ActiveChain.pin(
          path.join(
            path.dirname(ActiveOptions.get<string>("identity", "./.identity")),
            ".chain"
          ),
          chainId
        );
        const note = ActiveChain.warning(
          chainId,
          ActiveOptions.get<any[]>("neighbourhood", [])
        );
        if (note) ActiveLogger.warn(note);
      } catch (e: any) {
        Startup.fail(e.message, "config");
        process.exit(1);
      }
      Startup.done("config");
      Startup.begin("identity");
      const identity = ActiveOptions.get<string>("identity", "./.identity");
      if (fs.existsSync(identity)) {
        Startup.done("identity");
      } else {
        Startup.fail(`${identity} not found`, "identity");
        process.exit(1);
      }
      Startup.begin("database");
    }

    // Check for local contracts folder
    if (!fs.existsSync("contracts")) fs.mkdirSync("contracts");

    // if default_contracts.paused exists then skip rewrite check we want them to not exist
    if (!fs.existsSync("default_contracts.paused")) {
      // Check for default contracts and recreate for updates
      if (!fs.existsSync("default_contracts"))
        fs.mkdirSync("default_contracts");

      // Specific files to copy, So we don't copy any unknown ones that found their way.
      const defaultFileSrc = `${__dirname + "/.."}/contracts/default/`;
      const defaultFiles = [
        "contract.js",
        "namespace.js",
        "onboard.js",
        "setup.js",
        "hybrid.js",
      ];
      for (let i = 0; i < defaultFiles.length; i++) {
        const file = defaultFiles[i];
        fs.copyFileSync(
          `${defaultFileSrc}${file}`,
          `./default_contracts/${file}`
        );
      }

      linkDefaultContractModules(
        fs.realpathSync("default_contracts"),
        resolveModulesDir(),
        Object.fromEntries(
          DEFAULT_CONTRACT_PACKAGES.map((pkg) => [pkg, path.join(resolveModulesDir(pkg), pkg)])
        ),
        ActiveLogger
      );
    }

    // Check for modules link for running contracts
    linkContractModules(fs.realpathSync("contracts"), resolveModulesDir(), ActiveLogger);

    // Move config based to merged ledger configuration
    if (
      ActiveOptions.get<boolean>("assert", false) ||
      ActiveOptions.get<boolean>("assert-network", false)
    ) {
      this.assertNetwork();
    } else {
      //#region Do we have a transaction file to sign?
      if (ActiveOptions.get<boolean>("sign", false)) {
        // Does file exist
        if (fs.existsSync(ActiveOptions.get<string>("sign"))) {
          // Get File
          let file = fs
            .readFileSync(ActiveOptions.get<string>("sign"))
            .toString() as any;

          // Does file contain $tx (So we can JSON parse and sign just the transaction)
          if (file.indexOf(`"$tx"`) !== 0) {
            // Parse File
            file = JSON.parse(file);
            if (file.$tx) {
              ActiveLogger.warn("Signing $tx content only");
              file = file.$tx;
            } else {
              ActiveLogger.warn("Signing Entire File");
            }
          } else {
            ActiveLogger.warn("Signing Entire File");
          }

          // Get Identity
          let identity: ActiveCrypto.KeyHandler = JSON.parse(
            fs.readFileSync(
              ActiveOptions.get<string>("identity", "./.identity"),
              "utf8"
            )
          );

          // Get Signing Object
          let signatory: ActiveCrypto.KeyPair = new ActiveCrypto.KeyPair(
            "rsa",
            identity.prv.pkcs8pem
          );

          // Sign
          let signature = signatory.sign(file);

          ActiveLogger.info("-----BEGIN SIGNATURE-----");
          ActiveLogger.info(signature);
          ActiveLogger.info("-----END SIGNATURE-----");
        } else {
          ActiveLogger.fatal("File not found");
        }
        process.exit();
      }
      //#endregion

      //#region Get Public Key
      if (ActiveOptions.get<boolean>("public", false)) {
        // Get Identity
        let identity: ActiveCrypto.KeyHandler = JSON.parse(
          fs.readFileSync(
            ActiveOptions.get<string>("identity", "./.identity"),
            "utf8"
          )
        );

        // Output Public Key
        ActiveLogger.info("\n" + identity.pub.pkcs8pem);
        process.exit();
      }
      //#endregion

      // Are we only doing setups if so stopped
      if (ActiveOptions.get<boolean>("setup-only", false)) {
        process.exit(0);
      }

      // Extend configuration proxy founction
      let extendConfig: Function = (
        boot: Function,
        datastore: ActiveDataStore
      ) => {
        ActiveOptions.extendConfig()
          .then(() => {
            Startup.done("database");
            return boot(datastore);
          })
          .catch((e) => {
            Startup.fail("Config Extension Issues", "database");
            ActiveLogger.fatal(e, "Config Extension Issues");
          });
      };

      // Lets now startup Activeledger
      // Let them know!
      ActiveLogger.info("Activeledger Boot Process Started @ Version " + CLIHandler.version);

      // Reference datastore to pass to terminate if needed
      let datastore: ActiveDataStore;

      // Self hosted data storage engine
      const dbConfig = ActiveOptions.get<any>("db", {});
      if (dbConfig.selfhost) {
        if (
          ActiveOptions.get<any>("db-only", false) ||
          dbConfig.autostart !== false
        ) {
          // Create Datastore instance
          datastore = CLIHandler.datastore = new ActiveDataStore();

          // Rewrite config for this process
          ActiveOptions.get<any>("db", {}).url = datastore.launch();
          ActiveOptions.configVersion++; // written in place, so say it changed

          // Carry on once it has its databases open and serves them
          const dbOnly = ActiveOptions.get<any>("db-only", false);
          datastore.whenReady().then(
            () => {
              if (!dbOnly) extendConfig(this.boot, datastore);
            },
            (error) => CLIHandler.databaseFailed(error)
          );
        } else {
          // We should have it running as another process so can assume
          ActiveOptions.get<any>("db", {}).url =
            "http://127.0.0.1:" + dbConfig.selfhost.port;
          ActiveOptions.configVersion++; // written in place, so say it changed

          // Lets check the database is running
          ActiveRequest.send(ActiveOptions.get<any>("db", {}).url, "GET").catch(
            () => {
              Startup.fail("Database Not Running", "database");
              ActiveLogger.fatal(
                `Database Not Running - ${ActiveOptions.get<any>("db", {}).url}`
              );
              process.exit(1);
            }
          );

          // Leave time for the answer
          setTimeout(() => {
            extendConfig(this.boot, datastore);
          }, 2000);
        }

        // Enable Extended Debugging
        ActiveLogger.enableDebug = ActiveOptions.get<boolean>("debug", false);
      } else {
        // Check if they wanbt db-only
        if (ActiveOptions.get<any>("db-only", false)) {
          ActiveLogger.fatal(
            "Cannot start embedded database. Self hosted is not configured"
          );
        } else {
          // Continue
          Startup.done("database");
          this.boot();
        }
      }
    }
  }

  /**
   * This start is over: the pids it wrote to .PID go back to what it found
   * there. A field another start has written since is left as it is.
   */
  private static async restorePids(): Promise<void> {
    const found = CLIHandler.pidsFound;
    if (!found) return;
    const now = await CLIHandler.pidHandler.getPids();
    if (now.activeledger === process.pid) now.activeledger = found.activeledger;
    const storage = CLIHandler.datastore?.childPid();
    if (storage && now.activestorage === storage) now.activestorage = found.activestorage;
    await CLIHandler.pidHandler.resetPidFile(now);
  }

  /**
   * The node's own database did not start, so neither does the node. No other
   * process is stopped: .PID gets back what it held, so `status` and `stop`
   * still find whatever an earlier start left running.
   */
  private static async databaseFailed(error: Error): Promise<void> {
    const found = CLIHandler.pidsFound;
    let left: number[] = [];
    if (found) {
      await CLIHandler.restorePids().catch((e) => ActiveLogger.error(e, "Error restoring PID file"));
      // In a container this process often has the pid the last run had
      left = [found.activeledger, found.activestorage].filter((pid) => pid && pid !== process.pid && alive(pid));
    }
    Startup.fail("Database Not Started", "database");
    ActiveLogger.fatal(
      `Database Not Started - ${error.message}` +
        (left.length
          ? `. The .PID file of an earlier start names running process(es) ${left.join(", ")}: ` +
            `if they are this node's, "activeledger stop" in this folder ends them`
          : "")
    );
    process.exit(1);
  }

  /**
   * Terminate, Slightly improved shutdown routine
   * will currently stop new transactions coming in and wait 1 minute
   * and then shut down.
   *
   * @private
   * @static
   */
  private static terminate(
    host: ActiveNetwork.Host,
    datastore?: ActiveDataStore,
    force = true
  ) {
    if (!this.isShuttingDown) {
      ActiveLogger.info("Shut Down Initiated");
      if (datastore) {
        datastore.isShuttingDown = true;
      }
      this.isShuttingDown = true;
      // The database and the restore engine are separate processes. Left
      // running they hold their ports and keep a stale .PID, and the next
      // stop reports an error for a process that is already gone. They go
      // when this process does, after the host has finished with them.
      CLIHandler.pidHandler
        .getPids()
        .then((pids) => {
          process.once("exit", () => {
            for (const pid of [pids.activestorage, pids.activerestore]) {
              if (pid) {
                try {
                  process.kill(pid);
                } catch {
                  // Already gone
                }
              }
            }
          });
        })
        .catch(() => undefined);
      host.shutdown();
    } else if (force) {
      // Pressed again: do not wait for the graceful exit
      ActiveLogger.warn("Shut down forced");
      process.exit(1);
    }
  }

  // Track if we are shutting down
  private static isShuttingDown = false;

  private static readonly earlySignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGQUIT"];

  /** Handles a stop signal while the node is still starting up */
  public static readonly earlyShutdown = async (): Promise<void> => {
    // The storage is the only child there is this early. .PID may still name
    // the processes of another start, which are not this one's to stop.
    const storage = CLIHandler.datastore?.childPid();
    try {
      if (storage) process.kill(storage);
    } catch {
      // Already gone
    }
    try {
      await CLIHandler.restorePids();
    } catch {
      // No .PID to put back
    }
    process.exit(0);
  };

  /**
   * Used to wait on self host
   *
   * @private
   * @static
   */
  /** How long start-up waits for enough neighbours for consensus before reporting ready anyway */
  public static QUORUM_WAIT_MS = 30000;

  /**
   * With `dashboard.enabled`, the reduced public config the node agent reads
   * (never a host, key, token or credential), so the agent need not read config.json.
   * Written at boot, after each admin-reload, and when settings kept on the
   * ledger were read again: a config change made another way (such as a
   * neighbourhood change) shows in it at the next of those. Off by default. The agent package is loaded here only
   * when `dashboard.enabled` is true, so the node starts without it otherwise.
   */
  private static writeOwnerConfig(starting = false): void {
    try {
      const config = ActiveOptions.fetch(false);
      if (config?.dashboard?.enabled !== true) {
        // Off: the agent package is not loaded, and a file from before is removed
        try {
          const file = config?.dashboard?.publicConfig ?? "owner/config.public.json";
          fs.rmSync(file, { force: true });
          fs.rmSync(path.join(path.dirname(file), "config.addresses.json"), { force: true });
          // And the agent's store view key, so an old one is never left usable
          fs.rmSync(config?.dashboard?.storeViewKey ?? "owner/storeview.key", { force: true });
          fs.rmSync(STATE_FILE, { force: true });
        } catch (e: any) {
          ActiveLogger.warn(`Stale public config for the node agent not removed: ${e?.message ?? e}`);
        }
        return;
      }
      const { syncPublicConfig, nodeVolatileLine } = require("@activeledger/activeagent");
      const warning = syncPublicConfig(config, undefined, { version: CLIHandler.version, contracts: require.resolve("@activeledger/activeprotocol") });
      if (warning) ActiveLogger.warn(`Node agent: ${warning}`);
      ActiveLogger.info(nodeVolatileLine(config));
      // What the dashboard may propose to change, from the file itself: the same reading `activeledger config` makes
      writeConfigState(ActiveOptions.get<string>("config", "./config.json"), ActiveOptions.get<string>("identity", "./.identity"), ".", starting);
    } catch (e: any) {
      ActiveLogger.warn(`Public config for the node agent not written: ${e?.message ?? e}`);
    }
  }

  private static async boot(datastore?: ActiveDataStore): Promise<void> {
    try {
      // Set Base Path
      ActiveOptions.set("__base", __dirname + "/..");
      CLIHandler.writeOwnerConfig(true);
      ActiveNetwork.Host.onConfigReload = () => CLIHandler.writeOwnerConfig();
      Startup.begin("network");
      // Maintain Network Neighbourhood & Let Workers know
      const host = new ActiveNetwork.Host();
      host.watchUnhandled();
      ActiveNetwork.Maintain.init(host);

      // The API is listening, then wait for the neighbourhood to pair
      ActiveNetwork.Host.onListening = () => {
        Startup.done("network");
        Startup.begin("consensus");
        // Ready means this node can get a transaction through: paired, and
        // enough of the neighbourhood home for consensus. A neighbour that
        // is simply not started must not hold this node back for ever, so
        // after QUORUM_WAIT_MS it is ready anyway, and says what is missing.
        const waitingSince = Date.now();
        const finish = () => {
          clearInterval(poll);
          Startup.done("consensus");
          Startup.begin("ready");
          Startup.done("ready");
          Startup.finish();
        };
        const poll = setInterval(() => {
          if (host.getStatus() !== ActiveNetwork.NeighbourStatus.Stable) return;
          const quorum = host.quorum();
          if (quorum.reached) {
            finish();
          } else if (Date.now() - waitingSince > CLIHandler.QUORUM_WAIT_MS) {
            ActiveLogger.warn(
              `Ready with ${quorum.home} of ${quorum.configured} nodes home, ${quorum.needed} are needed for consensus. Until more are found, transactions that need consensus fail or are refused.`
            );
            finish();
          }
        }, 300);
        poll.unref();
      };

      // Slightly more graceful shutdown, now the host exists to do it. Added
      // before the early handlers are removed: a signal that arrived while the
      // code above ran is still waiting to be delivered, and Node drops it
      // when the last handler for it goes.
      process.on("SIGINT", () => {
        CLIHandler.terminate(host, datastore);
      });
      process.on("SIGTERM", () => {
        // Sent by programs, some more than once: a second one is not a demand
        CLIHandler.terminate(host, datastore, false);
      });
      process.on("SIGQUIT", () => {
        CLIHandler.terminate(host, datastore);
      });
      for (const signal of CLIHandler.earlySignals) {
        process.off(signal, CLIHandler.earlyShutdown);
      }

      //#region Auto starting Activeledger Services
      // Say something when the restore engine is switched off.
      //
      // Until 4.5.16 the CLI disabled it for any node set up on a
      // non-default port, which is most real deployments, and wrote that
      // into config.json. Fixing the generator does not reach a node that
      // already has the file - checkConfig() only runs when there is no
      // config to read - so those nodes keep the flag and keep the hole.
      //
      // Deliberately a warning and not a migration. A config records WHAT
      // was decided and never WHY, so nothing here can tell an operator
      // who meant it from a CLI that guessed - and some deployments run
      // activerestore as its own process on purpose, where flipping this
      // on upgrade would start a second engine per node that nobody asked
      // for. Correcting someone's configuration silently is worse than
      // leaving it wrong and saying so.
      //
      // What it costs when nothing repairs: SPI still converges STATE, so
      // the node looks healthy. What stops is the backfill of umid
      // documents and the events they carried, and 950 error documents
      // accumulate with nothing reading them. On 4.5.16+ the network layer
      // recovers most of this itself, which narrows the gap but does not
      // close it - a node further behind than the walk limit still needs a
      // full activerestore.
      // A config with no configVersion predates the field, so it was
      // written by a CLI old enough to have the port heuristic. That does
      // not prove the flag is wrong - an operator may have chosen it - but
      // it does mean nobody can tell, which is worth saying out loud.
      // Configs written from here carry a version, so the next default
      // that turns out to be wrong can be corrected on a known set rather
      // than guessed at across all of them.
      if (ActiveOptions.get<number>("configVersion", 0) < 1) {
        ActiveLogger.info(
          "config.json predates configVersion - it cannot be told apart from one written by a CLI with known-bad defaults. " +
            "Adding \"configVersion\": 1 once its settings are confirmed correct will silence this."
        );
      }

      if (ActiveOptions.get<any>("autostart", {}).restore === false) {
        ActiveLogger.warn(
          "autostart.restore is false - this node will not run activerestore. " +
            "If that is deliberate (a dedicated restore process elsewhere), ignore this. " +
            "If not, it is likely left over from a pre-4.5.16 setup on a non-default port: " +
            'set "autostart": { "restore": true } in config.json and restart. ' +
            "Until then this node cannot backfill umids or replay their events beyond what SPI recovers, " +
            "and activeledgererrors will grow with nothing processing it."
        );
      }

      if (ActiveOptions.get<any>("autostart", {})) {
        // ActiveCore was removed in 5.0.0. Said once, at startup, so a
        // config still asking for it is noticed rather than silently ignored.
        if (ActiveOptions.get<any>("autostart", {}).core) {
          ActiveLogger.warn(
            "autostart.core is set, but ActiveCore was removed in Activeledger 5.0.0 " +
              "and will not be started. Remove it from config.json. Contract events " +
              "are served by this node's storage at /activeledgerevents/events, " +
              "reachable from this host only."
          );
        }

        // Auto Starting Restore Engine?
        if (ActiveOptions.get<any>("autostart", {}).restore) {
          ActiveLogger.info("Auto starting - Restore Engine");
          // Launch & Listen for launch error
          // Resolved path first, PATH second. Spawning node with the
          // script avoids the shim entirely, so this works the same from a
          // global install, a local one, or `node lib/index.js`.
          const restoreScript = resolveServiceScript(
            "@activeledger/activerestore"
          );
          // The channel is how it learns that this process is gone
          const withChannel: child.StdioOptions = ["inherit", "inherit", "inherit", "ipc"];
          const activerestoreChild = (
            restoreScript
              ? child.spawn(process.execPath, [restoreScript], {
                  cwd: "./",
                  stdio: withChannel,
                })
              : child.spawn(
                  /^win/.test(process.platform)
                    ? "activerestore.cmd"
                    : "activerestore",
                  [],
                  {
                    cwd: "./",
                    stdio: withChannel,
                  }
                )
          ).on("error", (error) => {
            ActiveLogger.error(
              error,
              restoreScript
                ? `Restore Engine Failed to start (${restoreScript})`
                : "Restore Engine Failed to start - activerestore is not on PATH and could not be resolved"
            );
          });

          await CLIHandler.pidHandler.addPid(
            EPIDChild.RESTORE,
            activerestoreChild.pid || 0
          );
        }
      }
      //#endregion
    } catch (error) {
      // Server may be down on index check
      process.exit(1);
    }
  }

  /**
   * Check and manage configuration
   *
   * @private
   * @static
   */
  private static checkConfig() {
    if (!fs.existsSync(ActiveOptions.get<string>("config", "./config.json"))) {
      // Read default config so we can add our identity to the neighbourhood
      let defConfig: any = JSON.parse(
        fs.readFileSync(
          fs.realpathSync(__dirname + "/../default.config.json"),
          "utf8"
        )
      );

      // Adjusting Ports (Check for default port)
      if (
        ActiveOptions.get<boolean>("port", false) &&
        ActiveOptions.get<number>("port", 5260) !== 5260
      ) {
        // Update Node Host
        defConfig.host =
          ActiveOptions.get<string>("host", "127.0.0.1") +
          ":" +
          ActiveOptions.get<string>("port", 5260);

        // Update Self host
        defConfig.db.selfhost.port = (
          parseInt(ActiveOptions.get<string>("port", 5260)) - 1
        ).toString();

        // activerestore is NOT disabled here. It binds no port and reads no
        // port config - it reads config.json from its working directory and
        // talks to this node's own storage. It was once disabled here to
        // stop --testnet's generated instances each running
        // a restore engine, which was a real performance concern on one
        // machine, but the cost landed somewhere else entirely: ANY node
        // set up on a non-default port had its restore engine silently
        // disabled, which is most real deployments.
        //
        // What that costs is not obvious, because SPI still converges
        // state and the node looks healthy. The 950 "UMID not found"
        // documents SPI raises after a repair are never consumed, so
        // missing umids are never backfilled, the events those
        // transactions raised never replay, and activeledgererrors grows
        // with nothing reading it. A node that was ever behind keeps a
        // permanent hole in its event feed.
        //
        // The testnet case is now handled where it belongs, by testnet
        // passing --disable-autostart explicitly, rather than inferred from a
        // port number that cannot tell the two situations apart.
      }

      // An explicit opt out, for a generator standing up many instances on
      // one machine that does not want a full set of background processes
      // per node.
      if (ActiveOptions.get<boolean>("disable-autostart", false)) {
        defConfig.autostart.restore = false;
      }

      // Data directory passed?
      if (ActiveOptions.get<boolean>("data-dir", false)) {
        defConfig.db.selfhost.dir = ActiveOptions.get<string>("data-dir", "");
      }

      // Read identity (can't assume it was always created)
      let identity: any = JSON.parse(fs.readFileSync("./.identity", "utf8"));

      // Add this identity
      defConfig.neighbourhood.push({
        identity: {
          type: "rsa",
          public: identity.pub.pkcs8pem,
        },
        // New installs attest with the Ed25519 key kept beside the identity
        ...(identity.attest?.pub?.pkcs8pem
          ? { attest: { type: "ed25519", public: identity.attest.pub.pkcs8pem } }
          : {}),
        host: ActiveOptions.get<string>("host", "127.0.0.1"),
        port: ActiveOptions.get<string>("port", "5260"),
      });

      // lets write the default one in this location
      fs.writeFileSync(
        ActiveOptions.get<string>("config", "./config.json"),
        JSON.stringify(defConfig)
      );
      ActiveLogger.info(
        "Created Config File - Please see documentation about network setup"
      );
    }
  }

  /**
   * End a command that runs once. The process would otherwise stay up,
   * because the node's worker sockets and timers keep the event loop alive.
   * A moment is left for the last log line to be written.
   */
  private static endOneShot(code: number): void {
    setTimeout(() => process.exit(code), 200);
  }

  /**
   * Assert the network configuration into the ledger
   *
   * @private
   * @static
   */
  private static assertNetwork(): void {
    //#region Configuration To Ledger
    // Check we are still file based
    if (ActiveOptions.get<string>("network", "")) {
      ActiveLogger.error("Network has already been asserted");
      process.exit();
    }

    // Make sure this node belives everyone is online
    ActiveRequest.send(
      `http://${ActiveOptions.get<boolean>("host")}/a/status`,
      "GET"
    )
      .then((status: any) => {
        // Verify the status are all home
        let neighbours = Object.keys(status.data.neighbourhood.neighbours);
        let i = neighbours.length;

        // Loop and check
        while (i--) {
          if (!status.data.neighbourhood.neighbours[neighbours[i]].isHome) {
            ActiveLogger.fatal(
              "All known nodes must been online for assertion"
            );
            process.exit();
          }
        }

        // Get Identity
        let identity: ActiveCrypto.KeyHandler = JSON.parse(
          fs.readFileSync(
            ActiveOptions.get<string>("identity", "./.identity"),
            "utf8"
          )
        );

        // Get Signing Object
        let signatory: ActiveCrypto.KeyPair = new ActiveCrypto.KeyPair(
          "rsa",
          identity.prv.pkcs8pem
        );

        // Are we adding a lock?
        let lock: string =
          ActiveOptions.get<string>("assert", false) ||
          ActiveOptions.get<string>("assert-network", false);
        if (typeof lock !== "string") lock = "";

        // Build Transaction
        let assert = {
          $tx: {
            $namespace: "default",
            $contract: "setup",
            $entry: "assert",
            $i: {
              [ActiveOptions.get<string>("host")]: {
                type: "rsa",
                publicKey: identity.pub.pkcs8pem,
              },
              setup: {
                type: "rsa",
                publicKey: identity.pub.pkcs8pem,
                lock: lock,
                security: ActiveOptions.get<any>("security"),
                consensus: ActiveOptions.get<any>("consensus"),
                neighbourhood: ActiveOptions.get<any>("neighbourhood"),
                // Hybrid rules, when configured (not the legacy URL list)
                ...(HybridConfig.isSection(ActiveOptions.get<any>("hybrid"))
                  ? { hybrid: ActiveOptions.get<any>("hybrid") }
                  : {}),
              },
            },
          },
          $selfsign: true,
          $sigs: {
            [ActiveOptions.get<string>("host")]: "",
            setup: "",
          },
        };

        // Sign Transaction
        let signed = signatory.sign(assert.$tx);

        // A self signed transaction needs a signature for every input
        // (process.ts checks each one), and both inputs carry this key
        assert.$sigs[ActiveOptions.get<string>("host")] = signed;
        assert.$sigs.setup = signed;

        // Submit Transaction to self
        ActiveRequest.send(
          `http://${ActiveOptions.get<boolean>("host")}`,
          "POST",
          [],
          assert
        )
          .then((response: any) => {
            if (response.data.$summary.errors) {
              ActiveLogger.fatal(
                response.data.$summary,
                "Networking Assertion Failed"
              );
              CLIHandler.endOneShot(1);
            } else {
              ActiveLogger.info(
                response.data.$streams,
                "Network Asserted to the ledger"
              );
              CLIHandler.endOneShot(0);
            }
          })
          .catch(() => {
            ActiveLogger.fatal("Networking Assertion Failed");
            CLIHandler.endOneShot(1);
          });
      })
      .catch((error: any) => {
        ActiveLogger.fatal(
          error.response ? error.response.data : error,
          "Unable to assess network for assertion"
        );
        CLIHandler.endOneShot(1);
      });
    //#endregion
  }
  // #endregion
}

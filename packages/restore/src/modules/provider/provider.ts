/*
 * MIT License (MIT)
 * Copyright (c) 2019 Activeledger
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

import { Helper } from "../helper/helper";
import {
  ActiveOptions,
  ActiveDSConnect,
} from "@activeledger/activeoptions";
import * as fs from "fs";
import * as path from "path";
import { ActiveLogger } from "@activeledger/activelogger";
import { ActiveNetwork } from "@activeledger/activenetwork";

/**
 * Provides initialision functions for Restore
 *
 * @export
 * @class Provider
 */
export class Provider {
  private static readonly configName = "config.json";

  public static isSelfhost: boolean;

  public static errorDatabase: ActiveDSConnect;

  // public static errorFeed: ActiveChanges;

  // public static archiveFeed: ActiveChanges;

  public static network: ActiveNetwork.Home;

  public static isQuickFullRestore = false;

  public static neighbourCount: number;

  public static consensusReachedAmount: number;

  public static database: ActiveDSConnect;

  public static eventDatabase: ActiveDSConnect;

  public static archiveDatabase: ActiveDSConnect;

  public static errorArchive: ActiveDSConnect;

  public static archiveArchive: ActiveDSConnect;

  /**
   * Begin initialisation process
   *
   * @static
   * @returns {Promise<void>}
   */
  public static initialise(): Promise<void> {
    return new Promise(async (resolve) => {
      ActiveOptions.init();

      try {
        await this.getIdentity();
        await this.getConfig();
        await this.setupDatabase();
        await this.getConsensusData();
        resolve();
      } catch (error) {
        ActiveLogger.error(error);
        // Nothing runs after this. --umid-list ends, with a failing code
        if (ActiveOptions.get<boolean>("umid-list", false)) setTimeout(() => process.exit(1), 200);
      }
    });
  }

  /**
   * Which of the ledger and events databases the store does not have. Asked by
   * listing them: reading one of the node's own databases creates it. The list
   * leaves out a folder that is a symbolic link, so one it does not name counts
   * as there when it gives a row. That is asked only when its folder has files,
   * or the store is not the node's own (such a read creates nothing).
   *
   * @static
   * @returns {Promise<string[]>}
   */
  public static async missingDatabases(): Promise<string[]> {
    const db = ActiveOptions.get<any>("db", {});
    const names = await new ActiveDSConnect(`${db.url}/_all_dbs`).info();
    const listed = Array.isArray(names);
    const missing: string[] = [];
    for (const [name, database] of [
      [db.database, this.database],
      [db.event || "activeledgerevents", this.eventDatabase],
    ] as [string, ActiveDSConnect][]) {
      if (listed && names.includes(name)) continue;
      if (!db.selfhost || this.hasFolder(db.selfhost.dir || "./.ds", name)) {
        const answer = await database.allDocs({ limit: 1 });
        if (answer?.rows?.length) continue;
      }
      if (!listed) throw new Error("the store did not answer with its databases");
      missing.push(name);
    }
    return missing;
  }

  /** Whether a database has files in the store's folder, or where 5.12 and earlier kept an absolute one: under the working folder */
  private static hasFolder(dir: string, name: string): boolean {
    return [path.resolve(dir, name), path.join(process.cwd(), dir, name)].some((folder) => {
      try {
        return fs.readdirSync(folder).length > 0;
      } catch {
        return false;
      }
    });
  }

  /**
   * Set the config data
   *
   * @private
   * @static
   * @param {string} key
   * @param {string} data
   */
  private static setConfigData(key: string, data: string) {
    Helper.output("Setting " + key);
    ActiveOptions.set(key, data);
  }

  /**
   * Get the config data
   *
   * @private
   * @static
   * @returns {Promise<void>}
   */
  private static getConfig(): Promise<void> {
    return new Promise(async (resolve, reject) => {
      Helper.output("Getting Config");

      let path = ActiveOptions.get<string>("path", "");
      let config = ActiveOptions.get<string>("config", this.configName);

      config === this.configName
        ? Helper.output("Using default config")
        : Helper.output("Config provided");

      path
        ? this.setConfigData("config", path + config)
        : Helper.output("No path provided");

      // The file parseConfig is about to read: the path prefix, when given,
      // is part of where it lives
      const configFile = path ? path + config : config;
      if (!fs.existsSync(configFile)) {
        return reject(
          ActiveLogger.fatal(`No config file found (${configFile})`)
        );
      }
      Helper.output("Config file found");

      Helper.output("Parsing Config");
      ActiveOptions.parseConfig();

      Helper.output("Extending Config");

      try {
        await ActiveOptions.extendConfig();
        Helper.output("Config Extended");
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Get the local node identity
   *
   * @private
   * @static
   * @returns {Promise<void>}
   */
  private static getIdentity(): Promise<void> {
    return new Promise((resolve, reject) => {
      Helper.output("Getting Identity");

      const identity = ActiveOptions.get<string | boolean>("identity", false);
      const path = ActiveOptions.get<string>("path", ".") + "/.identity";

      // A node that was not asked to use an identity needs no file
      if (!identity) {
        Helper.output("No identity found");
        return resolve();
      }

      this.setConfigData("identity", path);

      if (!fs.existsSync(path)) {
        return reject(ActiveLogger.fatal(`No Identity file found (${path})`));
      }
      Helper.output("Identity path found");

      resolve();
    });
  }

  /**
   * Setup a connection to a local self hosted database
   *
   * @private
   * @static
   * @param {*} dbConfig
   */
  private static setupSelfHostDB(dbConfig: any) {
    Helper.output("Setting up self hosted database");
    this.isSelfhost = true;
    dbConfig.url = "http://127.0.0.1:" + dbConfig.selfhost.port;

    // Update path to override the default CoudhDB
    dbConfig.path = dbConfig.selfhost.dir || "./.ds";

    // Set the modified data
    ActiveOptions.set("db", dbConfig);
  }

  /**
   *  Setup database connections
   *
   * @private
   * @static
   * @param {*} dbConfig
   */
  private static setupDB(dbConfig: any) {
    this.setupErrorDB(dbConfig);
    //this.setupArchiveDB(dbConfig);

    this.setupEventDB(dbConfig);
  }

  /**
   * Setup a connection to the events database, where the `umid:<ms>,<umid>`
   * index rows and the events a restored transaction raised belong.
   *
   * This pointed at the error database until 5.2.2, so every row restore
   * wrote went into the error database, where the Interagent then archived it
   * as an error document. And a full restore never opened it at all, so the
   * history pass dropped its rows and events without a word.
   *
   * @private
   * @static
   * @param {*} dbConfig
   */
  private static setupEventDB(dbConfig: any) {
    this.eventDatabase = new ActiveDSConnect(
      `${dbConfig.url}/${dbConfig.event || "activeledgerevents"}`
    );
  }

  /**
   * Setup a connection to the error database
   *
   * @private
   * @static
   * @param {*} dbConfig
   */
  private static setupErrorDB(dbConfig: any) {
    // Get error database connection
    this.errorDatabase = new ActiveDSConnect(
      `${dbConfig.url}/${dbConfig.error}`
    );

    // Get error archive connection
    this.errorArchive = new ActiveDSConnect(
      `${dbConfig.url}/${dbConfig.error}_archive`
    );

    // Initialise Error feed
    // this.errorFeed = new ActiveChanges("Restore", this.errorDatabase, 1);
  }

  /**
   * Setup a connection to the archive database
   *
   * @private
   * @static
   * @param {*} dbConfig
   */
  // private static setupArchiveDB(dbConfig: any) {
  //   // Get error database connection
  //   this.archiveDatabase = new ActiveDSConnect(
  //     `${dbConfig.url}/${dbConfig.database}_archive`
  //   );
  //   this.archiveDatabase.info();

  //   // Get error archive connection
  //   this.archiveArchive = new ActiveDSConnect(
  //     `${dbConfig.url}/${dbConfig.database}_archived`
  //   );
  //   this.archiveArchive.info();

  //   // Initialise Error feed
  //   // this.archiveFeed = new ActiveChanges("Archive", this.archiveDatabase, 1);
  // }

  /**
   * Setup a database connection
   *
   * @private
   * @static
   * @returns {Promise<void>}
   */
  private static setupDatabase(): Promise<void> {
    return new Promise((resolve, reject) => {
      const dbConfig = ActiveOptions.get<any>("db", {});

      // Check if selfhosted
      dbConfig.selfhost
        ? this.setupSelfHostDB(dbConfig)
        : Helper.output("Not using self hosted database");

      // Initialise ActiveNetwork for communications management (knock all)
      Helper.output("Initialising ActiveNetwork");
      this.network = new ActiveNetwork.Home();

      // Initialise live database connection
      Helper.output("Initialising ActiveDSConnect");
      this.database = new ActiveDSConnect(
        `${dbConfig.url}/${dbConfig.database}`
      );

      !ActiveOptions.get<boolean>("full", false)
        ? this.setupDB(dbConfig)
        : ((this.isQuickFullRestore = true), this.setupEventDB(dbConfig));

      resolve();
    });
  }

  /**
   * Get Consensus information
   *
   * @private
   * @static
   * @returns {Promise<void>}
   */
  private static getConsensusData(): Promise<void> {
    return new Promise((resolve) => {
      // Get the amount of neighbours in the network
      this.neighbourCount = ActiveOptions.get<Array<any>>(
        "neighbourhood",
        []
      ).length;

      // Get the minimum amount to reach consensus
      this.consensusReachedAmount = ActiveOptions.get<any>(
        "consensus",
        {}
      ).reached;

      resolve();
    });
  }
}

#!/usr/bin/env node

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

import { Helper } from "./modules/helper/helper";
import { Provider } from "./modules/provider/provider";
import { Interagent } from "./modules/interagent/interagent";
import { QuickRestore } from "./modules/quick-restore/quick-restore";
import { UmidList } from "./modules/umid-list/umid-list";
import { ActiveOptions, Cli } from "@activeledger/activeoptions";

class ActiveRestore {
  private verbose = false;

  constructor() {
    Helper.verbose = this.verbose;

    this.showBanner();
    this.initialise();
  }

  /**
   * The same art as the other command line programs, for a person at a
   * terminal only: not when a node started the restore (it has a channel).
   */
  private showBanner(): void {
    if (process.channel) return;
    process.stdout.write(
      Cli.banner(
        { name: "activerestore", version: require("../package.json").version, defaultCommand: "", commands: [], flags: [] },
        { quiet: process.argv.includes("--quiet"), json: process.argv.includes("--json") }
      )
    );
  }

  private async initialise(): Promise<void> {
    const normalRestore = () => {
      new Interagent();
      // Error Watcher
      // Provider.errorFeed.start();
      // Archive Watcher
      // Provider.archiveFeed.start();
    };

    await Provider.initialise();
    if (ActiveOptions.get<boolean>("umid-list", false)) {
      const ok = await new UmidList().run();
      // A moment is left for the last log line to be written
      setTimeout(() => process.exit(ok ? 0 : 1), 200);
      return;
    }
    !Provider.isQuickFullRestore ? normalRestore() : new QuickRestore();
  }
}

// Started by a node: end when it is gone, however it ended (SIGKILL included:
// the channel closes with the process). Started any other way there is no channel.
process.on("disconnect", () => process.exit(0));
// The listener alone must not keep a finished run alive
process.channel?.unref();

new ActiveRestore();

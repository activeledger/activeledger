// Runs the agent in its own process for the socket activation test: the
// listening socket comes as fd 3 with LISTEN_PID and LISTEN_FDS set by the
// shell that execs this, as systemd does. Prints one JSON line when it listens.
import * as path from "path";
import { HostAccess, loadAgentConfig } from "../../packages/agent/src/config";
import { AgentServer } from "../../packages/agent/src/server";

const SEPARATE_USER: HostAccess = { uid: () => 1001, exists: () => true, canRead: (f) => f.endsWith("config.public.json"), canWrite: () => false, groups: () => ["al-agent"], platform: () => "linux", status: () => "Name:\tnode\nCapEff:\t0000000000000000\n" };

const config = loadAgentConfig(process.argv[2]);
const agent = new AgentServer(config, path.join(__dirname, "../../packages/agent/src"), SEPARATE_USER);
agent
  .listen()
  .then(() => {
    console.log(JSON.stringify({ listening: agent.listenAddress(), fingerprint: agent.tlsMaterial?.fingerprint ?? null, rpId: config.rpId, origins: config.origins, envLeft: process.env.LISTEN_FDS ?? null }));
  })
  .catch((e) => {
    console.log(JSON.stringify({ error: String(e?.message ?? e) }));
    process.exit(1);
  });
process.on("SIGTERM", () => agent.close().then(() => process.exit(0)));

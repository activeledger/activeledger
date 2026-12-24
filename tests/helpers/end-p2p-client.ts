import type { P2PClient } from "../../packages/network/src/network/p2pClient";

/**
 * Ends a P2PClient a test made. stop() alone is not enough: destroying the
 * socket raises "close" afterwards, and that handler schedules a new
 * reconnect. The loop would then run for the rest of the mocha process, and
 * call whatever setTimeout a later test file has put in place.
 */
export function endP2PClient(client: P2PClient | undefined): void {
  (client as any)?.socket?.removeAllListeners("close");
  client?.stop();
}

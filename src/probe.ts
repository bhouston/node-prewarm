import net from 'node:net';

export function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * @requires timeoutMs > 0 && timeoutMs <= 2147483647
 * @requires Number.isFinite(elapsedMs) && elapsedMs >= 0
 * @ensures result >= 0 && result <= timeoutMs
 * @ensures elapsedMs >= timeoutMs ? result === 0 : result === timeoutMs - elapsedMs
 */
function remainingTimeMs(timeoutMs: number, elapsedMs: number): number {
  return Math.max(0, timeoutMs - elapsedMs);
}

/**
 * A later event has no work to do. Only a timely connection can succeed.
 * @ensures (result === undefined) === settled
 * @ensures settled || result === (connected && remainingMs > 0)
 * @ensures remainingMs !== 0 || result !== true
 */
function probeDecision(settled: boolean, connected: boolean, remainingMs: number): boolean | undefined {
  if (settled) return undefined;
  return connected && remainingMs > 0;
}

export async function waitForPort(port: number, host: string, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  const startTime = performance.now();
  const remaining = () => remainingTimeMs(timeoutMs, performance.now() - startTime);
  while (remaining() > 0) {
    const connected = await new Promise<boolean>((resolveConnect) => {
      const socket = net.createConnection(port, host);
      // A connection can stay pending without emitting either connect or error.
      const timer = setTimeout(() => finish(false), Math.ceil(remaining()));
      let settled = false;
      function finish(connectedNow: boolean): void {
        const ready = probeDecision(settled, connectedNow, connectedNow ? remaining() : 0);
        if (ready === undefined) return;
        settled = true;
        clearTimeout(timer);
        // Close a connected socket gracefully so a server writing a greeting does not see a reset.
        if (ready) socket.end();
        else socket.destroy();
        resolveConnect(ready);
      }
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    }).catch(() => false);
    if (connected) return true;

    const backoff = Math.min(25, Math.ceil(remaining()));
    if (backoff > 0) await delay(backoff);
  }
  return false;
}

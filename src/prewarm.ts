import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import yargs, { type Argv } from 'yargs';

export type StdioChoice = 'inherit' | 'ignore' | 'pipe';

export interface PrewarmCliOptions {
  port: number;
  host: string;
  listenTimeout: number;
  shutdownTimeout: number;
  dryRun: boolean;
  clearCache: boolean;
  verifyCache: boolean;
  skipVersionCheck: boolean;
  ignoreShutdownTimeout: boolean;
  ignoreCrash: boolean;
}

export interface PrewarmOptions extends PrewarmCliOptions {
  command: string;
  stdio?: StdioChoice;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PrewarmResult {
  exitCode: number;
}

interface RawCliArguments {
  command: string;
  port: number;
  host: string;
  'listen-timeout': number;
  'shutdown-timeout': number;
  'dry-run': boolean;
  'clear-cache': boolean;
  'verify-cache': boolean;
  'skip-version-check': boolean;
  'ignore-shutdown-timeout': boolean;
  'ignore-crash': boolean;
}

export const MAIN_COMMAND_DESCRIPTION = 'Start a process, wait for a port, then shut it down';

/**
 * @ensures result === (Number.isInteger(port) && port >= 1 && port <= 65535)
 */
function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/**
 * @ensures Number.isNaN(result) || (Number.isInteger(result) && result >= 1 && result <= 65535)
 * @ensures Number.isNaN(result) || /^\d+$/.test(port)
 */
function parsePort(port: string): number {
  if (!/^\d+$/.test(port)) return Number.NaN;
  const value = Number(port);
  return validPort(value) ? value : Number.NaN;
}

/**
 * @ensures result === (seconds > 0 && seconds <= 2147483.647)
 * @ensures !result || (seconds * 1000 > 0 && seconds * 1000 <= 2147483647)
 */
function validTimeout(seconds: number): boolean {
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 2147483.647;
}

function buildMainCommand(cli: Argv): Argv {
  return cli
    .positional('command', {
      type: 'string',
      describe: 'Shell command to start and prewarm',
    })
    .option('port', {
      type: 'number',
      demandOption: true,
      describe: 'TCP port to wait for',
    })
    .option('host', {
      type: 'string',
      default: '127.0.0.1',
      describe: 'Host to probe while waiting for readiness',
    })
    .option('listen-timeout', {
      type: 'number',
      default: 10,
      describe: 'Seconds to wait for the port to accept connections',
    })
    .option('shutdown-timeout', {
      type: 'number',
      default: 5,
      describe: 'Seconds to wait after SIGTERM before forcing SIGKILL',
    })
    .option('dry-run', {
      type: 'boolean',
      default: false,
      describe: 'Measure time until the port is ready without requiring NODE_COMPILE_CACHE',
    })
    .option('clear-cache', {
      type: 'boolean',
      default: false,
      describe: 'Remove the compile cache directory before prewarming',
    })
    .option('verify-cache', {
      type: 'boolean',
      default: false,
      describe: 'Fail if the compile cache directory is still empty afterward',
    })
    .option('skip-version-check', {
      type: 'boolean',
      default: false,
      describe: 'Skip the Node.js 25+ check',
    })
    .option('ignore-shutdown-timeout', {
      type: 'boolean',
      default: false,
      describe: 'Treat forced shutdown after timeout as success',
    })
    .option('ignore-crash', {
      type: 'boolean',
      default: false,
      describe: 'Treat an early process exit as success',
    })
    .check((options: Pick<RawCliArguments, 'port' | 'listen-timeout' | 'shutdown-timeout'>) => {
      if (!validPort(options.port)) {
        throw new Error('The --port option must be an integer from 1 to 65535.');
      }
      if (!validTimeout(options['listen-timeout'])) {
        throw new Error('The --listen-timeout option must be positive and at most 2147483.647 seconds.');
      }
      if (!validTimeout(options['shutdown-timeout'])) {
        throw new Error('The --shutdown-timeout option must be positive and at most 2147483.647 seconds.');
      }
      return true;
    });
}

/** Shared with docgen.ts so the generated OpenCLI spec matches the live parser. */
export const mainCommandModule = {
  command: '$0 <command>',
  describe: MAIN_COMMAND_DESCRIPTION,
  builder: buildMainCommand,
  handler: (): void => {
    // parseArgv reads argv directly.
  },
};

/** CLI parser; throws on invalid invocation. */
export function parseArgv(argv: string[]): { command: string; options: PrewarmCliOptions } {
  if (argv.length === 0) {
    throw new Error('Usage: node-prewarm <command> --port <port> [options]');
  }

  const parsed = yargs(argv)
    .scriptName('node-prewarm')
    .usage('Usage: $0 <command> --port <port> [options]')
    .exitProcess(false)
    .help(false)
    .version(false)
    .strict()
    .parserConfiguration({
      'camel-case-expansion': false,
      'short-option-groups': false,
    })
    .command(mainCommandModule)
    .fail((message: string | undefined, error: Error | undefined) => {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error(message ?? 'Invalid command line arguments.');
    })
    .parseSync() as unknown as RawCliArguments;

  const command = parsed.command;
  const port = parsed.port;
  const listenTimeout = parsed['listen-timeout'];
  const shutdownTimeout = parsed['shutdown-timeout'];
  const cli: PrewarmCliOptions = {
    port,
    host: parsed.host,
    listenTimeout,
    shutdownTimeout,
    dryRun: parsed['dry-run'],
    clearCache: parsed['clear-cache'],
    verifyCache: parsed['verify-cache'],
    skipVersionCheck: parsed['skip-version-check'],
    ignoreShutdownTimeout: parsed['ignore-shutdown-timeout'],
    ignoreCrash: parsed['ignore-crash'],
  };

  return { command, options: cli };
}

function checkNodeVersion(): boolean {
  const majorVersion = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);

  if (majorVersion < 25) {
    console.error('Error: Node.js 25+ is required for Stable Module Compile Cache.');
    console.error(`Current version: ${process.version}`);
    return false;
  }
  return true;
}

async function removeDirectory(dirPath: string): Promise<void> {
  await fs.promises.rm(dirPath, { recursive: true, force: true });
}

function getDirectorySize(dirPath: string): number {
  try {
    if (!fs.existsSync(dirPath)) {
      return 0;
    }

    let totalSize = 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        totalSize += getDirectorySize(entryPath);
      } else {
        totalSize += fs.statSync(entryPath).size;
      }
    }
    return totalSize;
  } catch {
    return 0;
  }
}

/**
 * @requires Number.isSafeInteger(bytes)
 * @ensures result.length >= 3
 * @ensures bytes >= 0 || result.startsWith('-')
 * @ensures Math.abs(bytes) >= 1024 || result.endsWith(' B')
 * @ensures Math.abs(bytes) >= 1024 || result === (bytes < 0 ? '-' : '') + Math.abs(bytes).toFixed(0) + ' B'
 * @ensures result.endsWith(' B') || result.endsWith(' KB') || result.endsWith(' MB') || result.endsWith(' GB') || result.endsWith(' TB')
 */
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.abs(bytes);
  let unitIndex = 0;

  /** @invariant Number.isInteger(unitIndex) && unitIndex >= 0 && unitIndex < units.length
   * @invariant unitIndex === 0 ? Object.is(value, Math.abs(bytes)) : Math.abs(bytes) >= 1024 */
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const sign = bytes < 0 ? '-' : '';
  const precision = unitIndex === 0 ? 0 : value < 10 ? 1 : 0;
  return `${sign}${value.toFixed(precision)} ${units[unitIndex]}`;
}

/**
 * @requires Number.isFinite(seconds) && seconds >= 0 && seconds <= 2147483.647
 * @ensures seconds >= 1 || result.endsWith('ms')
 * @ensures seconds < 1 || Math.round(seconds) >= 60 || result === seconds.toFixed(seconds < 10 ? 1 : 0) + 's'
 * @ensures result.endsWith('s') || result.endsWith('m')
 */
function formatDuration(seconds: number): string {
  if (seconds < 1) {
    return `${Math.round(seconds * 1000)}ms`;
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  }

  const minutes = Math.floor(rounded / 60).toFixed(0);
  const remainingSeconds = Math.round(seconds) % 60;
  return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds.toFixed(0)}s` : `${minutes}m`;
}

function delay(ms: number): Promise<void> {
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

async function waitForPort(port: number, host: string, timeoutMs: number): Promise<boolean> {
  const startTime = performance.now();
  const remaining = () => remainingTimeMs(timeoutMs, performance.now() - startTime);
  while (remaining() > 0) {
    const connected = await new Promise<boolean>((resolveConnect) => {
      const socket = net.createConnection(port, host);
      // A connection can stay pending without emitting either connect or error.
      const timer = setTimeout(() => finish(false), Math.ceil(remaining()));
      function finish(ready: boolean): void {
        clearTimeout(timer);
        // Close a connected socket gracefully so a server writing a greeting does not see a reset.
        if (ready) socket.end();
        else socket.destroy();
        resolveConnect(ready);
      }
      socket.once('connect', () => finish(remaining() > 0));
      socket.once('error', () => finish(false));
    }).catch(() => false);
    if (connected) return true;

    const backoff = Math.min(25, Math.ceil(remaining()));
    if (backoff > 0) await delay(backoff);
  }
  return false;
}

/**
 * @ensures option !== undefined || result === 'inherit'
 * @ensures option === undefined || result === option
 */
function pickStdio(option: StdioChoice | undefined): StdioChoice {
  return option ?? 'inherit';
}

/** Pre-warm the Node Stable Module Compile cache. */
export async function prewarm(options: PrewarmOptions): Promise<PrewarmResult> {
  const listenTimeoutSec = options.listenTimeout;
  const shutdownTimeoutSec = options.shutdownTimeout;
  const dryRun = options.dryRun;

  const baseEnv: NodeJS.ProcessEnv =
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- JavaScript callers can pass env: null
    typeof options.env === 'object' && options.env !== null ? { ...process.env, ...options.env } : { ...process.env };

  if (!dryRun && !options.skipVersionCheck) {
    const okVersion = checkNodeVersion();
    if (!okVersion) {
      return { exitCode: 1 };
    }
  }

  const cacheDir = baseEnv.NODE_COMPILE_CACHE;
  if (!dryRun && !cacheDir) {
    console.error('Error: NODE_COMPILE_CACHE environment variable is required.');
    return { exitCode: 1 };
  }

  if (!validPort(options.port)) {
    console.error('Error: port must be an integer from 1 to 65535.');
    return { exitCode: 1 };
  }

  if (!validTimeout(listenTimeoutSec) || !validTimeout(shutdownTimeoutSec)) {
    console.error('Error: timeouts must be positive and at most 2147483.647 seconds.');
    return { exitCode: 1 };
  }

  let targetPort = options.port;
  if (baseEnv.PORT) {
    targetPort = parsePort(baseEnv.PORT);
    console.log(`Overriding --port with PORT=${baseEnv.PORT}`);
  }

  if (Number.isNaN(targetPort)) {
    console.error(`Error: Invalid port value: ${baseEnv.PORT}`);
    return { exitCode: 1 };
  }

  const host = options.host;
  const listenTimeoutMs = listenTimeoutSec * 1000;
  const shutdownTimeoutMs = shutdownTimeoutSec * 1000;

  if (!dryRun) {
    console.log(`NODE_COMPILE_CACHE: ${cacheDir}`);
  }
  if (!dryRun && options.clearCache && cacheDir && fs.existsSync(cacheDir)) {
    console.log('Clearing compile cache directory...');
    await removeDirectory(cacheDir);
  }

  const initialCacheSize = dryRun || !cacheDir ? 0 : getDirectorySize(cacheDir);

  console.log(`Starting: "${options.command}"`);
  console.log(`Waiting for response on ${host}:${targetPort} with a timeout of ${formatDuration(listenTimeoutSec)}...`);

  const stdioOption = pickStdio(options.stdio);
  const startTime = Date.now();
  // Replace the POSIX shell so the server receives signals directly.
  const spawnedCommand = process.platform === 'win32' ? options.command : `exec ${options.command}`;
  const child: ChildProcess = spawn(spawnedCommand, {
    shell: true,
    stdio: stdioOption,
    cwd: options.cwd,
    env: {
      ...baseEnv,
      PORT: String(targetPort),
      NITRO_PORT: baseEnv.NITRO_PORT ?? String(targetPort),
      PREWARM: 'true',
    },
  });

  let processExitedEarly = false as boolean;
  let exitCode = null as number | null;
  let exitSignal = null as NodeJS.Signals | null;

  const exitHandler = (code: number | null, signal: NodeJS.Signals | null): void => {
    processExitedEarly = true;
    exitCode = code;
    exitSignal = signal;
  };
  child.on('exit', exitHandler);

  try {
    const portReady = await waitForPort(targetPort, host, listenTimeoutMs);

    if (processExitedEarly && !portReady) {
      child.removeListener('exit', exitHandler);

      const exitReason = exitSignal
        ? `signal ${exitSignal}`
        : exitCode !== null
          ? `exit code ${exitCode}`
          : 'unknown reason';

      console.error(`Error: Process exited before port ${targetPort} became available (${exitReason})`);

      if (options.ignoreCrash) {
        if (!dryRun && cacheDir) {
          const finalCacheSize = getDirectorySize(cacheDir);
          const deltaCacheSize = finalCacheSize - initialCacheSize;
          console.log(`NODE_COMPILE_CACHE size: ${formatBytes(finalCacheSize)} (${formatBytes(deltaCacheSize)} delta)`);
        }
        return { exitCode: 0 };
      }

      return { exitCode: 1 };
    }

    if (portReady) {
      child.removeListener('exit', exitHandler);
    }

    if (!portReady) {
      console.error(`Timeout waiting for port ${targetPort} after ${listenTimeoutSec}s`);
      child.kill('SIGKILL');
      return { exitCode: 1 };
    }

    const listenDurationSeconds = (Date.now() - startTime) / 1000;
    console.log(
      `Response detected on ${host}:${targetPort} after ${formatDuration(listenDurationSeconds)}, shutting down with timeout of ${formatDuration(shutdownTimeoutSec)}...`,
    );

    child.kill('SIGTERM');

    const shutdownStart = Date.now();
    const shutdownComplete = await new Promise<boolean>((resolveShutdown) => {
      const timer = setTimeout(() => resolveShutdown(false), shutdownTimeoutMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveShutdown(true);
      });
    });

    if (!shutdownComplete) {
      console.warn('Graceful timeout exceeded, forcing SIGKILL...');
      child.kill('SIGKILL');

      if (!options.ignoreShutdownTimeout) {
        return { exitCode: 1 };
      }

      await delay(100);
    } else {
      const shutdownDurationSeconds = (Date.now() - shutdownStart) / 1000;
      console.log(`Graceful shutdown after ${formatDuration(shutdownDurationSeconds)}`);
    }

    await delay(500);

    if (!dryRun && cacheDir) {
      const finalCacheSize = getDirectorySize(cacheDir);
      const deltaCacheSize = finalCacheSize - initialCacheSize;
      console.log(`NODE_COMPILE_CACHE size: ${formatBytes(finalCacheSize)} (${formatBytes(deltaCacheSize)} delta)`);

      if (options.verifyCache && finalCacheSize === 0) {
        console.error('Error: Cache directory is empty after pre-warm.');
        return { exitCode: 1 };
      }
    }

    return { exitCode: 0 };
  } catch (error) {
    child.kill('SIGKILL');
    console.error('Error during pre-warm:', error);
    return { exitCode: 1 };
  }
}

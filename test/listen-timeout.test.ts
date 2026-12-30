import { ChildProcess, spawn } from 'node:child_process';
import net from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prewarm } from '../src/prewarm.ts';
import { waitForPort } from '../src/probe.ts';

vi.mock('node:child_process', { spy: true });

function begin() {
  const child = new ChildProcess();
  const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
  vi.mocked(spawn).mockReturnValue(child);
  const socket = new net.Socket();
  const connect = vi.spyOn(net, 'createConnection').mockImplementation((...args) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') socket.once('connect', callback);
    return socket;
  });
  const result = prewarm({
    command: 'dummy',
    port: 1234,
    host: '127.0.0.1',
    listenTimeout: 0.1,
    shutdownTimeout: 1,
    dryRun: true,
    clearCache: false,
    verifyCache: false,
    skipVersionCheck: true,
    ignoreShutdownTimeout: false,
    ignoreCrash: false,
    env: { PORT: '' },
  });
  return { child, kill, connect, socket, result };
}

describe('listen deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('skips socket setup entirely at zero timeout', async () => {
    const connect = vi.spyOn(net, 'createConnection');
    expect(await waitForPort(1234, '127.0.0.1', 0)).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])('cleans up only once when connect arrives first: %s', async (success) => {
    const socket = new net.Socket();
    const end = vi.spyOn(socket, 'end').mockReturnValue(socket);
    const destroy = vi.spyOn(socket, 'destroy').mockReturnValue(socket);
    vi.spyOn(net, 'createConnection').mockReturnValue(socket);
    const outcome = waitForPort(1234, '127.0.0.1', 10);
    if (success) socket.emit('connect');
    socket.emit('error', new Error('refused'));
    if (!success) socket.emit('connect');
    await vi.advanceTimersByTimeAsync(10);
    expect(await outcome).toBe(success);
    expect(end).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(destroy).toHaveBeenCalledTimes(success ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroys a silent socket and stops the child at the deadline', async () => {
    const { connect, socket, kill, result } = begin();
    await vi.advanceTimersByTimeAsync(99);
    expect(socket.destroyed).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await result).toEqual({ exitCode: 1 });
  });

  it('shares the remaining time with a retry that hangs', async () => {
    const { connect, socket, kill, result } = begin();
    const retry = new net.Socket();
    connect.mockReturnValue(retry);
    await vi.advanceTimersByTimeAsync(50);
    socket.emit('error', new Error('refused'));
    await vi.advanceTimersByTimeAsync(25);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(retry.destroyed).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(25);
    expect(retry.destroyed).toBe(true);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(await result).toEqual({ exitCode: 1 });
  });

  it('does not reset the deadline when connecting throws synchronously', async () => {
    const { connect, socket, kill, result } = begin();
    connect.mockImplementation(() => {
      throw new Error('connect failed');
    });
    socket.emit('error', new Error('refused'));
    await vi.advanceTimersByTimeAsync(100);
    expect(connect).toHaveBeenCalledTimes(4);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
    expect(await result).toEqual({ exitCode: 1 });
  });

  it('caps the retry delay when less than 25 ms remains', async () => {
    const { connect, socket, kill, result } = begin();
    await vi.advanceTimersByTimeAsync(95);
    socket.emit('error', new Error('refused'));
    await vi.advanceTimersByTimeAsync(5);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(await result).toEqual({ exitCode: 1 });
  });

  it('refuses a connection delivered after the deadline but before the timer callback', async () => {
    const { socket, kill, result } = begin();
    vi.spyOn(performance, 'now').mockReturnValue(101);
    socket.emit('connect');
    expect(await result).toEqual({ exitCode: 1 });
    expect(socket.destroyed).toBe(true);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the probe timer on a timely connection', async () => {
    const { child, socket, kill, result } = begin();
    await vi.advanceTimersByTimeAsync(90);
    socket.emit('connect');
    await vi.advanceTimersByTimeAsync(0);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    expect(vi.getTimerCount()).toBe(1);
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(500);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await result).toEqual({ exitCode: 0 });
  });
});

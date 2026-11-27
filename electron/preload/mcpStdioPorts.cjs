"use strict";

/**
 * The MCP stdio message ports (docs/huntian/spec.md §8.1).
 *
 * The port never crosses into the renderer: the preload owns it and exposes
 * plain lines. That keeps the renderer free of the child's file descriptors
 * and avoids pushing a MessagePort across the context bridge.
 */

const { MCP_STDIO_PORT_CHANNEL } = require("../bridges/ai/huntianAgent/mcpStdio.cjs");

function createMcpStdioPortRegistry(options = {}) {
  const { ipcRenderer, onError } = options;
  const entries = new Map();

  function entryFor(handle) {
    let entry = entries.get(handle);
    if (!entry) {
      entry = { port: null, listeners: new Set(), exitListeners: new Set(), waiters: new Set() };
      entries.set(handle, entry);
    }
    return entry;
  }

  function settleWaiters(entry, ready) {
    for (const waiter of [...entry.waiters]) {
      entry.waiters.delete(waiter);
      waiter(ready);
    }
  }

  function deliver(entry, message) {
    if (message?.kind === "line") {
      for (const listener of entry.listeners) {
        try {
          listener(message.line);
        } catch (error) {
          onError?.("MCP stdio line listener failed", error);
        }
      }
      return;
    }
    if (message?.kind === "exit" || message?.kind === "error") {
      const info = message.kind === "exit"
        ? { code: message.code ?? null, signal: message.signal ?? null }
        : { code: null, signal: null, error: message.message ?? "The MCP server failed." };
      for (const listener of entry.exitListeners) {
        try {
          listener(info);
        } catch (error) {
          onError?.("MCP stdio exit listener failed", error);
        }
      }
    }
  }

  function register() {
    ipcRenderer?.on?.(MCP_STDIO_PORT_CHANNEL, (event, payload) => {
      const handle = payload?.handle;
      const port = event?.ports?.[0];
      if (!handle || !port) return;
      const entry = entryFor(handle);
      entry.port = port;
      port.onmessage = (portEvent) => deliver(entry, portEvent?.data ?? {});
      port.onmessageerror = () => {
        for (const listener of entry.exitListeners) {
          try {
            listener({ code: null, signal: null, error: "The MCP stdio channel failed." });
          } catch (error) {
            onError?.("MCP stdio exit listener failed", error);
          }
        }
      };
      settleWaiters(entry, true);
    });
  }

  /**
   * Resolves once the port for `handle` has arrived.
   *
   * The main process answers the `stdio:open` call before it posts the port,
   * so the renderer must wait for the transfer instead of assuming the channel
   * is usable the moment the handle comes back.
   */
  function waitFor(handle, timeoutMs = 10_000) {
    const entry = entries.get(handle);
    if (entry?.port) return Promise.resolve(true);
    return new Promise((resolve) => {
      const pending = entryFor(handle);
      let settled = false;
      const finish = (ready) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.waiters.delete(finish);
        resolve(ready);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      pending.waiters.add(finish);
    });
  }

  function write(handle, payload) {
    const entry = entries.get(handle);
    if (!entry?.port) return false;
    try {
      entry.port.postMessage({ payload });
      return true;
    } catch {
      return false;
    }
  }

  function subscribe(handle, listener) {
    const entry = entryFor(handle);
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); };
  }

  function onExit(handle, listener) {
    const entry = entryFor(handle);
    entry.exitListeners.add(listener);
    return () => { entry.exitListeners.delete(listener); };
  }

  function close(handle) {
    const entry = entries.get(handle);
    if (!entry) return false;
    entry.listeners.clear();
    entry.exitListeners.clear();
    settleWaiters(entry, false);
    try {
      entry.port?.close?.();
    } catch {
      // Ignore close races.
    }
    entries.delete(handle);
    return true;
  }

  function closeAll() {
    for (const handle of [...entries.keys()]) close(handle);
  }

  return { register, write, subscribe, onExit, waitFor, close, closeAll };
}

module.exports = {
  MCP_STDIO_PORT_CHANNEL,
  createMcpStdioPortRegistry,
};

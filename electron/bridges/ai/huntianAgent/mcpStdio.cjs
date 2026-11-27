"use strict";

/**
 * The stdio MCP server host (docs/huntian/spec.md §8.1).
 *
 * The main process owns the child process: it spawns the server, pumps the
 * child's stdout into the renderer over a MessagePort, and forwards the
 * renderer's writes into the child's stdin. The JSON-RPC protocol itself
 * lives in the renderer, where it is typed and unit-testable — this file
 * knows nothing about JSON-RPC.
 *
 * The port is bidirectional: the renderer writes a line to it and the main
 * process writes it to the child's stdin, so a tool call never costs an IPC
 * round trip.
 */

const { spawn } = require("node:child_process");

const MCP_STDIO_PORT_CHANNEL = "huntian:mcp-stdio-port";

const MAX_LINE_BYTES = 8 * 1024 * 1024;

function createMcpStdioHost({ MessageChannelMain, onStderr } = {}) {
  const servers = new Map();
  let nextHandle = 1;

  function closeEntry(entry) {
    if (!entry) return;
    try {
      entry.port?.close?.();
    } catch {
      // Ignore close races while tearing a server down.
    }
    try {
      entry.child?.removeAllListeners?.();
      if (entry.child && entry.child.exitCode === null && !entry.child.killed) {
        entry.child.kill();
      }
    } catch {
      // The child may already be gone.
    }
  }

  /**
   * Spawns the server and hands the renderer one end of a message port.
   * The other end stays here: stdout goes out through it, the renderer's
   * writes come back through it.
   */
  function open({ serverName, command, args, env, webContents }) {
    if (!serverName) throw new Error("An MCP server name is required.");
    if (!command) throw new Error("An MCP server command is required.");
    if (!webContents || typeof webContents.postMessage !== "function") {
      throw new Error("The MCP stdio server needs a renderer to talk to.");
    }
    if (typeof MessageChannelMain !== "function") {
      throw new Error("Message channels are unavailable in this process.");
    }

    const child = spawn(command, args ?? [], {
      env: { ...process.env, ...(env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    const { port1, port2 } = new MessageChannelMain();
    const handle = `mcpstdio_${nextHandle}`;
    nextHandle += 1;
    const entry = { handle, serverName, child, port: port1, closed: false };

    // The renderer writes a line: it goes straight into the child's stdin.
    port1.on("message", (event) => {
      const payload = event?.data?.payload;
      if (typeof payload !== "string") return;
      try {
        child.stdin?.write(payload);
      } catch {
        // The child closed its stdin; the exit handler reports the failure.
      }
    });

    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) {
        buffer = "";
        return;
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
        buffer = buffer.slice(newlineIndex + 1);
        if (line.trim()) {
          try {
            port1.postMessage({ kind: "line", line });
          } catch {
            // The renderer is gone; the exit handler cleans up.
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      onStderr?.(serverName, String(chunk));
    });

    const finish = (code, signal) => {
      if (entry.closed) return;
      entry.closed = true;
      try {
        port1.postMessage({ kind: "exit", code: code ?? null, signal: signal ?? null });
      } catch {
        // The renderer is already gone.
      }
      servers.delete(handle);
      closeEntry(entry);
    };
    child.on("exit", finish);
    child.on("error", (error) => {
      try {
        port1.postMessage({ kind: "error", message: error?.message ?? String(error) });
      } catch {
        // The renderer is already gone.
      }
      finish(null, null);
    });

    servers.set(handle, entry);
    webContents.postMessage(MCP_STDIO_PORT_CHANNEL, { handle, serverName }, [port2]);
    return { handle, serverName };
  }

  function close(handle) {
    const entry = servers.get(handle);
    if (!entry) return false;
    servers.delete(handle);
    closeEntry(entry);
    return true;
  }

  function closeAll() {
    for (const handle of [...servers.keys()]) close(handle);
  }

  return { open, close, closeAll, getServerForTest: (handle) => servers.get(handle) };
}

module.exports = {
  MCP_STDIO_PORT_CHANNEL,
  createMcpStdioHost,
};

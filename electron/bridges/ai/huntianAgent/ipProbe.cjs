"use strict";

/**
 * Server-IP acquisition for memory scopes (huntianAgent.md §acquiring-the-
 * server-ip). Three sources, descending trust; first parseable wins:
 *
 *   1. SSH_CONNECTION field 3  — set by the REMOTE sshd, therefore correct
 *      even behind a jump host. Delivered by the getServerStats probe as a
 *      `HOSTIP:<ssh-connection>` segment, or by the standalone printf below.
 *   2. Socket peer address     — trustworthy ONLY when `connOpts.sock` was
 *      not set: the proxy/jump tunnel injects a duplex whose peer is the
 *      bastion, not the target. Marked `source: "socket-direct"`.
 *   3. host_<hostId> fallback  — no IP resolvable (local shell, serial,
 *      telnet, probe failure). Marked `source: "host-fallback"`.
 *
 * `hostname -I` / `ip addr` (the machine's own view) is disambiguation only
 * and deliberately NOT consulted here — it reports every interface, bastion
 * overlays included, and cannot be trusted to pick the right one.
 */

const { normalizeIp, scopeFromIp, scopeFromHostId } = require("./scopeKey.cjs");

/**
 * The standalone probe (POSIX sh, one round-trip). The WHOLE variable is
 * echoed; field selection happens in JS so quoting stays trivial:
 * SSH_CONNECTION = "<client-ip> <client-port> <server-ip> <server-port>".
 */
const HOSTIP_PROBE_COMMAND = `printf 'HOSTIP:%s\\n' "$SSH_CONNECTION"`;

/** Field 3 of an SSH_CONNECTION value — the server's own IP — or null. */
function parseSshConnection(value) {
  if (typeof value !== "string") return null;
  const fields = value.trim().split(/\s+/u);
  if (fields.length < 3) return null;
  return normalizeIp(fields[2]);
}

/**
 * Extracts the server IP from probe output containing a `HOSTIP:` segment —
 * either inside the pipe-separated getServerStats body or as the standalone
 * printf's newline-delimited output.
 */
function parseHostIpSegment(output) {
  if (typeof output !== "string") return null;
  for (const rawPart of output.split(/[|\n]/u)) {
    const part = rawPart.trim();
    if (!part.startsWith("HOSTIP:")) continue;
    return parseSshConnection(part.slice("HOSTIP:".length));
  }
  return null;
}

/**
 * The socket peer address, or null when it must be REFUSED: any injected
 * `connOpts.sock` (ProxyCommand stream, jump-host tunnel) means the peer is
 * the bastion, never the target machine.
 */
function socketPeerAddress(conn, connOpts) {
  if (connOpts && connOpts.sock) return null;
  const remote = conn?._sock?.remoteAddress ?? conn?.remoteAddress;
  if (typeof remote !== "string") return null;
  return normalizeIp(remote);
}

/**
 * Resolves the memory scope for a terminal session.
 *
 * @param {{hostId?: string, hostname?: string, sshConnection?: string,
 *          statsOutput?: string, conn?: object, connOpts?: object,
 *          now?: number}} input
 * @returns {ResolvedScope} `{scopeKey, kind, canonical, serverIp?, hostname?, source, resolvedAt}`
 */
function resolveScope(input = {}) {
  const now = Number(input.now) || Date.now();
  const hostname = typeof input.hostname === "string" && input.hostname ? input.hostname : undefined;

  const fromSshConnection = parseSshConnection(input.sshConnection) ?? parseHostIpSegment(input.statsOutput);
  if (fromSshConnection) {
    const scope = scopeFromIp(fromSshConnection);
    return { ...scope, serverIp: scope.canonical, hostname, source: "ssh-connection", resolvedAt: now };
  }

  const fromSocket = socketPeerAddress(input.conn, input.connOpts);
  if (fromSocket) {
    const scope = scopeFromIp(fromSocket);
    return { ...scope, serverIp: scope.canonical, hostname, source: "socket-direct", resolvedAt: now };
  }

  const fallback = scopeFromHostId(input.hostId);
  return { ...fallback, hostname, source: "host-fallback", resolvedAt: now };
}

module.exports = {
  HOSTIP_PROBE_COMMAND,
  parseSshConnection,
  parseHostIpSegment,
  socketPeerAddress,
  resolveScope,
};

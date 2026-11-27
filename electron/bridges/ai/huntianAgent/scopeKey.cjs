"use strict";

/**
 * Memory scope keys (huntianAgent.md §scope-keys).
 *
 * Every host memory partition is keyed by the machine's real IP — the only
 * identifier that survives a host rename, a DNS change, or a bastion. This
 * module is the single place that turns a raw IP into a canonical key and a
 * safe directory name:
 *
 *   IPv4  10.0.0.1            -> ip4_10_0_0_1
 *   IPv6  2001:db8::1         -> ip6_2001_db8__1
 *   none  (hostId h_7f3a91c2) -> host_h_7f3a91c2
 *
 * The `ip4_` / `ip6_` / `host_` prefix makes the encoding reversible —
 * `1.2.3.4` and `1:2:3:4::` must never collide. The canonical un-encoded
 * value is always stored in meta.json / index.json; directory names are
 * never parsed back.
 */

const net = require("node:net");

const MAX_HOST_SEGMENT_LENGTH = 64;

/** Expands any IPv6 text to exactly 8 lowercase hex groups, or null. */
function expandIpv6(text) {
  if (!text.includes(":")) return null;
  // An embedded IPv4 tail (64:ff9b::1.2.3.4) becomes two hex groups so the
  // canonical form is pure hex and deterministic.
  let value = text;
  const lastColon = value.lastIndexOf(":");
  const tail = value.slice(lastColon + 1);
  if (tail.includes(".") && normalizeIpv4(tail)) {
    const octets = tail.split(".").map((part) => Number(part));
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (segment) => {
    if (!segment) return [];
    return segment.split(":");
  };
  const head = parseGroups(halves[0]);
  const rest = halves.length === 2 ? parseGroups(halves[1]) : head.splice(0);
  const groups = halves.length === 2 ? [...head, ...rest] : rest;
  if (halves.length === 1 && groups.length !== 8) return null;
  if (halves.length === 2 && groups.length > 7) return null;
  const fill = 8 - groups.length;
  const expanded = halves.length === 2
    ? [...head, ...Array.from({ length: fill }, () => "0"), ...rest]
    : groups;
  if (expanded.length !== 8) return null;
  const normalized = [];
  for (const group of expanded) {
    if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
    normalized.push(group.replace(/^0+(?=.)/u, ""));
  }
  return normalized;
}

/** Compresses 8 hex groups to RFC 5952 text (longest zero run >= 2, leftmost). */
function compressIpv6(groups) {
  let bestStart = -1;
  let bestLength = 0;
  let start = -1;
  for (let i = 0; i <= groups.length; i += 1) {
    if (i < groups.length && groups[i] === "0") {
      if (start === -1) start = i;
    } else if (start !== -1) {
      const length = i - start;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
      start = -1;
    }
  }
  if (bestLength < 2) return groups.join(":");
  const head = groups.slice(0, bestStart).join(":");
  const tail = groups.slice(bestStart + bestLength).join(":");
  return `${head}::${tail}`;
}

/**
 * Canonical IPv4 text (drops leading zeros), or null. Hand-rolled instead of
 * `net.isIPv4` because Node rejects leading-zero octets outright — probe
 * output like `010.0.0.1` should still canonicalize, decimal-only.
 */
function normalizeIpv4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets.join(".");
}

/**
 * Normalizes a raw IP to its canonical form:
 * trim -> strip zone id -> unwrap ::ffff: -> lowercase -> RFC 5952.
 * Returns null when the input is not an IP address.
 */
function normalizeIp(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  // Step 2: strip the IPv6 zone id (%eth0, %3).
  const zoneIndex = value.indexOf("%");
  if (zoneIndex !== -1) value = value.slice(0, zoneIndex);
  // Step 4 (early): lowercase — hex groups and the ::ffff: prefix.
  value = value.toLowerCase();
  // Step 3: unwrap an IPv4-mapped IPv6 address.
  if (value.startsWith("::ffff:")) {
    const tail = value.slice("::ffff:".length);
    const unwrapped = normalizeIpv4(tail);
    if (unwrapped) return unwrapped;
  }
  const v4 = normalizeIpv4(value);
  if (v4) return v4;
  const groups = expandIpv6(value);
  if (!groups) return null;
  return compressIpv6(groups);
}

/** `{ scopeKey, kind, canonical }` for an IP, or null when unparseable. */
function scopeFromIp(rawIp) {
  const canonical = normalizeIp(rawIp);
  if (!canonical) return null;
  if (net.isIPv4(canonical)) {
    return { kind: "ip4", canonical, scopeKey: `ip4_${canonical.replaceAll(".", "_")}` };
  }
  return { kind: "ip6", canonical, scopeKey: `ip6_${canonical.replaceAll(":", "_")}` };
}

/** Filesystem-safe directory segment for a host id. */
function sanitizeHostSegment(hostId) {
  const cleaned = String(hostId ?? "").trim().replace(/[^A-Za-z0-9_-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return (cleaned || "unknown").slice(0, MAX_HOST_SEGMENT_LENGTH);
}

/** The fallback partition when no IP resolves (local shell, serial, probe failure). */
function scopeFromHostId(hostId) {
  return { kind: "host", canonical: String(hostId ?? ""), scopeKey: `host_${sanitizeHostSegment(hostId)}` };
}

/**
 * Derives the scope for a session: the server IP wins; without one the
 * partition falls back to the Huntian host id. `serverIp` may come from any
 * acquisition source (SSH_CONNECTION, socket) — trust is decided upstream by
 * ipProbe, never here.
 */
function deriveScope({ serverIp, hostId } = {}) {
  const fromIp = scopeFromIp(serverIp);
  if (fromIp) return fromIp;
  return scopeFromHostId(hostId);
}

/** True when the string is a scope directory name this module could have produced. */
function isScopeKey(value) {
  return typeof value === "string" && /^(ip4|ip6|host)_[A-Za-z0-9_.:-]+$/u.test(value);
}

module.exports = {
  normalizeIp,
  scopeFromIp,
  scopeFromHostId,
  deriveScope,
  isScopeKey,
  sanitizeHostSegment,
  expandIpv6,
  compressIpv6,
};

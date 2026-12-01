"use strict";

/**
 * Memory recall (huntianAgent.md §read-and-injection): the three-way scope
 * lookup and the relevance score.
 *
 *   score = scopeBonus   ip 3.0 | hostname 2.0 | host-id 1.0 | user 0.5
 *         + kindBonus    procedure/preference/feedback 1.5 | fact 1.0
 *         + 2.0          when pinned
 *         + 1.0 · confidence
 *         + 0.8 · tagOverlap
 *         + 0.6 · recency            exp(-Δdays / 30)
 *         − 1.0 · penalty            superseded / expired
 *
 * Lookup order for resolving a turn's scope: server IP (exact) → remote
 * hostname → host entry id, then the host's `previousScopeKeys` (DHCP /
 * re-IP fallbacks). `user/` is always included by the caller, never ranked
 * against host scopes.
 */

const { normalizeIp } = require("./scopeKey.cjs");
const { environmentOf } = require("./memoryTarget.cjs");

const SCOPE_BONUS = Object.freeze({ ip: 3.0, hostname: 2.0, environment: 1.5, "host-id": 1.0, user: 0.5 });
const KIND_BONUS = Object.freeze({ procedure: 1.5, preference: 1.5, feedback: 1.5, fact: 1.0 });
const PINNED_BONUS = 2.0;
const TAG_OVERLAP_WEIGHT = 0.8;
const RECENCY_WEIGHT = 0.6;
const RECENCY_HALFLIFE_DAYS = 30;
const PENALTY = 1.0;

function entryTags(entry) {
  const tags = entry?.tags ?? {};
  return [
    ...(Array.isArray(tags.hostIds) ? tags.hostIds : []),
    ...(Array.isArray(tags.hostnames) ? tags.hostnames.map((name) => String(name).toLowerCase()) : []),
    ...(Array.isArray(tags.capabilityIds) ? tags.capabilityIds : []),
  ];
}

/** Fraction of the entry's tags that appear in the turn context (0..1). */
function tagOverlap(entry, context) {
  const tags = entryTags(entry);
  if (tags.length === 0) return 0;
  const known = new Set([
    ...(context.hostIds ?? []),
    ...(context.hostnames ?? []).map((name) => String(name).toLowerCase()),
    ...(context.capabilityIds ?? []),
  ]);
  if (known.size === 0) return 0;
  const overlap = tags.filter((tag) => known.has(tag)).length;
  return overlap / tags.length;
}

/**
 * Relevance score for one entry. `match` is how the entry's scope relates to
 * the turn ('ip' | 'hostname' | 'host-id' | 'user' | 'previous'), `now` the
 * clock, and `entry` the parsed frontmatter + body.
 */
function scoreEntry(entry, { match, now = Date.now(), context = {} } = {}) {
  const scopeBonus = match === "previous"
    ? SCOPE_BONUS["host-id"] / 2
    : SCOPE_BONUS[match] ?? 0;
  const kindBonus = KIND_BONUS[entry.kind] ?? KIND_BONUS.fact;
  const pinned = entry.pinned === true ? PINNED_BONUS : 0;
  const confidence = Math.min(1, Math.max(0, Number(entry.confidence) || 0));
  const at = Number(entry.source?.at) || 0;
  const ageDays = at > 0 ? Math.max(0, (now - at) / 86_400_000) : 0;
  const recency = at > 0 ? Math.exp(-ageDays / RECENCY_HALFLIFE_DAYS) : 0;
  const expired = typeof entry.expiresAt === "number" && entry.expiresAt !== null && entry.expiresAt < now;
  const penalty = (entry.superseded === true || expired) ? PENALTY : 0;
  return scopeBonus
    + kindBonus
    + pinned
    + TAG_OVERLAP_WEIGHT * tagOverlap(entry, context)
    + confidence
    + RECENCY_WEIGHT * recency
    - penalty;
}

/** Case-insensitive token match against description + body. */
function matchesQuery(entry, query) {
  if (typeof query !== "string" || !query.trim()) return true;
  const haystack = `${entry.description ?? ""}\n${entry.body ?? ""}`.toLowerCase();
  const terms = new Set(
    query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((term) => term.length >= 2),
  );
  // CJK queries have no spaces — the whole trimmed query is itself a term.
  const whole = query.trim().toLowerCase();
  if (whole.length >= 2) terms.add(whole);
  if (terms.size === 0) return true;
  for (const term of terms) {
    if (haystack.includes(term)) return true;
  }
  return false;
}

/**
 * Resolves which host scopes a turn may read, in descending trust:
 * exact IP → hostname → host id, then previousScopeKeys of the best match.
 * `index` is the parsed memory/index.json; returns [{ scopeKey, match }].
 *
 * `environment` is the top-level group the turn belongs to. A scope of another
 * environment is never a candidate — what one environment learned is not
 * offered in another. `allowUnowned` additionally admits partitions written
 * before the environment axis existed, which have no owner yet; the store
 * uses it to find the partition it may claim.
 */
function resolveScopeCandidates(index, { serverIp, hostname, hostId, environment, allowUnowned = false } = {}) {
  const scopes = index?.scopes ?? {};
  const hosts = index?.hosts ?? {};
  const out = [];
  const segment = environmentOf(environment);
  const push = (scopeKey, match) => {
    if (typeof scopeKey !== "string" || !scopes[scopeKey]) return;
    const scopeEnvironment = scopes[scopeKey].environment ?? null;
    if (segment !== null && scopeEnvironment !== segment) {
      // An unowned partition is claimable by the first environment that asks
      // for it; a partition of another environment never is.
      if (!allowUnowned || scopeEnvironment !== null) return;
    }
    if (out.some((entry) => entry.scopeKey === scopeKey)) return;
    out.push({ scopeKey, match });
  };

  const canonicalIp = normalizeIp(serverIp);
  if (canonicalIp) {
    for (const [scopeKey, scope] of Object.entries(scopes)) {
      if (scope?.canonical === canonicalIp) push(scopeKey, "ip");
    }
    for (const record of Object.values(hosts)) {
      if (record?.serverIp && normalizeIp(record.serverIp) === canonicalIp) push(record.scopeKey, "ip");
    }
  }
  if (hostname) {
    const wanted = String(hostname).toLowerCase();
    for (const [scopeKey, scope] of Object.entries(scopes)) {
      if ((scope?.hostnames ?? []).some((name) => String(name).toLowerCase() === wanted)) push(scopeKey, "hostname");
    }
  }
  const hostRecord = findHostRecord(hosts, segment, hostId);
  if (hostId) {
    for (const [scopeKey, scope] of Object.entries(scopes)) {
      if ((scope?.hostIds ?? []).includes(hostId)) push(scopeKey, "host-id");
    }
    if (hostRecord?.scopeKey) push(hostRecord.scopeKey, "host-id");
  }
  // DHCP / re-IP fallback: previous partitions of every matched host entry.
  for (const record of Object.values(hosts)) {
    const relevant = (hostId && hostRecord === record)
      || (canonicalIp && record.serverIp && normalizeIp(record.serverIp) === canonicalIp);
    if (!relevant) continue;
    for (const previous of record.previousScopeKeys ?? []) push(previous, "previous");
  }
  return out;
}

/**
 * The routing-table record of a host. Inside an environment the key carries
 * the environment, so the same machine in two environments has two records.
 */
function findHostRecord(hosts, segment, hostId) {
  if (!hostId) return null;
  if (segment !== null) {
    const scoped = hosts[`${segment}@${hostId}`];
    if (scoped) return scoped;
  }
  return hosts[hostId] ?? null;
}

/** Sorts scored entries by score (desc), then newest first. */
function rankEntries(scored) {
  return [...scored].sort((a, b) => (
    b.score - a.score
    || (Number(b.entry.source?.at) || 0) - (Number(a.entry.source?.at) || 0)
  ));
}

module.exports = {
  scoreEntry,
  matchesQuery,
  resolveScopeCandidates,
  rankEntries,
  tagOverlap,
  SCOPE_BONUS,
  KIND_BONUS,
};

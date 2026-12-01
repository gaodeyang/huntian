"use strict";

/**
 * Memory partition targets (huntianAgent.md §memory).
 *
 * A partition is one of three layers:
 *
 *   user                  the user's own layer — preferences and corrections
 *                         that hold in every environment
 *   <env>@shared          one environment's shared layer — what is true of the
 *                         whole top-level group
 *   <env>@<machineKey>    one machine inside one environment
 *
 * The environment is the FIRST segment of a machine's group path: `prod/web`
 * and `prod/db` are one environment, `staging` is another. It is supplied by
 * the renderer — the main process does not know the group tree — and it is
 * what keeps what one environment learns out of another.
 *
 * A legacy partition (`<machineKey>` alone) predates the environment axis. It
 * belongs to whichever environment first lays claim to that machine, and from
 * then on it is that environment's alone.
 */

const { createHash } = require("node:crypto");

const { isScopeKey } = require("./scopeKey.cjs");

/** The user's own layer — the one partition every environment can read. */
const GLOBAL_TARGET = "user";

/**
 * The layer selector that asks for an environment's shared partition.
 *
 * It is not a partition name: the store turns it into `<env>@shared` once it
 * knows which environment the turn belongs to.
 */
const ENVIRONMENT_TARGET = "environment";

/** The part name of an environment's shared partition. */
const SHARED_PART = "shared";

/** The environment of the machines that belong to no group. */
const UNGROUPED_ENVIRONMENT = "ungrouped";

const MAX_ENVIRONMENT_SEGMENT_LENGTH = 48;
const DIGEST_LENGTH = 8;

/**
 * The directory segment of an environment.
 *
 * The name a person gave the group is kept verbatim in the partition's
 * meta.json; the segment is only the directory. Two names that clean to the
 * same segment get a digest suffix so they cannot collide.
 *
 * The mapping is idempotent: a segment is a valid input, and segmenting it
 * again yields the same segment. That matters because the segment travels
 * through the routing table and comes back as an environment name.
 *
 * A name that cleans away entirely — a group named in a script the directory
 * cannot spell — is hashed rather than folded into "ungrouped": that name
 * belongs to the machines that are in no group at all, and a group must not
 * land in it.
 */
function environmentSegment(environment) {
  const raw = typeof environment === "string" ? environment.trim() : "";
  if (!raw) return UNGROUPED_ENVIRONMENT;
  const cleaned = cleanSegment(raw);
  if (!cleaned) return digestedSegment(raw, "");
  if (cleaned === raw) return cleaned.slice(0, MAX_ENVIRONMENT_SEGMENT_LENGTH);
  return digestedSegment(raw, cleaned);
}

/**
 * The characters a directory segment may keep.
 *
 * A trailing dot is dropped by the file system before the name is used, so
 * two groups could otherwise share one partition; the dots are dropped here
 * instead, which sends the name down the digest path.
 */
function cleanSegment(raw) {
  return raw
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .replace(/\.+$/u, "");
}

/**
 * A segment for a name the directory cannot spell.
 *
 * The digest of the raw name keeps two different groups apart, and the
 * readable head keeps the directory browsable. The head is empty only when
 * the name had no usable character at all, in which case a fixed prefix
 * takes its place — the result must survive another round of segmenting
 * unchanged, and a leading underscore would not.
 */
function digestedSegment(raw, cleaned) {
  const digest = createHash("sha1").update(raw, "utf8").digest("hex").slice(0, DIGEST_LENGTH);
  if (!cleaned) return `env_${digest}`;
  const head = cleaned.slice(0, MAX_ENVIRONMENT_SEGMENT_LENGTH - DIGEST_LENGTH - 1);
  return `${head}_${digest}`;
}

/** True when the string is a segment this module would produce. */
function isEnvironmentSegment(value) {
  return typeof value === "string" && value.length > 0 && environmentSegment(value) === value;
}

/**
 * The environment segment of an environment name, or null when the caller
 * named no environment at all.
 *
 * An empty name is the machines that belong to no group: they are an
 * environment of their own, not a member of every one.
 */
function environmentOf(environment) {
  if (environment === undefined || environment === null) return null;
  return environmentSegment(environment);
}

/**
 * The parts of a partition target, or null when the string is not one.
 *
 * `shared` is the environment layer; anything else must be a machine scope
 * key, so `prod@ip4_10_0_0_1` is a machine and `prod@shared` is the
 * environment itself.
 *
 * The environment must be a segment this module would produce. A target
 * arrives from the renderer as well as from the store, and a hand-written
 * `..@shared` must not name a directory outside the memory tree.
 */
function parseTarget(target) {
  if (typeof target !== "string" || !target) return null;
  const at = target.indexOf("@");
  if (at <= 0) return null;
  const environment = target.slice(0, at);
  const part = target.slice(at + 1);
  if (!environment || !part) return null;
  if (!isEnvironmentSegment(environment)) return null;
  if (part === SHARED_PART) return { environment, part, shared: true };
  if (!isScopeKey(part)) return null;
  return { environment, part, shared: false };
}

/** The target of an environment's shared partition. */
function environmentTarget(environment) {
  if (environment === undefined || environment === null) return null;
  return `${environmentSegment(environment)}@${SHARED_PART}`;
}

/**
 * The target of one machine inside one environment.
 *
 * A scope with no environment at all keeps the bare scope key: the
 * environment axis only engages when the renderer knows which environment it
 * is talking about, and a partition nobody has claimed stays where it is.
 */
function machineTarget(environment, scopeKey) {
  if (environment === undefined || environment === null) return scopeKey;
  return `${environmentSegment(environment)}@${scopeKey}`;
}

/** The environment a target belongs to, or null for the global layer. */
function targetEnvironment(target) {
  if (target === GLOBAL_TARGET) return null;
  const parsed = parseTarget(target);
  return parsed ? parsed.environment : null;
}

/** True when the string names a partition this store can write to. */
function isPartitionTarget(target) {
  if (target === GLOBAL_TARGET) return true;
  if (typeof target !== "string" || !target) return false;
  // A legacy machine partition is still a partition until it is claimed.
  if (isScopeKey(target)) return true;
  return parseTarget(target) !== null;
}

module.exports = {
  GLOBAL_TARGET,
  ENVIRONMENT_TARGET,
  SHARED_PART,
  UNGROUPED_ENVIRONMENT,
  environmentOf,
  environmentSegment,
  environmentTarget,
  isEnvironmentSegment,
  machineTarget,
  parseTarget,
  targetEnvironment,
  isPartitionTarget,
};

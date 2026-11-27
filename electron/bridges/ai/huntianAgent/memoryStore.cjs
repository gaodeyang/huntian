"use strict";

/**
 * Long-term memory store (huntianAgent.md §memory).
 *
 * Layout under `<root>/memory/`:
 *
 *   index.json                  routing table (scopes + host aliases), debounced atomic writes
 *   user/MEMORY.md              one-line index, budget 1375 chars
 *   user/memories/mem_*.md      entry files (frontmatter + body) — the source of truth
 *   user/history.ndjson
 *   hosts/<scopeKey>/…          same, plus meta.json (canonical value, source, superseded flag)
 *
 * Invariants:
 *  - MEMORY.md is derived data: regenerated from a scan of memories/ on every
 *    mutation. A corrupt or deleted index is rebuilt by the same scan.
 *  - All mutations run inside the per-directory write queue; entry files are
 *    the unit of persistence, index.json lands atomically (tmp + rename).
 *  - Secrets are redacted on WRITE; text that still looks secret afterwards
 *    is refused (redaction.cjs `scrubForStorage`).
 *  - The index budget is a hard gate: a propose that would push MEMORY.md
 *    over budget returns `index_full` and forces consolidation.
 */

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");

const { enqueueForDirectory, writeJsonAtomic, readJsonFile, appendNdjson } = require("./writeQueue.cjs");
const { scrubForStorage } = require("./redaction.cjs");
const { scoreEntry, matchesQuery, resolveScopeCandidates, rankEntries } = require("./recall.cjs");
const { isScopeKey } = require("./scopeKey.cjs");
const { mergeSettings } = require("./settings.cjs");

const KINDS = Object.freeze(["fact", "procedure", "preference", "feedback"]);
const MAX_BODY_CHARS = 500;
const MAX_DESCRIPTION_CHARS = 200;
const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const EXPIRED_DELETE_DELAY_MS = 30 * 86_400_000;
const LOW_VALUE_PRUNE_AGE_MS = 90 * 86_400_000;
const LOW_VALUE_CONFIDENCE = 0.3;
const INDEX_DEBOUNCE_MS = 500;
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// ---------------------------------------------------------------------------
// ULID + slug
// ---------------------------------------------------------------------------

function encodeTime(time, length) {
  const chars = new Array(length).fill("0");
  let value = time;
  for (let i = length - 1; i >= 0; i -= 1) {
    chars[i] = ULID_ALPHABET[value % 32];
    value = Math.floor(value / 32);
  }
  return chars.join("");
}

function encodeRandom(byteLength) {
  const bytes = randomBytes(byteLength);
  let bits = 0;
  let bitCount = 0;
  let out = "";
  for (const byte of bytes) {
    bits = (bits << 8) | byte;
    bitCount += 8;
    while (bitCount >= 5) {
      out += ULID_ALPHABET[(bits >>> (bitCount - 5)) & 31];
      bitCount -= 5;
    }
  }
  return out;
}

/** 26-char Crockford-base32 ULID: 48-bit ms timestamp + 80 bits of randomness. */
function ulid(time) {
  return encodeTime(time, 10) + encodeRandom(10);
}

/** Cosmetic filename suffix: ASCII word runs from the description, <= 24 chars. */
function slugFromDescription(description) {
  const words = String(description ?? "")
    .toLowerCase()
    .match(/[a-z0-9]+/gu);
  if (!words) return "";
  let slug = "";
  for (const word of words) {
    const candidate = slug ? `${slug}-${word}` : word;
    if (candidate.length > 24) break;
    slug = candidate;
  }
  return slug.slice(0, 24).replace(/-+$/u, "");
}

function entryFileName(id, description) {
  const slug = slugFromDescription(description);
  return slug ? `${id}-${slug}.md` : `${id}.md`;
}

// ---------------------------------------------------------------------------
// YAML-subset frontmatter (no dependency; the shape is fixed and small)
// ---------------------------------------------------------------------------

const NEEDS_QUOTING = /^[\s]|[\s]$|[:#[\]{},&*!|>'"%@`-]|^$/u;

function yamlScalar(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const text = String(value);
  return NEEDS_QUOTING.test(text) ? JSON.stringify(text) : text;
}

/** Splits a flow collection body on commas, respecting quoted spans. */
function splitFlow(text) {
  const out = [];
  let current = "";
  let quote = null;
  for (const ch of text) {
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function parseYamlScalar(text) {
  const value = String(text).trim();
  if (value === "" || value === "null" || value === "~") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/u.test(value)) return Number(value);
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    return splitFlow(value.slice(1, -1)).map((item) => parseYamlScalar(item));
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const map = {};
    for (const item of splitFlow(value.slice(1, -1))) {
      const colon = item.indexOf(":");
      if (colon === -1) continue;
      map[item.slice(0, colon).trim()] = parseYamlScalar(item.slice(colon + 1));
    }
    return map;
  }
  return value;
}

function serializeFlowSeq(items) {
  return `[${items.map((item) => yamlScalar(item)).join(", ")}]`;
}

function serializeFlowMap(map, keyOrder) {
  const parts = [];
  for (const key of keyOrder) {
    if (map[key] === undefined || map[key] === null) continue;
    parts.push(`${key}: ${yamlScalar(map[key])}`);
  }
  return `{ ${parts.join(", ")} }`;
}

/** Parses `---\n…\n---\n\nbody`; returns null when the frontmatter is missing. */
function parseEntryFile(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(text);
  if (!match) return null;
  const fm = {};
  const lines = match[1].split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s/u.test(line)) continue;
    const kv = /^([A-Za-z_][\w-]*):(.*)$/u.exec(line);
    if (!kv) continue;
    const rest = kv[2].trim();
    if (rest === "") {
      const block = {};
      while (i + 1 < lines.length && /^\s+\S/u.test(lines[i + 1])) {
        i += 1;
        const sub = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/u.exec(lines[i]);
        if (sub) block[sub[1]] = parseYamlScalar(sub[2]);
      }
      fm[kv[1]] = block;
      continue;
    }
    fm[kv[1]] = parseYamlScalar(rest);
  }
  const body = match[2].replace(/^\r?\n/u, "").replace(/\s+$/u, "");
  return { frontmatter: fm, body };
}

function serializeEntryFile(entry) {
  const lines = [];
  lines.push(`id: ${entry.id}`);
  lines.push("v: 1");
  lines.push(`kind: ${entry.kind}`);
  lines.push(`description: ${yamlScalar(entry.description)}`);
  lines.push(`confidence: ${entry.confidence}`);
  lines.push(`pinned: ${entry.pinned === true}`);
  lines.push(`rev: ${Number(entry.rev) || 1}`);
  if (entry.supersedes) lines.push(`supersedes: ${yamlScalar(entry.supersedes)}`);
  const tags = entry.tags ?? {};
  const tagKeys = ["hostIds", "hostnames", "capabilityIds"].filter(
    (key) => Array.isArray(tags[key]) && tags[key].length > 0,
  );
  if (tagKeys.length > 0) {
    lines.push("tags:");
    for (const key of tagKeys) lines.push(`  ${key}: ${serializeFlowSeq(tags[key])}`);
  }
  lines.push(`source: ${serializeFlowMap(entry.source ?? {}, ["agentId", "chatSessionId", "turnId", "at"])}`);
  lines.push(`hits: ${Number(entry.hits) || 0}`);
  if (entry.lastHitAt !== null && entry.lastHitAt !== undefined) lines.push(`lastHitAt: ${entry.lastHitAt}`);
  lines.push(`expiresAt: ${entry.expiresAt === null || entry.expiresAt === undefined ? "null" : entry.expiresAt}`);
  return `---\n${lines.join("\n")}\n---\n\n${entry.body}\n`;
}

function stringArray(value, max = 32) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string" && item.trim())
    .slice(0, max)
    .map((item) => item.trim().slice(0, 200));
}

/** Coerces parsed frontmatter + body into the canonical entry shape. */
function normalizeEntry(frontmatter, body, filename) {
  const fm = frontmatter ?? {};
  const tags = fm.tags && typeof fm.tags === "object" ? fm.tags : {};
  const source = fm.source && typeof fm.source === "object" ? fm.source : {};
  return {
    id: typeof fm.id === "string" ? fm.id : null,
    kind: KINDS.includes(fm.kind) ? fm.kind : "fact",
    description: typeof fm.description === "string" ? fm.description : "",
    confidence: typeof fm.confidence === "number" && Number.isFinite(fm.confidence) ? fm.confidence : 0.5,
    pinned: fm.pinned === true,
    rev: typeof fm.rev === "number" && Number.isFinite(fm.rev) ? fm.rev : 1,
    supersedes: typeof fm.supersedes === "string" && fm.supersedes ? fm.supersedes : null,
    tags: {
      hostIds: stringArray(tags.hostIds),
      hostnames: stringArray(tags.hostnames),
      capabilityIds: stringArray(tags.capabilityIds),
    },
    source: {
      agentId: typeof source.agentId === "string" ? source.agentId : "huntian",
      chatSessionId: typeof source.chatSessionId === "string" ? source.chatSessionId : undefined,
      turnId: typeof source.turnId === "string" ? source.turnId : undefined,
      at: typeof source.at === "number" && Number.isFinite(source.at) ? source.at : 0,
    },
    hits: typeof fm.hits === "number" && Number.isFinite(fm.hits) ? fm.hits : 0,
    lastHitAt: typeof fm.lastHitAt === "number" && Number.isFinite(fm.lastHitAt) ? fm.lastHitAt : null,
    expiresAt: typeof fm.expiresAt === "number" && Number.isFinite(fm.expiresAt) ? fm.expiresAt : null,
    body: typeof body === "string" ? body : "",
    filename,
  };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function normalizeBody(text) {
  return String(text ?? "").replace(/\r\n/gu, "\n").trim();
}

/** The dedup hash input: newline-normalized, whitespace-collapsed body. */
function contentHash(body) {
  const normalized = normalizeBody(body).replace(/\s+/gu, " ");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function isExpired(entry, now) {
  return typeof entry.expiresAt === "number" && entry.expiresAt < now;
}

function clampConfidence(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0.1, value));
}

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------

function createMemoryStore({ root, getSettings, clock = Date.now } = {}) {
  if (typeof root !== "string" || !root) throw new Error("memoryStore requires a root directory");
  const memoryDir = path.join(root, "memory");
  const userDir = path.join(memoryDir, "user");
  const hostsDir = path.join(memoryDir, "hosts");
  const indexFile = path.join(memoryDir, "index.json");
  const readSettings = typeof getSettings === "function" ? getSettings : async () => mergeSettings(undefined);

  // --- index.json: in-memory cache + debounced atomic flush ----------------

  let indexCache = null;
  let indexTimer = null;
  let indexFlushChain = Promise.resolve();

  function emptyIndex() {
    return { version: 1, updatedAt: 0, hosts: {}, scopes: {} };
  }

  function normalizeIndex(raw) {
    const index = emptyIndex();
    if (!raw || typeof raw !== "object") return index;
    if (raw.hosts && typeof raw.hosts === "object") index.hosts = raw.hosts;
    if (raw.scopes && typeof raw.scopes === "object") index.scopes = raw.scopes;
    index.updatedAt = Number(raw.updatedAt) || 0;
    return index;
  }

  function scheduleIndexFlush() {
    if (indexTimer !== null) return;
    indexTimer = setTimeout(() => {
      indexTimer = null;
      const snapshot = indexCache;
      indexFlushChain = indexFlushChain.then(async () => {
        if (snapshot !== null) await writeJsonAtomic(indexFile, snapshot);
      }, async () => {
        if (snapshot !== null) await writeJsonAtomic(indexFile, snapshot);
      }).catch(() => {});
    }, INDEX_DEBOUNCE_MS);
    indexTimer.unref?.();
  }

  async function flushIndex() {
    if (indexTimer !== null) {
      clearTimeout(indexTimer);
      indexTimer = null;
    }
    if (indexCache === null) return;
    await writeJsonAtomic(indexFile, indexCache);
  }

  async function loadIndex() {
    if (indexCache !== null) return indexCache;
    try {
      indexCache = normalizeIndex(await readJsonFile(indexFile));
    } catch {
      // Corrupt routing table: rebuild from the partitions on disk.
      indexCache = emptyIndex();
      await reindex();
    }
    return indexCache;
  }

  async function mutateIndex(fn) {
    const index = await loadIndex();
    fn(index);
    index.updatedAt = clock();
    scheduleIndexFlush();
    return index;
  }

  // --- partition plumbing ---------------------------------------------------

  function partitionDir(target) {
    return target === "user" ? userDir : path.join(hostsDir, target);
  }

  function isPartitionTarget(target) {
    return target === "user" || isScopeKey(target);
  }

  async function readMeta(dir) {
    return readJsonFile(path.join(dir, "meta.json"));
  }

  async function writeMeta(dir, meta) {
    await writeJsonAtomic(path.join(dir, "meta.json"), meta);
  }

  async function appendHistory(dir, record) {
    await appendNdjson(path.join(dir, "history.ndjson"), [{ at: clock(), ...record }]);
  }

  /** Reads and parses every entry file of a partition, sorted by id (ULID order). */
  async function readEntries(dir) {
    const memoriesDir = path.join(dir, "memories");
    let names;
    try {
      names = await fs.readdir(memoriesDir);
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
    const entries = [];
    for (const name of names.sort()) {
      if (!/^mem_.+\.md$/u.test(name)) continue;
      let text;
      try {
        text = await fs.readFile(path.join(memoriesDir, name), "utf8");
      } catch {
        continue; // unreadable file: skip, the next rebuild drops it from the index
      }
      const parsed = parseEntryFile(text);
      if (!parsed) continue; // corrupt frontmatter: skipped, never fatal
      const entry = normalizeEntry(parsed.frontmatter, parsed.body, name);
      if (entry.id) entries.push(entry);
    }
    return entries;
  }

  async function writeEntryFile(dir, entry) {
    await fs.mkdir(path.join(dir, "memories"), { recursive: true });
    const filePath = path.join(dir, "memories", entry.filename);
    await fs.writeFile(filePath, serializeEntryFile(entry), "utf8");
  }

  /** Ids replaced by a newer entry — derived from the entries themselves. */
  function supersededSetOf(entries) {
    const set = new Set();
    for (const entry of entries) {
      if (entry.supersedes) set.add(entry.supersedes);
    }
    return set;
  }

  function partitionHeading(target, meta) {
    if (target === "user") return "user";
    const canonical = meta?.canonical ?? target;
    const hostname = Array.isArray(meta?.hostnames) && meta.hostnames.length > 0 ? meta.hostnames[0] : null;
    return hostname ? `${canonical} (${hostname})` : String(canonical);
  }

  function indexLine(entry) {
    const slug = slugFromDescription(entry.description) || entry.id;
    const label = entry.description || entry.id;
    return `- [${slug}](memories/${entry.filename}) — [${entry.kind}] ${label} (${entry.confidence})`;
  }

  /** Full MEMORY.md text for the live entries (scan-derived, budget-checked). */
  function renderMemoryIndex(target, meta, entries, now) {
    const superseded = supersededSetOf(entries);
    const live = entries
      .filter((entry) => !superseded.has(entry.id) && !isExpired(entry, now))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const heading = partitionHeading(target, meta);
    const lines = [`# Memory index — ${heading}`, ""];
    for (const entry of live) lines.push(indexLine(entry));
    return { text: live.length > 0 ? `${lines.join("\n")}\n` : `${lines[0]}\n`, liveCount: live.length };
  }

  async function regenerateMemoryIndex(target, dir, entries, now) {
    const meta = target === "user" ? null : await readMeta(dir);
    const rendered = renderMemoryIndex(target, meta, entries, now);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "MEMORY.md"), rendered.text, "utf8");
    return rendered;
  }

  async function readMemoryIndexText(target, dir) {
    try {
      return await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") {
        // Derived file missing: rebuild from the entries.
        const entries = await readEntries(dir);
        const rendered = await regenerateMemoryIndex(target, dir, entries, clock());
        await appendHistory(dir, { op: "index-rebuild", id: null, actor: "runtime", summary: "MEMORY.md missing; rebuilt from memories/" });
        return rendered.text;
      }
      throw error;
    }
  }

  function touchScope(index, target, patch) {
    if (target === "user") return;
    const scope = index.scopes[target] ?? { kind: target.split("_")[0], canonical: null, hostnames: [], hostIds: [], entryCount: 0 };
    index.scopes[target] = { ...scope, ...patch };
  }

  async function ensureHostPartition(scope, { hostId, hostname } = {}) {
    const dir = partitionDir(scope.scopeKey);
    let meta = await readMeta(dir);
    if (!meta) {
      await fs.mkdir(dir, { recursive: true });
      meta = {
        scopeKey: scope.scopeKey,
        kind: scope.kind,
        canonical: scope.canonical ?? scope.serverIp ?? null,
        hostnames: hostname ? [hostname] : [],
        hostIds: hostId ? [hostId] : [],
        source: scope.source ?? null,
        createdAt: clock(),
        superseded: false,
        supersededAt: null,
      };
      await writeMeta(dir, meta);
    } else {
      let changed = false;
      if (hostname && !(meta.hostnames ?? []).includes(hostname)) {
        meta.hostnames = [...(meta.hostnames ?? []), hostname];
        changed = true;
      }
      if (hostId && !(meta.hostIds ?? []).includes(hostId)) {
        meta.hostIds = [...(meta.hostIds ?? []), hostId];
        changed = true;
      }
      if (changed) await writeMeta(dir, meta);
    }
    await mutateIndex((index) => {
      touchScope(index, scope.scopeKey, {
        kind: meta.kind,
        canonical: meta.canonical,
        hostnames: meta.hostnames ?? [],
        hostIds: meta.hostIds ?? [],
      });
    });
    return { dir, meta };
  }

  async function listHostPartitions() {
    let names;
    try {
      names = await fs.readdir(hostsDir);
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
    return names.filter((name) => isScopeKey(name));
  }

  // --- write protocol --------------------------------------------------------

  function validateProposal(input, now) {
    if (!KINDS.includes(input.kind)) {
      return { reason: "invalid_fields", message: `kind must be one of ${KINDS.join(", ")}` };
    }
    const description = typeof input.description === "string" ? input.description.replace(/\r?\n/gu, " ").trim() : "";
    if (!description) return { reason: "invalid_fields", message: "description is required (one line)" };
    if (description.length > MAX_DESCRIPTION_CHARS) {
      return { reason: "invalid_fields", message: `description must be <= ${MAX_DESCRIPTION_CHARS} chars` };
    }
    const body = normalizeBody(input.body);
    if (!body) return { reason: "invalid_fields", message: "body is required" };
    if (body.length > MAX_BODY_CHARS) {
      return { reason: "invalid_fields", message: `body must be <= ${MAX_BODY_CHARS} chars after trim` };
    }
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      const expiresAt = Number(input.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        return { reason: "invalid_fields", message: "expiresAt must be a future epoch-ms number or null" };
      }
    }
    return null;
  }

  /**
   * Step 3 of the write protocol: redact, then refuse whatever still looks
   * like a secret. Returns `{ description, body }` or a rejection.
   */
  function redactProposal(description, body) {
    const scrubbedBody = scrubForStorage(body);
    const scrubbedDescription = scrubForStorage(description);
    if (scrubbedBody.rejected || scrubbedDescription.rejected) {
      return { rejection: { reason: "secret_detected", message: "text still contains secret-like material after redaction; not stored" } };
    }
    return { description: scrubbedDescription.text, body: scrubbedBody.text };
  }

  /**
   * `memory_propose` persistence gate (steps 2–7; step 1 scope resolution
   * happens in the tool layer, which can see the turn's active hosts).
   *
   * @param {{ target?: 'user'|string, scope?: object, hostId?: string, hostLabel?: string,
   *           kind: string, description: string, body: string, confidence?: number,
   *           pinned?: boolean, tags?: object, supersedes?: string|null,
   *           expiresAt?: number|null, source?: object }} input
   * @returns {Promise<{accepted: true, id: string, target: string, deduped?: boolean}|{accepted: false, reason: string, message: string}>}
   */
  async function propose(input) {
    const now = clock();
    const target = input.target === "user" ? "user" : input.scope?.scopeKey ?? input.target;
    if (!isPartitionTarget(target)) {
      return { accepted: false, reason: "invalid_scope", message: "target must be 'user' or a valid scope key" };
    }
    if (target !== "user" && !input.scope && !(await readMeta(partitionDir(target)))) {
      return { accepted: false, reason: "invalid_scope", message: "a new host partition requires the resolved scope (scopeKey/kind/canonical/source)" };
    }

    const invalid = validateProposal(input, now);
    if (invalid) return { accepted: false, ...invalid };

    const redacted = redactProposal(String(input.description), normalizeBody(input.body));
    if (redacted.rejection) return { accepted: false, ...redacted.rejection };
    const { description, body } = redacted;
    if (body.length > MAX_BODY_CHARS) {
      return { accepted: false, reason: "invalid_fields", message: `body exceeds ${MAX_BODY_CHARS} chars after redaction` };
    }

    const dir = partitionDir(target);
    return enqueueForDirectory(dir, async () => {
      if (target !== "user" && input.scope) {
        await ensureHostPartition(input.scope, { hostId: input.hostId, hostname: input.scope.hostname });
      }
      const entries = await readEntries(dir);

      // Step 4a: explicit supersede target must exist in this partition.
      const supersedes = typeof input.supersedes === "string" && input.supersedes ? input.supersedes : null;
      if (supersedes && !entries.some((entry) => entry.id === supersedes)) {
        return { accepted: false, reason: "invalid_fields", message: `supersedes references unknown entry ${supersedes}` };
      }

      // Step 4b: 24 h content-hash dedup against live entries.
      const superseded = supersededSetOf(entries);
      const hash = contentHash(body);
      for (const entry of entries) {
        if (superseded.has(entry.id)) continue;
        if (Math.abs((entry.source.at || 0) - now) > DEDUP_WINDOW_MS) continue;
        if (contentHash(entry.body) === hash) {
          return { accepted: true, id: entry.id, target, deduped: true };
        }
      }

      const id = `mem_${ulid(now)}`;
      const entry = {
        id,
        kind: input.kind,
        description,
        body,
        confidence: clampConfidence(input.confidence),
        pinned: input.pinned === true,
        rev: 1,
        supersedes,
        tags: {
          hostIds: stringArray(input.tags?.hostIds),
          hostnames: stringArray(input.tags?.hostnames),
          capabilityIds: stringArray(input.tags?.capabilityIds),
        },
        source: {
          agentId: typeof input.source?.agentId === "string" ? input.source.agentId : "huntian",
          chatSessionId: typeof input.source?.chatSessionId === "string" ? input.source.chatSessionId : undefined,
          turnId: typeof input.source?.turnId === "string" ? input.source.turnId : undefined,
          at: Number(input.source?.at) || now,
        },
        hits: 0,
        lastHitAt: null,
        expiresAt: input.expiresAt === undefined ? null : Number(input.expiresAt),
        filename: entryFileName(id, description),
      };

      // Step 5: budget gate — the regenerated MEMORY.md must still fit.
      const settings = mergeSettings(await readSettings());
      const budget = target === "user" ? settings.memory.userIndexBudget : settings.memory.hostIndexBudget;
      const meta = target === "user" ? null : await readMeta(dir);
      const projected = renderMemoryIndex(target, meta, [...entries, entry], now);
      if (projected.text.length > budget) {
        return {
          accepted: false,
          reason: "index_full",
          message: `adding this entry would push MEMORY.md to ${projected.text.length} chars (budget ${budget}). Consolidate first: supersede or merge stale entries (memory_update with supersedes), or ask the user to prune.`,
        };
      }

      // Step 6: write entry, regenerate the derived index, update routing.
      await writeEntryFile(dir, entry);
      await regenerateMemoryIndex(target, dir, [...entries, entry], now);
      await mutateIndex((index) => {
        touchScope(index, target, { entryCount: projected.liveCount, lastWrittenAt: now });
        if (target !== "user" && input.hostId) {
          const record = index.hosts[input.hostId];
          if (record && record.scopeKey !== target && !record.previousScopeKeys?.includes(record.scopeKey)) {
            index.hosts[input.hostId] = {
              ...record,
              scopeKey: target,
              previousScopeKeys: [...(record.previousScopeKeys ?? []), record.scopeKey],
            };
          } else if (!record) {
            index.hosts[input.hostId] = {
              hostLabel: input.hostLabel ?? null,
              scopeKey: target,
              serverIp: input.scope?.serverIp ?? input.scope?.canonical ?? null,
              source: input.scope?.source ?? null,
              resolvedAt: now,
              previousScopeKeys: [],
            };
          }
        }
      });

      // Step 7: history.
      await appendHistory(dir, {
        op: supersedes ? "supersede" : "propose",
        id,
        actor: "agent",
        summary: `[${entry.kind}] ${description}${supersedes ? ` (supersedes ${supersedes})` : ""}`,
      });

      return { accepted: true, id, target };
    });
  }

  async function findEntryLocation(id) {
    const targets = ["user", ...(await listHostPartitions())];
    for (const target of targets) {
      const dir = partitionDir(target);
      const entries = await readEntries(dir);
      const entry = entries.find((candidate) => candidate.id === id);
      if (entry) return { target, dir, entry, entries };
    }
    return null;
  }

  /**
   * `memory_update`: rewrite the file in place, bump `rev`, regenerate the
   * index, append `op: update`. Same redaction gate as propose.
   */
  async function update(input) {
    const now = clock();
    if (typeof input?.id !== "string" || !input.id) {
      return { accepted: false, reason: "invalid_fields", message: "id is required" };
    }
    const located = input.target && isPartitionTarget(input.target)
      ? await (async () => {
        const dir = partitionDir(input.target);
        const entries = await readEntries(dir);
        const entry = entries.find((candidate) => candidate.id === input.id);
        return entry ? { target: input.target, dir, entry, entries } : null;
      })()
      : await findEntryLocation(input.id);
    if (!located) return { accepted: false, reason: "unknown_entry", message: `no entry with id ${input.id}` };

    const { target, dir, entry, entries } = located;
    const nextDescription = input.description !== undefined ? String(input.description).replace(/\r?\n/gu, " ").trim() : entry.description;
    const nextBody = input.body !== undefined ? normalizeBody(input.body) : entry.body;
    if (!nextDescription || nextDescription.length > MAX_DESCRIPTION_CHARS) {
      return { accepted: false, reason: "invalid_fields", message: "description must be a non-empty single line <= 200 chars" };
    }
    if (!nextBody || nextBody.length > MAX_BODY_CHARS) {
      return { accepted: false, reason: "invalid_fields", message: `body must be 1-${MAX_BODY_CHARS} chars` };
    }
    const redacted = redactProposal(nextDescription, nextBody);
    if (redacted.rejection) return { accepted: false, ...redacted.rejection };

    return enqueueForDirectory(dir, async () => {
      const superseded = supersededSetOf(entries);
      if (input.supersedes !== undefined) {
        const supersedes = typeof input.supersedes === "string" && input.supersedes ? input.supersedes : null;
        if (supersedes && supersedes !== entry.id && !entries.some((candidate) => candidate.id === supersedes)) {
          return { accepted: false, reason: "invalid_fields", message: `supersedes references unknown entry ${supersedes}` };
        }
        entry.supersedes = supersedes;
        if (supersedes) superseded.add(supersedes);
      }
      entry.description = redacted.description;
      entry.body = redacted.body;
      if (input.kind !== undefined) {
        if (!KINDS.includes(input.kind)) return { accepted: false, reason: "invalid_fields", message: `kind must be one of ${KINDS.join(", ")}` };
        entry.kind = input.kind;
      }
      if (input.confidence !== undefined) entry.confidence = clampConfidence(input.confidence);
      if (input.pinned !== undefined) entry.pinned = input.pinned === true;
      if (input.expiresAt !== undefined) {
        if (input.expiresAt !== null && (!Number.isFinite(Number(input.expiresAt)) || Number(input.expiresAt) <= now)) {
          return { accepted: false, reason: "invalid_fields", message: "expiresAt must be a future epoch-ms number or null" };
        }
        entry.expiresAt = input.expiresAt === null ? null : Number(input.expiresAt);
      }
      if (input.tags !== undefined) {
        entry.tags = {
          hostIds: stringArray(input.tags?.hostIds),
          hostnames: stringArray(input.tags?.hostnames),
          capabilityIds: stringArray(input.tags?.capabilityIds),
        };
      }
      entry.rev = (Number(entry.rev) || 1) + 1;

      const settings = mergeSettings(await readSettings());
      const budget = target === "user" ? settings.memory.userIndexBudget : settings.memory.hostIndexBudget;
      const meta = target === "user" ? null : await readMeta(dir);
      const projected = renderMemoryIndex(target, meta, entries, now);
      if (projected.text.length > budget) {
        return { accepted: false, reason: "index_full", message: `updated entry would push MEMORY.md over budget (${budget} chars); shorten it or consolidate` };
      }

      await writeEntryFile(dir, entry);
      await regenerateMemoryIndex(target, dir, entries, now);
      await mutateIndex((index) => {
        touchScope(index, target, { entryCount: projected.liveCount, lastWrittenAt: now });
      });
      await appendHistory(dir, {
        op: entry.supersedes && input.supersedes !== undefined ? "supersede" : "update",
        id: entry.id,
        actor: input.actor === "user" ? "user" : "agent",
        summary: `rev ${entry.rev}: ${entry.description}`,
      });
      return { accepted: true, id: entry.id, target, rev: entry.rev };
    });
  }

  /** Human-only deletion (Settings UI): removes the file, regenerates the index. */
  async function remove({ id, target, actor = "user" }) {
    const located = target && isPartitionTarget(target)
      ? await (async () => {
        const dir = partitionDir(target);
        const entries = await readEntries(dir);
        const entry = entries.find((candidate) => candidate.id === id);
        return entry ? { target, dir, entry, entries } : null;
      })()
      : await findEntryLocation(id);
    if (!located) return { ok: false, reason: "unknown_entry", message: `no entry with id ${id}` };
    const { target: partition, dir, entries } = located;
    return enqueueForDirectory(dir, async () => {
      const remaining = entries.filter((entry) => entry.id !== id);
      await fs.rm(path.join(dir, "memories", located.entry.filename), { force: true });
      const rendered = await regenerateMemoryIndex(partition, dir, remaining, clock());
      await mutateIndex((index) => {
        touchScope(index, partition, { entryCount: rendered.liveCount, lastWrittenAt: clock() });
      });
      await appendHistory(dir, { op: "delete", id, actor, summary: located.entry.description });
      return { ok: true, id, target: partition };
    });
  }

  /** "Clear all memory for this machine" (Settings UI). */
  async function clearPartition(target) {
    if (!isPartitionTarget(target)) return { ok: false, reason: "invalid_scope", message: "unknown partition" };
    const dir = partitionDir(target);
    return enqueueForDirectory(dir, async () => {
      const entries = await readEntries(dir);
      await fs.rm(path.join(dir, "memories"), { recursive: true, force: true });
      await regenerateMemoryIndex(target, dir, [], clock());
      await mutateIndex((index) => {
        touchScope(index, target, { entryCount: 0, lastWrittenAt: clock() });
      });
      await appendHistory(dir, { op: "delete", id: "*", actor: "user", summary: `cleared partition (${entries.length} entries)` });
      return { ok: true, removed: entries.length };
    });
  }

  // --- reads -----------------------------------------------------------------

  async function turnContextFromIndex(index, { serverIp, hostname, hostId }) {
    const hostIds = new Set(hostId ? [hostId] : []);
    const hostnames = new Set(hostname ? [String(hostname).toLowerCase()] : []);
    for (const candidate of resolveScopeCandidates(index, { serverIp, hostname, hostId })) {
      const scope = index.scopes[candidate.scopeKey];
      for (const id of scope?.hostIds ?? []) hostIds.add(id);
      for (const name of scope?.hostnames ?? []) hostnames.add(String(name).toLowerCase());
    }
    return { hostIds: [...hostIds], hostnames: [...hostnames] };
  }

  /**
   * `memory_recall(query | id, scope?)`: three-way lookup + relevance score.
   * Returned live entries get hits/lastHitAt bumped; superseded hits freeze.
   */
  async function recall({ query, id, serverIp, hostname, hostId, topN, now } = {}) {
    const at = Number(now) || clock();
    const settings = mergeSettings(await readSettings());

    if (typeof id === "string" && id) {
      const located = await findEntryLocation(id);
      if (!located) return { entries: [], reason: "unknown_entry" };
      const superseded = supersededSetOf(located.entries).has(id);
      await touchHits(located, at, superseded);
      await markRead(located.target, at);
      return {
        entries: [{ ...located.entry, target: located.target, match: located.target === "user" ? "user" : "host-id", score: null, superseded }],
      };
    }

    const index = await loadIndex();
    const candidates = resolveScopeCandidates(index, { serverIp, hostname, hostId });
    const context = await turnContextFromIndex(index, { serverIp, hostname, hostId });
    const limit = Number(topN) > 0 ? Number(topN) : settings.memory.recallTopN;

    const scored = [];
    const partitions = [];
    const userEntries = await readEntries(userDir);
    partitions.push({ target: "user", dir: userDir, entries: userEntries, match: "user" });
    for (const candidate of candidates) {
      const dir = partitionDir(candidate.scopeKey);
      partitions.push({ target: candidate.scopeKey, dir, entries: await readEntries(dir), match: candidate.match });
    }

    for (const partition of partitions) {
      const superseded = supersededSetOf(partition.entries);
      for (const entry of partition.entries) {
        if (!matchesQuery(entry, query)) continue;
        const score = scoreEntry(
          { ...entry, superseded: superseded.has(entry.id) },
          { match: partition.match, now: at, context },
        );
        scored.push({ entry, score, target: partition.target, match: partition.match, superseded: superseded.has(entry.id), dir: partition.dir, allEntries: partition.entries });
      }
    }

    const ranked = rankEntries(scored.map((item) => ({ score: item.score, entry: item.entry, item })))
      .slice(0, limit)
      .map((rankedItem) => rankedItem.item);

    for (const hit of ranked) {
      await touchHits({ target: hit.target, dir: hit.dir, entry: hit.entry, entries: hit.allEntries }, at, hit.superseded || isExpired(hit.entry, at));
    }
    for (const target of new Set(ranked.map((hit) => hit.target))) await markRead(target, at);

    return {
      entries: ranked.map((hit) => ({ ...hit.entry, target: hit.target, match: hit.match, score: hit.score, superseded: hit.superseded })),
    };
  }

  async function touchHits(located, at, frozen) {
    if (frozen) return;
    const { dir, entry } = located;
    const next = { ...entry, hits: (Number(entry.hits) || 0) + 1, lastHitAt: at };
    await enqueueForDirectory(dir, async () => {
      try {
        await writeEntryFile(dir, next);
      } catch {
        // A lost hit counter is cosmetic; recall must not fail on it.
      }
    });
    entry.hits = next.hits;
    entry.lastHitAt = next.lastHitAt;
  }

  async function markRead(target, at) {
    await mutateIndex((index) => {
      if (target !== "user" && index.scopes[target]) index.scopes[target].lastReadAt = at;
    });
  }

  /**
   * The middleware injection source: user MEMORY.md always, plus the best
   * host partition for the turn's target. Returns raw texts + headings.
   */
  async function readInjection({ serverIp, hostname, hostId, now } = {}) {
    const at = Number(now) || clock();
    const index = await loadIndex();
    const candidates = resolveScopeCandidates(index, { serverIp, hostname, hostId });

    const userText = await readMemoryIndexText("user", userDir);
    let host = null;
    if (candidates.length > 0) {
      const best = candidates[0];
      const dir = partitionDir(best.scopeKey);
      const text = await readMemoryIndexText(best.scopeKey, dir);
      const meta = await readMeta(dir);
      host = { scopeKey: best.scopeKey, match: best.match, heading: partitionHeading(best.scopeKey, meta), text };
      await markRead(best.scopeKey, at);
    }
    return { user: { heading: "user", text: userText }, host };
  }

  /** Settings-UI listing: frontmatter + body per partition. */
  async function list(target) {
    const now = clock();
    const targets = target && isPartitionTarget(target) ? [target] : ["user", ...(await listHostPartitions())];
    const out = [];
    for (const partition of targets) {
      const dir = partitionDir(partition);
      const entries = await readEntries(dir);
      const superseded = supersededSetOf(entries);
      const meta = partition === "user" ? null : await readMeta(dir);
      out.push({
        target: partition,
        heading: partitionHeading(partition, meta),
        meta,
        entries: entries.map((entry) => ({
          ...entry,
          superseded: superseded.has(entry.id),
          expired: isExpired(entry, now),
        })),
      });
    }
    return out;
  }

  // --- host binding ----------------------------------------------------------

  /**
   * Maintains the routing table when a turn binds a host to a resolved scope:
   * alias bookkeeping, and the DHCP/re-IP handover (old scopeKey moves to
   * `previousScopeKeys`, its meta.json is marked superseded).
   */
  async function bindHost({ hostId, hostLabel, scope, hostname }) {
    if (!hostId || !scope?.scopeKey || !isScopeKey(scope.scopeKey)) {
      return { ok: false, reason: "invalid_scope", message: "bindHost requires hostId and a resolved scope" };
    }
    const { meta } = await ensureHostPartition(scope, { hostId, hostname: hostname ?? scope.hostname });
    await mutateIndex((index) => {
      const record = index.hosts[hostId];
      if (record && record.scopeKey !== scope.scopeKey) {
        const previous = [...new Set([...(record.previousScopeKeys ?? []), record.scopeKey])].filter((key) => key !== scope.scopeKey);
        index.hosts[hostId] = {
          ...record,
          hostLabel: hostLabel ?? record.hostLabel ?? null,
          scopeKey: scope.scopeKey,
          serverIp: scope.serverIp ?? scope.canonical ?? record.serverIp ?? null,
          source: scope.source ?? record.source ?? null,
          resolvedAt: scope.resolvedAt ?? clock(),
          previousScopeKeys: previous,
        };
        void markPartitionSuperseded(record.scopeKey);
      } else if (!record) {
        index.hosts[hostId] = {
          hostLabel: hostLabel ?? null,
          scopeKey: scope.scopeKey,
          serverIp: scope.serverIp ?? scope.canonical ?? null,
          source: scope.source ?? null,
          resolvedAt: scope.resolvedAt ?? clock(),
          previousScopeKeys: [],
        };
      }
      touchScope(index, scope.scopeKey, {
        kind: meta.kind,
        canonical: meta.canonical,
        hostnames: meta.hostnames ?? [],
        hostIds: meta.hostIds ?? [],
      });
    });
    await flushIndex();
    return { ok: true, scopeKey: scope.scopeKey };
  }

  async function markPartitionSuperseded(scopeKey) {
    if (!isScopeKey(scopeKey)) return;
    const dir = partitionDir(scopeKey);
    await enqueueForDirectory(dir, async () => {
      const meta = await readMeta(dir);
      if (!meta || meta.superseded === true) return;
      await writeMeta(dir, { ...meta, superseded: true, supersededAt: clock() });
    });
  }

  /** A host entry was deleted from the app: drop the alias, keep the partition. */
  async function unbindHost(hostId) {
    await mutateIndex((index) => {
      delete index.hosts[hostId];
      for (const scope of Object.values(index.scopes)) {
        if (Array.isArray(scope.hostIds)) scope.hostIds = scope.hostIds.filter((id) => id !== hostId);
      }
    });
    await flushIndex();
    return { ok: true };
  }

  // --- lifecycle -------------------------------------------------------------

  /**
   * Retention sweep (huntianAgent.md §lifecycle):
   *  - expired entries leave the index; their files are deleted 30 days later;
   *  - never-hit, low-confidence (> 90 d) entries are pruned unless pinned.
   */
  async function prune() {
    const now = clock();
    const targets = ["user", ...(await listHostPartitions())];
    const removed = [];
    for (const target of targets) {
      const dir = partitionDir(target);
      // eslint-disable-next-line no-await-in-loop -- partitions are few; keep the sweep sequential
      const result = await enqueueForDirectory(dir, async () => {
        const entries = await readEntries(dir);
        if (entries.length === 0) return [];
        const keep = [];
        const deleted = [];
        for (const entry of entries) {
          const expiredAt = typeof entry.expiresAt === "number" ? entry.expiresAt : null;
          const longExpired = expiredAt !== null && now > expiredAt + EXPIRED_DELETE_DELAY_MS;
          const lowValue = !entry.pinned
            && (Number(entry.hits) || 0) === 0
            && entry.confidence < LOW_VALUE_CONFIDENCE
            && entry.source.at > 0
            && now - entry.source.at > LOW_VALUE_PRUNE_AGE_MS;
          if (longExpired || lowValue) {
            deleted.push({ entry, reason: longExpired ? "expired" : "low-value" });
          } else {
            keep.push(entry);
          }
        }
        for (const { entry } of deleted) {
          await fs.rm(path.join(dir, "memories", entry.filename), { force: true });
        }
        // Regenerate even when nothing was deleted: freshly-expired entries
        // must leave MEMORY.md without waiting for the next mutation.
        const rendered = await regenerateMemoryIndex(target, dir, keep, now);
        await mutateIndex((index) => {
          touchScope(index, target, { entryCount: rendered.liveCount, lastWrittenAt: now });
        });
        for (const { entry, reason } of deleted) {
          await appendHistory(dir, { op: "prune", id: entry.id, actor: "runtime", summary: `${reason}: ${entry.description}` });
        }
        return deleted.map(({ entry, reason }) => ({ id: entry.id, target, reason }));
      });
      removed.push(...result);
    }
    if (removed.length > 0) await flushIndex();
    return { pruned: removed };
  }

  /**
   * Rebuilds index.json scopes and every MEMORY.md from what is on disk —
   * the recovery move for a corrupt routing table or a hand-edited tree.
   */
  async function reindex() {
    const now = clock();
    const index = indexCache ?? emptyIndex();
    const scopes = {};
    const targets = ["user", ...(await listHostPartitions())];
    for (const target of targets) {
      const dir = partitionDir(target);
      // eslint-disable-next-line no-await-in-loop -- sequential by design (few partitions)
      const entries = await readEntries(dir);
      // eslint-disable-next-line no-await-in-loop
      const rendered = await regenerateMemoryIndex(target, dir, entries, now);
      // eslint-disable-next-line no-await-in-loop
      await appendHistory(dir, { op: "index-rebuild", id: null, actor: "runtime", summary: `${rendered.liveCount} live entries` });
      if (target === "user") continue;
      // eslint-disable-next-line no-await-in-loop
      const meta = await readMeta(dir);
      const previous = index.scopes[target];
      scopes[target] = {
        kind: meta?.kind ?? previous?.kind ?? target.split("_")[0],
        canonical: meta?.canonical ?? previous?.canonical ?? null,
        hostnames: meta?.hostnames ?? previous?.hostnames ?? [],
        hostIds: meta?.hostIds ?? previous?.hostIds ?? [],
        entryCount: rendered.liveCount,
        lastWrittenAt: previous?.lastWrittenAt ?? now,
        lastReadAt: previous?.lastReadAt ?? null,
      };
    }
    index.scopes = scopes;
    index.updatedAt = now;
    indexCache = index;
    await flushIndex();
    return index;
  }

  async function getIndex() {
    return loadIndex();
  }

  return {
    propose,
    update,
    remove,
    clearPartition,
    recall,
    readInjection,
    list,
    bindHost,
    unbindHost,
    prune,
    reindex,
    getIndex,
    flushIndex,
    memoryDir,
  };
}

module.exports = {
  createMemoryStore,
  // exported for tests and the export bundle
  parseEntryFile,
  serializeEntryFile,
  normalizeEntry,
  contentHash,
  ulid,
  slugFromDescription,
  entryFileName,
  KINDS,
  MAX_BODY_CHARS,
  DEDUP_WINDOW_MS,
};

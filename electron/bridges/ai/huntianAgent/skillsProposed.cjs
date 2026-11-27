"use strict";

/**
 * skills/_proposed/ — the agent's skill inbox (huntianAgent.md §skills
 * boundary table). Rules:
 *  - skill_propose writes `skills/_proposed/<slug>/SKILL.md` stamped with
 *    `proposedAt: <ms>` frontmatter;
 *  - proposed skills NEVER execute and are NEVER injected into a prompt —
 *    publishing is a human act (moving the folder up one level, done here
 *    only through the explicit settings-UI `publish` call);
 *  - proposals expire after 30 days;
 *  - content passes the redaction funnel: a proposal that still looks like
 *    it carries a secret afterwards is REFUSED, not stored.
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const { enqueueForDirectory, writeTextAtomic } = require("./writeQueue.cjs");
const { scrubForStorage } = require("./redaction.cjs");

const PROPOSED_DIR_NAME = "_proposed";
const SKILL_FILE_NAME = "SKILL.md";
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const PROPOSED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PROPOSAL_BYTES = 24 * 1024; // mirrors userSkills MAX_SKILL_BYTES

function stripQuotes(value) {
  const trimmed = String(value ?? "").trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Same minimal `key: value` frontmatter the userSkills scanner understands. */
function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(content);
  if (!match) return { attributes: {}, body: content, hasFrontmatter: false };
  const attributes = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    attributes[line.slice(0, colonIndex).trim()] = stripQuotes(line.slice(colonIndex + 1));
  }
  return { attributes, body: content.slice(match[0].length), hasFrontmatter: true };
}

/**
 * Stamps (or replaces) `proposedAt` in the frontmatter. Content without
 * frontmatter gets a minimal block prepended — the file must stay parseable
 * by the same scanner that reads published skills.
 */
function stampProposedAt(content, proposedAt) {
  const parsed = parseFrontmatter(content);
  if (!parsed.hasFrontmatter) {
    return `---\nproposedAt: ${proposedAt}\n---\n\n${content.trimStart()}`;
  }
  const lines = [];
  let seen = false;
  const headerEnd = content.indexOf("\n---", 3);
  const header = content.slice(0, headerEnd);
  for (const rawLine of header.split(/\r?\n/)) {
    if (/^\s*proposedAt\s*:/u.test(rawLine)) {
      lines.push(`proposedAt: ${proposedAt}`);
      seen = true;
    } else {
      lines.push(rawLine);
    }
  }
  if (!seen) lines.splice(1, 0, `proposedAt: ${proposedAt}`);
  return lines.join("\n") + content.slice(headerEnd);
}

function createSkillsProposedStore({ root, clock = Date.now }) {
  const skillsDir = path.join(root, "skills");
  const proposedDir = path.join(skillsDir, PROPOSED_DIR_NAME);

  function proposalDir(slug) {
    return path.join(proposedDir, slug);
  }

  async function exists(target) {
    try {
      await fs.access(target);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Stores an agent-proposed skill.
   * @returns {Promise<{accepted: true, slug: string}|{accepted: false, reason: string, message: string}>}
   */
  async function propose({ slug, content, name, description }) {
    if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) {
      return { accepted: false, reason: "invalid_fields", message: "slug must match ^[a-z0-9][a-z0-9_-]{0,63}$" };
    }
    if (typeof content !== "string" || !content.trim()) {
      return { accepted: false, reason: "invalid_fields", message: "content must be a non-empty string" };
    }

    let stored = content;
    if (typeof name === "string" && name.trim()) {
      stored = ensureFrontmatterField(stored, "name", name.trim());
    }
    if (typeof description === "string" && description.trim()) {
      stored = ensureFrontmatterField(stored, "description", description.trim());
    }

    const { text: scrubbed, rejected } = scrubForStorage(stored);
    if (rejected) {
      return { accepted: false, reason: "secret_detected", message: "proposal still contains secret-like material after redaction; refused" };
    }
    if (Buffer.byteLength(scrubbed, "utf8") > MAX_PROPOSAL_BYTES) {
      return { accepted: false, reason: "too_large", message: `proposal exceeds ${MAX_PROPOSAL_BYTES} bytes` };
    }

    const proposedAt = clock();
    const stamped = stampProposedAt(scrubbed, proposedAt);
    const file = path.join(proposalDir(slug), SKILL_FILE_NAME);
    await enqueueForDirectory(proposedDir, () => writeTextAtomic(file, stamped));
    return { accepted: true, slug, proposedAt };
  }

  function ensureFrontmatterField(content, key, value) {
    const parsed = parseFrontmatter(content);
    const quoted = JSON.stringify(value);
    if (!parsed.hasFrontmatter) {
      return `---\n${key}: ${quoted}\n---\n\n${content.trimStart()}`;
    }
    const headerEnd = content.indexOf("\n---", 3);
    const header = content.slice(0, headerEnd);
    const pattern = new RegExp(`^\\s*${key}\\s*:`, "u");
    let seen = false;
    const lines = header.split(/\r?\n/).map((line) => {
      if (pattern.test(line)) {
        seen = true;
        return `${key}: ${quoted}`;
      }
      return line;
    });
    if (!seen) lines.splice(1, 0, `${key}: ${quoted}`);
    return lines.join("\n") + content.slice(headerEnd);
  }

  /** All current proposals with their expiry flag. */
  async function list({ now = clock() } = {}) {
    let dirents;
    try {
      dirents = await fs.readdir(proposedDir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
    const proposals = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const file = path.join(proposedDir, dirent.name, SKILL_FILE_NAME);
      let raw;
      try {
        raw = await fs.readFile(file, "utf8");
      } catch {
        continue; // folder without a SKILL.md: ignore
      }
      const { attributes } = parseFrontmatter(raw);
      let proposedAt = Number(attributes.proposedAt);
      if (!Number.isFinite(proposedAt) || proposedAt <= 0) {
        proposedAt = (await fs.stat(file)).mtimeMs; // hand-edited file: fall back to mtime
      }
      proposals.push({
        slug: dirent.name,
        name: attributes.name || dirent.name,
        description: attributes.description || "",
        proposedAt,
        expired: now - proposedAt > PROPOSED_TTL_MS,
      });
    }
    proposals.sort((a, b) => b.proposedAt - a.proposedAt);
    return proposals;
  }

  /** Human act (settings UI): move `_proposed/<slug>` up to `skills/<slug>`. */
  async function publish(slug) {
    if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) {
      return { published: false, reason: "invalid_fields", message: "invalid slug" };
    }
    const source = proposalDir(slug);
    const target = path.join(skillsDir, slug);
    if (!(await exists(source))) {
      return { published: false, reason: "not_found", message: `no proposal named ${slug}` };
    }
    if (await exists(target)) {
      return { published: false, reason: "exists", message: `skill ${slug} already exists; rename or delete it first` };
    }
    await enqueueForDirectory(skillsDir, async () => {
      await fs.mkdir(skillsDir, { recursive: true });
      await fs.rename(source, target);
    });
    return { published: true, slug };
  }

  /** Human act (settings UI): throw the proposal away. */
  async function dismiss(slug) {
    if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) {
      return { dismissed: false, reason: "invalid_fields", message: "invalid slug" };
    }
    const source = proposalDir(slug);
    if (!(await exists(source))) {
      return { dismissed: false, reason: "not_found", message: `no proposal named ${slug}` };
    }
    await enqueueForDirectory(proposedDir, () => fs.rm(source, { recursive: true, force: true }));
    return { dismissed: true, slug };
  }

  /** Drops proposals older than the TTL. Returns the pruned slugs. */
  async function pruneExpired({ now = clock() } = {}) {
    const proposals = await list({ now });
    const pruned = [];
    for (const proposal of proposals) {
      if (!proposal.expired) continue;
      await fs.rm(proposalDir(proposal.slug), { recursive: true, force: true });
      pruned.push(proposal.slug);
    }
    return pruned;
  }

  return { propose, list, publish, dismiss, pruneExpired, proposedDir, skillsDir };
}

module.exports = {
  createSkillsProposedStore,
  stampProposedAt,
  parseFrontmatter,
  SLUG_PATTERN,
  PROPOSED_TTL_MS,
  PROPOSED_DIR_NAME,
  MAX_PROPOSAL_BYTES,
};

"use strict";

/**
 * Migration #1 — `skills-import` (huntianAgent.md §skills, spec.md §11
 * `migrations.test.ts`): copy the legacy `<userData>/Skills/` directory into
 * `HuntianAgent/skills/`, one time, manifest-keyed.
 *
 * The legacy directory is COPIED, never moved — it survives as the user's
 * backup in case the import needs to be redone by hand. Slugs that already
 * exist under HuntianAgent/skills/ win (a re-run after a manual edit must
 * not clobber newer work), and `_proposed` is never imported (it is the
 * agent's inbox, not a human skill).
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const MIGRATION_NAME = "skills-import";
const MIGRATION_VERSION = 1;

const PROPOSED_DIR = "_proposed";

async function copyDirectory(source, target) {
  await fs.mkdir(target, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  let copied = 0;
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isSymbolicLink()) continue; // symlinks could escape the skills dir
    if (entry.isDirectory()) {
      copied += await copyDirectory(sourcePath, targetPath);
    } else {
      await fs.copyFile(sourcePath, targetPath);
      copied += 1;
    }
  }
  return copied;
}

/**
 * @param {{root: string, legacySkillsDir?: string}} context
 * @returns {Promise<{imported: number, skipped: string[], sourceDir: string}>}
 */
async function run({ root, legacySkillsDir }) {
  const sourceDir = legacySkillsDir ?? path.join(path.dirname(root), "Skills");
  let dirents;
  try {
    dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { imported: 0, skipped: [], sourceDir }; // no legacy skills — nothing to do
    }
    throw error;
  }

  const targetDir = path.join(root, "skills");
  await fs.mkdir(targetDir, { recursive: true });

  let imported = 0;
  const skipped = [];
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) {
      skipped.push(dirent.name);
      continue;
    }
    if (dirent.name === PROPOSED_DIR) {
      skipped.push(dirent.name);
      continue;
    }
    const sourcePath = path.join(sourceDir, dirent.name);
    const targetPath = path.join(targetDir, dirent.name);
    if (await exists(targetPath)) {
      skipped.push(dirent.name); // existing slug wins; manual edits are never clobbered
      continue;
    }
    if (dirent.isDirectory()) {
      imported += await copyDirectory(sourcePath, targetPath);
    } else {
      await fs.copyFile(sourcePath, targetPath);
      imported += 1;
    }
  }
  return { imported, skipped, sourceDir };
}

async function exists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

const skillsImportMigration = { name: MIGRATION_NAME, version: MIGRATION_VERSION, run };

module.exports = { skillsImportMigration, MIGRATION_NAME, MIGRATION_VERSION, run };

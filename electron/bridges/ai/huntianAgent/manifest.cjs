"use strict";

/**
 * manifest.json — the layout-migration ledger (huntianAgent.md §write-
 * discipline rule 5). Every layout change ships as a numbered migration;
 * each one runs exactly once, keyed off `appliedMigrations`, and the result
 * is written atomically after EACH migration so a crash mid-sequence never
 * re-runs an applied one (the brandDataMigration pattern).
 *
 *   { "schemaVersion": 1, "migratedAt": 1764100000000,
 *     "appliedMigrations": { "skills-import": 1764100000000 } }
 */

const path = require("node:path");

const { enqueueForDirectory, readJsonFile, writeJsonAtomic } = require("./writeQueue.cjs");

const CURRENT_SCHEMA_VERSION = 1;

function normalizeManifest(raw) {
  return {
    schemaVersion: Number(raw?.schemaVersion) || 0,
    migratedAt: Number(raw?.migratedAt) || null,
    appliedMigrations: raw?.appliedMigrations && typeof raw.appliedMigrations === "object"
      ? { ...raw.appliedMigrations }
      : {},
  };
}

/**
 * @param {{root: string, clock?: () => number, migrations?: Array<{name: string, version: number, run: Function}>}} options
 */
function createManifestStore({ root, clock = Date.now, migrations = [] }) {
  const manifestFile = path.join(root, "manifest.json");

  async function read() {
    let raw;
    try {
      raw = await readJsonFile(manifestFile);
    } catch {
      raw = undefined; // corrupt manifest: treat as fresh, migrations re-verify idempotently
    }
    return normalizeManifest(raw);
  }

  /**
   * Runs every pending migration in version order. A failure stops the
   * sequence (later migrations may depend on earlier ones) and is reported,
   * not thrown — app start must not die on a migration.
   */
  async function runMigrations(context = {}) {
    return enqueueForDirectory(root, async () => {
      const manifest = normalizeManifest(await readJsonFile(manifestFile).catch(() => undefined));
      const results = [];
      const ordered = [...migrations].sort((a, b) => a.version - b.version);
      for (const migration of ordered) {
        if (manifest.appliedMigrations[migration.name]) {
          results.push({ name: migration.name, version: migration.version, status: "skipped" });
          continue;
        }
        const startedAt = clock();
        try {
          const detail = await migration.run({ root, manifest, ...context });
          manifest.appliedMigrations[migration.name] = startedAt;
          manifest.schemaVersion = Math.max(manifest.schemaVersion, migration.version);
          manifest.migratedAt = clock();
          await writeJsonAtomic(manifestFile, manifest);
          results.push({ name: migration.name, version: migration.version, status: "applied", detail });
        } catch (error) {
          results.push({
            name: migration.name,
            version: migration.version,
            status: "failed",
            error: String(error?.message ?? error),
          });
          break;
        }
      }
      return { manifest, results };
    });
  }

  return { read, runMigrations, manifestFile, CURRENT_SCHEMA_VERSION };
}

module.exports = { createManifestStore, normalizeManifest, CURRENT_SCHEMA_VERSION };

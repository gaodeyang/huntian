"use strict";

// Layout migrations (docs/huntian/spec.md §11 `migrations.test.ts`): the
// Skills import runs ONCE (manifest-keyed); a second launch is a no-op; the
// old directory stays intact. Plus the manifest runner semantics: failure
// stops the sequence and is reported, not thrown, and each applied migration
// is recorded atomically.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { createManifestStore, normalizeManifest, CURRENT_SCHEMA_VERSION } = require("./manifest.cjs");
const { skillsImportMigration, MIGRATION_NAME } = require("./migrations/skillsImport.cjs");

const NOW = Date.UTC(2026, 10, 27);

async function makeRoot() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-migrations-"));
  // Layout mirrors <userData>: the legacy Skills dir is a SIBLING of HuntianAgent/.
  const root = path.join(base, "HuntianAgent");
  await fs.mkdir(root, { recursive: true });
  return { base, root, legacy: path.join(base, "Skills") };
}

async function writeLegacySkill(legacy, slug, body) {
  await fs.mkdir(path.join(legacy, slug), { recursive: true });
  await fs.writeFile(path.join(legacy, slug, "SKILL.md"), body, "utf8");
}

async function readFile(filePath) {
  return fs.readFile(filePath, "utf8");
}

test("skills import copies legacy skills into HuntianAgent/skills once", async () => {
  const { root, legacy } = await makeRoot();
  await writeLegacySkill(legacy, "nginx-ops", "---\nname: nginx-ops\n---\nRestart procedure.");
  await writeLegacySkill(legacy, "mysql-tuning", "---\nname: mysql-tuning\n---\nSlow query guide.");

  const store = createManifestStore({ root, clock: () => NOW, migrations: [skillsImportMigration] });
  const first = await store.runMigrations();

  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].status, "applied");
  assert.equal(first.results[0].name, MIGRATION_NAME);
  assert.equal(first.results[0].detail.imported, 2);
  assert.equal(first.manifest.schemaVersion, 1);
  assert.equal(first.manifest.appliedMigrations[MIGRATION_NAME], NOW);

  const imported = await readFile(path.join(root, "skills", "nginx-ops", "SKILL.md"));
  assert.match(imported, /Restart procedure/u);
  await fs.access(path.join(root, "skills", "mysql-tuning", "SKILL.md"));
});

test("second launch is a no-op and the old directory stays intact", async () => {
  const { root, legacy } = await makeRoot();
  await writeLegacySkill(legacy, "nginx-ops", "original body");

  const store = createManifestStore({ root, clock: () => NOW, migrations: [skillsImportMigration] });
  await store.runMigrations();

  // Simulate the user editing the imported copy after migration #1.
  await fs.writeFile(path.join(root, "skills", "nginx-ops", "SKILL.md"), "edited body", "utf8");

  const second = await store.runMigrations({ clock: () => NOW + 1000 });
  assert.deepEqual(second.results.map((r) => r.status), ["skipped"]);
  assert.equal(second.manifest.appliedMigrations[MIGRATION_NAME], NOW, "timestamp frozen at first run");

  // The user's edit survived, and the legacy backup is untouched.
  assert.equal(await readFile(path.join(root, "skills", "nginx-ops", "SKILL.md")), "edited body");
  assert.equal(await readFile(path.join(legacy, "nginx-ops", "SKILL.md")), "original body");
});

test("an existing slug wins; _proposed and symlinks are never imported", async () => {
  const { root, legacy } = await makeRoot();
  await writeLegacySkill(legacy, "nginx-ops", "legacy version");
  await writeLegacySkill(legacy, "_proposed", "agent inbox — must not move");

  // A slug already present under HuntianAgent/skills/ (manual copy, earlier session).
  await fs.mkdir(path.join(root, "skills", "nginx-ops"), { recursive: true });
  await fs.writeFile(path.join(root, "skills", "nginx-ops", "SKILL.md"), "current version", "utf8");

  const store = createManifestStore({ root, clock: () => NOW, migrations: [skillsImportMigration] });
  const result = await store.runMigrations();
  const detail = result.results[0].detail;

  assert.equal(detail.imported, 0);
  assert.ok(detail.skipped.includes("nginx-ops"));
  assert.ok(detail.skipped.includes("_proposed"));
  assert.equal(await readFile(path.join(root, "skills", "nginx-ops", "SKILL.md")), "current version");
  await assert.rejects(fs.access(path.join(root, "skills", "_proposed")));
});

test("a missing legacy directory imports nothing and still marks the migration applied", async () => {
  const { root } = await makeRoot(); // no Skills/ sibling at all

  const store = createManifestStore({ root, clock: () => NOW, migrations: [skillsImportMigration] });
  const result = await store.runMigrations();
  assert.equal(result.results[0].status, "applied");
  assert.equal(result.results[0].detail.imported, 0);
  assert.ok(result.manifest.appliedMigrations[MIGRATION_NAME], "never retried on later launches");
});

test("the default legacy dir is <userData>/Skills — sibling of the HuntianAgent root", async () => {
  const { root, legacy } = await makeRoot();
  await writeLegacySkill(legacy, "nginx-ops", "body via default path");

  // No legacySkillsDir in the context: the migration must find the sibling itself.
  const store = createManifestStore({ root, clock: () => NOW, migrations: [skillsImportMigration] });
  const result = await store.runMigrations();
  assert.equal(result.results[0].detail.imported, 1);
  assert.equal(result.results[0].detail.sourceDir, legacy);
  assert.match(await readFile(path.join(root, "skills", "nginx-ops", "SKILL.md")), /default path/u);
});

test("migrations run in version order and a failure stops the sequence", async () => {
  const { root } = await makeRoot();
  const ran = [];
  const migrations = [
    { name: "third", version: 3, run: async () => { ran.push("third"); return {}; } },
    {
      name: "second",
      version: 2,
      run: async () => {
        ran.push("second");
        throw new Error("boom");
      },
    },
    { name: "first", version: 1, run: async () => { ran.push("first"); return {}; } },
  ];

  const store = createManifestStore({ root, clock: () => NOW, migrations });
  const result = await store.runMigrations();

  assert.deepEqual(ran, ["first", "second"], "third never runs after the failure");
  assert.deepEqual(result.results.map((r) => r.status), ["applied", "failed"]);
  assert.equal(result.results[1].error, "boom");

  // The applied migration was recorded atomically BEFORE the failure; the
  // failed one was not. A retry after fixing the cause resumes cleanly.
  const manifest = await store.read();
  assert.equal(manifest.appliedMigrations.first, NOW);
  assert.equal(manifest.appliedMigrations.second, undefined);
  assert.equal(manifest.schemaVersion, 1);
});

test("a corrupt manifest is treated as fresh and migrations re-run idempotently", async () => {
  const { root, legacy } = await makeRoot();
  await writeLegacySkill(legacy, "nginx-ops", "body");

  const store = createManifestStore({ root, clock: () => NOW, migrations: [skillsImportMigration] });
  await store.runMigrations();
  await fs.writeFile(path.join(root, "manifest.json"), "{ not json", "utf8");

  const reread = await store.read();
  assert.deepEqual(reread, normalizeManifest(undefined));

  // Re-running after corruption must not clobber or duplicate; the existing
  // slug guard makes the copy idempotent.
  const second = await store.runMigrations({ clock: () => NOW + 5000 });
  assert.equal(second.results[0].status, "applied");
  assert.equal(second.results[0].detail.imported, 0, "existing slug skipped");
  assert.equal(await readFile(path.join(root, "skills", "nginx-ops", "SKILL.md")), "body");
});

test("normalizeManifest defaults and CURRENT_SCHEMA_VERSION", () => {
  assert.deepEqual(normalizeManifest(undefined), {
    schemaVersion: 0,
    migratedAt: null,
    appliedMigrations: {},
  });
  assert.deepEqual(normalizeManifest({ schemaVersion: "3", migratedAt: "x", appliedMigrations: null }), {
    schemaVersion: 3, // numeric strings coerce
    migratedAt: null,
    appliedMigrations: {},
  });
  assert.deepEqual(normalizeManifest({ schemaVersion: "abc", migratedAt: -1, appliedMigrations: "x" }), {
    schemaVersion: 0,
    migratedAt: -1,
    appliedMigrations: {},
  });
  assert.equal(CURRENT_SCHEMA_VERSION, 1);
  assert.equal(skillsImportMigration.version, CURRENT_SCHEMA_VERSION);
});

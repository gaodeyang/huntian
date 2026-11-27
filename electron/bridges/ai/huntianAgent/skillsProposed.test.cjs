"use strict";

// skills/_proposed/ (huntianAgent.md §skills boundary): the agent proposes,
// the human publishes. Proposals are stamped, expire after 30 days, pass
// the redaction funnel (still-secret → refused), and publishing is a move
// that refuses to clobber an existing skill.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  createSkillsProposedStore,
  stampProposedAt,
  parseFrontmatter,
  PROPOSED_TTL_MS,
} = require("./skillsProposed.cjs");

const T0 = Date.UTC(2026, 10, 27);
const DAY = 24 * 60 * 60 * 1000;

async function makeStore(now = T0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-skills-"));
  return { root, store: createSkillsProposedStore({ root, clock: () => now }) };
}

const BODY = "---\nname: log-rotation\n---\n\nRotate journald logs with journalctl --vacuum-time=7d.";

test("propose writes _proposed/<slug>/SKILL.md stamped with proposedAt", async () => {
  const { root, store } = await makeStore();
  const result = await store.propose({ slug: "log-rotation", content: BODY });
  assert.deepEqual(result, { accepted: true, slug: "log-rotation", proposedAt: T0 });

  const file = path.join(root, "skills", "_proposed", "log-rotation", "SKILL.md");
  const stored = await fs.readFile(file, "utf8");
  const { attributes } = parseFrontmatter(stored);
  assert.equal(attributes.proposedAt, String(T0));
  assert.equal(attributes.name, "log-rotation");
  assert.match(stored, /vacuum-time=7d/u, "body preserved");
});

test("content without frontmatter gets a minimal block prepended", async () => {
  const { store } = await makeStore();
  const result = await store.propose({ slug: "bare-skill", content: "Just do the thing." });
  assert.equal(result.accepted, true);
  const stamped = stampProposedAt("Just do the thing.", T0);
  assert.ok(stamped.startsWith("---\nproposedAt: "));
  assert.match(stamped, /Just do the thing\./u);
});

test("re-proposing the same slug replaces the stamp, not duplicates it", async () => {
  const { root, store } = await makeStore();
  await store.propose({ slug: "s", content: BODY });
  const second = stampProposedAt(`---\nproposedAt: 111\nname: x\n---\nbody`, T0 + DAY);
  assert.equal(second.match(/proposedAt:/gu).length, 1);
  assert.match(second, new RegExp(`proposedAt: ${T0 + DAY}`));

  // Through the store: propose again after the clock moved.
  const store2 = createSkillsProposedStore({ root, clock: () => T0 + 2 * DAY });
  await store2.propose({ slug: "s", content: BODY });
  const stored = await fs.readFile(path.join(root, "skills", "_proposed", "s", "SKILL.md"), "utf8");
  assert.equal(stored.match(/proposedAt:/gu).length, 1);
  assert.match(stored, new RegExp(`proposedAt: ${T0 + 2 * DAY}`));
});

test("invalid slugs and empty content are refused", async () => {
  const { store } = await makeStore();
  for (const slug of ["", "UPPER", "-lead", "with space", "x".repeat(65), "../escape", "a".repeat(64) + "-"]) {
    const result = await store.propose({ slug, content: BODY });
    assert.equal(result.accepted, false, `slug ${JSON.stringify(slug)}`);
    assert.equal(result.reason, "invalid_fields");
  }
  assert.equal((await store.propose({ slug: "ok-slug", content: "" })).reason, "invalid_fields");
  assert.equal((await store.propose({ slug: "ok-slug", content: "   " })).reason, "invalid_fields");
  // 64 chars is the max allowed.
  assert.equal((await store.propose({ slug: "a".repeat(64), content: BODY })).accepted, true);
});

test("a proposal still carrying a secret is refused, not stored", async () => {
  const { root, store } = await makeStore();
  const result = await store.propose({
    slug: "leaky",
    content: "---\nname: leaky\n---\n\nExport AWS key AKIAIOSFODNN7EXAMPLE then run aws s3 ls.",
  });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "secret_detected");
  await assert.rejects(fs.access(path.join(root, "skills", "_proposed", "leaky")));
});

test("name and description arguments land in the frontmatter", async () => {
  const { store } = await makeStore();
  await store.propose({
    slug: "meta-skill",
    content: "Body only, no frontmatter.",
    name: "Meta Skill",
    description: "Does meta things.",
  });
  const list = await store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Meta Skill");
  assert.equal(list[0].description, "Does meta things.");
  assert.equal(list[0].slug, "meta-skill");
  assert.equal(list[0].proposedAt, T0);
  assert.equal(list[0].expired, false);
});

test("list marks proposals older than 30 days expired and sorts newest first", async () => {
  const { root, store } = await makeStore();
  const storeOld = createSkillsProposedStore({ root, clock: () => T0 - 40 * DAY });
  await storeOld.propose({ slug: "old-one", content: BODY });
  await store.propose({ slug: "new-one", content: BODY.replace("journald", "logrotate") });

  const list = await store.list();
  assert.deepEqual(list.map((p) => p.slug), ["new-one", "old-one"]);
  assert.equal(list[0].expired, false);
  assert.equal(list[1].expired, true, "40 days > TTL");
  assert.equal(PROPOSED_TTL_MS, 30 * DAY);
});

test("list on a missing _proposed dir returns empty", async () => {
  const { store } = await makeStore();
  assert.deepEqual(await store.list(), []);
});

test("publish moves the proposal up and refuses to clobber an existing skill", async () => {
  const { root, store } = await makeStore();
  await store.propose({ slug: "log-rotation", content: BODY });

  const published = await store.publish("log-rotation");
  assert.deepEqual(published, { published: true, slug: "log-rotation" });
  await fs.access(path.join(root, "skills", "log-rotation", "SKILL.md"));
  await assert.rejects(fs.access(path.join(root, "skills", "_proposed", "log-rotation")), "proposal folder gone");

  // Re-propose and try to publish over the existing skill.
  await store.propose({ slug: "log-rotation", content: BODY });
  const clash = await store.publish("log-rotation");
  assert.equal(clash.published, false);
  assert.equal(clash.reason, "exists");

  assert.equal((await store.publish("never-proposed")).reason, "not_found");
  assert.equal((await store.publish("BAD SLUG")).reason, "invalid_fields");
});

test("dismiss removes only the proposal", async () => {
  const { root, store } = await makeStore();
  await store.propose({ slug: "doomed", content: BODY });
  await store.propose({ slug: "keeper", content: BODY.replace("journald", "logrotate") });

  assert.deepEqual(await store.dismiss("doomed"), { dismissed: true, slug: "doomed" });
  await assert.rejects(fs.access(path.join(root, "skills", "_proposed", "doomed")));
  await fs.access(path.join(root, "skills", "_proposed", "keeper", "SKILL.md"));

  assert.equal((await store.dismiss("doomed")).reason, "not_found");
  assert.equal((await store.dismiss("../escape")).reason, "invalid_fields");
});

test("pruneExpired drops only expired proposals", async () => {
  const { root, store } = await makeStore();
  const storeOld = createSkillsProposedStore({ root, clock: () => T0 - 31 * DAY });
  await storeOld.propose({ slug: "stale", content: BODY });
  await store.propose({ slug: "fresh", content: BODY.replace("journald", "logrotate") });

  const pruned = await store.pruneExpired();
  assert.deepEqual(pruned, ["stale"]);
  const remaining = (await store.list()).map((p) => p.slug);
  assert.deepEqual(remaining, ["fresh"]);
});

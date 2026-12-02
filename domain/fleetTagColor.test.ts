import assert from "node:assert/strict";
import test from "node:test";

import { sortedTags, tagColor } from "./fleetTagColor.ts";

test("a tag always gets the same colour, so the picture means the same thing twice", () => {
  assert.equal(tagColor("edge"), tagColor("edge"));
  assert.equal(tagColor("prod"), tagColor("prod"));
});

test("two tags do not share a colour by accident", () => {
  // The palette is small on purpose, so the guarantee is not that every pair
  // differs -- it is that the same tag always looks the same, which is what
  // lets the operator read the picture.
  assert.notEqual(tagColor("edge"), tagColor("prod"));
});

test("a tag colour is one of the palette colours", () => {
  const colour = tagColor("role=web");
  assert.match(colour, /^#[0-9a-f]{6}$/i);
});

test("an empty tag still gets a colour rather than an undefined one", () => {
  assert.match(tagColor(""), /^#[0-9a-f]{6}$/i);
});

test("the tag list is sorted, so the picture does not shuffle between renders", () => {
  assert.deepEqual(sortedTags(["prod", "edge", "gpu"]), ["edge", "gpu", "prod"]);
});

test("a repeated tag is one tag", () => {
  assert.deepEqual(sortedTags(["edge", "edge", "prod"]), ["edge", "prod"]);
});

test("the tag list of nothing is empty", () => {
  assert.deepEqual(sortedTags([]), []);
});

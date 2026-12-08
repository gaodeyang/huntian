import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./FleetTopologyCanvas.tsx", import.meta.url), "utf8");

/**
 * React Flow pins its own root to `height: 100%`. The canvas is a flex item
 * whose main size is indefinite, so that percentage resolves to `0` and the
 * whole graph collapses behind the canvas' `overflow: hidden` -- every node is
 * still in the DOM, still positioned, and still hit-testable, but nothing is
 * painted. The root has to fill the canvas outright instead of asking for a
 * percentage of a height nobody can name.
 */
test("the flow root fills the canvas instead of asking for a percentage height", () => {
  const start = source.search(/<ReactFlow\r?\n/);
  assert.notEqual(start, -1, "the canvas renders a <ReactFlow> element");

  const tag = source.slice(start, start + 400);
  assert.match(tag, /className="[^"]*!absolute[^"]*"/, "the flow root is positioned absolutely");
  assert.match(tag, /className="[^"]*!inset-0[^"]*"/, "the flow root fills the canvas");
});

test("no canvas child sizes itself with a percentage height", () => {
  // A child of the canvas that asks for `h-full` gets zero height, because
  // the canvas cannot name a height for it to take a percentage of.
  assert.doesNotMatch(source, /\bh-full\b/, "the canvas does not size its children by percentage");
});

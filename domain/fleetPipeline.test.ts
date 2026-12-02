import assert from "node:assert/strict";
import test from "node:test";

import {
  FLEET_COMMAND_CAPABILITY_ID,
  FLEET_UPLOAD_CAPABILITY_ID,
  fleetStepArgs,
  fleetStepCapabilityId,
  moveFleetStep,
  newFleetStepDraft,
  newFleetStepId,
  removeFleetStep,
  validateFleetPipeline,
  withoutFleetCanaries,
  withoutFleetCanary,
  type FleetStepDraft,
} from "./fleetPipeline.ts";

const step = (overrides: Partial<FleetStepDraft> = {}): FleetStepDraft =>
  newFleetStepDraft({ id: "s1", title: "Stop nginx", command: "systemctl stop nginx", ...overrides });

test("two steps never share an id", () => {
  assert.notEqual(newFleetStepId(), newFleetStepId());
});

test("a new step is a command step that has nothing to run yet", () => {
  const fresh = newFleetStepDraft();

  assert.equal(fresh.kind, "command");
  assert.equal(fresh.command, "");
  assert.deepEqual(fresh.dependsOn, []);
  assert.deepEqual(fresh.canaryHostIds, []);
});

test("a pipeline with a command and a title is sound", () => {
  assert.deepEqual(validateFleetPipeline([step()]), []);
});

test("an empty pipeline is refused", () => {
  assert.deepEqual(validateFleetPipeline([]), [{ code: "no-steps" }]);
});

test("a step without a title is refused", () => {
  assert.deepEqual(validateFleetPipeline([step({ title: "  " })]), [
    { code: "title-required", stepId: "s1" },
  ]);
});

test("a command step without a command is refused", () => {
  assert.deepEqual(validateFleetPipeline([step({ command: "   " })]), [
    { code: "command-required", stepId: "s1" },
  ]);
});

test("a file step without both paths is refused", () => {
  const errors = validateFleetPipeline([
    step({
      kind: "upload",
      command: "",
      upload: { localPath: "/tmp/nginx.conf", remotePath: "", mode: "" },
    }),
  ]);

  assert.deepEqual(errors, [{ code: "upload-required", stepId: "s1" }]);
});

test("a file step needs no command", () => {
  const errors = validateFleetPipeline([
    step({
      kind: "upload",
      command: "",
      upload: { localPath: "/tmp/nginx.conf", remotePath: "/etc/nginx/nginx.conf", mode: "" },
    }),
  ]);

  assert.deepEqual(errors, []);
});

test("a step that waits for itself is refused", () => {
  assert.deepEqual(validateFleetPipeline([step({ dependsOn: ["s1"] })]), [
    { code: "dependency-self", stepId: "s1" },
  ]);
});

test("a step that waits for a step that is not there is refused", () => {
  assert.deepEqual(validateFleetPipeline([step({ dependsOn: ["gone"] })]), [
    { code: "dependency-unknown", stepId: "s1", dependencyId: "gone" },
  ]);
});

test("a step that waits for a step below it is allowed", () => {
  // "Run 3 before 1" is a thing an operator means. The scheduler walks the
  // dependencies first, so the list stays the order for the steps that
  // nothing else orders.
  const errors = validateFleetPipeline([
    step({ id: "s1", dependsOn: ["s2"] }),
    step({ id: "s2" }),
  ]);

  assert.deepEqual(errors, []);
});

test("a step may wait for a step above it", () => {
  const errors = validateFleetPipeline([
    step({ id: "s1" }),
    step({ id: "s2", dependsOn: ["s1"] }),
  ]);

  assert.deepEqual(errors, []);
});

test("two steps that wait for each other are refused", () => {
  const errors = validateFleetPipeline([
    step({ id: "s1", dependsOn: ["s2"] }),
    step({ id: "s2", dependsOn: ["s1"] }),
  ]);

  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "dependency-cycle");
  assert.deepEqual((errors[0] as { stepIds: string[] }).stepIds, ["s1", "s2"]);
});

test("a longer circle is refused too", () => {
  const errors = validateFleetPipeline([
    step({ id: "s1", dependsOn: ["s3"] }),
    step({ id: "s2", dependsOn: ["s1"] }),
    step({ id: "s3", dependsOn: ["s2"] }),
  ]);

  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "dependency-cycle");
});

test("two steps with the same id are refused", () => {
  const errors = validateFleetPipeline([step({ id: "s1" }), step({ id: "s1" })]);

  assert.ok(errors.some(error => error.code === "duplicate-step"));
});

test("a command step runs through the terminal capability", () => {
  assert.equal(fleetStepCapabilityId(step()), FLEET_COMMAND_CAPABILITY_ID);
  assert.deepEqual(fleetStepArgs(step()), { command: "systemctl stop nginx" });
});

test("a file step runs through the SFTP capability and names both paths", () => {
  const upload = step({
    kind: "upload",
    command: "",
    upload: { localPath: "/tmp/nginx.conf", remotePath: "/etc/nginx/nginx.conf", mode: "644" },
  });

  assert.equal(fleetStepCapabilityId(upload), FLEET_UPLOAD_CAPABILITY_ID);
  assert.deepEqual(fleetStepArgs(upload), {
    localPath: "/tmp/nginx.conf",
    remotePath: "/etc/nginx/nginx.conf",
    mode: "644",
  });
});

test("a file step without a mode leaves the mode out", () => {
  const upload = step({
    kind: "upload",
    command: "",
    upload: { localPath: "/tmp/nginx.conf", remotePath: "/etc/nginx/nginx.conf", mode: "  " },
  });

  assert.deepEqual(fleetStepArgs(upload), {
    localPath: "/tmp/nginx.conf",
    remotePath: "/etc/nginx/nginx.conf",
  });
});

test("the frozen arguments of a command are trimmed", () => {
  assert.deepEqual(fleetStepArgs(step({ command: "  nginx -s reload  " })), {
    command: "nginx -s reload",
  });
});

test("a step moves in the list and in nothing else", () => {
  const steps = [step({ id: "s1" }), step({ id: "s2", dependsOn: ["s1"] }), step({ id: "s3" })];

  const moved = moveFleetStep(steps, "s3", "s1", "before");

  assert.deepEqual(moved.map(candidate => candidate.id), ["s3", "s1", "s2"]);
  // The wait still names the step it named, wherever the step went.
  assert.deepEqual(moved[2].dependsOn, ["s1"]);
  // The step that moved is the same step, not a copy of it.
  assert.equal(moved[0], steps[2]);
});

test("a step drops behind the one it was dropped on", () => {
  const steps = [step({ id: "s1" }), step({ id: "s2" })];

  const moved = moveFleetStep(steps, "s1", "s2", "after");

  assert.deepEqual(moved.map(candidate => candidate.id), ["s2", "s1"]);
});

test("a step cannot be dropped on itself, and an unknown drop leaves the list alone", () => {
  const steps = [step({ id: "s1" }), step({ id: "s2" })];

  assert.deepEqual(moveFleetStep(steps, "s1", "s1", "after").map(candidate => candidate.id), ["s1", "s2"]);
  assert.deepEqual(moveFleetStep(steps, "s1", "nope", "after").map(candidate => candidate.id), ["s1", "s2"]);
});

test("removing a step takes the waits that named it with it", () => {
  const steps = [
    step({ id: "s1" }),
    step({ id: "s2", dependsOn: ["s1"] }),
    step({ id: "s3", dependsOn: ["s1", "s2"] }),
  ];

  const left = removeFleetStep(steps, "s1");

  assert.deepEqual(left.map(candidate => candidate.id), ["s2", "s3"]);
  // A wait on a step that is no longer there is a wait on nothing.
  assert.deepEqual(left[0].dependsOn, []);
  assert.deepEqual(left[1].dependsOn, ["s2"]);
});

test("the canaries are cleared when the release moves its target", () => {
  const steps = [step({ id: "s1", canaryHostIds: ["h1"] }), step({ id: "s2" })];

  const cleared = withoutFleetCanaries(steps);

  assert.deepEqual(cleared[0].canaryHostIds, []);
  // A step that had no canary is left as it was.
  assert.equal(cleared[1], steps[1]);
});

test("a machine taken out of the release leaves every canary it was in", () => {
  const steps = [
    step({ id: "s1", canaryHostIds: ["h1", "h2"] }),
    step({ id: "s2", canaryHostIds: ["h2"] }),
  ];

  const cleared = withoutFleetCanary(steps, "h2");

  assert.deepEqual(cleared[0].canaryHostIds, ["h1"]);
  assert.deepEqual(cleared[1].canaryHostIds, []);
});

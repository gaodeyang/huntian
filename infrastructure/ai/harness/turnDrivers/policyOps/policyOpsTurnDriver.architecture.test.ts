import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./policyOpsTurnDriver.ts', import.meta.url), 'utf8');

// A huntian `confirm` interaction only renders inside its own tool-call card
// (ChatMessageList routes it through `metadata.approval`), so a bare one is
// invisible: the rollout gate would wait for an answer nobody can give.
test('the rollout health gate raises a renderable select interaction', () => {
  assert.match(source, /requestGateApproval:[\s\S]*?kind: 'select'/);
  assert.doesNotMatch(source, /requestGateApproval:[\s\S]*?kind: 'confirm'/);
});

test('the rollout gate holds the fleet back unless the user chose to continue', () => {
  assert.match(source, /if \(answer\.status !== 'answered'\) return false;/);
  assert.match(source, /return answer\.value === 'continue';/);
});

test('session acquisition and release go through the shared fleet scope', () => {
  // The scope is shared with the fleet panel: one rule for which session a
  // machine is reached on, and one place that closes what the rollout dialed.
  // The driver's own copy of that rule would be a second one to keep in step.
  assert.match(source, /const fleetScope = createFleetSessionScope\(\{/);
  assert.match(source, /resolveSession: async \(host\): Promise<StepSessionResolution> => fleetScope\.resolve\(host\),/);
  // Every scheduler exit path closes what the rollout dialed.
  assert.match(source, /releaseSessions: async \(\) => \{\s*await fleetScope\.releaseAll\(\);/);
});

test('the headless sessions a rollout dials are inside the turn\'s scope', () => {
  // A call whose session is outside the executor scope is refused before it
  // runs, so a machine the rollout dialed headlessly has to be in scope —
  // otherwise the plan is approved and then cannot reach its own machines.
  assert.match(source, /sessions: \[\.\.\.base\.sessions, \.\.\.fleetScope\.dialedSessions\(\)\]/);
});

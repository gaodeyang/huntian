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

test('an already-open session wins over the fleet pool, and the pool is released', () => {
  const resolveSession = source.indexOf('resolveSession: async (host)');
  const openSessions = source.indexOf('getExecutorContext().sessions', resolveSession);
  const pool = source.indexOf('fleetSessions()', resolveSession);
  assert.ok(resolveSession > 0, 'resolveSession is wired');
  assert.ok(openSessions > 0 && openSessions < pool, 'open sessions are matched first');
  // Every scheduler exit path closes what the rollout dialed.
  assert.match(source, /releaseSessions: async \(\) => \{\s*await fleetScope\?\.releaseAll/);
});

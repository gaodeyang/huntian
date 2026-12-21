import { canonicalJson } from '../../policy/planStore';
import type { ActingOutcome } from '../../middleware/types';
import type { PolicyOpsToolsBundle } from './opsTools';
import type { RunnerToolCall } from './toolExecutor';

// Polling has its own deadlines; interactive tools can be waiting for a new decision.
const interactive = new Set(['terminal_poll', 'fleet_rollout_status', 'ask_user', 'plan_propose', 'plan_resume', 'agent_spawn']);
const maxCycle = 3;
const repeats = 3;

/** Per turn only. Neither the arguments nor the evidence are exported to diagnostics. */
export function createProgressGuard(bundle: PolicyOpsToolsBundle) {
  const failedWrites = new Set<string>();
  const recent: string[] = [];
  const keyOf = (call: RunnerToolCall) => canonicalJson([call.toolName, call.args]);

  return {
    blocks(call: RunnerToolCall): boolean {
      return !call.malformed && failedWrites.has(keyOf(call));
    },
    observe(call: RunnerToolCall, outcome: ActingOutcome): boolean {
      const { output } = outcome;
      const write = bundle.specByToolName.get(call.toolName)?.policy.write
        ?? bundle.externalBindingFor?.(call.toolName)?.policy.write;
      const exitCode = output.type === 'json' && output.value && typeof output.value === 'object' && 'exitCode' in output.value
        ? output.value.exitCode : undefined;
      const failed = outcome.isError || (typeof exitCode === 'number' && exitCode !== 0);
      if (write && failed && !call.malformed && output.type !== 'execution-denied') failedWrites.add(keyOf(call));
      if (interactive.has(call.toolName) || (!failed && write !== false)) {
        recent.length = 0;
        return false;
      }
      const sample = canonicalJson([call.toolName, call.args, output]);
      if (sample.length > 100_000) {
        recent.length = 0;
        return false;
      }
      recent.push(sample);
      if (recent.length > repeats * maxCycle) recent.shift();
      for (let size = 1; size <= maxCycle && recent.length >= repeats * size; size++) {
        const start = recent.length - repeats * size;
        if (recent.slice(start + size).every((value, i) => value === recent[start + i])) return true;
      }
      return false;
    },
  };
}

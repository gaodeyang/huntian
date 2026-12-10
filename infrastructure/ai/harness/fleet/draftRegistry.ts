/**
 * The rollout draft, as the harness reaches it.
 *
 * The draft is composed in the fleet panel and read in the conversation, and
 * both live in the app's React tree — so the harness cannot reach them the way
 * it reaches a terminal or a vault file. The app registers an accessor here,
 * exactly as it registers the architecture writer and the fleet target
 * resolver, and the harness reads and writes the draft through it.
 *
 * What crosses this seam is a *form*, not a plan and not vault data: a goal, a
 * target rule and the steps of a release that has not been approved. Nothing
 * here runs anything. The draft becomes a release only when the operator
 * submits it in the fleet panel, and the approval card is the panel's alone.
 *
 * The patch is a patch: a field the agent does not name is left alone, so
 * "aim this at prod/web" does not quietly throw away the steps that were
 * written.
 */

/** What one step of the release says. */
export interface FleetDraftStepView {
  /** The step's position in the release, as the operator counts it. */
  number: number;
  /** The step's id, for the steps that wait on each other. */
  id: string;
  title: string;
  kind: 'command' | 'upload';
  /** kind 'command': the shell command to run. */
  command: string;
  /** kind 'upload': the file to send and where it lands. */
  localPath: string;
  remotePath: string;
  /** 'all' releases every machine at once; 'batch' walks them in batches. */
  strategy: 'all' | 'batch';
  batchSize: number;
  /** Released alone and gated first. */
  canaryHostIds: string[];
  gateKind: 'none' | 'exit-code' | 'command' | 'ask';
  gateCommand: string;
  onFailure: 'pause' | 'rollback' | 'continue';
  /** The positions of the steps that must finish first. */
  dependsOn: number[];
}

/** What is missing from the draft. */
export interface FleetDraftIssue {
  /** The verdict's own code, so the model can name it. */
  code: string;
  /** The step the issue belongs to, when it belongs to one. */
  stepNumber?: number;
  /** The harness's own wording, for a shape it rejected. */
  detail?: string;
}

/** The draft, as the model sees it. */
export interface FleetDraftView {
  /** False while the draft is still an empty form. */
  hasContent: boolean;
  goal: string;
  /** Which kind of target the draft names. */
  targetKind: 'group' | 'cluster' | 'tags' | 'hosts';
  /** The rule in the vault's own words. */
  targetLabel: string;
  /** The machines the rule resolves to. */
  hostIds: string[];
  hostCount: number;
  steps: FleetDraftStepView[];
  /** Whether the draft could become a plan. */
  ready: boolean;
  /** What is missing, when it is not ready. */
  issues: FleetDraftIssue[];
  /** True once a release has been started from this draft. */
  released: boolean;
}

/** One step, as the agent writes it. */
export interface FleetDraftStepInput {
  title?: string;
  kind?: 'command' | 'upload';
  command?: string;
  /** kind 'upload': the file on this machine to send. */
  localPath?: string;
  /** kind 'upload': where it lands on the machine. */
  remotePath?: string;
  /** kind 'upload': the octal mode, e.g. '644'. */
  mode?: string;
  strategy?: 'all' | 'batch';
  batchSize?: number;
  canaryHostIds?: string[];
  gateKind?: 'none' | 'exit-code' | 'command' | 'ask';
  gateCommand?: string;
  onFailure?: 'pause' | 'rollback' | 'continue';
  /** The positions of the steps that must finish first. */
  dependsOn?: number[];
}

/**
 * A change to the draft.
 *
 * A field left out is a field left alone, and the steps replace the pipeline
 * as a whole: a release is a pipeline, and half of one is not a release the
 * operator can read.
 */
export interface FleetDraftPatchInput {
  goal?: string;
  targetKind?: 'group' | 'cluster' | 'tags' | 'hosts';
  /** targetKind 'group': the group path, e.g. "prod/web". */
  groupPath?: string;
  /** targetKind 'cluster': the cluster's id. */
  clusterId?: string;
  /** targetKind 'tags': every machine must carry these tags. */
  tagAll?: string;
  /** targetKind 'tags': at least one of these tags. */
  tagAny?: string;
  /** targetKind 'hosts': the machines, by id. */
  hostIds?: string[];
  /** The machines taken back out of the rule. */
  exceptHostIds?: string[];
  steps?: FleetDraftStepInput[];
}

export type FleetDraftSetResult =
  | { ok: true; view: FleetDraftView }
  | { ok: false; error: string };

/** What the app hands the harness. */
export interface FleetDraftAccess {
  /** The draft as it stands. */
  get(): FleetDraftView | null;
  /** Applies a change and reports what the draft became. */
  set(patch: FleetDraftPatchInput): FleetDraftSetResult;
}

let access: FleetDraftAccess | undefined;

/** Registers the app-provided accessor; undefined clears it. */
export function setFleetDraftAccess(next: FleetDraftAccess | undefined): void {
  access = next;
}

export function getFleetDraftAccess(): FleetDraftAccess | undefined {
  return access;
}

export function _resetFleetDraftAccessForTests(): void {
  access = undefined;
}

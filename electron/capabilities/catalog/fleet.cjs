"use strict";

const { AGENT_KINDS, CAPABILITY_STATUS } = require("../constants.cjs");

/**
 * Fleet rollout capabilities.
 *
 * These are renderer-local: no rpc method and no mcp tool, so they reach
 * neither the MCP server nor the CLI — the rollout they drive lives in the app
 * instance that started it, and a second process has no handle on it.
 *
 * Scope note. `vault.host.open` is deliberately restricted to the global agent
 * because the sidebar agent is scoped to already-open terminals and must not
 * expand that scope mid-turn. A fleet rollout does expand the scope: it opens
 * headless sessions on machines with no tab. That widening is explicit here —
 * both agent kinds may drive a rollout — and it is kept honest by two
 * invariants: fleet sessions never touch the user's tabs or workspaces (they
 * are opened per rollout and closed when it ends), and every machine step
 * still passes the plan gate, so nothing runs the user did not approve.
 */

/** @type {import("../types.cjs").CapabilityDefinition[]} */
const FLEET_CAPABILITIES = [
  {
    id: "fleet.targets.resolve",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Resolve a host group path (for example prod/web) into the machines a fleet rollout would run on, with hostId, hostname and label. Read-only: it never connects.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: false,
      sensitiveRead: true,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: true,
      bypassesChatCancel: true,
    },
    surfaces: {
      sidebar: { toolName: "fleet_targets_resolve" },
      globalAgent: { toolName: "fleet_targets_resolve" },
    },
  },
  {
    id: "fleet.architecture.list",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Read the architecture declarations the operator keeps: each one's units, machines and expectations, with the YAML document itself so a declaration can be revised rather than started over. Read-only: it never touches a machine.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: false,
      sensitiveRead: true,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: true,
      bypassesChatCancel: true,
    },
    surfaces: {
      sidebar: { toolName: "fleet_architecture_list" },
      globalAgent: { toolName: "fleet_architecture_list" },
    },
  },
  {
    id: "fleet.architecture.set",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Keep an architecture document: the YAML that says what each machine is for and what it is expected to have. The document appears in the fleet panel, read back against the vault, for the operator to review and approve. A document with a problem is not kept, and nothing is configured until the operator approves the plan it becomes.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: false,
      bypassesChatCancel: false,
    },
    surfaces: {
      sidebar: { toolName: "fleet_architecture_set" },
      globalAgent: { toolName: "fleet_architecture_set" },
    },
  },
  {
    id: "fleet.draft.get",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Read the rollout the operator is composing: the goal, the target rule and the machines it resolves to, the steps of the pipeline and what is still missing. Read-only: a draft is a form, not a release, and nothing here has been approved.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: false,
      sensitiveRead: true,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: true,
      bypassesChatCancel: true,
    },
    surfaces: {
      sidebar: { toolName: "fleet_draft_get" },
      globalAgent: { toolName: "fleet_draft_get" },
    },
  },
  {
    id: "fleet.draft.set",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Change the rollout the operator is composing: the goal, the target rule, or the steps of the pipeline. The change is a patch, so a field left out is left alone. Nothing is released: the operator submits the draft in the fleet panel, and the approval card is the panel's alone.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: false,
      bypassesChatCancel: false,
    },
    surfaces: {
      sidebar: { toolName: "fleet_draft_set" },
      globalAgent: { toolName: "fleet_draft_set" },
    },
  },
  {
    id: "fleet.rollout.status",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Read a fleet rollout: per-host status and exit codes, the batch layout, and every gate verdict. Defaults to the rollout this chat is running; pass runId or planId for another one.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: false,
      sensitiveRead: true,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: true,
      bypassesChatCancel: true,
    },
    surfaces: {
      sidebar: { toolName: "fleet_rollout_status" },
      globalAgent: { toolName: "fleet_rollout_status" },
    },
  },
  {
    id: "fleet.rollout.pause",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Pause a fleet rollout. Hosts already running finish; the rollout holds at the next batch boundary until it is resumed.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: false,
      bypassesChatCancel: false,
    },
    surfaces: {
      sidebar: { toolName: "fleet_rollout_pause" },
      globalAgent: { toolName: "fleet_rollout_pause" },
    },
  },
  {
    id: "fleet.rollout.resume",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Resume a paused fleet rollout from the batch boundary it is holding at.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: false,
      bypassesChatCancel: false,
    },
    surfaces: {
      sidebar: { toolName: "fleet_rollout_resume" },
      globalAgent: { toolName: "fleet_rollout_resume" },
    },
  },
  {
    id: "fleet.rollout.abort",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Stop a fleet rollout at its next batch boundary. Hosts already changed stay changed — abort is not a rollback.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: false,
      bypassesChatCancel: false,
    },
    surfaces: {
      sidebar: { toolName: "fleet_rollout_abort" },
      globalAgent: { toolName: "fleet_rollout_abort" },
    },
  },
  {
    id: "fleet.rollout.rollback",
    domain: "fleet",
    status: CAPABILITY_STATUS.IMPLEMENTED,
    description: "Halt a fleet rollout and report the hosts it already changed. Nothing is undone automatically: the inverse operations are a new plan the user approves.",
    agentKinds: [AGENT_KINDS.SIDEBAR, AGENT_KINDS.GLOBAL],
    policy: {
      write: true,
      sensitiveRead: false,
      longRunning: false,
      requiresChatSession: false,
      bypassesObserverBlock: false,
      bypassesApproval: false,
      bypassesChatCancel: false,
    },
    surfaces: {
      sidebar: { toolName: "fleet_rollout_rollback" },
      globalAgent: { toolName: "fleet_rollout_rollback" },
    },
  },
];

module.exports = { FLEET_CAPABILITIES };

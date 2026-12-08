/**
 * The state of the architecture work happening in this window.
 *
 * When a machine of an approved architecture plan gets a window, that window
 * says what it is for, what it is expected to have, and what 浑天 has said
 * about it so far. The bar sits at the top of the terminal pane, because the
 * window is the work: the operator watches the machine being configured, and
 * the bar is the caption on that.
 *
 * It is a caption and not a control. Nothing here changes a machine — the
 * plan that does was approved elsewhere, and the agent doing the work is the
 * one inside the terminal.
 */

import React from 'react';
import { CircleCheck, CircleDashed, CircleX, Loader } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import type {
  ArchitectureWindowStatus,
  ArchitectureWindowTask,
} from '../../../application/state/architectureWindowsStore';

export interface ArchitectureWindowStatusBarProps {
  /** The run's task for this window's machine, when there is one. */
  task: ArchitectureWindowTask | null;
}

/** The mark of a machine's state, so the eye can find it without reading. */
function StatusMark({ status }: { status: ArchitectureWindowStatus }) {
  if (status === 'succeeded') {
    return <CircleCheck size={12} className="shrink-0 text-green-500" aria-hidden="true" />;
  }
  if (status === 'failed') {
    return <CircleX size={12} className="shrink-0 text-red-500" aria-hidden="true" />;
  }
  if (status === 'running') {
    return <Loader size={12} className="shrink-0 animate-spin text-blue-500" aria-hidden="true" />;
  }
  return <CircleDashed size={12} className="shrink-0 opacity-60" aria-hidden="true" />;
}

export function ArchitectureWindowStatusBar({ task }: ArchitectureWindowStatusBarProps) {
  const { t } = useI18n();

  if (!task) return null;

  const requirementSummary = task.requirements.length === 0
    ? ''
    : task.requirements.length === 1
      ? task.requirements[0]
      : t('vault.fleet.architecture.window.requirements', {
          count: String(task.requirements.length - 1),
          first: task.requirements[0],
        });

  return (
    <div
      className="flex h-6 shrink-0 items-center gap-2 border-b px-2 text-[11px]"
      style={{
        backgroundColor: 'var(--terminal-ui-bg)',
        color: 'var(--terminal-ui-fg)',
        borderColor: 'var(--terminal-ui-border)',
      }}
      data-testid="architecture-window-status"
      data-status={task.status}
      data-host-id={task.hostId}
    >
      <StatusMark status={task.status} />
      <span className="shrink-0 font-medium">{task.hostLabel}</span>
      <span className="shrink-0 opacity-70">{task.unitName}</span>
      {requirementSummary ? (
        <span className="min-w-0 truncate font-mono text-[10px] opacity-80">
          {requirementSummary}
        </span>
      ) : null}
      <span className="shrink-0 opacity-70" data-testid="architecture-window-state">
        {t(`vault.fleet.architecture.window.status.${task.status}`)}
      </span>
      {task.lastMessage ? (
        <span
          className="min-w-0 flex-1 truncate opacity-70"
          data-testid="architecture-window-message"
          title={task.lastMessage}
        >
          {task.lastMessage}
        </span>
      ) : (
        <span className="flex-1" />
      )}
    </div>
  );
}

export default ArchitectureWindowStatusBar;

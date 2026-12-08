/**
 * The machines the run is working on, and what 浑天 said about each.
 *
 * The plan preview says what *will* be done; this says what *is* happening.
 * Every machine of an approved plan gets a window, and the window is where the
 * work happens — so the record of the work is the agent's own sentence, kept
 * here so the operator can read it without hunting through the terminals.
 *
 * The rows are the mockup's run rows: a dot for the state, the machine, the
 * state in words, and then the sentence. The sentence is the last thing the
 * agent said, so it may be a report or a reason for giving up; either way it
 * is what the agent claimed, and it is shown verbatim.
 */

import React from 'react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import type {
  ArchitectureWindowStatus,
  ArchitectureWindowTask,
} from '../../../application/state/architectureWindowsStore';

export interface FleetArchitectureMachineListProps {
  windows: readonly ArchitectureWindowTask[];
}

/**
 * The dot of a machine's state.
 *
 * The colours are the fleet's own: a machine that is green here is green in
 * the member list and on the canvas, because all three read the same run.
 */
const STATUS_DOT: Record<ArchitectureWindowStatus, string> = {
  approved: 'bg-muted-foreground/40',
  preparing: 'bg-amber-600',
  running: 'animate-pulse bg-blue-500',
  succeeded: 'bg-green-600',
  failed: 'bg-red-600',
};

export function FleetArchitectureMachineList({ windows }: FleetArchitectureMachineListProps) {
  const { t } = useI18n();

  if (windows.length === 0) {
    return (
      <p className="text-[10.5px] leading-4 text-muted-foreground" data-testid="fleet-architecture-machines">
        {t('vault.fleet.architecture.machines.empty')}
      </p>
    );
  }

  return (
    <ul className="space-y-0.5" data-testid="fleet-architecture-machines">
      {windows.map(task => (
        <li
          key={task.hostId}
          className="flex items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-muted/40"
          data-testid="fleet-architecture-machine-window"
          data-host-id={task.hostId}
          data-status={task.status}
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[task.status]}`}
            aria-hidden="true"
          />
          <span className="shrink-0 text-[11.5px] font-medium text-foreground">
            {task.hostLabel}
          </span>
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {t(`vault.fleet.architecture.window.status.${task.status}`)}
          </span>
          {task.lastMessage ? (
            <span
              className="min-w-0 flex-1 truncate text-[10.5px] leading-4 text-muted-foreground"
              title={task.lastMessage}
            >
              {task.lastMessage}
            </span>
          ) : (
            <span className="flex-1" />
          )}
        </li>
      ))}
    </ul>
  );
}

export default FleetArchitectureMachineList;

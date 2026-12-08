/**
 * What the declaration asks of each machine, and what did not line up.
 *
 * This is the preview of the plan: one row per machine, with the expectations
 * the operator wrote, and a row per thing that did not resolve. The preview is
 * the same list the approval card will show, because both read the same
 * resolution — so what the operator reads here is what they are about to
 * approve, and nothing appears on the card that was not on this list.
 *
 * The rows are the mockup's run rows: a mark, the machine, and what it is for.
 * The expectations hang under the row as pills, because they are short and
 * there may be several, and a list of them would push the next machine out of
 * sight.
 */

import React from 'react';
import { AlertTriangle, Check, Circle, X } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import type {
  ArchitectureIssue,
  ArchitectureWorkItem,
} from '../../../domain/architecturePlan';
import { architectureRequirementSummaries } from '../../../domain/models/architecture';

export interface FleetArchitectureWorkListProps {
  items: readonly ArchitectureWorkItem[];
  issues: readonly ArchitectureIssue[];
  /** The run's verdict per machine, keyed by the machine's host id. */
  statuses?: ReadonlyMap<string, 'pending' | 'approved' | 'rejected'>;
}

/**
 * The message key of an issue.
 *
 * A machine that belongs to no environment at all is not a machine that sits
 * in the wrong one, and the sentence has to say so: an empty environment in
 * the middle of a sentence reads as a gap in the app, not as a fact about the
 * machine.
 */
function issueKey(issue: ArchitectureIssue): string {
  if (issue.code === 'environment-drift' && !issue.actualEnvironment) {
    return 'vault.fleet.architecture.issue.ungrouped-asset';
  }
  return `vault.fleet.architecture.issue.${issue.code}`;
}

/** The icon of a machine's verdict, so the eye can find it without reading. */
function StatusMark({ status }: { status: 'pending' | 'approved' | 'rejected' }) {
  if (status === 'approved') {
    return <Check size={12} className="shrink-0 text-green-600" aria-hidden="true" />;
  }
  if (status === 'rejected') {
    return <X size={12} className="shrink-0 text-red-600" aria-hidden="true" />;
  }
  return <Circle size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export function FleetArchitectureWorkList({
  items,
  issues,
  statuses,
}: FleetArchitectureWorkListProps) {
  const { t } = useI18n();

  if (items.length === 0 && issues.length === 0) {
    return (
      <p className="text-[10.5px] leading-4 text-muted-foreground" data-testid="fleet-architecture-work">
        {t('vault.fleet.architecture.work.empty')}
      </p>
    );
  }

  return (
    <div className="space-y-2" data-testid="fleet-architecture-work">
      {items.length > 0 ? (
        <ul className="space-y-0.5">
          {items.map(item => {
            const status = statuses?.get(item.hostId) ?? 'pending';
            const requirements = architectureRequirementSummaries(item.requirements);
            return (
              <li
                key={`${item.unitId}:${item.hostId}`}
                className="rounded-md px-1.5 py-1 transition-colors hover:bg-muted/40"
                data-testid="fleet-architecture-machine"
                data-host-id={item.hostId}
              >
                <div className="flex items-center gap-1.5">
                  <StatusMark status={status} />
                  <span className="truncate text-[11.5px] font-medium text-foreground">
                    {item.hostLabel}
                  </span>
                  <span className="truncate text-[10.5px] text-muted-foreground">
                    {item.unitName}
                    {item.role ? ` · ${item.role}` : ''}
                  </span>
                </div>
                {requirements.length > 0 ? (
                  <div className="mt-1 flex flex-wrap gap-1 pl-5">
                    {requirements.map((requirement, index) => (
                      <span
                        key={`${requirement}:${index}`}
                        className="rounded-full border border-border/60 px-1.5 font-mono text-[9.5px] leading-4 text-muted-foreground"
                      >
                        {requirement}
                      </span>
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {issues.length > 0 ? (
        <div
          className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/5 px-2 py-1.5"
          data-testid="fleet-architecture-issues"
        >
          <div className="flex items-center gap-1.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-500">
            <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
            {t('vault.fleet.architecture.issues.title', { count: String(issues.length) })}
          </div>
          <ul className="space-y-0.5">
            {issues.map((issue, index) => (
              <li
                key={`${issue.code}:${issue.unitId}:${issue.assetKey}:${index}`}
                className="text-[10.5px] leading-4 text-muted-foreground"
              >
                {t(issueKey(issue), {
                  assetKey: issue.assetKey,
                  unitName: issue.unitName,
                  candidates: (issue.candidateHostIds ?? []).join(', '),
                  actualEnvironment: issue.actualEnvironment ?? '',
                })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export default FleetArchitectureWorkList;

/**
 * The filter bar: what the operator is looking at.
 *
 * A chip is a filter, and a filter narrows the canvas rather than replacing
 * it. The chips are the three things the fleet knows about a machine beyond
 * where it sits — the group it belongs to, the cluster it is in, and the
 * tags it carries — so picking one of them is how the picture is narrowed
 * without re-deriving it.
 */

import React from 'react';
import { Boxes, Server, Tag } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { FleetFilter, FleetFilterKind, FleetFilterOption } from '../../domain/fleetFilters';

export type { FleetFilter, FleetFilterKind, FleetFilterOption };

export interface FleetFilterChipsProps {
  options: readonly FleetFilterOption[];
  active: FleetFilter | null;
  onChange: (filter: FleetFilter | null) => void;
}

const ICON: Record<FleetFilterKind, typeof Server> = {
  group: Server,
  cluster: Boxes,
  tag: Tag,
};

export function FleetFilterChips({ options, active, onChange }: FleetFilterChipsProps) {
  const { t } = useI18n();
  if (options.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-1.5"
      data-testid="fleet-filters"
    >
      {options.map(option => {
        const Icon = ICON[option.kind];
        const isActive = active?.kind === option.kind && active.id === option.id;
        return (
          <button
            key={`${option.kind}:${option.id}`}
            type="button"
            data-testid="fleet-filter-chip"
            data-filter-kind={option.kind}
            data-filter-id={option.id}
            aria-pressed={isActive}
            onClick={() => onChange(isActive ? null : { kind: option.kind, id: option.id })}
            className={`flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
              isActive
                ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
                : 'border-border/60 text-muted-foreground hover:bg-muted/60'
            }`}
          >
            <Icon size={10} className="shrink-0" />
            <span className="max-w-[12rem] truncate">{option.label}</span>
            <span className="text-[9px] opacity-70">{option.count}</span>
          </button>
        );
      })}
      {active ? (
        <button
          type="button"
          data-testid="fleet-filter-clear"
          onClick={() => onChange(null)}
          className="cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted/60"
        >
          {t('vault.fleet.filter.clear')}
        </button>
      ) : null}
    </div>
  );
}

export default FleetFilterChips;

/**
 * Which environment the fleet is showing.
 *
 * The picker is the one place the panel says out loud which world it is
 * looking at: `prod` and `staging` are different fleets, and the machines,
 * the history and the picture belong to the one that is picked. The aggregate
 * view — every environment at once — is offered too, for the operator who
 * wants the whole estate in front of them.
 *
 * The environments are a row of chips rather than a dropdown: a dropdown hides
 * the other environments, and the point of the isolation is that the operator
 * can see at a glance that `prod` and `staging` are separate worlds.
 */

import React from 'react';
import { Globe2, Layers } from 'lucide-react';

import type { FleetScope } from '../../domain/fleetScope';

export interface FleetScopeOption {
  /** `null` is the aggregate view — every environment at once. */
  scope: FleetScope;
  label: string;
  hostCount: number;
}

export interface FleetScopePickerProps {
  options: readonly FleetScopeOption[];
  value: FleetScope;
  onChange: (scope: FleetScope) => void;
}

export function FleetScopePicker({ options, value, onChange }: FleetScopePickerProps) {
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="fleet-scope-picker">
      {options.map(option => {
        const isAggregate = option.scope === null;
        const isActive = option.scope === value;
        const Icon = isAggregate ? Globe2 : Layers;
        return (
          <button
            key={isAggregate ? '__all__' : option.scope}
            type="button"
            data-testid="fleet-scope-option"
            data-scope={isAggregate ? 'all' : option.scope}
            aria-pressed={isActive}
            onClick={() => onChange(option.scope)}
            className={`flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
              isActive
                ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
                : 'border-border/60 text-muted-foreground hover:bg-muted/60'
            }`}
          >
            <Icon size={10} className="shrink-0" />
            <span className="max-w-[10rem] truncate">{option.label}</span>
            <span className="text-[9px] opacity-70">{option.hostCount}</span>
          </button>
        );
      })}
    </div>
  );
}

export default FleetScopePicker;

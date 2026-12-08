/**
 * The toolbar above the canvas: which environment, which view, and the two
 * actions that belong to the whole panel rather than to any one machine.
 */

import React from 'react';
import { LayoutGrid, Network, Wand2 } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { Button } from '../ui/button';
import FleetScopePicker, { type FleetScopeOption } from './FleetScopePicker';
import type { FleetScope } from '../../domain/fleetScope';

/** What the panel is showing. */
export type FleetViewMode = 'topology' | 'architecture';

export interface FleetToolbarProps {
  scopeOptions: readonly FleetScopeOption[];
  scope: FleetScope;
  onScopeChange: (scope: FleetScope) => void;
  onResetLayout: () => void;
  onCompose: () => void;
  composeOpen: boolean;
  /** The view on screen: the cluster's picture, or the architecture. */
  mode: FleetViewMode;
  onModeChange: (mode: FleetViewMode) => void;
}

export function FleetToolbar({
  scopeOptions,
  scope,
  onScopeChange,
  onResetLayout,
  onCompose,
  composeOpen,
  mode,
  onModeChange,
}: FleetToolbarProps) {
  const { t } = useI18n();

  return (
    <div
      className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-2"
      data-testid="fleet-toolbar"
    >
      <FleetScopePicker options={scopeOptions} value={scope} onChange={onScopeChange} />
      <Button
        size="sm"
        variant="ghost"
        className="h-7 gap-1 px-2 text-[11px]"
        onClick={onResetLayout}
        data-testid="fleet-reset-layout"
      >
        <LayoutGrid size={12} />
        {t('vault.fleet.toolbar.resetLayout')}
      </Button>
      <div className="flex items-center gap-1" data-testid="fleet-view-mode">
        <button
          type="button"
          aria-pressed={mode === 'topology'}
          onClick={() => onModeChange('topology')}
          data-testid="fleet-mode-topology"
          className={`flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition-colors ${
            mode === 'topology'
              ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
              : 'border-border/60 text-muted-foreground hover:bg-muted/60'
          }`}
        >
          <Network size={12} />
          {t('vault.fleet.toolbar.mode.topology')}
        </button>
        <button
          type="button"
          aria-pressed={mode === 'architecture'}
          onClick={() => onModeChange('architecture')}
          data-testid="fleet-mode-architecture"
          className={`flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition-colors ${
            mode === 'architecture'
              ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
              : 'border-border/60 text-muted-foreground hover:bg-muted/60'
          }`}
        >
          <LayoutGrid size={12} />
          {t('vault.fleet.toolbar.mode.architecture')}
        </button>
      </div>
      <div className="flex-1" />
      {mode === 'topology' ? (
        <Button
          size="sm"
          variant={composeOpen ? 'secondary' : 'default'}
          className="h-7 gap-1 px-2 text-[11px]"
          onClick={onCompose}
          data-testid="fleet-compose"
        >
          <Wand2 size={12} />
          {t('vault.fleet.toolbar.compose')}
        </Button>
      ) : null}
    </div>
  );
}

export default FleetToolbar;

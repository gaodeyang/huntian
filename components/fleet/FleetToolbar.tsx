/**
 * The toolbar above the canvas: which environment, and the two actions that
 * belong to the whole panel rather than to any one machine.
 */

import React from 'react';
import { LayoutGrid, Wand2 } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { Button } from '../ui/button';
import FleetScopePicker, { type FleetScopeOption } from './FleetScopePicker';
import type { FleetScope } from '../../domain/fleetScope';

export interface FleetToolbarProps {
  scopeOptions: readonly FleetScopeOption[];
  scope: FleetScope;
  onScopeChange: (scope: FleetScope) => void;
  onResetLayout: () => void;
  onCompose: () => void;
  composeOpen: boolean;
}

export function FleetToolbar({
  scopeOptions,
  scope,
  onScopeChange,
  onResetLayout,
  onCompose,
  composeOpen,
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
      <div className="flex-1" />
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
    </div>
  );
}

export default FleetToolbar;

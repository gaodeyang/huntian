import { Activity, BookMarked, Boxes, FileCode, FolderOpen, Globe, Key, LayoutGrid, NotebookText, Plug, Settings, Sparkles, SquareTerminal } from 'lucide-react';
import React from 'react';
import { useI18n } from '../../application/i18n/I18nProvider';
import { activeTabStore } from '../../application/state/activeTabStore';
import type { VaultSection } from '../VaultView';
import { useWorkbenchNavigation } from '../WorkbenchRail';
import { RippleButton } from '../ui/ripple';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { MonitorNavButton } from './MonitorNavButton';

interface VaultNavigationProps {
  current: VaultSection;
  onSelect: (section: VaultSection) => void;
  onSettings: () => void;
  onCreateLocalTerminal: () => void;
  collapsed: boolean;
  children?: React.ReactNode;
}

export function VaultNavigation({ current, onSelect, onSettings, onCreateLocalTerminal, collapsed, children }: VaultNavigationProps) {
  const { t } = useI18n();
  const navigation = useWorkbenchNavigation();
  const tab = navigation?.tab ?? 'vault';
  const select = (section: VaultSection) => {
    onSelect(section);
    activeTabStore.setActiveTabId('vault');
  };
  const item = (
    section: VaultSection | 'terminal' | 'sftp' | 'agent' | 'settings',
    Icon: typeof Boxes, label: string,
  ) => {
    const active = section === 'terminal' ? navigation?.inTerminal
      : section === 'sftp' ? tab === 'sftp' : tab === 'vault' && current === section;
    const disabled = section === 'agent' && !navigation?.canOpenAgent;
    const hint = disabled ? t('systemManager.noSession')
      : section === 'terminal' && active && navigation?.showHostTree
        ? t(navigation.treeOpen ? 'terminal.layer.hostTree.collapse' : 'terminal.layer.hostTree.expand')
        : label;
    const open = () => {
      switch (section) {
        case 'settings': return onSettings();
        case 'agent': return navigation?.openAgent();
        case 'sftp': return activeTabStore.setActiveTabId('sftp');
        case 'terminal': return navigation?.openTerminal(onCreateLocalTerminal);
        default: select(section);
      }
    };
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <RippleButton
            type="button"
            variant={active ? 'secondary' : 'ghost'}
            aria-current={active ? 'page' : undefined}
            aria-label={label}
            aria-disabled={disabled || undefined}
            data-plugin-vault-fallback={section === 'hosts' ? true : undefined}
            onClick={disabled ? undefined : open}
          >
            <Icon size={20} strokeWidth={1.75} aria-hidden />
            {!collapsed && <span className="max-w-full truncate">{label}</span>}
          </RippleButton>
        </TooltipTrigger>
        <TooltipContent side="right">{hint}</TooltipContent>
      </Tooltip>
    );
  };

  return (
    <>
      <nav className="vault-rail-actions min-h-0 flex-1 overflow-y-auto">
        {item('hosts', LayoutGrid, t('vault.nav.hosts'))}
        {item('terminal', SquareTerminal, t('common.terminal'))}
        {item('fleet', Boxes, t('vault.nav.fleet'))}
        {navigation?.showFiles && item('sftp', FolderOpen, 'SFTP')}
        <MonitorNavButton active={tab === 'vault' && current === 'monitor'} collapsed={collapsed} onClick={() => select('monitor')} />
        {item('notes', NotebookText, t('vault.nav.notes'))}
        <div className="mx-3 my-1 border-t border-border" />
        {item('keys', Key, t('vault.nav.keychain'))}
        {item('proxies', Globe, t('vault.nav.proxies'))}
        {item('port', Plug, t('vault.nav.portForwarding'))}
        {item('snippets', FileCode, t('vault.nav.scripts'))}
        {item('knownhosts', BookMarked, t('vault.nav.knownHosts'))}
        {item('logs', Activity, t('vault.nav.logs'))}
        {children}
      </nav>
      <div className="vault-rail-actions shrink-0 pt-1 pb-2">
        {item('agent', Sparkles, 'Agent')}
        {item('settings', Settings, t('common.settings'))}
      </div>
    </>
  );
}

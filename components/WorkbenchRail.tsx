import React from 'react';
import { Activity, Boxes, FolderOpen, LayoutGrid, NotebookText, Settings, Sparkles, SquareTerminal } from 'lucide-react';
import { useI18n } from '../application/i18n/I18nProvider';
import { useActiveTabId } from '../application/state/activeTabStore';
import { useTerminalHostTreeOpen, useToggleTerminalHostTree } from '../application/state/terminalHostTreeStore';
import { AppLogo } from './AppLogo';

interface WorkbenchRailProps {
  onSection: (section: 'hosts' | 'monitor' | 'fleet' | 'notes') => void;
  onSettings: () => void;
  onFiles: () => void;
  showFiles: boolean;
  showHostTree: boolean;
  sessions: readonly { id: string }[];
  workspaces: readonly { id: string }[];
}

/** Keep tab subscriptions on this leaf; the terminal surface stays mounted. */
export function WorkbenchRail({ onSection, onSettings, onFiles, showFiles, showHostTree, sessions, workspaces }: WorkbenchRailProps) {
  const { t } = useI18n();
  const tab = useActiveTabId();
  const treeOpen = useTerminalHostTreeOpen();
  const toggleTree = useToggleTerminalHostTree();
  if (!sessions.some(s => s.id === tab) && !workspaces.some(w => w.id === tab)) return null;

  const item = (
    Icon: typeof Boxes, label: string, action: () => void, pressed?: boolean, hint = label,
  ) => (
    <button type="button" title={hint} aria-label={hint} aria-pressed={pressed} onClick={action}>
      <Icon size={20} strokeWidth={1.75} aria-hidden />
      <span className="max-w-full truncate">{label}</span>
    </button>
  );

  return (
    <nav className="workbench-rail" aria-label="Huntian">
      <button type="button" aria-label="Huntian" onClick={() => onSection('hosts')}>
        <AppLogo className="h-7 w-auto" />
      </button>
      {item(LayoutGrid, t('vault.nav.hosts'), () => onSection('hosts'))}
      {showHostTree && item(SquareTerminal, t('common.terminal'), toggleTree, treeOpen,
        t(treeOpen ? 'terminal.layer.hostTree.collapse' : 'terminal.layer.hostTree.expand'))}
      {item(Boxes, t('vault.nav.fleet'), () => onSection('fleet'))}
      {showFiles && item(FolderOpen, 'SFTP', onFiles)}
      {item(Activity, t('monitor.title'), () => onSection('monitor'))}
      {item(NotebookText, t('vault.nav.notes'), () => onSection('notes'))}
      <div className="flex-1" />
      {item(Sparkles, 'Agent', () => window.dispatchEvent(new CustomEvent('huntian:toggle-ai-panel')), undefined, t('topTabs.aiAssistant'))}
      {item(Settings, t('common.settings'), onSettings)}
    </nav>
  );
}

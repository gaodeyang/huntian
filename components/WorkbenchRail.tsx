import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { activeTabStore, useActiveTabId } from '../application/state/activeTabStore';
import { useTerminalHostTreeOpen, useToggleTerminalHostTree } from '../application/state/terminalHostTreeStore';

interface RailHostProps {
  children: React.ReactNode;
  showFiles: boolean;
  showHostTree: boolean;
  sessions: readonly { id: string; hiddenFromTabs?: boolean }[];
  workspaces: readonly { id: string }[];
  orderedTabs: readonly string[];
}

const Host = createContext<{
  target: HTMLDivElement | null;
  showFiles: boolean;
  showHostTree: boolean;
  terminals: string[];
} | null>(null);

/** One rail outside the hidden Vault surface, without lifting Vault state into AppView. */
export function WorkbenchRailHost({ children, showFiles, showHostTree, sessions, workspaces, orderedTabs }: RailHostProps) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const value = useMemo(() => {
    const visible = new Set(sessions.filter(s => !s.hiddenFromTabs).map(s => s.id));
    for (const workspace of workspaces) visible.add(workspace.id);
    return { target, showFiles, showHostTree, terminals: orderedTabs.filter(id => visible.has(id)) };
  }, [target, showFiles, showHostTree, sessions, workspaces, orderedTabs]);
  return (
    <Host.Provider value={value}>
      <div ref={setTarget} className="contents" />
      {children}
    </Host.Provider>
  );
}

export function WorkbenchRail({ children }: { children: React.ReactNode }) {
  const host = useContext(Host);
  if (!host) return <>{children}</>;
  return host.target ? createPortal(children, host.target) : null;
}

export function useWorkbenchNavigation() {
  const host = useContext(Host);
  const tab = useActiveTabId();
  const treeOpen = useTerminalHostTreeOpen();
  const toggleTree = useToggleTerminalHostTree();
  const recent = useRef<string | null>(null);
  const inTerminal = host?.terminals.includes(tab) ?? false;
  useLayoutEffect(() => {
    if (inTerminal) recent.current = tab;
  }, [inTerminal, tab]);
  if (!host) return null;
  const target = inTerminal ? tab : host.terminals.find(id => id === recent.current) ?? host.terminals[0];
  return {
    tab, inTerminal, treeOpen,
    showHostTree: host.showHostTree,
    showFiles: host.showFiles,
    canOpenAgent: Boolean(target),
    openTerminal(createLocal: () => void) {
      if (inTerminal && host.showHostTree) toggleTree();
      else if (target) activeTabStore.setActiveTabId(target);
      else createLocal();
    },
    openAgent() {
      if (!target) return;
      if (!inTerminal) activeTabStore.setActiveTabId(target);
      window.dispatchEvent(new CustomEvent('huntian:toggle-ai-panel', {
        detail: inTerminal ? undefined : { openForTab: target },
      }));
    },
  };
}

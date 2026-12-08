/**
 * The architecture area: what each machine is for, and what it is expected to
 * have.
 *
 * A rollout says "run this command on these machines". An architecture says
 * something else: "these machines serve this business, and this is what each of
 * them is expected to have". The difference matters, because the first is a
 * command an operator typed and the second is a statement the operator made —
 * and the agent has to work out how to satisfy it.
 *
 * So the area is an editor, not a form. The declaration is a document — the
 * same YAML an operator would keep in a repository — and the list beside it is
 * the document read back against the vault: every machine it names, every
 * expectation it carries, and everything that did not line up. What the list
 * shows is exactly what the plan will contain, so approving the card approves
 * the list and not something else.
 *
 * The area is laid out the way the fleet's own mockup is: the document in a
 * card on the left, the plan and the machines in cards on the right, and the
 * state of the run in the strip along the bottom. The strip is where the
 * operator looks while the work is going on, so the phase and the goal sit
 * there — the two things that decide whether the run may start.
 *
 * Nothing here touches a machine. The area composes a plan and raises the
 * card; the approval and the grants are the harness's, and the run belongs to
 * the executor.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileCode2, FilePlus2, Save, Trash2 } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import {
  deleteArchitecture,
  saveArchitectureDocument,
  useArchitectures,
  useArchitectureOpenRequest,
} from '../../../application/state/architectureStore';
import {
  startArchitectureRun,
  stopArchitectureRun,
  useArchitectureRun,
} from '../../../application/state/architectureRunController';
import { useArchitectureWindows } from '../../../application/state/architectureWindowsStore';
import {
  parseArchitectureDocument,
  serializeArchitectureDocument,
} from '../../../domain/architectureDocument';
import { resolveArchitecture } from '../../../domain/architecturePlan';
import type { ArchitectureDeclaration } from '../../../domain/models/architecture';
import type { Host } from '../../../types';
import { Button } from '../../ui/button';
import { Textarea } from '../../ui/textarea';
import FleetArchitectureMachineList from './FleetArchitectureMachineList';
import FleetArchitectureWorkList from './FleetArchitectureWorkList';

/**
 * The document a new declaration starts from.
 *
 * It is a working example rather than an empty page: an operator reads it,
 * replaces the names with their own, and has a declaration. The names in it
 * match no machine on purpose — the issue list then says exactly which name to
 * replace with which machine.
 */
export const ARCHITECTURE_TEMPLATE = `name: My architecture
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: Frontend
        requirements:
          - kind: software
            name: nginx
            version: "1.25"
          - kind: service
            name: nginx
            state: running
          - kind: port
            port: 443
            protocol: tcp
`;

/** The header of a card: the mockup's small, spaced-out label. */
const cardHeaderClass =
  'flex items-center gap-1.5 border-b border-border/60 px-2.5 py-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground';

/** The body of a card. */
const cardBodyClass = 'space-y-2 p-2.5';

/**
 * The body of the document's card.
 *
 * It is a column rather than a stack because the editor takes the room that is
 * left: a declaration is read and written, and a two-line window onto a
 * document is not a window onto it.
 */
const documentBodyClass = 'flex min-h-0 flex-1 flex-col gap-2 p-2.5';

export interface FleetArchitectureAreaProps {
  /** The vault's machines: the declaration is resolved against them. */
  hosts: Host[];
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
}

export function FleetArchitectureArea({ hosts, onNotify }: FleetArchitectureAreaProps) {
  const { t } = useI18n();
  const declarations = useArchitectures();
  const openRequest = useArchitectureOpenRequest();
  const run = useArchitectureRun();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [text, setText] = useState(ARCHITECTURE_TEMPLATE);
  // What the editor last showed, so an unsaved edit is visible as such.
  const [loadedText, setLoadedText] = useState(ARCHITECTURE_TEMPLATE);
  const [goal, setGoal] = useState('');

  const dirty = text !== loadedText;

  // The document is read back on every keystroke, so the list beside it always
  // shows what the plan would contain right now — not what it contained when
  // the page was opened.
  const parsed = useMemo(
    () => parseArchitectureDocument(text, selectedId ? { id: selectedId } : {}),
    [text, selectedId],
  );

  const declaration = parsed.ok ? parsed.declaration : null;

  const resolution = useMemo(
    () => (declaration ? resolveArchitecture(declaration, hosts) : null),
    [declaration, hosts],
  );

  const loadDeclaration = useCallback((next: ArchitectureDeclaration) => {
    const serialized = serializeArchitectureDocument(next);
    setSelectedId(next.id);
    setText(serialized);
    setLoadedText(serialized);
    setGoal(next.name);
  }, []);

  // The first declaration is opened when the area appears, so an operator who
  // keeps several does not start from an empty page every time. An editor
  // holding unsaved edits is left alone.
  useEffect(() => {
    if (selectedId || declarations.length === 0 || dirty) return;
    loadDeclaration(declarations[0]);
  }, [declarations, selectedId, dirty, loadDeclaration]);

  // A declaration the conversation produced is opened when it arrives, so the
  // operator reads the document that was agreed. An editor holding unsaved
  // edits is left alone: what the operator is typing is theirs until they
  // save it, and the new declaration waits in the list beside it.
  const handledOpenRef = useRef<number | null>(null);
  useEffect(() => {
    if (!openRequest) return;
    if (handledOpenRef.current === openRequest.at) return;
    const target = declarations.find(entry => entry.id === openRequest.id);
    if (!target) return;
    handledOpenRef.current = openRequest.at;
    if (dirty) return;
    loadDeclaration(target);
    onNotify?.(t('vault.fleet.architecture.fromConversation', { name: target.name }));
  }, [openRequest, declarations, dirty, loadDeclaration, onNotify, t]);

  const handleNew = useCallback(() => {
    setSelectedId(null);
    setText(ARCHITECTURE_TEMPLATE);
    setLoadedText(ARCHITECTURE_TEMPLATE);
    setGoal('');
  }, []);

  const handleSave = useCallback(() => {
    const result = parseArchitectureDocument(text, selectedId ? { id: selectedId } : {});
    if (!result.ok) {
      onNotify?.(t('vault.fleet.architecture.saveFailed'), 'error');
      return;
    }
    const saved = saveArchitectureDocument(result.declaration);
    setSelectedId(saved.id);
    setLoadedText(text);
    onNotify?.(t('vault.fleet.architecture.saved', { name: saved.name }));
  }, [text, selectedId, onNotify, t]);

  const handleDelete = useCallback(() => {
    if (!selectedId) return;
    const removed = declarations.find(entry => entry.id === selectedId);
    deleteArchitecture(selectedId);
    const next = declarations.find(entry => entry.id !== selectedId);
    if (next) {
      loadDeclaration(next);
    } else {
      setSelectedId(null);
      setText(ARCHITECTURE_TEMPLATE);
      setLoadedText(ARCHITECTURE_TEMPLATE);
      setGoal('');
    }
    if (removed) onNotify?.(t('vault.fleet.architecture.deleted', { name: removed.name }));
  }, [selectedId, declarations, loadDeclaration, onNotify, t]);

  const handleStart = useCallback(() => {
    if (!declaration || !resolution) return;
    void startArchitectureRun({ declaration, resolution, goal, hosts });
  }, [declaration, resolution, goal, hosts]);

  const statuses = useMemo(() => {
    const map = new Map<string, 'pending' | 'approved' | 'rejected'>();
    for (const machine of run.machines) map.set(machine.hostId, machine.status);
    return map;
  }, [run.machines]);

  // What the run came to, machine by machine. The windows are the record of
  // the work, so the summary is read from them rather than kept twice.
  const windows = useArchitectureWindows();
  const succeeded = windows.filter(window => window.status === 'succeeded').length;
  const failed = windows.filter(window => window.status === 'failed').length;

  const workItems = resolution?.workItems ?? [];
  const issues = resolution?.issues ?? [];
  const awaitingApproval = run.phase === 'awaiting-approval';
  const canStart = Boolean(declaration)
    && workItems.length > 0
    && !awaitingApproval;

  const approvedCount = run.machines.filter(machine => machine.status === 'approved').length;
  const rejectedCount = run.machines.filter(machine => machine.status === 'rejected').length;

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="fleet-architecture"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1" data-testid="fleet-architecture-declarations">
          {declarations.length === 0 ? (
            <span className="text-[10.5px] text-muted-foreground">
              {t('vault.fleet.architecture.noDeclarations')}
            </span>
          ) : (
            declarations.map(entry => {
              const isActive = entry.id === selectedId;
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-testid="fleet-architecture-declaration"
                  data-declaration-id={entry.id}
                  aria-pressed={isActive}
                  onClick={() => loadDeclaration(entry)}
                  className={`max-w-[12rem] truncate rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                    isActive
                      ? 'border-foreground/30 bg-foreground/10 font-medium text-foreground'
                      : 'border-border/60 text-muted-foreground hover:bg-muted/60'
                  }`}
                >
                  {entry.name}
                </button>
              );
            })
          )}
        </div>
        <div className="flex-1" />
        <Button
          size="sm"
          variant="ghost"
          className="h-6 gap-1 px-2 text-[11px]"
          onClick={handleNew}
          data-testid="fleet-architecture-new"
        >
          <FilePlus2 size={12} />
          {t('vault.fleet.architecture.new')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 gap-1 px-2 text-[11px]"
          onClick={handleSave}
          disabled={!declaration}
          data-testid="fleet-architecture-save"
        >
          <Save size={12} />
          {t('vault.fleet.architecture.save')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-6 gap-1 px-2 text-[11px]"
          onClick={handleDelete}
          disabled={!selectedId}
          data-testid="fleet-architecture-delete"
        >
          <Trash2 size={12} />
          {t('vault.fleet.architecture.delete')}
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 gap-3 p-3">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col rounded-md border border-border/60 bg-card">
          <div className={cardHeaderClass}>
            <FileCode2 size={12} className="shrink-0" aria-hidden="true" />
            {t('vault.fleet.architecture.document.title')}
            <span className="ml-auto flex items-center gap-1.5 truncate normal-case tracking-normal">
              {dirty ? (
                <span
                  className="shrink-0 rounded-full border border-amber-500/40 px-1.5 text-[9.5px] text-amber-600"
                  data-testid="fleet-architecture-unsaved"
                >
                  {t('vault.fleet.architecture.unsaved')}
                </span>
              ) : null}
              <span className="truncate text-[11px] text-foreground">
                {declaration?.name ?? t('vault.fleet.architecture.document.untitled')}
              </span>
            </span>
          </div>
          <div className={documentBodyClass}>
            <Textarea
              value={text}
              onChange={event => setText(event.target.value)}
              spellCheck={false}
              className="min-h-0 flex-1 resize-none font-mono text-[11px] leading-5"
              aria-label={t('vault.fleet.architecture.editorLabel')}
              data-testid="fleet-architecture-editor"
            />
            {parsed.ok === true ? (
              <p className="text-[10.5px] leading-4 text-muted-foreground">
                {t('vault.fleet.architecture.editorHint')}
              </p>
            ) : (
              <div
                className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1.5"
                data-testid="fleet-architecture-document-errors"
              >
                <div className="text-[11px] font-medium text-destructive">
                  {t('vault.fleet.architecture.documentErrors', { count: String(parsed.errors.length) })}
                </div>
                <ul className="space-y-0.5">
                  {parsed.errors.map((error, index) => (
                    <li
                      key={`${error.path}:${index}`}
                      className="font-mono text-[10px] leading-4 text-muted-foreground"
                    >
                      {t('vault.fleet.architecture.documentError', {
                        path: error.path || 'document',
                        message: error.message,
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </section>

        <div className="flex min-h-0 w-[22rem] max-w-[40%] shrink-0 flex-col gap-3 overflow-y-auto">
          <section className="rounded-md border border-border/60 bg-card">
            <div className={cardHeaderClass}>
              {t('vault.fleet.architecture.work.title')}
              <span className="ml-auto normal-case tracking-normal">
                {t('vault.fleet.architecture.work.count', { count: String(workItems.length) })}
              </span>
            </div>
            <div className={cardBodyClass}>
              <FleetArchitectureWorkList
                items={workItems}
                issues={issues}
                statuses={statuses}
              />
              <p className="text-[10.5px] leading-4 text-muted-foreground">
                {t('vault.fleet.architecture.startHint')}
              </p>
            </div>
          </section>

          {windows.length > 0 ? (
            <section className="rounded-md border border-border/60 bg-card">
              <div className={cardHeaderClass}>
                {t('vault.fleet.architecture.machines.title')}
                <span className="ml-auto normal-case tracking-normal">
                  {t('vault.fleet.architecture.work.count', { count: String(windows.length) })}
                </span>
              </div>
              <div className={cardBodyClass}>
                <FleetArchitectureMachineList windows={windows} />
              </div>
            </section>
          ) : null}
        </div>
      </div>

      <div
        className="flex flex-wrap items-center gap-2 border-t border-border/60 bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground"
        data-testid="fleet-architecture-actions"
      >
        <span className="flex items-center gap-1.5">
          {run.phase === 'running' ? (
            <span className="h-2 w-2 animate-pulse rounded-full bg-primary" aria-hidden="true" />
          ) : null}
          {t(`vault.fleet.architecture.phase.${run.phase}`)}
        </span>
        {run.machines.length > 0 ? (
          <span>
            {t('vault.fleet.architecture.approvedCount', {
              approved: String(approvedCount),
              rejected: String(rejectedCount),
            })}
          </span>
        ) : null}
        <div className="flex-1" />
        {run.phase === 'completed' && windows.length > 0 ? (
          <span data-testid="fleet-architecture-summary">
            {t('vault.fleet.architecture.runSummary', {
              succeeded: String(succeeded),
              total: String(windows.length),
            })}
            {failed > 0
              ? ` · ${t('vault.fleet.architecture.runFailures', { count: String(failed) })}`
              : ''}
          </span>
        ) : null}
        <input
          type="text"
          value={goal}
          onChange={event => setGoal(event.target.value)}
          placeholder={t('vault.fleet.architecture.goalPlaceholder')}
          aria-label={t('vault.fleet.architecture.goalLabel')}
          className="h-7 w-56 rounded-md border border-input bg-background px-2 text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring"
          data-testid="fleet-architecture-goal"
        />
        <Button
          size="sm"
          className="h-7 px-3 text-[11px]"
          onClick={handleStart}
          disabled={!canStart}
          data-testid="fleet-architecture-start"
        >
          {t('vault.fleet.architecture.start')}
        </Button>
        {run.phase === 'running' ? (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-3 text-[11px]"
            onClick={stopArchitectureRun}
            data-testid="fleet-architecture-stop"
          >
            {t('vault.fleet.architecture.stop')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export default FleetArchitectureArea;

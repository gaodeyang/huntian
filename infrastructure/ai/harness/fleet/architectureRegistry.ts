/**
 * The architecture declarations the conversation produces.
 *
 * An architecture declaration is a document: it says what each machine is for
 * and what that machine is expected to have. It is not vault data, it holds no
 * credentials, and nothing is configured because of it — it is the input to a
 * plan, and the plan is what the operator approves.
 *
 * The natural way to write one is to talk. The operator and the agent settle
 * the units and the machines in conversation, and the agent writes down what
 * was agreed as one YAML document. The fleet panel then shows that document
 * read back against the vault, so what the operator approves is exactly what
 * was written.
 *
 * The harness owns the parsing: a document that does not parse never reaches
 * the store, so what is kept is always a declaration. The app owns the
 * keeping: the store lives in the application layer, so the app registers the
 * writer here and the harness writes through it — the same shape the fleet's
 * target resolver already uses.
 */

import type { ArchitectureDeclaration } from '../../../../domain/models/architecture';

export interface ArchitectureDocumentWriter {
  /** The declarations the operator keeps. */
  list(): ArchitectureDeclaration[];
  /**
   * Keeps a declaration under its own id and returns what was kept.
   *
   * The version is the writer's to bump: a document that is edited becomes a
   * new version of the same declaration, not a second declaration beside it.
   */
  save(declaration: ArchitectureDeclaration): ArchitectureDeclaration;
}

let writer: ArchitectureDocumentWriter | undefined;

/** Registers the app-provided writer; undefined clears it. */
export function setArchitectureDocumentWriter(next: ArchitectureDocumentWriter | undefined): void {
  writer = next;
}

export function getArchitectureDocumentWriter(): ArchitectureDocumentWriter | undefined {
  return writer;
}

export function _resetArchitectureDocumentWriterForTests(): void {
  writer = undefined;
}

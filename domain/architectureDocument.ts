/**
 * The architecture declaration as a document.
 *
 * People write architectures in text, not in forms: a YAML file in a repository,
 * a page in a wiki, a message in a chat. This is the door that takes such a
 * document and turns it into a declaration the fleet can resolve.
 *
 * The parser is strict on purpose. A misspelled key — `requirments`, say —
 * would otherwise be dropped in silence, and the operator would approve a plan
 * that quietly does less than they wrote. Every unknown key and every missing
 * field is reported with the path that holds it, so the editor can point at the
 * line that needs fixing.
 *
 * The document is the only place a declaration enters the app from the
 * outside; everything after it is ordinary data.
 */

import { LineCounter, parseDocument, stringify } from 'yaml';

import type {
  ArchitectureAsset,
  ArchitectureConfigSource,
  ArchitectureDeclaration,
  ArchitectureRequirement,
  ArchitectureUnit,
} from './models/architecture';

/** One thing wrong with a document, and where it is. */
export interface ArchitectureDocumentError {
  /** The path of the offending value: `units[0].assets[1].role`. */
  path: string;
  message: string;
  /** The line the value is on, when the parser knows it. */
  line?: number;
}

export type ArchitectureDocumentResult =
  | { ok: true; declaration: ArchitectureDeclaration }
  | { ok: false; errors: ArchitectureDocumentError[] };

/** The keys each level accepts. Anything else is a typo, and a typo is an error. */
const UNIT_KEYS = new Set(['id', 'name', 'environment', 'assets', 'notes']);
const ASSET_KEYS = new Set(['assetKey', 'role', 'hostId', 'requirements']);
const REQUIREMENT_KEYS = new Set(['kind', 'name', 'version', 'state', 'port', 'protocol', 'path', 'source']);
const SOURCE_KEYS = new Set(['kind', 'content', 'path', 'noteId']);

/** Collects errors so the editor can show all of them at once. */
class Issues {
  readonly errors: ArchitectureDocumentError[] = [];

  constructor(private readonly lines?: DocumentLines) {}

  add(path: string, message: string, line?: number): void {
    this.errors.push(line === undefined ? { path, message } : { path, message, line });
  }

  /** Adds an error about the value at `path`, pointing at its line. */
  addAt(path: string, message: string): void {
    this.add(path, message, this.lines?.lineAt(path));
  }

  get empty(): boolean {
    return this.errors.length === 0;
  }
}

/**
 * Where the values of a document sit.
 *
 * The declaration is read from the document's plain JavaScript, which has
 * forgotten where every value came from. The yaml document still knows, so the
 * line of a value is found by walking back to its node — that is what lets the
 * editor point at the line that needs fixing rather than at a path.
 */
class DocumentLines {
  constructor(
    private readonly doc: ReturnType<typeof parseDocument>,
    private readonly counter: LineCounter,
  ) {}

  lineAt(path: string): number | undefined {
    const segments = yamlPathOf(path);
    if (segments.length === 0) return undefined;
    const node = this.doc.getIn(segments, true) as { range?: [number, number, number] } | undefined;
    const range = node?.range;
    if (!range) return undefined;
    return this.counter.linePos(range[0])?.line ?? undefined;
  }
}

/**
 * Turns a path of ours into the document's own path.
 *
 * Ours reads `units[0].assets[1].role`; the document's is `['units', 0,
 * 'assets', 1, 'role']`. The `document` prefix is ours alone — the root of the
 * document has no name for itself — so it is dropped.
 */
function yamlPathOf(path: string): (string | number)[] {
  const segments: (string | number)[] = [];
  for (const part of path.split('.')) {
    if (!part) continue;
    const match = /^([^[\]]+)((?:\[\d+\])*)$/.exec(part);
    if (!match) continue;
    if (segments.length === 0 && match[1] === 'document') continue;
    segments.push(match[1]);
    for (const index of match[2].matchAll(/\[(\d+)\]/g)) segments.push(Number(index[1]));
  }
  return segments;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The path of a field inside its parent. */
function joinPath(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function readString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  issues: Issues,
  options: { required?: boolean } = {},
): string | undefined {
  const raw = value[key];
  if (raw === undefined || raw === null) {
    if (options.required) issues.addAt(joinPath(path, key), 'is required');
    return undefined;
  }
  if (typeof raw !== 'string') {
    issues.addAt(joinPath(path, key), 'must be a string');
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed && options.required) {
    issues.addAt(joinPath(path, key), 'must not be empty');
    return undefined;
  }
  return trimmed;
}

function readUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  issues: Issues,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) issues.addAt(joinPath(path, key), 'is not a known field');
  }
}


function parseConfigSource(
  raw: unknown,
  path: string,
  issues: Issues,
): ArchitectureConfigSource | undefined {
  if (!isRecord(raw)) {
    issues.addAt(path, 'must be a mapping');
    return undefined;
  }
  readUnknownKeys(raw, SOURCE_KEYS, path, issues);
  const kind = readString(raw, 'kind', path, issues, { required: true });
  if (kind === 'inline') {
    const content = typeof raw.content === 'string' ? raw.content : '';
    if (typeof raw.content !== 'string') issues.addAt(`${path}.content`, 'must be a string');
    return { kind: 'inline', content };
  }
  if (kind === 'local-file') {
    const filePath = readString(raw, 'path', path, issues, { required: true });
    if (!filePath) return undefined;
    return { kind: 'local-file', path: filePath };
  }
  if (kind === 'vault-note') {
    const noteId = readString(raw, 'noteId', path, issues, { required: true });
    if (!noteId) return undefined;
    return { kind: 'vault-note', noteId };
  }
  if (kind) issues.addAt(`${path}.kind`, 'must be one of: inline, local-file, vault-note');
  return undefined;
}

function parseRequirement(
  raw: unknown,
  path: string,
  issues: Issues,
): ArchitectureRequirement | undefined {
  if (!isRecord(raw)) {
    issues.addAt(path, 'must be a mapping');
    return undefined;
  }
  readUnknownKeys(raw, REQUIREMENT_KEYS, path, issues);
  const kind = readString(raw, 'kind', path, issues, { required: true });
  if (!kind) return undefined;

  if (kind === 'software') {
    const name = readString(raw, 'name', path, issues, { required: true });
    if (!name) return undefined;
    const version = readString(raw, 'version', path, issues);
    return version ? { kind: 'software', name, version } : { kind: 'software', name };
  }
  if (kind === 'service') {
    const name = readString(raw, 'name', path, issues, { required: true });
    const state = readString(raw, 'state', path, issues, { required: true });
    if (!name || (state !== 'running' && state !== 'stopped')) {
      if (state && state !== 'running' && state !== 'stopped') {
        issues.addAt(`${path}.state`, 'must be one of: running, stopped');
      }
      return undefined;
    }
    return { kind: 'service', name, state };
  }
  if (kind === 'port') {
    const rawPort = raw.port;
    if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
      issues.addAt(`${path}.port`, 'must be an integer between 1 and 65535');
      return undefined;
    }
    const protocol = readString(raw, 'protocol', path, issues);
    if (protocol === 'tcp' || protocol === 'udp') {
      return { kind: 'port', port: rawPort, protocol };
    }
    if (protocol !== undefined) {
      issues.addAt(`${path}.protocol`, 'must be one of: tcp, udp');
      return undefined;
    }
    return { kind: 'port', port: rawPort };
  }
  if (kind === 'config') {
    const configPath = readString(raw, 'path', path, issues, { required: true });
    if (!configPath) return undefined;
    const source = parseConfigSource(raw.source, `${path}.source`, issues);
    if (!source) return undefined;
    return { kind: 'config', path: configPath, source };
  }
  issues.addAt(`${path}.kind`, 'must be one of: software, service, port, config');
  return undefined;
}

function parseAsset(
  raw: unknown,
  path: string,
  issues: Issues,
): ArchitectureAsset | undefined {
  if (!isRecord(raw)) {
    issues.addAt(path, 'must be a mapping');
    return undefined;
  }
  readUnknownKeys(raw, ASSET_KEYS, path, issues);
  const assetKey = readString(raw, 'assetKey', path, issues, { required: true });
  const role = readString(raw, 'role', path, issues, { required: true });
  const hostId = readString(raw, 'hostId', path, issues);
  if (!assetKey || !role) return undefined;

  const rawRequirements = raw.requirements;
  if (!Array.isArray(rawRequirements)) {
    issues.addAt(`${path}.requirements`, 'must be a list');
    return undefined;
  }
  const requirements: ArchitectureRequirement[] = [];
  rawRequirements.forEach((entry, index) => {
    const requirement = parseRequirement(entry, `${path}.requirements[${index}]`, issues);
    if (requirement) requirements.push(requirement);
  });
  return {
    assetKey,
    role,
    ...(hostId ? { hostId } : {}),
    requirements,
  };
}

function parseUnit(
  raw: unknown,
  path: string,
  issues: Issues,
): ArchitectureUnit | undefined {
  if (!isRecord(raw)) {
    issues.addAt(path, 'must be a mapping');
    return undefined;
  }
  readUnknownKeys(raw, UNIT_KEYS, path, issues);
  const id = readString(raw, 'id', path, issues, { required: true });
  const name = readString(raw, 'name', path, issues, { required: true });
  const environment = readString(raw, 'environment', path, issues, { required: true });
  if (!id || !name || !environment) return undefined;

  const notes = readString(raw, 'notes', path, issues);
  const rawAssets = raw.assets;
  if (!Array.isArray(rawAssets)) {
    issues.addAt(`${path}.assets`, 'must be a list');
    return undefined;
  }
  const assets: ArchitectureAsset[] = [];
  rawAssets.forEach((entry, index) => {
    const asset = parseAsset(entry, `${path}.assets[${index}]`, issues);
    if (asset) assets.push(asset);
  });
  return {
    id,
    name,
    environment,
    assets,
    ...(notes ? { notes } : {}),
  };
}

/**
 * Parses an architecture document.
 *
 * The result is either a declaration or the list of what is wrong with the
 * text. Nothing is repaired and nothing is dropped silently: a document with
 * an error yields no declaration at all, because a declaration missing half of
 * its units is worse than no declaration.
 */
export function parseArchitectureDocument(
  text: string,
  options: { id?: string; now?: number } = {},
): ArchitectureDocumentResult {
  // The counter is what turns a value's offset in the source into the line the
  // editor should point at, so the parser has to be told to keep track of it.
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter });
  const issues = new Issues(new DocumentLines(doc, counter));
  for (const error of doc.errors) {
    issues.add(
      'document',
      error.message,
      error.linePos?.[0]?.line ?? undefined,
    );
  }
  if (!issues.empty) return { ok: false, errors: issues.errors };

  const root = doc.toJS({ maxAliasCount: 100 });
  if (!isRecord(root)) {
    issues.addAt('document', 'must be a mapping');
    return { ok: false, errors: issues.errors };
  }
  readUnknownKeys(root, new Set(['name', 'units']), '', issues);

  const name = readString(root, 'name', 'document', issues, { required: true });
  const rawUnits = root.units;
  if (!Array.isArray(rawUnits)) {
    issues.addAt('document.units', 'must be a list');
    return { ok: false, errors: issues.errors };
  }
  if (!name) return { ok: false, errors: issues.errors };

  const units: ArchitectureUnit[] = [];
  rawUnits.forEach((entry, index) => {
    const unit = parseUnit(entry, `units[${index}]`, issues);
    if (unit) units.push(unit);
  });
  if (!issues.empty) return { ok: false, errors: issues.errors };

  const now = options.now ?? Date.now();
  return {
    ok: true,
    declaration: {
      id: options.id ?? `arch_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      version: 1,
      updatedAt: now,
      units,
    },
  };
}

/**
 * The declaration as a document.
 *
 * The round trip is the point: what the operator edits in the panel is the
 * same text they would paste into a file, so a declaration can live in a
 * repository and be imported from there.
 */
export function serializeArchitectureDocument(declaration: ArchitectureDeclaration): string {
  const document = {
    name: declaration.name,
    units: declaration.units.map(unit => ({
      id: unit.id,
      name: unit.name,
      environment: unit.environment,
      ...(unit.notes ? { notes: unit.notes } : {}),
      assets: unit.assets.map(asset => ({
        assetKey: asset.assetKey,
        role: asset.role,
        ...(asset.hostId ? { hostId: asset.hostId } : {}),
        requirements: asset.requirements.map(requirement => {
          if (requirement.kind === 'software') {
            return requirement.version
              ? { kind: 'software', name: requirement.name, version: requirement.version }
              : { kind: 'software', name: requirement.name };
          }
          if (requirement.kind === 'service') {
            return { kind: 'service', name: requirement.name, state: requirement.state };
          }
          if (requirement.kind === 'port') {
            return requirement.protocol
              ? { kind: 'port', port: requirement.port, protocol: requirement.protocol }
              : { kind: 'port', port: requirement.port };
          }
          return { kind: 'config', path: requirement.path, source: requirement.source };
        }),
      })),
    })),
  };
  return stringify(document, { indent: 2, lineWidth: 0 });
}

/**
 * A2UI surface plumbing for ask_user — the Huntian-side thin layer around
 * the official @a2ui packages (docs/huntian/agent-a2ui.md §0).
 *
 * What lives here and why:
 *  - `checkSurfaceBudget`: token/render cost limits. The official processor
 *    validates protocol correctness; nothing in it bounds how much the model
 *    may generate, so the budget check runs FIRST and refuses cheaply.
 *  - `buildSurfaceMessages`: wraps a {components, dataModel} declaration into
 *    the official v1.0 message sequence (createSurface with sendDataModel so
 *    the renderer reports user input back, then updateComponents).
 *  - `validateSurface`: headless run of the official MessageProcessor with
 *    zod validation — the same engine the card will use at render time, so
 *    what the model sees as errors is exactly what the renderer would reject.
 *
 * The model never gets to pick catalogs or surfaces lifecycle here: one
 * surface per interaction, basicCatalog only (custom Huntian components join
 * later via the official catalog extension mechanism).
 */

import { PayloadValidator, STRICT_VALIDATION } from '@a2ui/web_core/validation';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';

/** Structural budget — one surface stays cheap to render and to tokenize. */
export const SURFACE_BUDGET = {
  maxComponents: 40,
  maxChildRefs: 12,
  maxStringChars: 4000,
  maxDataModelBytes: 20_000,
} as const;

const MAX_CHILD_REFS = SURFACE_BUDGET.maxChildRefs;

/** The model-facing input shape for ask_user's `surface` parameter. */
export interface AskUserSurfaceInput {
  components?: unknown;
  dataModel?: unknown;
}

/** Cheap structural limits, independent of protocol correctness. */
export function checkSurfaceBudget(input: AskUserSurfaceInput): string[] {
  const errors: string[] = [];
  if (!Array.isArray(input.components) || input.components.length === 0) {
    return ['components must be a non-empty array.'];
  }
  if (input.components.length > SURFACE_BUDGET.maxComponents) {
    errors.push(`components exceeds ${SURFACE_BUDGET.maxComponents} entries.`);
  }
  for (const [index, entry] of (input.components as unknown[]).entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`components[${index}] must be an object.`);
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.component !== 'string') {
      errors.push(`components[${index}].component must be a component name from the catalog.`);
    }
    if (Array.isArray(record.children) && record.children.length > MAX_CHILD_REFS) {
      errors.push(`components[${index}].children exceeds ${MAX_CHILD_REFS} references.`);
    }
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && value.length > SURFACE_BUDGET.maxStringChars) {
        errors.push(`components[${index}].${key} exceeds ${SURFACE_BUDGET.maxStringChars} characters.`);
      }
    }
  }
  const serialized = JSON.stringify(input.dataModel ?? {});
  if (serialized !== undefined && serialized.length > SURFACE_BUDGET.maxDataModelBytes) {
    errors.push(`dataModel exceeds ${SURFACE_BUDGET.maxDataModelBytes} bytes.`);
  }
  return errors;
}

/**
 * The v1.0 surface container's child points at the component with id
 * "root" — a table without one renders nothing. The model may omit it (a
 * flat list of components is the natural thing to write), so the builder
 * wraps the top level in a Column named root. An explicit root is kept as-is.
 */
function withRootComponent(components: unknown[]): unknown[] {
  const hasRoot = components.some(
    entry => typeof entry === 'object' && entry !== null && (entry as { id?: unknown }).id === 'root',
  );
  if (hasRoot) return components;
  const childIds = components
    .filter(entry => typeof entry === 'object' && entry !== null)
    .map(entry => String((entry as { id?: unknown }).id));
  return [
    { id: 'root', component: 'Column', children: childIds },
    ...components,
  ];
}

/** Official v1.0 message sequence for one interaction surface. */
export function buildSurfaceMessages(
  surfaceId: string,
  input: AskUserSurfaceInput,
): Array<Record<string, unknown>> {
  const components = Array.isArray(input.components)
    ? withRootComponent(input.components)
    : input.components;
  return [
    {
      version: '1.0',
      createSurface: {
        surfaceId,
        catalogId: basicCatalog.id,
        // The card answers with the user's input; the renderer data model is
        // how that input travels back (getRendererDataModel).
        sendDataModel: true,
        ...(input.dataModel !== undefined ? { dataModel: input.dataModel } : {}),
      },
    },
    {
      version: '1.0',
      updateComponents: { surfaceId, components },
    },
  ];
}

/**
 * Headless validation through the official strict validator, plus the two
 * structural checks the official layer leaves to the renderer: dangling
 * child references, and a missing action to answer with. Returns human-
 * readable errors for the model; empty means the card will render.
 */
export function validateSurface(
  surfaceId: string,
  input: AskUserSurfaceInput,
): Array<{ code?: string; message?: string }> {
  const errors: Array<{ code?: string; message?: string }> = [];
  const validator = new PayloadValidator(basicCatalog, STRICT_VALIDATION);
  const components = input.components as Array<Record<string, unknown>>;
  const known = new Set(components.map(component => String(component.id)));
  let hasAction = false;
  for (const component of components) {
    try {
      validator.validateComponent(component);
    } catch (error) {
      errors.push({ code: 'VALIDATION', message: error instanceof Error ? error.message.split('\n')[0] : String(error) });
      continue;
    }
    if (component.component === 'Button') hasAction = true;
    for (const ref of Array.isArray(component.children) ? component.children : []) {
      if (!known.has(String(ref))) {
        errors.push({ code: 'DANGLING_CHILD', message: `Component ${String(component.id)} references unknown child "${String(ref)}".` });
      }
    }
    if (component.child !== undefined && !known.has(String(component.child))) {
      errors.push({ code: 'DANGLING_CHILD', message: `Component ${String(component.id)} references unknown child "${String(component.child)}".` });
    }
  }
  if (!hasAction) {
    errors.push({ code: 'NO_ACTION', message: 'The surface needs at least one Button with an action to answer with.' });
  }
  void surfaceId;
  return errors;
}

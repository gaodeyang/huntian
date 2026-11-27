/**
 * Naming rules for external tools (docs/huntian/spec.md §8).
 *
 * Provider tool names are restricted to letters, digits, underscore and dash,
 * so a server-side name like `read file` or `fs.read` has to be flattened
 * before the model sees it. Two servers may contribute the same tool name, so
 * the source slug prefixes it and a numeric suffix breaks a residual
 * collision.
 *
 * The module is pure — names in, names out — so the rules are testable
 * without a server.
 */

/** Provider tool names are restricted to letters, digits, underscore and dash. */
export function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_{2,}/g, '_');
  return cleaned.replace(/^[-_]+|[-_]+$/g, '') || 'tool';
}

/** The slug a source contributes to the model-visible tool name. */
export function sourceSlug(sourceName: string): string {
  const withoutScope = sourceName.includes(':')
    ? sourceName.slice(sourceName.indexOf(':') + 1)
    : sourceName;
  return sanitizeToolName(withoutScope);
}

/**
 * Truncates a tool description — a blurb is not a document. An external
 * source is not trusted to keep its descriptions short, so the cap is
 * enforced here rather than asked for.
 */
export function capDescription(description: string, max: number): string {
  const trimmed = description.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

/**
 * Builds a model-visible name for a tool and keeps it unique.
 *
 * The base is `<source>_<tool>`; a residual collision gets `_2`, `_3`, …
 * The returned name is never empty and never contains a character a provider
 * would reject.
 */
export function uniqueToolName(
  sourceName: string,
  slug: string,
  used: Set<string>,
): string {
  const base = sanitizeToolName(`${sourceSlug(sourceName)}_${slug}`);
  let name = base;
  let suffix = 2;
  while (used.has(name)) {
    name = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(name);
  return name;
}

/**
 * The tool part of a name, unique inside one source. Two remote tools may
 * sanitize to the same slug (`write file` and `write_file`), and the slug
 * is part of the capability id — so the collision has to be broken before
 * the id is built, not after.
 */
export function uniqueToolSlug(toolName: string, used: Set<string>): string {
  const base = sanitizeToolName(toolName);
  let slug = base;
  let suffix = 2;
  while (used.has(slug)) {
    slug = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(slug);
  return slug;
}

/**
 * The synthetic capability id an external tool gets. It is not a catalog
 * capability: it only exists so the tool can live in an external group and
 * be named in a permission rule.
 */
export function externalCapabilityId(
  scope: 'mcp' | 'plugin',
  sourceName: string,
  slug: string,
): string {
  return `${scope}:${sourceName}.${slug}`;
}

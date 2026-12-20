// A minimal JSON skeleton of a contract, walked from its exported JSON Schema (the same document `acp schema get` prints): required fields with type placeholders.
// Offline and pure. The skeleton shows the shape; its placeholder values are NOT valid data and must be replaced (strings are written as "<...>").

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);

export interface SkeletonOptions {
  /** Include optional properties too (default: required properties only). */
  optional?: boolean;
  /** Which branch of a top-level anyOf / oneOf to take (default 0). */
  branch?: number;
}
export interface Skeleton { value: unknown; branches: number; branch: number }

const MAX_DEPTH = 12;

/** A schema no JSON value can satisfy (Zod exports `z.undefined()` as `{ not: {} }`): it has nothing to show in a skeleton. */
function isUninhabitable(schema: Json): boolean {
  return isObject(schema.not) && Object.keys(schema.not).length === 0
    && !('type' in schema) && !('$ref' in schema) && !('enum' in schema) && !('const' in schema)
    && !('anyOf' in schema) && !('oneOf' in schema) && !('allOf' in schema);
}

/** Follow a JSON-pointer `$ref` ("#/definitions/Name/properties/x") inside the exported document. */
function resolveRef(root: Json, ref: string): Json {
  if (!ref.startsWith('#/')) return {};
  let node: unknown = root;
  for (const part of ref.slice(2).split('/').map(p => p.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    node = isObject(node) ? node[part] : Array.isArray(node) ? node[Number(part)] : undefined;
    if (node === undefined) return {};
  }
  return isObject(node) ? node : {};
}

function placeholderString(schema: Json): string {
  const pattern = typeof schema.pattern === 'string' ? schema.pattern : '';
  if (/a-f0-9\]\{64\}/.test(pattern)) return '<sha256: 64 位小写十六进制>';
  switch (schema.format) {
    case 'date-time': return '<ISO-8601 时间，如 2026-01-01T00:00:00.000Z>';
    case 'date': return '<YYYY-MM-DD>';
    case 'uuid': return '<uuid>';
    case 'uri': case 'url': return '<url>';
    case 'email': return '<email>';
    default: return '<string>';
  }
}

function walk(root: Json, schema: Json, options: SkeletonOptions, depth: number, seen: readonly string[], branch?: number): unknown {
  if (typeof schema.$ref === 'string') {
    if (seen.includes(schema.$ref) || depth > MAX_DEPTH) return null;
    return walk(root, resolveRef(root, schema.$ref), options, depth + 1, [...seen, schema.$ref], branch);
  }
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  for (const key of ['anyOf', 'oneOf'] as const) {
    const choices = schema[key];
    if (Array.isArray(choices) && choices.length) {
      // A nullable wrapper (`anyOf: [X, {type: null}]`) shows X; a real union shows the chosen branch.
      const real = choices.filter(choice => !(isObject(choice) && choice.type === 'null'));
      const pick = (branch ?? 0) < real.length ? real[branch ?? 0] : real[0];
      return walk(root, isObject(pick) ? pick : {}, options, depth + 1, seen);
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    const parts = schema.allOf.map(part => walk(root, isObject(part) ? part : {}, options, depth + 1, seen));
    return parts.every(isObject) ? Object.assign({}, ...(parts as Json[])) : parts[0];
  }
  const type = Array.isArray(schema.type) ? schema.type.find(t => t !== 'null') ?? 'null' : schema.type;
  if (type === 'object' || (type === undefined && isObject(schema.properties))) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
    const out: Json = {};
    for (const [name, child] of Object.entries(properties)) {
      if (!options.optional && !required.has(name)) continue;
      if (isObject(child) && isUninhabitable(child)) continue;
      out[name] = walk(root, isObject(child) ? child : {}, options, depth + 1, seen);
    }
    return out;
  }
  if (type === 'array') {
    const items = isObject(schema.items) ? schema.items : undefined;
    if (!items || Object.keys(items).length === 0 || depth > MAX_DEPTH) return [];
    const minItems = typeof schema.minItems === 'number' ? schema.minItems : 0;
    // One element shows the item shape; more only when the schema demands them.
    return Array.from({ length: Math.max(1, Math.min(minItems, 3)) }, () => walk(root, items, options, depth + 1, seen));
  }
  if (type === 'integer' || type === 'number') {
    if (typeof schema.minimum === 'number') return schema.minimum;
    if (typeof schema.exclusiveMinimum === 'number') return Math.floor(schema.exclusiveMinimum) + 1;
    return typeof schema.default === 'number' ? schema.default : 0;
  }
  if (type === 'boolean') return typeof schema.default === 'boolean' ? schema.default : false;
  if (type === 'null') return null;
  if (type === 'string') return placeholderString(schema);
  return null;
}

/** The skeleton of an exported JSON Schema document (`{ $ref, definitions }` as `exportJsonSchema` produces). */
export function skeletonOf(document: Json, options: SkeletonOptions = {}): Skeleton {
  const rootSchema = typeof document.$ref === 'string' ? resolveRef(document, document.$ref) : document;
  const union = (['anyOf', 'oneOf'] as const).map(key => rootSchema[key]).find(Array.isArray) as unknown[] | undefined;
  const branches = union ? union.filter(choice => !(isObject(choice) && choice.type === 'null')).length : 1;
  const branch = Math.min(Math.max(options.branch ?? 0, 0), Math.max(branches - 1, 0));
  return { value: walk(document, rootSchema, options, 0, typeof document.$ref === 'string' ? [document.$ref] : [], options.branch), branches, branch };
}

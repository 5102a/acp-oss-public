/**
 * Lightweight zero-dependency JSON Schema Draft 2020-12 validator for offline contract tests.
 * Covers every keyword used by the frozen AVS v1 schemas:
 * `$defs`, `$ref`, `type`, `const`, `enum`, `properties`, `patternProperties`, `additionalProperties`,
 * `required`, `minLength`, `maxLength`, `pattern`, `format` (`date-time`), `minimum`, `maximum`,
 * `exclusiveMinimum`, `multipleOf`, `minItems`, `maxItems`, `uniqueItems`, `prefixItems`, `items`,
 * `contains`, `minContains`, `oneOf`, `allOf`, `if`/`then`/`else`, `not`.
 */

export type JsonSchema = boolean | Record<string, unknown>;

export interface SchemaValidationError {
  path: string;
  message: string;
}

const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(k =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

function matchesType(value: unknown, typeName: string): boolean {
  switch (typeName) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    default: return false;
  }
}

function resolveRef(root: Record<string, unknown>, ref: string): JsonSchema {
  if (!ref.startsWith("#/")) {
    throw new Error(`Unsupported external $ref: ${ref}`);
  }
  const segments = ref.slice(2).split("/").map(seg => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const seg of segments) {
    if (!current || typeof current !== "object" || !(seg in (current as Record<string, unknown>))) {
      throw new Error(`Unresolvable $ref: ${ref}`);
    }
    current = (current as Record<string, unknown>)[seg];
  }
  return current as JsonSchema;
}

function isMultipleOf(value: number, divisor: number): boolean {
  if (divisor <= 0) return false;
  const quotient = value / divisor;
  return Math.abs(quotient - Math.round(quotient)) <= 1e-9;
}

function checkNode(root: Record<string, unknown>, schema: JsonSchema, value: unknown, path: string): SchemaValidationError[] {
  if (schema === true) return [];
  if (schema === false) return [{ path, message: "value disallowed by false schema" }];

  const errors: SchemaValidationError[] = [];

  if (typeof schema.$ref === "string") {
    errors.push(...checkNode(root, resolveRef(root, schema.$ref), value, path));
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some(t => typeof t === "string" && matchesType(value, t))) {
      errors.push({ path, message: `expected type ${allowed.join("|")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}` });
      return errors;
    }
  }

  if ("const" in schema && !deepEqual(value, schema.const)) {
    errors.push({ path, message: `expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}` });
  }

  if (Array.isArray(schema.enum) && !schema.enum.some(item => deepEqual(value, item))) {
    errors.push({ path, message: `value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}` });
  }

  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      errors.push({ path, message: `string length ${len} < minLength ${schema.minLength}` });
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      errors.push({ path, message: `string length ${len} > maxLength ${schema.maxLength}` });
    }
    if (typeof schema.pattern === "string") {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push({ path, message: `string ${JSON.stringify(value)} does not match pattern ${schema.pattern}` });
      }
    }
    if (schema.format === "date-time") {
      if (!DATE_TIME_RE.test(value) || Number.isNaN(Date.parse(value))) {
        errors.push({ path, message: `string ${JSON.stringify(value)} is not a valid RFC3339 date-time` });
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push({ path, message: `number ${value} < minimum ${schema.minimum}` });
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push({ path, message: `number ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push({ path, message: `number ${value} > maximum ${schema.maximum}` });
    }
    if (typeof schema.multipleOf === "number" && !isMultipleOf(value, schema.multipleOf)) {
      errors.push({ path, message: `number ${value} is not a multipleOf ${schema.multipleOf}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push({ path, message: `array length ${value.length} < minItems ${schema.minItems}` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push({ path, message: `array length ${value.length} > maxItems ${schema.maxItems}` });
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push({ path, message: `duplicate items at index ${i} and ${j}` });
            break;
          }
        }
      }
    }
    const prefixItems = Array.isArray(schema.prefixItems) ? (schema.prefixItems as JsonSchema[]) : [];
    for (let i = 0; i < Math.min(prefixItems.length, value.length); i++) {
      errors.push(...checkNode(root, prefixItems[i]!, value[i], `${path}[${i}]`));
    }
    if (schema.items !== undefined) {
      for (let i = prefixItems.length; i < value.length; i++) {
        errors.push(...checkNode(root, schema.items as JsonSchema, value[i], `${path}[${i}]`));
      }
    }
    if (schema.contains !== undefined) {
      const matched = value.filter(item => checkNode(root, schema.contains as JsonSchema, item, path).length === 0).length;
      const minContains = typeof schema.minContains === "number" ? schema.minContains : 1;
      if (matched < minContains) {
        errors.push({ path, message: `array contains ${matched} matching items < minContains ${minContains}` });
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        errors.push({ path: path ? `${path}.${key}` : key, message: `missing required property "${key}"` });
      }
    }
    const props = (schema.properties && typeof schema.properties === "object" ? schema.properties : {}) as Record<string, JsonSchema>;
    const patternProps = (schema.patternProperties && typeof schema.patternProperties === "object" ? schema.patternProperties : {}) as Record<string, JsonSchema>;
    const patternEntries = Object.entries(patternProps).map(([pat, sub]) => [new RegExp(pat), sub] as const);

    for (const key of Object.keys(obj)) {
      const childPath = path ? `${path}.${key}` : key;
      let matched = false;
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        matched = true;
        errors.push(...checkNode(root, props[key]!, obj[key], childPath));
      }
      for (const [re, sub] of patternEntries) {
        if (re.test(key)) {
          matched = true;
          errors.push(...checkNode(root, sub, obj[key], childPath));
        }
      }
      if (!matched && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) {
          errors.push({ path: childPath, message: `additional property "${key}" is not allowed` });
        } else {
          errors.push(...checkNode(root, schema.additionalProperties as JsonSchema, obj[key], childPath));
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...checkNode(root, sub as JsonSchema, value, path));
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const subResults = schema.oneOf.map(sub => checkNode(root, sub as JsonSchema, value, path));
    const passing = subResults.filter(res => res.length === 0).length;
    if (passing !== 1) {
      errors.push({
        path,
        message: `expected exactly 1 oneOf branch to match, matched ${passing}`,
      });
    }
  }

  if (schema.not !== undefined) {
    if (checkNode(root, schema.not as JsonSchema, value, path).length === 0) {
      errors.push({ path, message: "value matched disallowed `not` schema" });
    }
  }

  if (schema.if !== undefined) {
    const condOk = checkNode(root, schema.if as JsonSchema, value, path).length === 0;
    if (condOk && schema.then !== undefined) {
      errors.push(...checkNode(root, schema.then as JsonSchema, value, path));
    } else if (!condOk && schema.else !== undefined) {
      errors.push(...checkNode(root, schema.else as JsonSchema, value, path));
    }
  }

  return errors;
}

export function validateAgainstDraft202012(schema: Record<string, unknown>, value: unknown): SchemaValidationError[] {
  return checkNode(schema, schema, value, "$");
}

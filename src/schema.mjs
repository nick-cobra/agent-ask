// The part of JSON Schema 2020-12 that every supported agent accepts.
// `checkSchema` runs before the question is sent, `checkValue` on the answer.

const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
const KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "title",
  "description",
  "$ref",
  "$defs",
]);
const COUNTS = ["minLength", "maxLength", "minItems", "maxItems"];
const REFERENCE = /^#\/\$defs\/([^/~%]+)$/;
// Definitions that branch and refer to each other can multiply the work without an end.
const MAX_STEPS = 1_000_000;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (object, key) => Object.hasOwn(object, key);

/** A value can be nested more deeply than the checks can follow. */
function withinStack(check) {
  try {
    return check();
  } catch (error) {
    if (error instanceof RangeError) return "#: nested too deeply";
    throw error;
  }
}

/** Returns what is wrong with the schema and where, or null. */
export function checkSchema(schema) {
  if (!isObject(schema)) return "the schema is not a JSON object";
  const top = [schema.type].flat();
  if (top.length !== 1 || top[0] !== "object") {
    return 'the top level must have "type": "object"';
  }
  const definitions = has(schema, "$defs") ? schema.$defs : {};
  if (!isObject(definitions)) return "$defs must be an object";

  const visit = (node, place) => {
    if (!isObject(node)) return `${place} must be an object`;
    for (const key of Object.keys(node)) {
      if (!KEYWORDS.has(key)) return `${place}: the keyword "${key}" is not supported`;
    }
    if (has(node, "$defs") && node !== schema) return `${place}: $defs is allowed only at the top`;
    if (has(node, "$ref")) {
      const name = typeof node.$ref === "string" ? REFERENCE.exec(node.$ref)?.[1] : undefined;
      if (!name)
        return `${place}: $ref must have the form "#/$defs/NAME", without "/", "~" and "%" in NAME`;
      if (!has(definitions, name)) return `${place}: $ref names "${name}", which is not in $defs`;
      if (Object.keys(node).length > 1) return `${place}: $ref allows no other keyword beside it`;
      return null;
    }

    const types = [node.type].flat();
    const isRepeated = (list) => new Set(list).size < list.length;
    if (
      has(node, "type") &&
      (types.length === 0 || isRepeated(types) || types.some((type) => !TYPES.includes(type)))
    ) {
      return `${place}: "type" has an unknown or repeated value`;
    }
    for (const key of COUNTS) {
      if (has(node, key) && !(Number.isSafeInteger(node[key]) && node[key] >= 0)) {
        return `${place}: "${key}" must be a whole number from 0`;
      }
    }
    for (const key of ["minimum", "maximum"]) {
      if (has(node, key) && !Number.isFinite(node[key]))
        return `${place}: "${key}" must be a number`;
    }
    if (has(node, "enum") && !(Array.isArray(node.enum) && node.enum.length > 0)) {
      return `${place}: "enum" must be a list with at least one value`;
    }
    for (const key of ["pattern", "title", "description"]) {
      if (has(node, key) && typeof node[key] !== "string")
        return `${place}: "${key}" must be a text`;
    }
    if (has(node, "pattern")) {
      try {
        new RegExp(node.pattern, "u");
      } catch {
        return `${place}: "pattern" is not a valid regular expression`;
      }
    }

    if (types.includes("object")) {
      if (node.additionalProperties !== false) {
        return `${place}: "additionalProperties" must be false`;
      }
      if (!isObject(node.properties)) return `${place}: "properties" is missing`;
      const names = Object.keys(node.properties);
      const required = has(node, "required") ? node.required : [];
      if (!Array.isArray(required) || required.some((name) => typeof name !== "string")) {
        return `${place}: "required" must be a list of texts`;
      }
      if (isRepeated(required)) return `${place}: "required" names a property twice`;
      const optional = names.find((name) => !required.includes(name));
      if (optional !== undefined) {
        return `${place}: "${optional}" must be in "required"; use null for a value that can be absent`;
      }
      const unknown = required.find((name) => !names.includes(name));
      if (unknown !== undefined)
        return `${place}: "required" names the unknown property "${unknown}"`;
    } else {
      const key = ["properties", "required", "additionalProperties"].find((key) => has(node, key));
      if (key) return `${place}: "${key}" needs "type": "object"`;
    }

    for (const [name, child] of Object.entries(node.properties ?? {})) {
      const problem = visit(child, `${place}/properties/${name}`);
      if (problem) return problem;
    }
    if (has(node, "items")) {
      const problem = visit(node.items, `${place}/items`);
      if (problem) return problem;
    }
    if (has(node, "anyOf")) {
      if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) {
        return `${place}: "anyOf" must be a list with at least one schema`;
      }
      for (const [index, child] of node.anyOf.entries()) {
        const problem = visit(child, `${place}/anyOf/${index}`);
        if (problem) return problem;
      }
    }
    return null;
  };

  const problem = withinStack(() => visit(schema, "#"));
  if (problem) return problem;
  for (const [name, definition] of Object.entries(definitions)) {
    const inner = withinStack(() => visit(definition, `#/$defs/${name}`));
    if (inner) return inner;
  }
  for (const name of Object.keys(definitions)) {
    if (refersOnlyToItself(name, definitions))
      return `#/$defs/${name}: $ref only leads back to itself`;
  }
  return null;
}

// The definitions that a value reaches without going into one of its parts.
function directReferences(node) {
  if (has(node, "$ref")) return [REFERENCE.exec(node.$ref)[1]];
  return (node.anyOf ?? []).flatMap(directReferences);
}

// "a" -> "b" -> "a" without going into a part of the value would never end.
function refersOnlyToItself(start, definitions) {
  const reached = new Set();
  const open = [start];
  while (open.length > 0) {
    for (const name of directReferences(definitions[open.pop()])) {
      if (name === start) return true;
      if (!reached.has(name)) open.push(name);
      reached.add(name);
    }
  }
  return false;
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function same(a, b) {
  if (typeOf(a) !== typeOf(b)) return false;
  if (typeof a !== "object" || a === null) return a === b;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => has(b, key) && same(a[key], b[key]))
  );
}

/** Returns where the value breaks a schema that `checkSchema` accepted, or null. */
export function checkValue(schema, value) {
  let steps = 0;
  const visit = (node, item, place) => {
    if (++steps > MAX_STEPS) return `${place}: too much work to check`;
    if (has(node, "$ref")) return visit(schema.$defs[REFERENCE.exec(node.$ref)[1]], item, place);

    const type = typeOf(item);
    if (has(node, "type")) {
      const allowed = [node.type].flat();
      const fits =
        allowed.includes(type) || (allowed.includes("integer") && Number.isInteger(item));
      if (!fits) return `${place}: wrong type`;
    }
    if (has(node, "enum") && !node.enum.some((option) => same(option, item))) {
      return `${place}: not in "enum"`;
    }
    if (has(node, "const") && !same(node.const, item)) return `${place}: not the "const" value`;
    if (type === "string") {
      const length = [...item].length;
      if (length < (node.minLength ?? 0)) return `${place}: shorter than "minLength"`;
      if (length > (node.maxLength ?? Infinity)) return `${place}: longer than "maxLength"`;
      if (has(node, "pattern") && !new RegExp(node.pattern, "u").test(item)) {
        return `${place}: does not match "pattern"`;
      }
    }
    if (type === "number") {
      if (item < (node.minimum ?? -Infinity)) return `${place}: below "minimum"`;
      if (item > (node.maximum ?? Infinity)) return `${place}: above "maximum"`;
    }
    if (type === "array") {
      if (item.length < (node.minItems ?? 0)) return `${place}: fewer than "minItems"`;
      if (item.length > (node.maxItems ?? Infinity)) return `${place}: more than "maxItems"`;
      if (has(node, "items")) {
        for (const [index, child] of item.entries()) {
          const problem = visit(node.items, child, `${place}/${index}`);
          if (problem) return problem;
        }
      }
    }
    if (type === "object" && has(node, "properties")) {
      const missing = (node.required ?? []).find((name) => !has(item, name));
      if (missing !== undefined) return `${place}: "${missing}" is missing`;
      if (Object.keys(item).some((name) => !has(node.properties, name))) {
        return `${place}: has a property that the schema does not know`;
      }
      for (const [name, child] of Object.entries(node.properties)) {
        const problem = visit(child, item[name], `${place}/${name}`);
        if (problem) return problem;
      }
    }
    if (has(node, "anyOf") && node.anyOf.every((option) => visit(option, item, place) !== null)) {
      return `${place}: matches no schema in "anyOf"`;
    }
    return null;
  };
  return withinStack(() => visit(schema, value, "#"));
}

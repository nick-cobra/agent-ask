// The part of JSON Schema 2020-12 that the library can check. An agent can accept less: its
// adapter gets a copy of the schema and can write it in another way.
// `checkSchema` runs before the question is sent, `checkValue` on the answer.

import { isNumberObject } from "node:util/types";

const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
export const KEYWORDS = new Set([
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
const KINDS = ["type", "enum", "const"];
const COUNTS = ["minLength", "maxLength", "minItems", "maxItems"];
const REFERENCE = /^#\/\$defs\/([^/~%]+)$/;
const MAX_CHECK_MS = 1_000;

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

// A value can have very many problems that do not count, so the place of a problem is put
// together only when it is reported.
const wrong = (text) => ({ text });
const within = (key, problem) => problem && { key, inner: problem };

function message(problem) {
  let place = "#";
  let last = problem;
  for (; last.inner; last = last.inner) place += `/${last.key}`;
  return `${place}: ${last.text}`;
}

/**
 * Turns a schema into plain JSON, which the caller cannot change later.
 */
export function readSchema(schema) {
  let text;
  let infinite = null;
  const places = new WeakMap();
  // JSON calls this with the object that contains the value as "this".
  function look(key, value) {
    const place = places.has(this) ? `${places.get(this)}/${key}` : "#";
    // JSON also writes a Number object as a number.
    const plain = isNumberObject(value) ? +value : value;
    if (typeof plain === "object" && plain) places.set(plain, place);
    if (typeof plain === "number" && !Number.isFinite(plain)) infinite ??= place;
    return plain;
  }
  try {
    text = JSON.stringify(schema, look);
  } catch (error) {
    if (error instanceof RangeError) return { problem: "#: nested too deeply" };
    // It contains itself, for example.
  }
  if (text === undefined) return { problem: "the schema is not a JSON object" };
  // JSON has no such number and would silently make it null.
  if (infinite) return { problem: `${infinite}: a number that is too large` };
  return { schema: JSON.parse(text) };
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

  // `isLimited` says that the schema around an option of "anyOf" already limits the value.
  const visit = (node, isLimited = false) => {
    if (!isObject(node)) return wrong("a schema must be an object");
    for (const key of Object.keys(node)) {
      if (!KEYWORDS.has(key)) return wrong(`the keyword "${key}" is not supported`);
    }
    if (has(node, "$defs") && node !== schema) return wrong("$defs is allowed only at the top");
    if (has(node, "$ref")) {
      const name = typeof node.$ref === "string" ? REFERENCE.exec(node.$ref)?.[1] : undefined;
      if (!name)
        return wrong('$ref must have the form "#/$defs/NAME", without "/", "~" and "%" in NAME');
      if (!has(definitions, name)) return wrong(`$ref names "${name}", which is not in $defs`);
      if (Object.keys(node).length > 1) return wrong("$ref allows no other keyword beside it");
      return null;
    }

    const types = [node.type].flat();
    const isRepeated = (list) => new Set(list).size < list.length;
    if (
      has(node, "type") &&
      (types.length === 0 || isRepeated(types) || types.some((type) => !TYPES.includes(type)))
    ) {
      return wrong('"type" has an unknown or repeated value');
    }
    for (const key of COUNTS) {
      if (has(node, key) && !(Number.isSafeInteger(node[key]) && node[key] >= 0)) {
        return wrong(`"${key}" must be a whole number from 0`);
      }
    }
    for (const key of ["minimum", "maximum"]) {
      if (has(node, key) && !Number.isFinite(node[key])) return wrong(`"${key}" must be a number`);
    }
    if (has(node, "enum") && !(Array.isArray(node.enum) && node.enum.length > 0)) {
      return wrong('"enum" must be a list with at least one value');
    }
    for (const key of ["pattern", "title", "description"]) {
      if (has(node, key) && typeof node[key] !== "string") return wrong(`"${key}" must be a text`);
    }
    if (has(node, "pattern")) {
      try {
        new RegExp(node.pattern, "u");
      } catch {
        return wrong('"pattern" is not a valid regular expression');
      }
    }

    if (types.includes("object")) {
      if (node.additionalProperties !== false) {
        return wrong('"additionalProperties" must be false');
      }
      if (!isObject(node.properties)) return wrong('"properties" is missing');
      const names = Object.keys(node.properties);
      const required = has(node, "required") ? node.required : [];
      if (!Array.isArray(required) || required.some((name) => typeof name !== "string")) {
        return wrong('"required" must be a list of texts');
      }
      if (isRepeated(required)) return wrong('"required" names a property twice');
      const isRequired = new Set(required);
      const optional = names.find((name) => !isRequired.has(name));
      if (optional !== undefined) {
        return wrong(
          `"${optional}" must be in "required"; use null for a value that can be absent`,
        );
      }
      const unknown = required.find((name) => !has(node.properties, name));
      if (unknown !== undefined) return wrong(`"required" names the unknown property "${unknown}"`);
    } else {
      const key = ["properties", "required", "additionalProperties"].find((key) => has(node, key));
      if (key) return wrong(`"${key}" needs "type": "object"`);
    }

    for (const [name, child] of Object.entries(node.properties ?? {})) {
      const problem = within(`properties/${name}`, visit(child));
      if (problem) return problem;
    }
    if (has(node, "items")) {
      const problem = within("items", visit(node.items));
      if (problem) return problem;
    }
    if (has(node, "anyOf")) {
      if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) {
        return wrong('"anyOf" must be a list with at least one schema');
      }
      const limits = isLimited || KINDS.some((key) => has(node, key));
      for (const [index, child] of node.anyOf.entries()) {
        const problem = within(`anyOf/${index}`, visit(child, limits));
        if (problem) return problem;
      }
    }
    // Without these, an object with any properties would be right.
    if (!isLimited && ![...KINDS, "anyOf"].some((key) => has(node, key))) {
      return wrong('"type" is missing');
    }
    // An empty list has no items, and a fixed value has only its own.
    const isClosed = node.maxItems === 0 || has(node, "enum") || has(node, "const");
    if (types.includes("array") && !has(node, "items") && !isClosed) {
      return wrong('"items" is missing');
    }
    return null;
  };

  return withinStack(() => {
    let problem = visit(schema);
    for (const [name, definition] of Object.entries(definitions)) {
      problem ??= within(`$defs/${name}`, visit(definition));
    }
    const loop = problem ? null : findLoop(definitions);
    if (loop !== null) {
      problem = within(`$defs/${loop}`, wrong("$ref only leads back to itself"));
    }
    return problem && message(problem);
  });
}

// The definitions that a value reaches without going into one of its parts.
function directReferences(node) {
  if (has(node, "$ref")) return [REFERENCE.exec(node.$ref)[1]];
  return (node.anyOf ?? []).flatMap(directReferences);
}

/**
 * "a" -> "b" -> "a" without going into a part of the value would never end. Removes
 * every definition that leads only to removed ones, so that only loops and what
 * leads into them are left. Returns a member of a loop, or null.
 */
function findLoop(definitions) {
  const names = Object.keys(definitions);
  const references = new Map(names.map((name) => [name, directReferences(definitions[name])]));
  const users = new Map(names.map((name) => [name, []]));
  for (const [name, list] of references) for (const used of list) users.get(used).push(name);
  const open = new Map(names.map((name) => [name, references.get(name).length]));
  const removed = names.filter((name) => open.get(name) === 0);
  // The list grows during the loop.
  for (const name of removed) {
    for (const user of users.get(name)) {
      open.set(user, open.get(user) - 1);
      if (open.get(user) === 0) removed.push(user);
    }
  }
  if (removed.length === names.length) return null;
  const isLeft = (name) => open.get(name) > 0;
  const seen = new Set();
  let name = names.find(isLeft);
  while (!seen.has(name)) {
    seen.add(name);
    name = references.get(name).find(isLeft);
  }
  return name;
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function same(a, b, checkTime) {
  checkTime();
  if (typeOf(a) !== typeOf(b)) return false;
  if (typeof a !== "object" || a === null) return a === b;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, index) => same(item, b[index], checkTime));
  }
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => has(b, key) && same(a[key], b[key], checkTime))
  );
}

/** A text can be too long for a pattern, because the search needs memory for each repetition. */
function fits(pattern, text) {
  try {
    return new RegExp(pattern, "u").test(text);
  } catch (error) {
    if (error instanceof RangeError || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** An emoji counts as one character. */
function countCharacters(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

const TOO_SLOW = Symbol("too slow");

/**
 * Returns where the value breaks a schema that `checkSchema` accepted, or null. It simply
 * tries every way through the schema, so the time has a limit.
 */
export function checkValue(schema, value) {
  const end = performance.now() + MAX_CHECK_MS;
  const checkTime = () => {
    if (performance.now() > end) throw TOO_SLOW;
  };

  const visit = (given, item) => {
    checkTime();
    let node = given;
    while (has(node, "$ref")) node = schema.$defs[REFERENCE.exec(node.$ref)[1]];
    const problem = check(node, item);
    if (problem || !has(node, "anyOf")) return problem;
    const isRight = node.anyOf.some((option) => visit(option, item) === null);
    return isRight ? null : wrong('matches no schema in "anyOf"');
  };

  /** Everything but "anyOf". */
  const check = (node, item) => {
    const type = typeOf(item);
    if (has(node, "type")) {
      const allowed = [node.type].flat();
      if (!allowed.includes(type) && !(Number.isInteger(item) && allowed.includes("integer")))
        return wrong('not the right "type"');
    }
    if (has(node, "enum") && !node.enum.some((option) => same(option, item, checkTime))) {
      return wrong('not in "enum"');
    }
    if (has(node, "const") && !same(node.const, item, checkTime))
      return wrong('not the "const" value');
    if (type === "string") {
      if (has(node, "minLength") || has(node, "maxLength")) {
        const length = countCharacters(item);
        if (length < (node.minLength ?? 0)) return wrong('shorter than "minLength"');
        if (length > (node.maxLength ?? Infinity)) return wrong('longer than "maxLength"');
      }
      if (has(node, "pattern")) {
        // Nothing can stop a slow pattern, so none starts after the time is over.
        checkTime();
        const isRight = fits(node.pattern, item);
        if (isRight === null) return wrong('too long to compare with "pattern"');
        if (!isRight) return wrong('does not match "pattern"');
      }
    }
    if (type === "number") {
      if (item < (node.minimum ?? -Infinity)) return wrong('below "minimum"');
      if (item > (node.maximum ?? Infinity)) return wrong('above "maximum"');
    }
    if (type === "array") {
      if (item.length < (node.minItems ?? 0)) return wrong('fewer than "minItems"');
      if (item.length > (node.maxItems ?? Infinity)) return wrong('more than "maxItems"');
      if (has(node, "items")) {
        for (const [index, child] of item.entries()) {
          const problem = within(index, visit(node.items, child));
          if (problem) return problem;
        }
      }
    }
    if (type === "object" && has(node, "properties")) {
      const missing = (node.required ?? []).find((name) => !has(item, name));
      if (missing !== undefined) return wrong(`"${missing}" is missing, which is "required"`);
      if (Object.keys(item).some((name) => !has(node.properties, name))) {
        return wrong('has a property that "additionalProperties" forbids');
      }
      for (const [name, child] of Object.entries(node.properties)) {
        const problem = within(name, visit(child, item[name]));
        if (problem) return problem;
      }
    }
    return null;
  };

  return withinStack(() => {
    try {
      const problem = visit(schema, value);
      checkTime();
      return problem && message(problem);
    } catch (error) {
      if (error === TOO_SLOW) return "#: too much work to check";
      throw error;
    }
  });
}

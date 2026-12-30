// The part of JSON Schema 2020-12 that every supported agent accepts.
// `checkSchema` runs before the question is sent, `checkValue` on the answer.

import { isNumberObject } from "node:util/types";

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
const MAX_CHECK_MS = 1_000;
const WORK_BETWEEN_LOOKS = 10_000;
const SMALL_WORK = 10;
// For work that can take long in one piece: the time is looked at before each piece.
const LOOK_NOW = WORK_BETWEEN_LOOKS + 1;
// Node.js finds a longer text in a Map only by its length.
const LONGEST_HASHED_TEXT = 16_383;
const MAX_SCHEMA_LENGTH = 1024 * 1024;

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

/**
 * A problem is put into words only when it is reported, because a value can have
 * very many that do not count. So a key or a text with a name is a function of `show`.
 */
const wrong = (text) => ({ text });
const within = (key, problem) => problem && { key, inner: problem };

function message(problem, show) {
  const say = (part) => (typeof part === "function" ? part(show) : part);
  let place = "#";
  let last = problem;
  for (; last.inner; last = last.inner) place += `/${say(last.key)}`;
  // Two names together can also be private text, so the complete place is shown the same way.
  return `${show(place)}: ${say(last.text)}`;
}

/**
 * Turns a schema into plain JSON, which the caller cannot change later. Its size
 * is limited, because the checks take longer for a larger one.
 */
export function readSchema(schema) {
  let text;
  let isFinite = true;
  const look = (_, value) => {
    // JSON also writes a Number object as a number.
    const plain = isNumberObject(value) ? +value : value;
    if (typeof plain === "number") isFinite &&= Number.isFinite(plain);
    return plain;
  };
  try {
    text = JSON.stringify(schema, look);
  } catch (error) {
    if (error instanceof RangeError) return { problem: "#: nested too deeply" };
    // It contains itself, for example.
  }
  if (text === undefined) return { problem: "the schema is not a JSON object" };
  // JSON has no such number and would silently make it null.
  if (!isFinite) return { problem: "the schema contains a number that is too large" };
  if (text.length > MAX_SCHEMA_LENGTH) return { problem: "the schema is longer than 1 MB" };
  return { schema: JSON.parse(text) };
}

/**
 * Returns what is wrong with the schema and where, or null. A message contains
 * each name of the schema as `show` returns it.
 */
export function checkSchema(schema, show = (name) => name) {
  if (!isObject(schema)) return "the schema is not a JSON object";
  const top = [schema.type].flat();
  if (top.length !== 1 || top[0] !== "object") {
    return 'the top level must have "type": "object"';
  }
  const definitions = has(schema, "$defs") ? schema.$defs : {};
  if (!isObject(definitions)) return "$defs must be an object";

  const visit = (node) => {
    if (!isObject(node)) return wrong("a schema must be an object");
    for (const key of Object.keys(node)) {
      if (!KEYWORDS.has(key)) return wrong((show) => `the keyword "${show(key)}" is not supported`);
    }
    if (has(node, "$defs") && node !== schema) return wrong("$defs is allowed only at the top");
    if (has(node, "$ref")) {
      const name = typeof node.$ref === "string" ? REFERENCE.exec(node.$ref)?.[1] : undefined;
      if (!name)
        return wrong('$ref must have the form "#/$defs/NAME", without "/", "~" and "%" in NAME');
      if (!has(definitions, name))
        return wrong((show) => `$ref names "${show(name)}", which is not in $defs`);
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
          (show) =>
            `"${show(optional)}" must be in "required"; use null for a value that can be absent`,
        );
      }
      const unknown = required.find((name) => !has(node.properties, name));
      if (unknown !== undefined)
        return wrong((show) => `"required" names the unknown property "${show(unknown)}"`);
    } else {
      const key = ["properties", "required", "additionalProperties"].find((key) => has(node, key));
      if (key) return wrong(`"${key}" needs "type": "object"`);
    }

    for (const [name, child] of Object.entries(node.properties ?? {})) {
      const problem = within((show) => `properties/${show(name)}`, visit(child));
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
      for (const [index, child] of node.anyOf.entries()) {
        const problem = within(`anyOf/${index}`, visit(child));
        if (problem) return problem;
      }
    }
    return null;
  };

  return withinStack(() => {
    let problem = visit(schema);
    for (const [name, definition] of Object.entries(definitions)) {
      problem ??= within((show) => `$defs/${show(name)}`, visit(definition));
    }
    const loop = problem ? null : findLoop(definitions);
    if (loop !== null) {
      problem = within((show) => `$defs/${show(loop)}`, wrong("$ref only leads back to itself"));
    }
    return problem && message(problem, show);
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

/** `spend` gets the amount of work, and returns true when there is no time left. */
function same(a, b, spend) {
  if (spend(sizeOf(a)) || typeOf(a) !== typeOf(b)) return false;
  if (typeof a !== "object" || a === null) return a === b;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, index) => same(item, b[index], spend));
  }
  const keys = Object.keys(a);
  if (spend(keys.length)) return false;
  const { length } = Object.keys(b);
  if (spend(length) || length !== keys.length) return false;
  return keys.every((key) => has(b, key) && same(a[key], b[key], spend));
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

function sizeOf(value) {
  return typeof value === "string" ? 1 + value.length : 1;
}

const isLong = (text) => text.length > LONGEST_HASHED_TEXT;

/** Counts up to a limit. */
function countCharacters(text, limit) {
  let count = 0;
  if (limit > 0) for (const _ of text) if (++count >= limit) break;
  return count;
}

/**
 * `targets` has the schema behind each reference, also through other references.
 * `shared` has each definition that more than one place of the schema uses.
 */
function readDefinitions(schema) {
  const targets = new Map();
  const shared = new Set();
  const definitions = Object.entries(schema.$defs ?? {});
  if (definitions.length === 0) return { targets, shared };
  const own = new Map(definitions.map(([name, node]) => [`#/$defs/${name}`, node]));
  for (const start of own.keys()) {
    const path = [];
    let reference = start;
    while (!targets.has(reference) && has(own.get(reference), "$ref")) {
      path.push(reference);
      reference = own.get(reference).$ref;
    }
    const target = targets.get(reference) ?? own.get(reference);
    for (const name of [...path, reference]) targets.set(name, target);
  }
  const used = new Set();
  // A definition that is only a reference is not a place of its own.
  const left = [schema, ...own.values()].filter((node) => !has(node, "$ref"));
  while (left.length > 0) {
    const node = left.pop();
    if (has(node, "$ref")) {
      const target = targets.get(node.$ref);
      if (used.has(target)) shared.add(target);
      used.add(target);
      continue;
    }
    for (const child of Object.values(node.properties ?? {})) left.push(child);
    for (const child of node.anyOf ?? []) left.push(child);
    if (has(node, "items")) left.push(node.items);
  }
  return { targets, shared };
}

/** Returns where the value breaks a schema that `checkSchema` accepted, or null. */
export function checkValue(schema, value, show = (name) => name) {
  const end = performance.now() + MAX_CHECK_MS;
  let work = 0;
  let workAtLook = 0;
  let isLate = false;
  // Asking for the time is slow, so it follows the amount of work.
  const spend = (amount) => {
    work += amount;
    if (work - workAtLook > WORK_BETWEEN_LOOKS) {
      workAtLook = work;
      isLate ||= performance.now() > end;
    }
    return isLate;
  };
  const { targets, shared } = readDefinitions(schema);
  const resolve = (node) => (has(node, "$ref") ? targets.get(node.$ref) : node);
  // Work multiplies where several places use the same definition, so its results are
  // remembered. An answer can also have the same simple value very often, for example null
  // or one of the texts that an "anyOf" lists. Looking up a result costs as much as a small
  // check. What contains a remembered part costs little again, so this work does not count.
  const results = new Map();
  let remembered = 0;
  const newWork = () => work - remembered;
  const recall = (node, item) => {
    const known = results.get(node);
    if (!known) return undefined;
    // Long texts are found only by comparing them with each other.
    spend(typeof item === "string" && isLong(item) ? LOOK_NOW : 1);
    return known.get(item);
  };
  const isSimple = (item) =>
    typeof item === "string" ? !isLong(item) : item === null || typeof item !== "object";
  const canComeAgain = (node, item) => shared.has(node) || (has(node, "anyOf") && isSimple(item));
  const remember = (node, item, problem, before) => {
    if (newWork() - before <= SMALL_WORK || !canComeAgain(node, item)) return;
    if (!results.has(node)) results.set(node, new Map());
    results.get(node).set(item, problem);
    remembered = work - before;
  };
  /**
   * Checks a value, and looks for a way through every "anyOf" on which each schema fits.
   * This is a loop, so only the depth of the value counts.
   */
  const visit = (given, item) => {
    let node = resolve(given);
    if (!has(node, "anyOf") && !shared.has(node)) return check(node, item);
    // Every "anyOf" on the way to `node`, with the number of its next option.
    const way = [];
    while (true) {
      if (isLate) return wrong("");
      let problem = recall(node, item);
      const before = newWork();
      let isOpen = false;
      if (problem === undefined) {
        problem = check(node, item);
        isOpen = !problem && has(node, "anyOf");
        if (isOpen) way.push({ node, before, next: 0 });
        else remember(node, item, problem, before);
      }
      if (!problem && !isOpen) {
        for (const right of way.reverse()) remember(right.node, item, null, right.before);
        return null;
      }
      if (way.length === 0) return problem;
      while (way.at(-1).next === way.at(-1).node.anyOf.length) {
        const last = way.pop();
        problem = wrong('matches no schema in "anyOf"');
        remember(last.node, item, problem, last.before);
        if (way.length === 0) return problem;
      }
      const last = way.at(-1);
      node = resolve(last.node.anyOf[last.next++]);
    }
  };
  /** Everything but the "anyOf" of the schema itself. */
  const check = (node, item) => {
    if (spend(1)) return wrong("");

    const type = typeOf(item);
    if (has(node, "type")) {
      const allows = (name) =>
        Array.isArray(node.type) ? node.type.includes(name) : node.type === name;
      if (!allows(type) && !(Number.isInteger(item) && allows("integer")))
        return wrong("wrong type");
    }
    if (has(node, "enum") && !node.enum.some((option) => same(option, item, spend))) {
      return wrong('not in "enum"');
    }
    if (has(node, "const") && !same(node.const, item, spend)) return wrong('not the "const" value');
    if (type === "string") {
      const { minLength = 0, maxLength = Infinity } = node;
      // More characters than this say nothing new.
      const enough = Math.max(minLength, maxLength === Infinity ? 0 : maxLength + 1);
      if (spend(Math.min(enough, item.length))) return wrong("");
      const length = countCharacters(item, enough);
      if (length < minLength) return wrong('shorter than "minLength"');
      if (length > maxLength) return wrong('longer than "maxLength"');
      if (has(node, "pattern")) {
        if (spend(LOOK_NOW)) return wrong("");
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
      const required = node.required ?? [];
      if (spend(required.length)) return wrong("");
      const missing = required.find((name) => !has(item, name));
      if (missing !== undefined) return wrong((show) => `"${show(missing)}" is missing`);
      const names = Object.keys(item);
      if (spend(names.length)) return wrong("");
      if (names.some((name) => !has(node.properties, name))) {
        return wrong("has a property that the schema does not know");
      }
      for (const [name, child] of Object.entries(node.properties)) {
        const problem = within((show) => show(name), visit(child, item[name]));
        if (problem) return problem;
      }
    }
    return null;
  };
  return withinStack(() => {
    const problem = visit(schema, value);
    if (isLate || performance.now() > end) return "#: too much work to check";
    return problem && message(problem, show);
  });
}

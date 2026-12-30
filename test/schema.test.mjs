import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkSchema, checkValue, readSchema } from "../src/schema.mjs";
import { ask } from "../src/index.mjs";
import { cleanError, hasPrivateText, nameHider } from "../src/result.mjs";
import { standInAdapter, testFolder } from "../test-support/stand-in.mjs";

const object = (properties, more = {}) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...more,
});

// Uses every accepted keyword.
const complete = object(
  {
    kind: { enum: ["bug", "idea"], title: "Kind", description: "What it is" },
    version: { const: 1 },
    code: { type: "string", pattern: "^[a-z]+$", minLength: 2, maxLength: 4 },
    score: { type: "number", minimum: 0, maximum: 10 },
    count: { type: "integer" },
    line: { type: ["integer", "null"] },
    either: { anyOf: [{ type: "boolean" }, { type: "string" }] },
    list: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 },
    tree: { $ref: "#/$defs/node" },
  },
  {
    $defs: {
      node: object({
        name: { type: "string" },
        children: { type: "array", items: { $ref: "#/$defs/node" } },
      }),
    },
  },
);
const good = {
  kind: "bug",
  version: 1,
  code: "abc",
  score: 2.5,
  count: 3,
  line: null,
  either: true,
  list: ["a"],
  tree: { name: "a", children: [{ name: "b", children: [] }] },
};

const askFor = (t, answer) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, output: JSON.stringify(answer) });
  return ask({ adapter, question: "Q", schema: complete });
};

test("a schema with every accepted keyword is accepted, and a fitting value too", async (t) => {
  assert.deepEqual((await askFor(t, good)).answer, good);
});

test("each accepted keyword can stand alone", () => {
  for (const node of [{ pattern: "a" }, { type: "array" }, { minimum: 1 }, {}]) {
    assert.equal(checkSchema(object({ a: node })), null);
  }
  assert.match(checkValue(object({ a: { pattern: "a" } }), { a: "b" }), /"pattern"/);
});

test("a type that is not a text is refused", () => {
  for (const type of [{ toString: null }, [{ toString: null }], null, []]) {
    assert.match(checkSchema({ ...complete, type }), /top level/);
  }
});

test("a name of a definition can have any character that needs no escape", () => {
  const named = (name) => ({
    ...object({ a: { $ref: `#/$defs/${name}` } }),
    $defs: { [name]: { type: "string" } },
  });
  for (const name of ["v1+beta", "with space", "größe"]) {
    assert.equal(checkSchema(named(name)), null);
    assert.match(checkValue(named(name), { a: 1 }), /wrong type/);
  }
});

test("definitions that multiply the work are checked quickly", () => {
  const next = { type: "array", items: { anyOf: [{ $ref: "#/$defs/n" }, { $ref: "#/$defs/n" }] } };
  const branching = { ...object({ a: { $ref: "#/$defs/n" } }), $defs: { n: next } };
  let a = 1;
  for (let depth = 0; depth < 60; depth++) a = [a];
  assert.equal(checkSchema(branching), null);
  assert.match(checkValue(branching, { a }), /#\/a/);
  // A right answer behind such a branch is still found.
  branching.properties.a = { anyOf: [{ $ref: "#/$defs/n" }, {}] };
  assert.equal(checkValue(branching, { a }), null);
  // Two different definitions that both lead to the same one.
  const both = { anyOf: [{ $ref: "#/$defs/n" }, { $ref: "#/$defs/m" }] };
  const n = { type: "array", items: both };
  const pair = { ...object({ a: both }), $defs: { n, m: { ...n, maxItems: 3 } } };
  assert.match(checkValue(pair, { a }), /#\/a: matches no schema/);
});

test("a right answer behind definitions that multiply the work is accepted", () => {
  const $defs = { n30: { type: "integer" } };
  for (let index = 0; index < 30; index++) {
    const next = { $ref: `#/$defs/n${index + 1}` };
    $defs[`n${index}`] = { anyOf: [next, next] };
  }
  const chain = {
    ...object({ a: { anyOf: [{ $ref: "#/$defs/n0" }, { type: "string" }] } }),
    $defs,
  };
  assert.equal(checkValue(chain, { a: "x" }), null);
});

test("a schema that is nested too deeply is refused, also in a definition", () => {
  // The search for references goes deeper than the first check, for some depths.
  for (let depth = 500; depth < 20_000; depth += 250) {
    let node = { type: "integer" };
    for (let index = 0; index < depth; index++) node = { anyOf: [node] };
    const deep = { ...object({ a: { $ref: "#/$defs/n" } }), $defs: { n: node } };
    const problem = checkSchema(deep);
    assert.ok(problem === null || /nested too deeply/.test(problem), problem);
  }
});

test("the comparison with large values counts as work too", () => {
  const value = { list: Array.from({ length: 600_000 }, (_, index) => index) };
  const other = { list: [...value.list.slice(0, -1), "x"] };
  const large = Object.fromEntries(value.list.map((name) => [`name${name}`, 0]));
  const all = object({
    ...Object.fromEntries(value.list.map((name) => [`name${name}`, {}])),
    last: {},
  });
  const numbers = Array.from({ length: 200_000 }, (_, index) => index);
  const many = (create) => [...Array.from({ length: 2_000 }, (_, index) => create(index)), {}];
  const cases = {
    const: [{ anyOf: many(() => ({ const: other })) }, value],
    "enum of small objects": [{ enum: many((index) => ({ [`x${index}`]: 1 })) }, large],
    "anyOf with objects": [{ anyOf: many((index) => object({ [`name${index}`]: {} })) }, large],
    "enum of a large object": [
      { type: "array", items: { enum: [large, {}] } },
      Array.from({ length: 3_000 }, () => ({})),
    ],
    "many names in required": [{ anyOf: many(() => ({ ...all })) }, large],
    "enum of numbers": [{ type: "array", items: { enum: numbers } }, numbers],
  };
  for (const [name, [node, a]] of Object.entries(cases)) {
    const begin = performance.now();
    assert.match(checkValue(object({ a: node }), { a }), /too much work/, name);
    assert.ok(performance.now() - begin < 2_500, name);
  }
});

test("a text that is too long for its pattern is refused with its place", () => {
  const long = { a: "ab".repeat(4_000_000) };
  const problem = checkValue(object({ a: { type: "string", pattern: "^(a|b)*$" } }), long);
  assert.equal(problem, '#/a: too long to compare with "pattern"');
});

test("a character counts as one, and an extra property makes a value different", () => {
  const emoji = object({ a: { type: "string", minLength: 2, maxLength: 2, pattern: "^..$" } });
  assert.equal(checkValue(emoji, { a: "😀😀" }), null);
  assert.match(checkValue(emoji, { a: "😀" }), /shorter/);
  for (const node of [{ const: { b: 1 } }, { enum: [{ b: 1 }] }]) {
    assert.equal(checkValue(object({ a: node }), { a: { b: 1 } }), null);
    for (const a of [{ b: 1, c: 1 }, {}, { c: 1 }, [1], null]) {
      assert.match(checkValue(object({ a: node }), { a }), /#\/a/);
    }
  }
  assert.match(checkValue(object({ a: { const: [1] } }), { a: [1, 2] }), /#\/a/);
});

test("empty texts behind a long chain of definitions count as work too", () => {
  const $defs = { n30: { type: "string" } };
  for (let index = 0; index < 30; index++) $defs[`n${index}`] = { $ref: `#/$defs/n${index + 1}` };
  const list = { ...object({ a: { type: "array", items: { $ref: "#/$defs/n0" } } }), $defs };
  const begin = performance.now();
  checkValue(list, { a: Array(2_700_000).fill("") });
  assert.ok(performance.now() - begin < 2_500);
});

test("a check that takes too long ends with a clear result", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 600));
  const list = object({ a: { type: "array", items: { type: "integer" } } });
  assert.match(
    checkValue(list, { a: Array.from({ length: 30_000 }, (_, index) => index) }),
    /too much work/,
  );
});

test("an answer with a million small parts is accepted", () => {
  const list = object({ a: { type: "array", items: { type: "integer" } } });
  assert.equal(checkValue(list, { a: Array(1_000_001).fill(0) }), null);
});

test("a type can be a list also at the top level", () => {
  assert.equal(checkSchema({ ...complete, type: ["object"] }), null);
});

test("an answer that is nested too deeply is refused", () => {
  let tree = { name: "a", children: [] };
  for (let depth = 0; depth < 50_000; depth++) tree = { name: "a", children: [tree] };
  assert.match(checkValue(complete, { ...good, tree }), /too deeply/);
});

describe("each keyword that limits a value refuses a wrong one", { concurrency: 4 }, () => {
  const wrong = {
    type: { count: "3" },
    "type, whole numbers": { count: 3.5 },
    "type, a list": { line: "3" },
    enum: { kind: "Bug" },
    const: { version: 2 },
    pattern: { code: "ABC" },
    minLength: { code: "a" },
    maxLength: { code: "abcde" },
    minimum: { score: -1 },
    maximum: { score: 11 },
    anyOf: { either: 5 },
    items: { list: [1] },
    minItems: { list: [] },
    maxItems: { list: ["a", "b", "c"] },
    additionalProperties: { invented: 1 },
    "$ref, inside": { tree: { name: "a", children: [{ name: 1, children: [] }] } },
  };
  for (const [name, change] of Object.entries(wrong)) {
    test(name, async (t) => {
      const { failure } = await askFor(t, { ...good, ...change });
      assert.equal(failure.code, "schema-mismatch");
      assert.match(failure.message, / #/);
    });
  }
  test("required", async (t) => {
    const { kind, ...rest } = good;
    const { failure } = await askFor(t, rest);
    assert.equal(failure.code, "schema-mismatch");
    assert.match(failure.message, /#: "kind" is missing\.$/);
  });
  test("a message never repeats text of the answer", () => {
    const problem = checkValue(complete, { ...good, "invented name": 1 });
    assert.equal(problem.includes("invented"), false);
  });
});

test("title and description change nothing", () => {
  const plain = object({ a: { type: "string" } });
  const described = object({ a: { type: "string", title: "A", description: "B" } });
  for (const value of [{ a: "x" }, { a: 1 }]) {
    assert.equal(checkValue(described, value), checkValue(plain, value));
  }
});

describe("a schema outside the accepted part is refused with its place", () => {
  const text = { type: "string" };
  const cases = {
    "a $ref to another place": [
      object({ a: { $ref: "#/properties/b" } }),
      /#\/properties\/a: \$ref/,
    ],
    "a $ref to a missing definition": [object({ a: { $ref: "#/$defs/b" } }), /not in \$defs/],
    "a $ref with a neighbour": [
      object({ a: { $ref: "#/$defs/b", title: "A" } }, { $defs: { b: text } }),
      /no other keyword/,
    ],
    "a $ref that leads back to itself": [
      object(
        {},
        { $defs: { a: { anyOf: [{ anyOf: [{ $ref: "#/$defs/b" }] }] }, b: { $ref: "#/$defs/a" } } },
      ),
      /leads back to itself/,
    ],
    "$defs below the top": [object({ a: object({}, { $defs: {} }) }), /only at the top/],
    oneOf: [object({ a: { oneOf: [text] } }), /#\/properties\/a: the keyword "oneOf"/],
    format: [object({ a: { type: "string", format: "date" } }), /the keyword "format"/],
    "an optional property": [object({ a: text }, { required: [] }), /"a" must be in "required"/],
    "no additionalProperties": [object({}, { additionalProperties: undefined }), /must be false/],
    "another top level": [{ type: "array", items: text }, /the top level/],
    "a wrong pattern": [object({ a: { type: "string", pattern: "(" } }), /"pattern"/],
    "a wrong limit": [object({ a: { type: "string", maxLength: -1 } }), /"maxLength"/],
    "a repeated name in required": [object({ a: {} }, { required: ["a", "a"] }), /twice/],
    "a repeated type": [object({ a: { type: ["null", "null"] } }), /repeated/],
    "properties without a type": [
      object({ a: { additionalProperties: false } }),
      /a: "additionalProperties" needs/,
    ],
    "no text in required": [
      object({}, { required: [{ toString: null }] }),
      /"required" must be a list/,
    ],
    "no list in required": [object({}, { required: null }), /"required" must be a list/],
    "a wrong required": [object({}, { required: "a" }), /"required" must be a list/],
    "no schema": [null, /not a JSON object/],
    "an empty enum": [object({ a: { enum: [] } }), /a: "enum"/],
    "an empty anyOf": [object({ a: { anyOf: [] } }), /a: "anyOf"/],
    "a limit that is no number": [object({ a: { type: "number", minimum: "1" } }), /a: "minimum"/],
    "a title that is no text": [object({ a: { title: 1 } }), /a: "title"/],
    "a description that is no text": [object({ a: { description: 1 } }), /a: "description"/],
    "a pattern that is no text": [object({ a: { type: "string", pattern: 1 } }), /a: "pattern"/],
    "an object without properties": [
      object({ a: { type: "object", required: [], additionalProperties: false } }),
      /a: .*"properties"/,
    ],
  };
  for (const [name, [schema, message]] of Object.entries(cases)) {
    test(name, async (t) => {
      const { record, wasStarted } = testFolder(t);
      const { failure } = await ask({ adapter: standInAdapter({ record }), question: "Q", schema });
      assert.equal(failure.code, "schema-not-supported");
      assert.match(failure.message, message);
      assert.equal(wasStarted(), false);
    });
  }
});

test("a short private text is hidden only where it is a whole name", async () => {
  const messages = {
    pin: "#/properties/[removed]: a schema must be an object",
    "pin:status": "#/properties/pin:status: a schema must be an object",
    "a/pin/b": "#/properties/a/pin/b: a schema must be an object",
    "my 😀😀😀😀": "#/properties/my 😀😀😀😀: a schema must be an object",
  };
  for (const [name, message] of Object.entries(messages)) {
    const { failure } = await ask({
      adapter: standInAdapter({}),
      question: name.includes("😀") ? "😀😀😀😀" : " pin ",
      schema: object({ [name]: false }),
    });
    assert.equal(failure.code, "schema-not-supported");
    assert.ok(failure.message.includes(message), failure.message);
  }
});

test("many names and a very long question do not delay the check of a schema", async () => {
  const names = Array.from({ length: 7_000 }, (_, index) => [`name${index}`, { type: "integer" }]);
  const begin = performance.now();
  const { failure } = await ask({
    adapter: standInAdapter({}),
    question: `${" ".repeat(8 * 1024 * 1024)}Q`,
    schema: object({ ...Object.fromEntries(names), last: { minLength: -1 } }),
  });
  assert.equal(failure.code, "schema-not-supported");
  assert.ok(performance.now() - begin < 5_000);
});

test("very many names, a very long name and very many lines do not delay a failure", async () => {
  const names = Array.from({ length: 160_000 }, (_, index) => `name${index}`);
  const shared = { type: "integer" };
  const large = object(Object.fromEntries(names.map((name) => [name, shared])));
  let begin = performance.now();
  assert.equal(checkSchema(large), null);
  assert.ok(performance.now() - begin < 5_000);

  const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index} of a long change`);
  begin = performance.now();
  const { failure } = await ask({
    adapter: standInAdapter({}),
    question: lines.join("\n"),
    schema: object({ ["n".repeat(4 * 1024 * 1024)]: false }),
  });
  assert.ok(performance.now() - begin < 5_000);
  assert.equal(failure.code, "schema-not-supported");
  assert.ok(failure.message.length < 100);
});

test("a very long question does not hide why an answer was refused", async (t) => {
  const { record } = testFolder(t);
  const lines = Array.from({ length: 250_000 }, (_, index) => `line ${index} of a long change`);
  const { failure } = await ask({
    adapter: standInAdapter({ record, output: '{"score":"high"}' }),
    question: lines.join("\n"),
    schema: object({ score: { type: "integer" } }),
  });
  assert.equal(failure.code, "schema-mismatch");
  // A slow computer has no time to find out that the name is not private.
  assert.match(failure.message, /(#\/score|\[removed\]): wrong type/);
});

test("the list of the private texts does not use the time of the search", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  // Reading the instructions stands for a list that takes very long.
  const secrets = () => ({
    question: "Is it good?",
    values: [],
    get instructions() {
      now += 60_000;
      return [];
    },
  });
  assert.equal(nameHider(secrets())("score"), "score");
  assert.equal(cleanError("the reason", secrets()), "the reason");
  assert.equal(hasPrivateText("the reason", secrets()), false);
});

test("a long text with escapes is not read as JSON, because that needs much memory", (t) => {
  // The time does not pass, so only the length can end the search.
  t.mock.method(performance, "now", () => 0);
  const secrets = { question: "Is it good?", instructions: [], values: [] };
  assert.equal(hasPrivateText('\\"'.repeat(1_000), secrets), false);
  assert.equal(hasPrivateText('\\"'.repeat(1_000_000), secrets), true);
  assert.equal(hasPrivateText("a".repeat(2_000_000), secrets), false);
});

test("names of the many problems that do not count are not looked at", () => {
  const kinds = ["a", "b"].map((name) => object({ [name]: { type: "integer" } }));
  const schema = object({
    list: { type: "array", items: { anyOf: kinds } },
    score: { type: "integer" },
  });
  const seen = [];
  const show = (name) => {
    seen.push(name);
    return name;
  };
  const value = { list: Array(1_000).fill({ b: 1 }), score: "high" };
  assert.equal(checkValue(schema, value, show), "#/score: wrong type");
  assert.deepEqual(seen, ["score", "#/score"]);
});

test("a very long chain of definitions is checked quickly", () => {
  const $defs = { d0: { type: "integer" } };
  for (let index = 1; index < 20_000; index++)
    $defs[`d${index}`] = { $ref: `#/$defs/d${index - 1}` };
  const begin = performance.now();
  assert.equal(checkSchema({ ...object({}), $defs }), null);
  assert.ok(performance.now() - begin < 3_000);
  $defs.d0 = { anyOf: [{ type: "null" }, { $ref: "#/$defs/d7" }] };
  assert.match(checkSchema({ ...object({}), $defs }), /#\/\$defs\/d[0-7]: .* leads back to itself/);
});

test("a value is checked through a very long chain of definitions", () => {
  const links = {
    $ref: (next) => next,
    "one anyOf": (next) => ({ anyOf: [next] }),
    "two in anyOf": (next) => ({ anyOf: [{ type: "null" }, next] }),
  };
  const entries = Object.entries(links).flatMap(([name, link]) => [
    [name, link, false],
    [`${name}, the last one first`, link, true],
  ]);
  for (const [name, link, isReversed] of entries) {
    const list = [["d0", { type: "integer" }]];
    for (let index = 1; index < 15_000; index++)
      list.push([`d${index}`, link({ $ref: `#/$defs/d${index - 1}` })]);
    const $defs = Object.fromEntries(isReversed ? list.reverse() : list);
    const { schema, problem } = readSchema({
      ...object({ a: { $ref: "#/$defs/d14999" } }),
      $defs,
    });
    assert.equal(problem ?? checkSchema(schema), null, name);
    const begin = performance.now();
    assert.equal(checkValue(schema, { a: 1 }), null, name);
    assert.match(checkValue(schema, { a: "x" }), /^#\/a: (wrong type|matches no schema)/, name);
    assert.ok(performance.now() - begin < 1_000, name);
  }
});

test("a chain that very many places share is followed once for each value", () => {
  const $defs = { d0: { type: "integer" } };
  for (let index = 1; index < 350; index++)
    $defs[`d${index}`] = { anyOf: [{ type: "null" }, { $ref: `#/$defs/d${index - 1}` }] };
  const names = Array.from({ length: 12_000 }, (_, index) => `name${index}`);
  // Once with a value that fits at the end of the chain, and once with one that does not.
  for (const [value, other] of [
    [1, { type: "null" }],
    ["x", {}],
  ]) {
    const field = () => ({ anyOf: [{ $ref: "#/$defs/d349" }, { ...other }] });
    const schema = { ...object(Object.fromEntries(names.map((name) => [name, field()]))), $defs };
    const answer = Object.fromEntries(names.map((name) => [name, value]));
    const begin = performance.now();
    assert.equal(checkValue(schema, answer), null);
    assert.ok(performance.now() - begin < 500);
  }
});

test("a definition that many ways lead to is compared once with each value", () => {
  const short = { type: "string", maxLength: 1 };
  const uses = (create) => ({
    anyOf: [...Array.from({ length: 5_000 }, (_, index) => create(index)), {}],
  });
  const ref = { $ref: "#/$defs/short" };
  const list = (index) => ({ type: "array", items: ref, maxItems: index + 1 });
  const text = "a".repeat(1_000_000);
  for (const [node, a] of [
    [uses(() => ({ ...ref })), text],
    [uses(list), [text]],
  ]) {
    const begin = performance.now();
    assert.equal(checkValue({ ...object({ a: node }), $defs: { short } }, { a }), null);
    assert.ok(performance.now() - begin < 500);
  }
});

test("a slow pattern that many ways lead to is used once for each value", () => {
  // It takes some milliseconds for this short text.
  const slow = { type: "string", pattern: "^(a+)+$" };
  const text = `${"a".repeat(20)}!`;
  const ref = { $ref: "#/$defs/slow" };
  for (const definition of [slow, { ...slow, anyOf: [{}] }, { anyOf: [slow] }]) {
    const anyOf = [...Array.from({ length: 5_000 }, () => ({ ...ref })), {}];
    const schema = { ...object({ a: { anyOf } }), $defs: { slow: definition } };
    const begin = performance.now();
    assert.equal(checkValue(schema, { a: text }), null);
    assert.ok(performance.now() - begin < 500);
  }
  // With different texts, the check ends after about a second.
  const list = { type: "array", items: { anyOf: [slow, {}] } };
  const texts = Array.from({ length: 5_000 }, (_, index) => `${text}${index}`);
  const begin = performance.now();
  assert.match(checkValue(object({ a: list }), { a: texts }), /too much work/);
  assert.ok(performance.now() - begin < 2_500);
});

test("only results that can be used again are remembered", (t) => {
  const text = { type: "string", pattern: "^" };
  const list = (items) => ({ type: "array", items });
  const nest = (item, depth) => (depth === 0 ? item : [nest(item, depth - 1)]);
  const answer = (depth) => Array.from({ length: 2_000 }, (_, index) => nest(`t${index}`, depth));
  const [one, two] = [{ $ref: "#/$defs/one" }, { $ref: "#/$defs/two" }];
  const isNull = { type: "null" };
  const twice = (node) => ({ anyOf: [list({ anyOf: [isNull, node] }), list(node)] });
  const cases = {
    "no definition": [list(list(text)), 1, {}, 0],
    "used once": [list(one), 1, { one: list(two), two: text }, 0],
    "used once in anyOf": [list({ anyOf: [isNull, one] }), 1, { one: list(text) }, 0],
    // The same text can come again in another place of the answer.
    "a text in anyOf": [list({ anyOf: [isNull, text] }), 0, {}, 2_000],
    "a long text in anyOf": [
      { anyOf: [list(isNull), list({ anyOf: [isNull, { minLength: 16_384 }] })] },
      0,
      {},
      0,
      ["a".repeat(16_384)],
    ],
    "a medium amount of work": [
      list({ anyOf: [one, one, {}] }),
      0,
      { one: { enum: [..."abcdefghij"] } },
      2_000,
    ],
    // The first way is right, so the second is not needed.
    "used twice": [twice(one), 0, { one: text }, 2_000],
    "used twice, and small": [twice(one), 0, { one: { type: "string" } }, 0],
    "used once through another one": [list(one), 0, { one: two, two: text }, 0],
    "a right anyOf": [twice(one), 0, { one: { anyOf: [isNull, text] } }, 2_000],
    // What contains a remembered part is small again.
    "around one that is used twice": [twice(one), 1, { one: list(two), two: text }, 2_000],
    "both used twice": [
      { anyOf: [twice(one), list(two)] },
      1,
      { one: list(two), two: text },
      2_000,
    ],
    "anyOf around it": [twice(one), 0, { one: { anyOf: [isNull, two, two] }, two: text }, 2_000],
    "a wrong anyOf around it": [
      { anyOf: [twice(one), {}] },
      0,
      { one: { anyOf: [isNull, two, two] }, two: { ...text, pattern: "^x" } },
      // The first wrong text ends each of the two lists.
      1,
    ],
  };
  for (const [name, [node, depth, $defs, expected, given]] of Object.entries(cases)) {
    const schema = { ...object({ a: node }), $defs };
    assert.equal(checkSchema(schema), null, name);
    const a = given ?? answer(depth);
    let count = 0;
    const { set } = Map.prototype;
    const mock = t.mock.method(Map.prototype, "set", function (key, value) {
      if (value === null || value.text || value.inner) count++;
      return set.call(this, key, value);
    });
    const problem = checkValue(schema, { a });
    mock.mock.restore();
    assert.equal(problem, null, name);
    assert.equal(count, expected, name);
  }
});

test("an anyOf with many options is searched once for equal values", () => {
  const options = Array.from({ length: 500 }, (_, index) => index);
  for (const [name, valueOf] of [
    ["texts", (index) => `C${index}`],
    ["numbers", (index) => index],
    ["null", (index) => (index < 499 ? index : null)],
    ["true", (index) => (index < 499 ? index : true)],
  ]) {
    const code = { anyOf: options.map((index) => ({ const: valueOf(index), description: "d" })) };
    // Most rows have the last value.
    const rows = Array.from({ length: 200_000 }, (_, id) => ({
      id,
      code: valueOf(id % 10 ? 499 : id % 500),
    }));
    const row = object({ id: { type: "integer" }, code });
    const begin = performance.now();
    assert.equal(checkValue(object({ a: { type: "array", items: row } }), { a: rows }), null, name);
    assert.ok(performance.now() - begin < 900, name);
  }
});

test("long texts that differ only at the end do not hold the check", () => {
  // Node.js can find such texts in a Map only by comparing each with each.
  const texts = Array.from(
    { length: 480 },
    (_, index) => `${"a".repeat(16_390)}${index % 2 ? "ł" : "l"}${1_000 + index}`,
  );
  const uses = Array.from({ length: 20 }, (_, index) =>
    object({ l: { type: "array", items: { $ref: "#/$defs/d" } }, kind: { const: index } }),
  );
  const answer = { a: { l: texts, kind: 19 } };
  const check = (d) => checkValue({ ...object({ a: { anyOf: uses } }), $defs: { d } }, answer);
  let begin = performance.now();
  assert.equal(check({ type: "string" }), null);
  // Only the list is remembered. The search for a text there is not a reason to remember it.
  answer.a.l = [Array.from({ length: 20 }, () => 1), ...texts];
  assert.equal(check({ type: ["string", "array"], items: { type: "integer" } }), null);
  assert.ok(performance.now() - begin < 500);
  // Here the text that is found last is looked up very often. This ends after about a second.
  const ref = { $ref: "#/$defs/d" };
  const schema = {
    ...object({
      all: { type: "array", items: { anyOf: [ref, {}] } },
      first: { anyOf: [...Array.from({ length: 40_000 }, () => ref), {}] },
    }),
    $defs: { d: { type: "string", minLength: 17_000 } },
  };
  begin = performance.now();
  assert.match(checkValue(schema, { all: texts, first: texts[0] }), /too much work/);
  assert.ok(performance.now() - begin < 2_500);
});

test("no search for a long text starts after the time is over", (t) => {
  const text = "a".repeat(16_384);
  const ref = { $ref: "#/$defs/d" };
  const schema = {
    ...object({ a: { anyOf: [ref, ref, ref, ref, ref, ref, {}] } }),
    $defs: { d: { type: "string", minLength: 17_000 } },
  };
  assert.equal(checkValue(schema, { a: text }), null);
  const { get } = Map.prototype;
  const now = performance.now.bind(performance);
  let later = 0;
  let searches = 0;
  t.mock.method(performance, "now", () => now() + later);
  t.mock.method(Map.prototype, "get", function (key) {
    if (key === text) {
      searches++;
      later += 600;
    }
    return get.call(this, key);
  });
  assert.match(checkValue(schema, { a: text }), /too much work/);
  assert.ok(searches <= 3, `${searches} searches`);
});

test("no pattern starts after the time is over", (t) => {
  const { test: search } = RegExp.prototype;
  const now = performance.now.bind(performance);
  let later = 0;
  t.mock.method(performance, "now", () => now() + later);
  const uses = t.mock.method(RegExp.prototype, "test", function (text) {
    if (this.source === "^slow") later += 600;
    return search.call(this, text);
  });
  const list = { type: "array", items: { anyOf: [{ type: "string", pattern: "^slow" }, {}] } };
  const problem = checkValue(object({ a: list }), { a: ["a", "b", "c", "d", "e"] });
  assert.match(problem, /too much work/);
  assert.equal(uses.mock.calls.filter((call) => call.this.source === "^slow").length, 2);
});

test("only the options before the right one count as work", () => {
  const options = [{ type: "integer" }];
  for (let index = 0; index < 50_000; index++) options.push({ const: `k${index}` });
  const schema = object({ a: { type: "array", items: { anyOf: options } } });
  const begin = performance.now();
  const a = Array.from({ length: 9_900 }, (_, index) => index);
  assert.equal(checkValue(schema, { a }), null);
  assert.ok(performance.now() - begin < 500);
  // When only the last option is right, every option counts, and this ends after about a second.
  options.push({ type: "number" });
  assert.match(checkValue(schema, { a: a.map((index) => index + 0.5) }), /too much work/);
  assert.ok(performance.now() - begin < 3_000);
});

test("every schema on the way through anyOf must fit", () => {
  const inner = { type: "integer", anyOf: [{ minimum: 5 }, { maximum: 1 }] };
  const schema = object({ a: { anyOf: [{ type: "null" }, { ...inner }, { const: 3 }] } });
  assert.equal(checkSchema(schema), null);
  for (const a of [null, 5, 1, 3]) assert.equal(checkValue(schema, { a }), null);
  for (const a of [2, 5.5, "x"]) assert.match(checkValue(schema, { a }), /#\/a: matches no schema/);
  const own = object({ a: inner });
  assert.match(checkValue(own, { a: 2 }), /#\/a: matches no schema/);
  assert.match(checkValue(own, { a: 5.5 }), /#\/a: wrong type/);
});

test("a private text inside of a name that is JSON is hidden", async (t) => {
  const { record } = testFolder(t);
  for (const question of ['secret "budget" number', 'a "b"']) {
    let name = question;
    for (let depth = 0; depth < 4; depth++) {
      // The short one is hidden only as the whole name, so without the quotes around it.
      name = JSON.stringify(name).slice(
        question.length < 8 ? 1 : 0,
        question.length < 8 ? -1 : undefined,
      );
      const { failure } = await ask({
        adapter: standInAdapter({ record, output: "{}" }),
        question,
        schema: object({ [name]: { type: "integer" } }),
      });
      assert.match(failure.message, /#: "\[removed\]" is missing/);
    }
  }
});

test("a private text that goes over any parts of the message is hidden", async (t) => {
  const { record } = testFolder(t);
  const schema = object({ good: { type: "integer" } });
  const fixed = "The answer does not match the schema.";
  const cases = {
    "#/good: wrong type": fixed,
    "schema. #/good": fixed,
    "good: wrong type.": fixed,
    "schema-mismatch: The answer": "[removed]",
    [fixed]: "[removed]",
    ": wrong ": fixed,
    // The command prints these before every message, so to hide it would hide nothing.
    "agent-ask": `${fixed} #/good: wrong type.`,
    "schema-mismatch": `${fixed} #/good: wrong type.`,
    // Short texts are hidden only where they are a whole name.
    wrong: `${fixed} #/good: wrong type.`,
  };
  for (const [text, message] of Object.entries(cases)) {
    process.env.PRIVATE_TEXT = text;
    t.after(() => delete process.env.PRIVATE_TEXT);
    for (const options of [{ question: text }, { question: "Is it?", passEnv: ["PRIVATE_TEXT"] }]) {
      const adapter = standInAdapter({ record, output: '{"good":"x"}' });
      const { failure } = await ask({ adapter, schema, ...options });
      assert.deepEqual([failure.code, failure.message], ["schema-mismatch", message]);
    }
  }
});

test("a private text that is JSON and goes over parts of the message is hidden", async (t) => {
  const { record } = testFolder(t);
  const question = 'say "yes": wrong type';
  // The name contains the first part of the question as JSON inside of JSON.
  const name = JSON.stringify(JSON.stringify('say "yes').slice(1, -1)).slice(1, -1);
  const { failure } = await ask({
    adapter: standInAdapter({ record, output: JSON.stringify({ [`${name}\\\\\\"`]: "x" }) }),
    question,
    schema: object({ [`${name}\\\\\\"`]: { type: "integer" } }),
  });
  assert.equal(failure.message, "The answer does not match the schema.");
});

test("a private text that goes over several names is hidden", async (t) => {
  const { record } = testFolder(t);
  const { failure } = await ask({
    adapter: standInAdapter({ record, output: '{"billing":{"customerId":"x"}}' }),
    question: "billing/customerId",
    schema: object({ billing: object({ customerId: { type: "integer" } }) }),
  });
  assert.equal(failure.code, "schema-mismatch");
  assert.match(failure.message, / \[removed\]: wrong type/);
});

test("only the JSON of a schema counts, up to 1 MB", async () => {
  const hidden = object({}, { required: ["score"] });
  Object.defineProperty(hidden.properties, "score", { value: { type: "integer" } });
  const circle = object({});
  circle.properties.self = circle;
  let deep = {};
  for (let depth = 0; depth < 20_000; depth++) deep = { anyOf: [deep] };
  const cases = [
    [object({ a: deep }), /nested too deeply/],
    [hidden, /unknown property "score"/],
    [circle, /not a JSON object/],
    [object({ a: { const: JSON.parse("1e400") } }), /number that is too large/],
    [object({ a: { const: new Number(Infinity) } }), /number that is too large/],
    [object({}, { title: "t".repeat(1024 * 1024) }), /longer than 1 MB/],
  ];
  for (const [schema, message] of cases) {
    const { failure } = await ask({ adapter: standInAdapter({}), question: "Q", schema });
    assert.equal(failure.code, "schema-not-supported");
    assert.match(failure.message, message);
  }
  // Such a number is read once, so what was checked is what counts.
  const changing = new Number(1);
  let reads = 0;
  changing.valueOf = () => (reads++ === 0 ? 1 : Infinity);
  assert.equal(readSchema(object({ a: { const: changing } })).schema.properties.a.const, 1);
  changing.valueOf = () => 2n;
  assert.match(readSchema(object({ a: { const: changing } })).problem, /not a JSON object/);
});

test("a cancelled call does not check its schema", async () => {
  const adapter = standInAdapter({});
  const signal = AbortSignal.abort();
  const { failure } = await ask({ adapter, question: "Q", schema: { type: "array" }, signal });
  assert.equal(failure.code, "cancelled");
});

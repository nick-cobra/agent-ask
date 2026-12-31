import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkSchema, checkValue, readSchema } from "../src/schema.mjs";
import { ask } from "../src/index.mjs";
import { privacyCheck } from "../src/result.mjs";
import { standInAdapter, stopClock, testFolder, workMs } from "../test-support/stand-in.mjs";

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
  const items = { type: "null" };
  for (const node of [{ type: "null" }, { enum: [1] }, { const: 1 }, { anyOf: [items] }]) {
    assert.equal(checkSchema(object({ a: node })), null);
  }
  // Another keyword needs one of them, and a list needs its items: no value of any kind.
  for (const node of [{ pattern: "a" }, { minimum: 1 }, {}, { anyOf: [{}] }]) {
    assert.match(checkSchema(object({ a: node })), /"type" is missing/);
  }
  assert.match(checkSchema(object({ a: { type: "array" } })), /"items" is missing/);
  assert.match(checkSchema(object({ a: { type: "array", maxItems: 1 } })), /"items" is missing/);
  for (const more of [{ maxItems: 0 }, { const: [] }, { enum: [[], [1]] }]) {
    const closed = object({ a: { type: "array", ...more } });
    assert.equal(checkSchema(closed), null);
    assert.equal(checkValue(closed, { a: [] }), null);
    assert.notEqual(checkValue(closed, { a: [{ any: 1 }] }), null);
  }
  assert.match(checkSchema(object({ a: { type: "array", items: {} } })), /"type" is missing/);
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
    assert.match(checkValue(named(name), { a: 1 }), /not the right "type"/);
  }
});

test("work that definitions multiply ends after about a second", () => {
  const next = { type: "array", items: { anyOf: [{ $ref: "#/$defs/n" }, { $ref: "#/$defs/n" }] } };
  const branching = { ...object({ a: { $ref: "#/$defs/n" } }), $defs: { n: next } };
  const nested = (depth) => (depth === 0 ? 1 : [nested(depth - 1)]);
  assert.equal(checkSchema(branching), null);
  assert.match(checkValue(branching, { a: nested(5) }), /^#\/a.*: matches no schema/);
  const $defs = { n30: { type: "integer" } };
  for (let index = 0; index < 30; index++) {
    const same = { $ref: `#/$defs/n${index + 1}` };
    $defs[`n${index}`] = { anyOf: [same, same] };
  }
  const chain = { ...object({ a: { $ref: "#/$defs/n0" } }), $defs };
  assert.equal(checkValue(chain, { a: 1 }), null);
  for (const [schema, a] of [
    [branching, nested(60)],
    [chain, "x"],
  ]) {
    const begin = workMs();
    assert.match(checkValue(schema, { a }), /too much work/);
    assert.ok(workMs() - begin < 2_500);
  }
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

test("the clock is read for every part of a comparison", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now++);
  const list = Array.from({ length: 5_000 }, (_, index) => index);
  assert.match(checkValue(object({ a: { const: list } }), { a: list }), /too much work/);
});

test("the time ends also when each value takes long to compare", () => {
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
    const begin = workMs();
    assert.match(checkValue(object({ a: node }), { a }), /too much work/, name);
    assert.ok(workMs() - begin < 2_500, name);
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

test("a check that takes too long ends with a clear result", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => (now += 600));
  const list = object({ a: { type: "array", items: { type: "integer" } } });
  assert.match(
    checkValue(list, { a: Array.from({ length: 30_000 }, (_, index) => index) }),
    /too much work/,
  );
});

test("an answer with a million small parts is accepted", (t) => {
  const list = object({ a: { type: "array", items: { type: "integer" } } });
  const numbers = Array.from({ length: 1_000_001 }, (_, index) => index);
  // The clock stands still, and the work is measured: less than the budget of a second.
  stopClock(t);
  const begin = workMs();
  assert.equal(checkValue(list, { a: numbers }), null);
  assert.ok(workMs() - begin < 1_000);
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
    assert.match(failure.message, /#: "kind" is missing, which is "required"\.$/);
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
    "a value of any kind": [object({ a: {} }), /a: "type" is missing/],
    "a list of anything": [object({ a: { type: "array" } }), /a: "items" is missing/],
    "an open object inside": [
      object({ a: { type: "array", items: { anyOf: [{ type: "null" }, {}] } } }),
      /anyOf\/1: "type" is missing/,
    ],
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
      const { record, wasStarted, wasSearched } = testFolder(t);
      const { failure } = await ask({ adapter: standInAdapter({ record }), question: "Q", schema });
      assert.equal(failure.code, "schema-not-supported");
      assert.match(failure.message, message);
      assert.deepEqual([wasSearched(), wasStarted()], [false, false]);
    });
  }
});

test("many names and a very long question do not delay the check of a schema", async () => {
  const names = Array.from({ length: 7_000 }, (_, index) => [`name${index}`, { type: "integer" }]);
  const begin = workMs();
  const { failure } = await ask({
    adapter: standInAdapter({}),
    question: `${" ".repeat(8 * 1024 * 1024 - 1)}Q`,
    schema: object({ ...Object.fromEntries(names), last: { minLength: -1 } }),
  });
  assert.equal(failure.code, "schema-not-supported");
  assert.ok(workMs() - begin < 5_000);
});

test("very many names, a very long name and very many lines do not delay a failure", async () => {
  const names = Array.from({ length: 160_000 }, (_, index) => `name${index}`);
  const shared = { type: "integer" };
  const large = object(Object.fromEntries(names.map((name) => [name, shared])));
  let begin = workMs();
  assert.equal(checkSchema(large), null);
  assert.ok(workMs() - begin < 5_000);

  const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index} of a long change`);
  begin = workMs();
  const { failure } = await ask({
    adapter: standInAdapter({}),
    question: lines.join("\n"),
    schema: object({ ["n".repeat(4 * 1024 * 1024)]: false }),
  });
  assert.ok(workMs() - begin < 5_000);
  assert.equal(failure.code, "schema-not-supported");
  assert.ok(failure.message.length < 100);
});

test("the size of a description changes nothing", async (t) => {
  const description = "d".repeat(2 * 1024 * 1024);
  const large = object({ score: { type: "integer", description } });
  const adapter = standInAdapter({ record: testFolder(t).record, output: '{"score":1}' });
  const { ok, answer } = await ask({ adapter, question: "Q", schema: large });
  assert.deepEqual([ok, answer], [true, { score: 1 }]);
});

test("the time of the last step of a private text check counts too", (t) => {
  // The times: the begin, before the only private text, and at the end.
  const times = [0, 50, 200];
  t.mock.method(performance, "now", () => times.shift());
  const isPrivate = privacyCheck({ question: "Q", instructions: [], values: [] });
  assert.equal(isPrivate("text"), true);
  assert.equal(times.length, 0);
});

test("no pattern starts after a chain of definitions that took too long", (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const uses = t.mock.method(RegExp.prototype, "test");
  const link = Object.defineProperty({}, "$ref", {
    enumerable: true,
    get() {
      time = 2_000;
      return "#/$defs/end";
    },
  });
  const schema = { ...object({ a: link }), $defs: { end: { type: "string", pattern: "^slow" } } };
  assert.match(checkValue(schema, { a: "x" }), /too much work/);
  assert.equal(uses.mock.calls.filter((call) => call.this.source === "^slow").length, 0);
});

test("the time to read the private texts counts too", (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const secrets = {
    // As with a question of very many lines.
    get question() {
      time += 200;
      return "Q";
    },
    instructions: [],
    values: [],
  };
  const isPrivate = privacyCheck(secrets);
  assert.deepEqual([isPrivate("text"), isPrivate("text")], [true, false]);
});

test("a very long question does not hide why an answer was refused", async (t) => {
  const { record } = testFolder(t);
  const lines = Array.from({ length: 250_000 }, (_, index) => `line ${index} of a long change`);
  // On a slow computer, the name could be left out, because the search takes too long.
  const read = () => {
    stopClock(t);
    return { text: '{"score":"high"}' };
  };
  const { failure } = await ask({
    adapter: standInAdapter({ record }, { read }),
    question: lines.join("\n"),
    schema: object({ score: { type: "integer" } }),
  });
  assert.equal(failure.code, "schema-mismatch");
  assert.match(failure.message, /#\/score: not the right "type"/);
});

test("a very long chain of definitions is checked quickly", () => {
  const $defs = { d0: { type: "integer" } };
  for (let index = 1; index < 20_000; index++)
    $defs[`d${index}`] = { $ref: `#/$defs/d${index - 1}` };
  const schema = { ...object({ a: { $ref: "#/$defs/d19999" } }), $defs };
  const begin = workMs();
  assert.equal(checkSchema(schema), null);
  assert.equal(checkValue(schema, { a: 1 }), null);
  assert.equal(checkValue(schema, { a: "x" }), '#/a: not the right "type"');
  assert.ok(workMs() - begin < 2_000);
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
  // A slow pattern cannot be interrupted, but it still counts when it was the last step.
  const steps = object({ a: { pattern: "^slow" }, b: { anyOf: [{ pattern: "^slow" }] } });
  later = 0;
  assert.match(checkValue(steps, { a: "slow", b: "slow" }), /too much work/);
});

test("a list that must be empty is asked for and accepted", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, output: '{"a":[]}' });
  const schema = object({ a: { type: "array", maxItems: 0 } });
  const { failure, answer } = await ask({ adapter, question: "Q", schema });
  assert.equal(failure, null);
  assert.deepEqual(answer, { a: [] });
});

test("every schema on the way through anyOf must fit", () => {
  const inner = { type: "integer", anyOf: [{ minimum: 5 }, { maximum: 1 }] };
  const schema = object({ a: { anyOf: [{ type: "null" }, { ...inner }, { const: 3 }] } });
  assert.equal(checkSchema(schema), null);
  for (const a of [null, 5, 1, 3]) assert.equal(checkValue(schema, { a }), null);
  for (const a of [2, 5.5, "x"]) assert.match(checkValue(schema, { a }), /#\/a: matches no schema/);
  const own = object({ a: inner });
  assert.match(checkValue(own, { a: 2 }), /#\/a: matches no schema/);
  assert.match(checkValue(own, { a: 5.5 }), /#\/a: not the right "type"/);
});

test("only the JSON of a schema counts", async () => {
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
    [
      object({ a: { const: JSON.parse("1e400") } }),
      /#\/properties\/a\/const: a number that is too large/,
    ],
    [object({ a: { const: new Number(Infinity) } }), /number that is too large/],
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

test("private text in the message about a schema leaves only the fixed words", async (t) => {
  const { record } = testFolder(t);
  t.after(() => delete process.env.PRIVATE_TEXT);
  const schema = object({ billing: object({ customerId: { type: "integer" } }) });
  const fixed = "The answer does not match the schema.";
  const complete = `${fixed} #/billing/customerId: not the right "type".`;
  const cases = {
    customerId: fixed,
    " Id ": fixed,
    "billing/customerId": fixed,
    "schema. #/billing": fixed,
    [complete]: fixed,
    // The fixed words themselves are not private.
    "mismatch: The answer": complete,
    schema: complete,
    [fixed]: complete,
    customerID: complete,
  };
  for (const [text, message] of Object.entries(cases)) {
    process.env.PRIVATE_TEXT = text;
    for (const options of [{ question: text }, { question: "Is it?", passEnv: ["PRIVATE_TEXT"] }]) {
      const adapter = standInAdapter({ record, output: '{"billing":{"customerId":"x"}}' });
      const { failure } = await ask({ adapter, schema, ...options });
      assert.deepEqual([failure.code, failure.message], ["schema-mismatch", message], text);
    }
  }
  // The whole line of the command counts, and a word of the library that stands again in a name.
  for (const [question, name] of [
    ["mismatch: The answer does not match the schema. #/id", "id"],
    ["answer", "answer"],
    // The quote that ends the field in the printed JSON is not one of the fixed words.
    ['schema."', 'schema."'],
  ]) {
    const { failure } = await ask({
      adapter: standInAdapter({ record, output: JSON.stringify({ [name]: "x" }) }),
      question,
      schema: object({ [name]: { type: "integer" } }),
    });
    assert.equal(failure.message, fixed);
  }
  // Also when the name is JSON with the text inside.
  const question = 'the "budget" number';
  const name = JSON.stringify(JSON.stringify(question));
  const { failure } = await ask({
    adapter: standInAdapter({}),
    question,
    schema: object({ [name]: false }),
  });
  assert.equal(failure.message, "The schema cannot be used.");
});

test("private text is found as JSON at any depth, and what takes too long counts as private", (t) => {
  const question = 'say "hello" to\n\teveryone \\ here\u0001';
  const isPrivate = privacyCheck({
    question,
    instructions: ["first\n   long enough  \n"],
    values: [],
  });
  let nested = question;
  for (let depth = 0; depth < 5; depth++) {
    nested = JSON.stringify({ text: nested });
    assert.equal(isPrivate(nested), true);
  }
  for (const text of ["say \\u0022hello\\u0022 to", "x long enough x"])
    assert.equal(isPrivate(text), true);
  for (const text of ["", "first", "long", 'a "word" in C:\\new'])
    assert.equal(isPrivate(text), false);
  for (const character of ["a", "😀"]) {
    assert.equal(isPrivate(character.repeat(64_000)), false);
    assert.equal(isPrivate(character.repeat(64_001)), true);
  }
  // Each reading of this text removes only one level.
  const slow = `\\u005c${"u005c".repeat(12_000)}`;
  let now = 0;
  t.mock.method(performance, "now", () => (now += 1));
  assert.equal(isPrivate(slow), true);
  assert.ok(now < 200);
});

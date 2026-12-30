import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkSchema, checkValue } from "../src/schema.mjs";
import { ask } from "../src/index.mjs";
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

test("a schema with every accepted keyword is accepted, and a fitting value too", () => {
  assert.equal(checkSchema(complete), null);
  assert.equal(checkValue(complete, good), null);
});

describe("each keyword that limits a value refuses a wrong one", () => {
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
    test(name, () => assert.match(checkValue(complete, { ...good, ...change }), /^#/));
  }
  test("required", () => {
    const { kind, ...rest } = good;
    assert.equal(checkValue(complete, rest), '#: "kind" is missing');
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
    "a list without items": [object({ a: { type: "array" } }), /"items" is missing/],
    "a wrong limit": [object({ a: { type: "string", maxLength: -1 } }), /"maxLength"/],
    "no schema": [null, /not a JSON object/],
  };
  for (const [name, [schema, message]] of Object.entries(cases)) {
    test(name, async (t) => {
      const { record, starts } = testFolder(t);
      const { failure } = await ask({ adapter: standInAdapter({ record }), question: "Q", schema });
      assert.equal(failure.code, "schema-not-supported");
      assert.match(failure.message, message);
      assert.deepEqual(starts(), []);
    });
  }
});

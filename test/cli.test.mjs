import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ask } from "../src/index.mjs";
import { standInAdapter, testFolder } from "../test-support/stand-in.mjs";

const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));

function adapterFile(folder, scenario) {
  const helper = new URL("../test-support/stand-in.mjs", import.meta.url).href;
  const file = join(folder, "adapter.mjs");
  writeFileSync(
    file,
    `import { standInAdapter } from ${JSON.stringify(helper)};
export default standInAdapter(${JSON.stringify(scenario)});\n`,
  );
  return file;
}

function run(args, options = {}) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    encoding: "utf8",
    input: "",
    ...options,
  });
  return { status, stdout, stderr };
}

test("an answer goes to the standard output", (t) => {
  const { folder, record, starts } = testFolder(t);
  const adapter = adapterFile(folder, { record, output: "Yes." });
  const expected = { status: 0, stdout: "Yes.\n", stderr: "" };
  assert.deepEqual(run(["--adapter", adapter, "Is it?"]), expected);
  assert.deepEqual(run(["--adapter", adapter], { input: "Is it?" }), expected);
  assert.equal(starts()[0].question, starts()[1].question);
});

test("every option reaches the call", (t) => {
  const { folder, record, starts } = testFolder(t);
  const file = (name, text) => {
    writeFileSync(join(folder, name), text);
    return join(folder, name);
  };
  const schema = {
    type: "object",
    properties: { good: { type: "boolean" } },
    required: ["good"],
    additionalProperties: false,
  };
  const output = '{"good":true}';
  const adapter = adapterFile(folder, { record, output, model: "m-1", conversation: "c-1" });
  const { status, stdout, stderr } = run(
    [
      ...["--adapter", adapter, "--folder", folder, "--image", file("image.png", "")],
      ...["--instructions", file("rules.md", "Be short."), "--model", "m-1", "--effort", "low"],
      ...["--schema", file("schema.json", JSON.stringify(schema)), "--timeout", "30"],
      ...["--conversation", "c-1", "--pass-env", "PASSED", "Q"],
    ],
    { env: { ...process.env, PASSED: "value" } },
  );
  assert.deepEqual(
    { status, stdout, stderr },
    { status: 0, stdout: `${output}\n`, stderr: "Conversation: c-1\n" },
  );
  const [start] = starts();
  assert.match(start.question, /^# Instructions\n\nBe short\.\n/);
  assert.equal(start.environment.PASSED, "value");
  assert.deepEqual(start.arguments.slice(-2), ["--resume", "c-1"]);
});

test("--json prints the complete result", (t) => {
  const { folder, record } = testFolder(t);
  const success = run([
    "--adapter",
    adapterFile(folder, { record, output: "Yes." }),
    "--json",
    "Q",
  ]);
  assert.equal(success.status, 0);
  assert.equal(JSON.parse(success.stdout).answer, "Yes.");
  const scenario = { record, output: "half", errorOutput: "[limit-reached] wait", exitCode: 1 };
  const failed = run(["--adapter", adapterFile(folder, scenario), "--json", "Q"]);
  assert.equal(failed.status, 1);
  assert.equal(failed.stderr, "");
  const { ok, failure } = JSON.parse(failed.stdout);
  assert.equal(ok, false);
  assert.equal(failure.code, "limit-reached");
  assert.equal(failure.uncheckedText, "half");
});

test("a failure goes to the error output", (t) => {
  const { folder, record } = testFolder(t);
  const scenario = { record, output: "half", errorOutput: "[limit-reached] wait\n", exitCode: 1 };
  assert.deepEqual(run(["--adapter", adapterFile(folder, scenario), "Q"]), {
    status: 1,
    stdout: "",
    stderr:
      "agent-ask: limit-reached: The usage limit of the agent is reached.\nThe agent said: [limit-reached] wait\n",
  });
});

test("--help explains every option", () => {
  const { status, stdout, stderr } = run(["--help"]);
  assert.equal(status, 0);
  assert.equal(stderr, "");
  assert.match(stdout, /^agent-ask: ask an AI coding agent for an opinion/);
  const options = [
    ...["adapter", "folder", "image", "instructions", "model", "effort", "schema", "timeout"],
    ...["keep", "conversation", "pass-env", "json", "version", "help"],
  ];
  for (const option of options) assert.match(stdout, new RegExp(`--${option}\\b`));
});

describe("a wrong use ends with 2", () => {
  const cases = {
    "nothing at all": () => [],
    "--version with more": () => ["--version", "extra"],
    "--help twice": () => ["--help", "--help"],
    "no adapter": () => ["Q"],
    "an adapter that is not there": () => ["--adapter", "missing.mjs", "Q"],
    "no question": (adapter) => ["--adapter", adapter],
    "two questions": (adapter) => ["--adapter", adapter, "a", "b"],
    "an unknown option": (adapter) => ["--adapter", adapter, "--unknown", "Q"],
    "a wrong time": (adapter) => ["--adapter", adapter, "--timeout", "soon", "Q"],
    "a schema that is not JSON": (adapter) => ["--adapter", adapter, "--schema", adapter, "Q"],
    "a variable that is not set": (adapter) => [
      "--adapter",
      adapter,
      "--pass-env",
      "NOT_SET_1",
      "Q",
    ],
  };
  for (const [name, args] of Object.entries(cases)) {
    test(name, (t) => {
      const { folder, record, starts } = testFolder(t);
      const { status, stdout, stderr } = run(args(adapterFile(folder, { record })));
      assert.equal(status, 2, stderr);
      assert.equal(stdout, "");
      assert.match(stderr, /^agent-ask: .+\n$/);
      assert.deepEqual(starts(), []);
    });
  }
});

describe("an error line of the agent that repeats private text", () => {
  const cases = {
    long: { question: "Is the plan for Tuesday good?", value: "secret-value-123" },
    "long, in several lines": {
      question: "The first long line\nthe second line",
      value: "secret-value-123",
    },
    short: { question: "Why?", value: "abc" },
  };
  for (const [name, { question, value }] of Object.entries(cases)) {
    test(name, async (t) => {
      const { folder, record } = testFolder(t);
      process.env.AGENT_ASK_PRIVATE = value;
      t.after(() => delete process.env.AGENT_ASK_PRIVATE);
      const scenario = {
        record,
        output: `about: ${question}`,
        errorOutput: `first line\nfailed: ${JSON.stringify(question)} ${question.split("\n").at(-1)} with ${value}\n`,
        exitCode: 1,
      };
      const parts = [...question.split("\n"), value];
      const assertClean = (text) => {
        for (const part of parts) assert.equal(text.includes(part), false, text);
      };

      const { failure } = await ask({
        adapter: standInAdapter(scenario),
        question,
        passEnv: ["AGENT_ASK_PRIVATE"],
      });
      assertClean(failure.message);
      assertClean(failure.agentError);
      assert.equal(failure.agentError === "", name === "short");
      assert.equal(failure.uncheckedText, scenario.output);

      const args = ["--adapter", adapterFile(folder, scenario), "--pass-env", "AGENT_ASK_PRIVATE"];
      const plain = run([...args, question]);
      assert.equal(plain.status, 1);
      assertClean(plain.stdout + plain.stderr);
      const json = run([...args, "--json", question]);
      assert.equal(json.status, 1);
      const result = JSON.parse(json.stdout);
      assert.equal(result.failure.uncheckedText, scenario.output);
      result.failure.uncheckedText = "";
      assertClean(JSON.stringify(result) + json.stderr);
    });
  }
});

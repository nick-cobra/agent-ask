import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ask } from "../src/index.mjs";
import { cleanError } from "../src/result.mjs";
import { standInAdapter, testFolder, until } from "../test-support/stand-in.mjs";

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
    timeout: 60_000,
    killSignal: "SIGKILL",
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

test("--json prints also an answer that would be too long with indentation", (t) => {
  const { folder } = testFolder(t);
  const adapter = join(folder, "adapter.mjs");
  writeFileSync(
    adapter,
    `const list = "[".repeat(100) + Array(2_600_000).fill(1) + "]".repeat(100);
const supports = { folders: false, images: false, schema: true, conversations: false, effort: false, reportsModel: false };
export default { name: "long", supports, request: () => ({ text: '{"a":' + list + "}" }) };\n`,
  );
  const schema = join(folder, "schema.json");
  writeFileSync(
    schema,
    '{"type":"object","properties":{"a":{}},"required":["a"],"additionalProperties":false}',
  );
  const args = ["--adapter", adapter, "--schema", schema, "--json", "Q"];
  const { status, stdout, stderr } = run(args, { maxBuffer: 64 * 1024 * 1024 });
  assert.deepEqual([status, stderr], [0, ""]);
  assert.equal(JSON.parse(stdout).ok, true);
});

test("a number in the schema file that is too large is refused", (t) => {
  const { folder, record } = testFolder(t);
  const schema = join(folder, "schema.json");
  writeFileSync(
    schema,
    '{"type":"object","properties":{"a":{"const":1e400}},"required":["a"],"additionalProperties":false}',
  );
  const adapter = adapterFile(folder, { record, output: '{"a":null}' });
  const { status, stderr } = run(["--adapter", adapter, "--schema", schema, "Q"]);
  assert.equal(status, 1);
  assert.match(stderr, /schema-not-supported: .*number that is too large/);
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
      const { folder, record, wasStarted } = testFolder(t);
      const { status, stdout, stderr } = run(args(adapterFile(folder, { record })));
      assert.equal(status, 2, stderr);
      assert.equal(stdout, "");
      assert.match(stderr, /^agent-ask: .+\n$/);
      assert.equal(wasStarted(), false);
    });
  }
});

test("a schema that is not an ordinary file is refused and not waited for", (t) => {
  const { folder, record } = testFolder(t);
  const pipe = join(folder, "pipe");
  spawnSync("mkfifo", [pipe]);
  const { status } = run(["--adapter", adapterFile(folder, { record }), "--schema", pipe, "Q"]);
  assert.equal(status, 2);
});

test("a short value above the last line of the error does not hide that line", () => {
  const secrets = { question: "Long question", instructions: [], values: ["ab\ncd"] };
  assert.equal(cleanError("ab\ncd\nthe reason", secrets), "the reason");
  assert.equal(cleanError("the reason\nab\ncd", secrets), "");
});

test("an instruction file that is a pipe is refused and not waited for", (t) => {
  const { folder, record } = testFolder(t);
  const pipe = join(folder, "pipe");
  spawnSync("mkfifo", [pipe]);
  const args = ["--adapter", adapterFile(folder, { record }), "--instructions", pipe, "Q"];
  assert.equal(run(args).status, 2);
});

test("a private line that ends with spaces is removed as a whole", () => {
  const secrets = { question: "Is it there?", instructions: ["a\nPIN42   \nb"], values: [] };
  assert.equal(cleanError("no: PIN42   \n", secrets), "no: [removed]");
});

test("a short value that JSON writes in a longer form empties the error line", () => {
  const secrets = { question: "Is it there?", instructions: [], values: ["\u0001\u0002"] };
  assert.equal(cleanError("no: \\u0001\\u0002", secrets), "");
});

test("a complete last line at the limit of the search is kept", () => {
  const secrets = { question: "Is it there?", instructions: [], values: [] };
  const line = "the reason";
  const limit = 1024 * 1024;
  const text = `earlier\n${line}${" ".repeat(limit - line.length)}`;
  assert.equal(cleanError(text, secrets), line);
  assert.equal(cleanError(`${text} `, secrets), "");
});

test("a private text that is repeated very often is not shown, without a long search", () => {
  const secrets = { question: "aaaaaaaa", instructions: [], values: [] };
  const begin = performance.now();
  // The field is empty when the search takes too long.
  assert.match(cleanError("a".repeat(1024 * 1024), secrets), /^(\[removed\])?$/);
  assert.ok(performance.now() - begin < 500);
});

test("two private texts that overlap are both removed", () => {
  const values = ["SHAREDLINE\nsecret"];
  const secrets = { question: "start\nSHAREDLINE", instructions: [], values };
  assert.equal(cleanError("start\nSHAREDLINE\nsecret", secrets), "[removed]");
});

test("a private text that the limit of the error output cuts is not shown", async (t) => {
  const { record } = testFolder(t);
  process.env.AGENT_ASK_PRIVATE = "s".repeat(200);
  t.after(() => delete process.env.AGENT_ASK_PRIVATE);
  const errorOutput = process.env.AGENT_ASK_PRIVATE;
  const scenario = { record, errorOutput, errorTail: 1024 * 1024 - 100, exitCode: 1 };
  const adapter = standInAdapter(scenario);
  const { failure } = await ask({ adapter, question: "Q", passEnv: ["AGENT_ASK_PRIVATE"] });
  assert.equal(failure.agentError.includes("s".repeat(8)), false);
});

test("a line that is long only with its indentation is removed too", () => {
  const instructions = ["first\n     abcd\n"];
  const cleaned = cleanError("bad:      abcd!", {
    question: "Long question",
    instructions,
    values: [],
  });
  assert.equal(cleaned, "bad: [removed]!");
  const secrets = { question: "first\n    the second line", instructions: [], values: [] };
  assert.equal(cleanError("bad: the second line!", secrets), "bad: [removed]!");
});

test("a signal also ends the command while it waits for the question", async (t) => {
  const { folder, record, wasStarted } = testFolder(t);
  const adapter = adapterFile(folder, { record });
  const loaded = join(folder, "loaded");
  appendFileSync(
    adapter,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loaded)}, "");\n`,
  );
  const child = spawn(command, ["--adapter", adapter], { stdio: ["pipe", "ignore", "pipe"] });
  let errorOutput = "";
  child.stderr.on("data", (data) => (errorOutput += data));
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stdin.write(" \n");
  await until(() => existsSync(loaded));
  child.kill("SIGTERM");
  assert.equal(await closed, 1);
  assert.equal(errorOutput, "agent-ask: cancelled: The call was cancelled.\n");
  assert.equal(wasStarted(), false);
});

// The administrator can delete every folder.
const skip = process.getuid() === 0;

test("a folder that could not be deleted is named, also with --json", { skip }, (t) => {
  const { folder, record } = testFolder(t);
  const adapter = adapterFile(folder, { record, output: "Yes." });
  writeFileSync(
    adapter,
    `${readFileSync(adapter, "utf8").replace("export default", "const adapter =")}
import { mkdirSync, writeFileSync } from "node:fs";
const { prepare } = adapter.program;
adapter.program.prepare = (call) => {
  mkdirSync(call.privateFolder + "/locked");
  writeFileSync(call.privateFolder + "/locked/file", "");
  chmodSync(call.privateFolder + "/locked", 0o500);
  return prepare(call);
};
import { chmodSync } from "node:fs";
export default adapter;\n`,
  );
  for (const more of [[], ["--json"]]) {
    const { status, stderr } = run(["--adapter", adapter, ...more, "Q"]);
    assert.equal(status, 0);
    const [, path] = /^This folder could not be deleted: (.+)\n$/.exec(stderr);
    chmodSync(join(path, "locked"), 0o700);
    rmSync(path, { recursive: true });
  }
});

describe("an error line of the agent that repeats private text", () => {
  const cases = {
    long: { question: "Is the plan for Tuesday good?", value: "secret-value-123" },
    "long, in several lines": {
      question: "The first long line\nthe second line",
      value: "secret-value-123",
    },
    "a value in several lines": { question: "Is it good?", value: "first-secret\nlast-secret" },
    "a short value in two lines": { question: "Is it good?", value: "ab\ncd", empty: true },
    short: { question: "Why?", value: "abc" },
    "short, inside the question": { question: "The token is abc", value: "abc", empty: true },
  };
  for (const [name, { question, value, empty = name === "short" }] of Object.entries(cases)) {
    test(name, async (t) => {
      const { folder, record } = testFolder(t);
      process.env.AGENT_ASK_PRIVATE = value;
      t.after(() => delete process.env.AGENT_ASK_PRIVATE);
      const scenario = {
        record,
        output: `about: ${question}`,
        errorOutput: `first line\nfailed: ${JSON.stringify(question)} ${question.split("\n").at(-1)} with ${value}\n`,
        exitCode: 1,
        model: `model for ${value}`,
        usage: { note: value },
        // An ID is one word, so it cannot repeat a value with several lines.
        conversation: value.includes("\n") ? "c-1" : `about-${value}`,
      };
      const parts = [...question.split("\n"), ...value.split("\n")];
      const assertClean = (text) => {
        for (const part of parts) assert.equal(text.includes(part), false, text);
      };

      const { failure } = await ask({
        adapter: standInAdapter(scenario),
        question,
        keep: true,
        passEnv: ["AGENT_ASK_PRIVATE"],
      });
      assertClean(failure.message);
      assertClean(failure.agentError);
      assert.equal(failure.agentError === "", empty);
      assert.equal(failure.uncheckedText, scenario.output);

      const args = [
        "--adapter",
        adapterFile(folder, scenario),
        "--keep",
        "--pass-env",
        "AGENT_ASK_PRIVATE",
      ];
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

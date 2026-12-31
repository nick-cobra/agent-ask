import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ask } from "../src/index.mjs";
import { standInAdapter, testFolder, until } from "../test-support/stand-in.mjs";

const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));

/** So that a command that does not end fails its test. */
const late = () => wait(20_000, "too late", { ref: false });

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
  const { ok, answerText, failure } = JSON.parse(failed.stdout);
  assert.deepEqual([ok, answerText], [false, null]);
  assert.equal(failure.code, "limit-reached");
  assert.equal(failure.uncheckedText, "half");
});

test("an error of the agent does not control the terminal", (t) => {
  const { folder } = testFolder(t);
  const adapter = join(folder, "adapter.mjs");
  writeFileSync(
    adapter,
    `const supports = { folders: false, images: false, schema: true, conversations: false, effort: false, reportsModel: false };
export default { name: "a", supports, request: () => ({ error: { text: "\\u001b[2Jred\\u009b1m" } }) };\n`,
  );
  const plain = run(["--adapter", adapter, "Q"]);
  assert.match(plain.stderr, /The agent said: \\u001b\[2Jred\\u009b1m\n$/);
  assert.equal(
    JSON.parse(run(["--adapter", adapter, "--json", "Q"]).stdout).failure.agentError,
    "\u001b[2Jred\u009b1m",
  );
  // In this form, the text is the question.
  const question = "\\u001b[2Jred\\u009b1m";
  assert.doesNotMatch(run(["--adapter", adapter, question]).stderr, /2Jred/);
});

test("a signal ends the command also while the adapter is loaded", async (t) => {
  const { folder } = testFolder(t);
  const file = (name) => join(folder, name);
  const loading = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(file("loading"))}, "");
setInterval(() => {}, 1_000);
await new Promise(() => {});\n`;
  writeFileSync(file("adapter.mjs"), loading);
  for (const more of [[], ["--json", "--keep", "--folder", folder]]) {
    rmSync(file("loading"), { force: true });
    const child = spawn(command, ["--adapter", file("adapter.mjs"), ...more, "Q"]);
    t.after(() => child.kill("SIGKILL"));
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (data) => (output += data));
    const closed = new Promise((resolve) => child.once("close", resolve));
    await until(() => existsSync(file("loading")));
    child.kill("SIGTERM");
    assert.equal(await Promise.race([closed, late()]), 1);
    if (more.length > 0) assert.equal(JSON.parse(output).failure.code, "cancelled");
    else assert.equal(output, "agent-ask: cancelled: The call was cancelled.\n");
  }
});

test("--json prints also an answer that would be too long with indentation", (t) => {
  const { folder } = testFolder(t);
  const adapter = join(folder, "adapter.mjs");
  writeFileSync(
    adapter,
    `const list = "[".repeat(1_000) + Array(260_000).fill(1) + "]".repeat(1_000);
const supports = { folders: false, images: false, schema: true, conversations: false, effort: false, reportsModel: false };
export default { name: "long", supports, request: () => ({ text: '{"a":' + list + "}" }) };\n`,
  );
  const schema = join(folder, "schema.json");
  const kind = `${'{"type":"array","items":'.repeat(1_000)}{"type":"integer"}${"}".repeat(1_000)}`;
  writeFileSync(
    schema,
    `{"type":"object","properties":{"a":${kind}},"required":["a"],"additionalProperties":false}`,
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
    ...[
      "agent",
      "adapter",
      "folder",
      "image",
      "instructions",
      "model",
      "effort",
      "schema",
      "timeout",
    ],
    ...["keep", "conversation", "pass-env", "json", "version", "help"],
  ];
  for (const option of options) assert.match(stdout, new RegExp(`--${option}\\b`));
});

describe("a wrong use ends with 2", () => {
  const cases = {
    "nothing at all": () => [],
    "--version with more": () => ["--version", "extra"],
    "--help twice": () => ["--help", "--help"],
    "no agent": () => ["Q"],
    "an agent and an adapter": (adapter) => ["--agent", "codex", "--adapter", adapter, "Q"],
    "an unknown agent": () => ["--agent", "toString", "Q"],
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

test("an instruction file that is a pipe is refused and not waited for", (t) => {
  const { folder, record } = testFolder(t);
  const pipe = join(folder, "pipe");
  spawnSync("mkfifo", [pipe]);
  const args = ["--adapter", adapterFile(folder, { record }), "--instructions", pipe, "Q"];
  assert.equal(run(args).status, 2);
});

test("a schema check that takes too long ends the command with its reason", (t) => {
  const { folder, record } = testFolder(t);
  let answer = 1;
  for (let depth = 0; depth < 60; depth++) answer = [answer];
  const adapter = adapterFile(folder, { record, output: JSON.stringify({ a: answer }) });
  const schema = join(folder, "schema.json");
  const node = { $ref: "#/$defs/n" };
  const $defs = { n: { type: "array", items: { anyOf: [node, node] } } };
  const top = { type: "object", required: ["a"], additionalProperties: false };
  writeFileSync(schema, JSON.stringify({ ...top, properties: { a: node }, $defs }));
  const { status, stderr } = run(["--adapter", adapter, "--schema", schema, "Q"]);
  assert.equal(status, 1);
  assert.match(stderr, /^agent-ask: schema-mismatch: .* too much work to check\.\n$/);
});

test("the limit of the standard input counts bytes and does not wait for its end", async (t) => {
  const { folder, record } = testFolder(t);
  const child = spawn(process.execPath, [command, "--adapter", adapterFile(folder, { record })]);
  t.after(() => child.kill("SIGKILL"));
  child.stdin.on("error", () => {});
  // Three bytes each. The input stays open.
  child.stdin.write("界".repeat(3_000_000));
  const [status] = await once(child, "exit", { signal: AbortSignal.timeout(30_000) });
  assert.equal(status, 2);
});

test("the command ends also when an adapter leaves something open", (t) => {
  const { folder } = testFolder(t);
  const adapter = join(folder, "adapter.mjs");
  const supports = JSON.stringify(standInAdapter({}).supports);
  const request = "() => new Promise(() => setInterval(() => {}, 1_000))";
  writeFileSync(
    adapter,
    `export default { name: "a", supports: ${supports}, request: ${request} };`,
  );
  const { status, stderr } = run(["--adapter", adapter, "--timeout", "1", "Q"], {
    timeout: 30_000,
  });
  assert.equal(status, 1);
  assert.match(stderr, /^agent-ask: timed-out: /);
});

test("the words before an error line do not complete a private text", (t) => {
  const { folder, record } = testFolder(t);
  const adapter = adapterFile(folder, { record, errorOutput: "blocked", exitCode: 1 });
  const readError = (question) => run(["--adapter", adapter, question]).stderr;
  const fixed = "agent-ask: other: The agent failed.\n";
  assert.equal(readError("The agent said: blocked"), fixed);
  // The words alone are not private.
  assert.equal(readError("said"), `${fixed}The agent said: blocked\n`);
  // The question is among these words, but the line of the instructions is not.
  const rules = join(folder, "rules");
  writeFileSync(rules, "The agent said: blocked\n");
  assert.equal(run(["--adapter", adapter, "--instructions", rules, "agent"]).stderr, fixed);
});

test("a question from the standard input has a limit", (t) => {
  const { folder, record, wasStarted } = testFolder(t);
  const input = "a".repeat(8 * 1024 * 1024 + 1);
  const { status, stderr } = run(["--adapter", adapterFile(folder, { record })], { input });
  assert.equal(status, 2);
  assert.match(stderr, /more than 8 MB/);
  assert.equal(wasStarted(), false);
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

test(
  "a signal also ends the command while it waits for the question",
  { timeout: 60_000 },
  async (t) => {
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
    t.after(() => child.kill("SIGKILL"));
    const closed = new Promise((resolve) => child.once("close", resolve));
    child.stdin.write(" \n");
    await until(() => existsSync(loaded));
    child.kill("SIGTERM");
    assert.equal(await Promise.race([closed, late()]), 1);
    assert.equal(errorOutput, "agent-ask: cancelled: The call was cancelled.\n");
    assert.equal(wasStarted(), false);
  },
);

// The administrator can delete every folder.
const skip = process.getuid() === 0;

test("a folder that could not be deleted is named, also with --json", { skip }, (t) => {
  const { folder, record } = testFolder(t);
  // The private folder of a call with this adapter cannot be deleted.
  const lockingAdapter = (scenario) => {
    const adapter = adapterFile(folder, { record, ...scenario });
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
    return adapter;
  };
  const readPath = (stderr) => {
    const [, path] = /^This folder could not be deleted: (.+)$/m.exec(stderr);
    chmodSync(join(path, "locked"), 0o700);
    rmSync(path, { recursive: true });
    return path;
  };
  const adapter = lockingAdapter({ output: "Yes." });
  for (const more of [[], ["--json"]]) {
    const { status, stderr } = run(["--adapter", adapter, ...more, "Q"]);
    assert.equal(status, 0);
    assert.equal(stderr, `This folder could not be deleted: ${readPath(stderr)}\n`);
  }
  // The question occurs in the path, and in the error line of the agent.
  const failing = lockingAdapter({ errorOutput: "[limit-reached] see /help", exitCode: 1 });
  const text = run(["--adapter", failing, "/"]);
  assert.equal(text.status, 1);
  assert.equal(
    text.stderr,
    "agent-ask: limit-reached: The usage limit of the agent is reached.\n" +
      `This folder could not be deleted: ${readPath(text.stderr)}\n`,
  );
  const json = run(["--adapter", failing, "--json", "/"]);
  assert.equal(json.status, 1);
  const { remainingFolder, failure } = JSON.parse(json.stdout);
  assert.equal(remainingFolder, readPath(json.stderr));
  assert.deepEqual([failure.code, failure.agentError], ["limit-reached", ""]);
});

describe("an error line of the agent that repeats private text", () => {
  const cases = {
    long: { question: "Is the plan for Tuesday good?", value: "secret-value-123" },
    "long, in several lines": {
      question: "The first long line\nthe second line",
      value: "secret-value-123",
    },
    "a value in several lines": { question: "Is it good?", value: "first-secret\nlast-secret" },
    short: { question: "Why?", value: "abc" },
    "short, inside the question": { question: "The token is abc", value: "abc" },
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
      assert.equal(failure.agentError, "");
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

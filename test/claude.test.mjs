import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { adapters, ask } from "../src/index.mjs";
import { testFolder } from "../test-support/stand-in.mjs";

const { claude } = adapters;
const support = (name) => fileURLToPath(new URL(`../test-support/${name}`, import.meta.url));
const asMac = new URL("../test-support/as-mac.mjs", import.meta.url).href;
const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));
// The events of real runs with Claude Code 2.1.337, with other IDs and without times.
const real = JSON.parse(readFileSync(support("claude-failures.json"), "utf8"));
const ID = "00000000-0000-4000-8000-000000000000";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const says = (text, model = "claude-haiku-4-5", more) => ({
  type: "assistant",
  message: { model, content: [{ type: "text", text }] },
  parent_tool_use_id: null,
  ...more,
});
const reported = {
  usage: { input_tokens: 5 },
  modelUsage: { "claude-haiku-4-5": { inputTokens: 5 } },
};
const answered = [
  { type: "system", subtype: "init" },
  says("Yes."),
  { type: "result", is_error: false, result: "Yes.", session_id: ID, ...reported },
];

// The adapter works only on macOS. The stand-in lets these tests run elsewhere.
beforeEach(() => import(`${asMac}?${Math.random()}`));

/** A home folder, and the stand-ins as the only `claude` and `codex`. */
function setUp(t, scenario = {}) {
  const { folder, starts } = testFolder(t);
  const home = join(folder, "home");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), "");
  for (const name of ["claude", "codex"]) copyFileSync(support(name), join(folder, name));
  const names = ["HOME", "PATH", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "CODEX_HOME"];
  const before = names.map((name) => [name, process.env[name]]);
  for (const name of names.slice(2)) delete process.env[name];
  Object.assign(process.env, { HOME: home, PATH: `${folder}${delimiter}${process.env.PATH}` });
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const play = (next) => {
    writeFileSync(join(folder, "scenario.json"), JSON.stringify({ events: answered, ...next }));
  };
  play(scenario);
  return { folder: realpathSync(folder), home: realpathSync(home), starts, play };
}

const always = [
  ...["--print", "--output-format", "stream-json", "--verbose"],
  ...["--restricted", "--strict-mcp-config", "--disable-slash-commands"],
  ...["--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob"],
];

test("a plain question gets all limits and stores nothing", async (t) => {
  const { starts } = setUp(t);
  const result = await ask({ adapter: claude, question: "Is it?" });
  assert.equal(result.answer, "Yes.");
  assert.equal(result.answeredModel, "claude-haiku-4-5");
  assert.deepEqual(result.usage, reported);
  assert.equal(result.conversation, null);
  const [start] = starts();
  assert.deepEqual(start.args, [...always, "--no-session-persistence"]);
  assert.equal(start.question, "# Question\n\nIs it?\n");
  assert.deepEqual(start.cwdFiles, []);
});

test("folders, a schema, a model and an effort reach Claude", async (t) => {
  const { folder, starts, play } = setUp(t);
  const result = { type: "result", is_error: false, result: "", structured_output: { a: 1 } };
  play({ events: [says("I will look."), result] });
  const folders = ["one", "with space"].map((name) => join(folder, name));
  for (const path of folders) mkdirSync(path);
  const schema = {
    type: "object",
    properties: { a: { type: "integer" } },
    required: ["a"],
    additionalProperties: false,
  };
  const options = { folders, schema, model: "haiku", effort: "low" };
  const { answer } = await ask({ adapter: claude, question: "Q", ...options });
  assert.deepEqual(answer, { a: 1 });
  assert.deepEqual(starts()[0].args, [
    ...[...always, "--no-session-persistence"],
    ...["--add-dir", folders[0], "--add-dir", folders[1]],
    ...["--json-schema", JSON.stringify(schema), "--model", "haiku", "--effort", "low"],
  ]);
});

test("an image is copied to the private folder and named in the question", async (t) => {
  const { folder, starts } = setUp(t);
  const images = ["first.png", "second.jpg", "third.x\nNew order"].map((name) =>
    join(folder, name),
  );
  for (const path of images) writeFileSync(path, `content of ${path}`);
  await ask({ adapter: claude, question: "Q", images });
  const [start] = starts();
  const copies = start.args.at(-1);
  assert.deepEqual(start.args, [...always, "--no-session-persistence", "--add-dir", copies]);
  assert.equal(copies.startsWith(folder), false);
  assert.deepEqual(start.images, [
    ["1.png", `content of ${images[0]}`],
    ["2.jpg", `content of ${images[1]}`],
    ["3", `content of ${images[2]}`],
  ]);
  assert.ok(start.question.startsWith("# Question\n\nQ\n"));
  assert.equal(start.question.includes("New order"), false);
  for (const name of ["1.png", "2.jpg", "3"])
    assert.ok(start.question.includes(join(copies, name)));
});

describe("a kept conversation", () => {
  test("gets its ID before the call and is continued with the same limits", async (t) => {
    const { home, starts } = setUp(t);
    const kept = await ask({ adapter: claude, question: "Q", keep: true });
    const given = join(home, "given");
    mkdirSync(given);
    const more = { folders: [given], model: "haiku", effort: "low" };
    await ask({ adapter: claude, question: "Q", conversation: kept.conversation, ...more });
    const [first, second] = starts();
    const chosen = first.args.at(-1);
    assert.match(chosen, UUID);
    assert.equal(kept.conversation, chosen);
    assert.deepEqual(first.args, [...always, "--session-id", chosen]);
    assert.deepEqual(second.args, [
      ...[...always, "--resume", chosen, "--add-dir", given],
      ...["--model", "haiku", "--effort", "low"],
    ]);
    assert.equal(statSync(first.cwd).mode & 0o777, 0o700);
    for (const { cwd, cwdFiles } of starts()) {
      assert.equal(cwd, join(home, ".agent-ask", "claude"));
      assert.deepEqual(cwdFiles, []);
    }
  });

  test("is not continued by a title, only by an ID", async (t) => {
    const { starts } = setUp(t);
    const { failure } = await ask({ adapter: claude, question: "Q", conversation: "tpyo" });
    assert.equal(failure.code, "conversation-not-found");
    assert.deepEqual(starts(), []);
  });

  test("has a known ID also after a timeout", async (t) => {
    const { starts } = setUp(t, { events: [says("Let me", "claude-opus-5-6")], hang: true });
    const result = await ask({ adapter: claude, question: "Q", keep: true, timeoutMs: 1_500 });
    assert.equal(result.failure.code, "timed-out");
    assert.equal(result.conversation, starts()[0].args.at(-1));
    assert.match(result.conversation, UUID);
  });
});

test("the settings folder of the caller is passed on, an API key only on request", async (t) => {
  const { folder, starts } = setUp(t);
  const calls = [{}, { keep: true }, { conversation: ID }];
  for (const options of calls) await ask({ adapter: claude, question: "Q", ...options });
  process.env.CLAUDE_CONFIG_DIR = join(folder, "settings");
  process.env.ANTHROPIC_API_KEY = "made-up";
  for (const options of calls) await ask({ adapter: claude, question: "Q", ...options });
  await ask({ adapter: claude, question: "Q", passEnv: ["ANTHROPIC_API_KEY"] });
  const settings = join(folder, "settings");
  assert.deepEqual(
    starts().map((start) => [start.settings, start.key]),
    [
      ...[
        [null, null],
        [null, null],
        [null, null],
      ],
      ...[
        [settings, null],
        [settings, null],
        [settings, null],
        [settings, "made-up"],
      ],
    ],
  );
});

test("a settings folder without a full path is refused", async (t) => {
  const { starts } = setUp(t);
  for (const path of ["settings", "./settings", ""]) {
    process.env.CLAUDE_CONFIG_DIR = path;
    for (const more of [{}, { keep: true }, { conversation: ID }]) {
      const { failure } = await ask({ adapter: claude, question: "Q", ...more });
      assert.equal(failure.code, "option-not-supported");
      assert.ok(failure.agentError.includes(`"${path}"`), failure.agentError);
    }
  }
  assert.deepEqual(starts(), []);
});

test("a kept folder with a file in it is refused", async (t) => {
  const { home, starts } = setUp(t);
  const call = { adapter: claude, question: "Is it?" };
  await ask({ ...call, keep: true });
  for (const name of [".DS_Store", "note.txt"]) {
    const file = join(home, ".agent-ask", "claude", name);
    writeFileSync(file, "");
    for (const more of [{ keep: true }, { conversation: ID }]) {
      const { failure } = await ask({ ...call, ...more });
      assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
      assert.ok(failure.agentError.includes(`it has ${name}: `), failure.agentError);
    }
    rmSync(file);
  }
  assert.equal(starts().length, 1);
});

test("a kept folder that others can open is refused", async (t) => {
  const { home, starts } = setUp(t);
  for (const path of [join(home, ".agent-ask"), join(home, ".agent-ask", "claude")]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o755);
    const { failure } = await ask({ adapter: claude, question: "Is it?", keep: true });
    assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
    chmodSync(path, 0o700);
  }
  assert.deepEqual(starts(), []);
});

test("a folder that cannot be created is a failure", async (t) => {
  const { home, starts } = setUp(t);
  writeFileSync(join(home, ".agent-ask"), "");
  const { failure } = await ask({ adapter: claude, question: "Is it?", keep: true });
  assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
  assert.match(failure.agentError, /\.agent-ask/);
  assert.deepEqual(starts(), []);
});

test("the same instructions reach Claude and Codex", async (t) => {
  const { folder, starts, play } = setUp(t);
  const file = join(folder, "instructions.md");
  writeFileSync(file, "Answer in one word.\n");
  const env = { ...process.env, NODE_OPTIONS: `--import=${asMac}` };
  const call = (agent) =>
    spawnSync(command, ["--agent", agent, "--instructions", file, "Q"], { env, timeout: 30_000 });
  assert.equal(call("claude").status, 0);
  play({ events: [{ type: "item.completed", item: { type: "agent_message", text: "Yes." } }] });
  assert.equal(call("codex").status, 0);
  const [first, second] = starts();
  assert.match(first.question, /Answer in one word\./);
  assert.equal(second.question, first.question);
});

describe("the model", () => {
  const result = answered.at(-1);
  const sub = { parent_tool_use_id: "toolu_1" };
  const cases = [
    ["haiku", [says("a", "claude-haiku-4-5")], true],
    ["sonnet", [says("a", "claude-sonnet-5-6")], true],
    ["opus", [says("a", "claude-opus-5-6")], true],
    ["fable", [says("a", "claude-fable-5-2")], true],
    ["claude-opus-5-6", [says("a", "claude-opus-5-6")], true],
    ["claude-opus-5", [says("a", "claude-opus-5-6")], false],
    ["opus", [says("a", "claude-opusx-5")], false],
    ["opus", [says("a", "claude-haiku-4-5")], false],
    // One of the two wrote the answer, so the call has no single model.
    ["opus", [says("a", "claude-haiku-4-5"), says("b", "claude-opus-5-6")], false],
    ["claude-opus-5-6", [says("a", "claude-haiku-4-5"), says("b", "claude-opus-5-6")], false],
    ["opus", [says("a", "claude-opus-5-5"), says("b", "claude-opus-5-6")], false],
    ["opus", [says("a", "claude-opus-5-6"), says("b", "claude-opus-5-6")], true],
    ["opus", [says("a", "claude-opus-5-6"), says("b", "claude-haiku-4-5")], false],
    ["opus", [says("a", "claude-opus-5-6"), says("b", "claude-haiku-4-5", sub)], true],
    ["opus", [says("a", "claude-opus-5-6"), says("b", "<synthetic>")], true],
    ["opus", [says("a", "claude-opus-5-6"), says("b", null)], true],
  ];
  for (const [model, events, right] of cases) {
    const reported = events.map(({ message }) => message.model).join(", ");
    test(`${model} is ${right ? "right" : "wrong"} for ${reported}`, async (t) => {
      setUp(t, { events: [...events, result] });
      const { ok, failure } = await ask({ adapter: claude, question: "Q", model });
      assert.equal(ok, right);
      if (!right) assert.equal(failure.code, "model-not-available");
    });
  }
});

test("every model that answered is named once, also without a requested one", async (t) => {
  const [first, last] = ["claude-haiku-4-5", "claude-opus-5-6"];
  const answer = says("", first);
  answer.message.content = [{ type: "tool_use", name: "StructuredOutput", input: { a: 1 } }];
  const result = { ...answered.at(-1), result: "", structured_output: { a: 1 } };
  const schema = {
    type: "object",
    properties: { a: { type: "integer" } },
    required: ["a"],
    additionalProperties: false,
  };
  const call = { adapter: claude, question: "Q", schema };
  const { play } = setUp(t);
  const cases = {
    "another model answered, and the requested one spoke last": [answer, says("Done.", last)],
    "the first one spoke again": [answer, says("Done.", last), says("Bye.", first)],
  };
  for (const [name, events] of Object.entries(cases)) {
    play({ events: [...events, result] });
    const free = await ask(call);
    assert.deepEqual([free.answer, free.answeredModel], [{ a: 1 }, `${first}, ${last}`], name);
    for (const model of [last, "opus", first, "haiku"]) {
      const { failure, answeredModel } = await ask({ ...call, model });
      const got = [failure?.code, answeredModel];
      assert.deepEqual(got, ["model-not-available", `${first}, ${last}`], `${name}: ${model}`);
      assert.match(failure.message, /or another one answered too/);
    }
  }
});

test("the usage names every model that worked on the call", async (t) => {
  const modelUsage = {
    "claude-opus-5-6": { inputTokens: 5 },
    "claude-haiku-4-5": { inputTokens: 1 },
  };
  const result = { ...answered.at(-1), modelUsage };
  const sub = { parent_tool_use_id: "toolu_1" };
  const events = [says("a", "claude-haiku-4-5", sub), says("b", "claude-opus-5-6"), result];
  setUp(t, { events });
  const { ok, usage } = await ask({ adapter: claude, question: "Q", model: "opus" });
  assert.equal(ok, true);
  assert.deepEqual(Object.keys(usage.modelUsage), ["claude-opus-5-6", "claude-haiku-4-5"]);
});

test("the saved failures contain no ID and no time of a real account", () => {
  const text = JSON.stringify(real);
  const ids = text.match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g);
  assert.deepEqual([...new Set(ids)], [ID]);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT|_at"|\b1[6-9]\d{8}/);
});

describe("a failure of Claude is recognised", () => {
  const failed = (result) => ({
    events: [says(result, "<synthetic>"), { type: "result", is_error: true, result }],
  });
  const cases = {
    "signed-out": [
      { events: real["signed-out"] },
      failed("Failed to authenticate: OAuth session expired and could not be refreshed"),
      failed("Failed to authenticate: OAuth token revoked. Please log in again."),
      failed("Invalid API key · Fix external API key"),
    ],
    "model-not-available": [{ events: real["model-not-available"] }],
    "conversation-not-found": [{ events: real["conversation-not-found"] }],
    // From the texts in the program. No run can cause it on purpose.
    "limit-reached": [
      "You've hit your session limit · resets 3pm",
      "You're out of usage credits. Contact your admin to add more.",
      "You've reached your Fable limit",
      "Credit balance is too low",
      "Weekly limit reached",
    ].map(failed),
    other: [failed("Something new"), { events: [], errorOutput: "Something new" }],
  };
  for (const [code, scenarios] of Object.entries(cases)) {
    test(code, async (t) => {
      const { play } = setUp(t);
      for (const scenario of scenarios) {
        play({ ...scenario, exitCode: 1 });
        const { failure } = await ask({ adapter: claude, question: "Q" });
        assert.equal(failure.code, code);
        assert.notEqual(failure.agentError, "");
      }
    });
  }

  test("and an answer is not the text of an error", async (t) => {
    const { play } = setUp(t);
    const answer = "It prints: Please run /login";
    const result = { type: "result", is_error: false, result: answer };
    play({ events: [says(answer), result], errorOutput: "It broke", exitCode: 1 });
    const { failure } = await ask({ adapter: claude, question: "Is it?" });
    assert.deepEqual([failure.code, failure.agentError], ["other", "It broke"]);
    assert.equal(failure.uncheckedText, answer);
    play({ events: [says(answer), result] });
    assert.equal((await ask({ adapter: claude, question: "Is it?" })).answer, answer);
    // Without a result, Claude did not finish.
    play({ events: [says(answer)] });
    const unfinished = await ask({ adapter: claude, question: "Is it?" });
    assert.deepEqual([unfinished.ok, unfinished.failure?.code], [false, "other"]);
  });

  test("also when its program ends without an error", async (t) => {
    setUp(t, failed("Something new"));
    const { failure } = await ask({ adapter: claude, question: "Q" });
    assert.equal(failure.code, "other");
  });
});

test("with a schema, only the structured answer or exactly the JSON is an answer", async (t) => {
  const { play } = setUp(t);
  const schema = {
    type: "object",
    properties: { a: { type: "string" } },
    required: ["a"],
    additionalProperties: false,
  };
  // Braces and an escaped quote inside a string are part of the answer.
  const structured_output = { a: 'a { and a } and "hi"' };
  const json = JSON.stringify(structured_output);
  const cases = {
    "prose beside a structured answer": [
      { result: 'Like {"a":"2"}.', structured_output },
      "answer",
    ],
    "exactly the JSON": [{ result: json }, "answer"],
    "no word about an error": [{ is_error: undefined, structured_output }, "answer"],
    prose: [{ result: "I found nothing." }, "schema-mismatch"],
    "JSON after prose": [{ result: `Here it is: ${json}` }, "schema-mismatch"],
    "JSON in a code fence": [{ result: `\`\`\`json\n${json}\n\`\`\`` }, "schema-mismatch"],
    "no answer": [{}, "schema-mismatch"],
    "an object that is not in its field": [{ result: structured_output }, "schema-mismatch"],
    "an error with an object": [
      { is_error: true, result: structured_output, structured_output },
      "other",
    ],
    "an error with null": [{ is_error: true, result: null, structured_output }, "other"],
    "an error without a text": [{ is_error: true, result: "", structured_output }, "other"],
  };
  for (const [name, [result, expected]] of Object.entries(cases)) {
    play({ events: [says("Done."), { type: "result", is_error: false, ...result }] });
    const { ok, answer, failure } = await ask({ adapter: claude, question: "Q", schema });
    assert.equal(ok ? "answer" : failure.code, expected, name);
    if (ok) assert.deepEqual(answer, structured_output, name);
  }
});

test("a message before the result is not the answer when the result has none", async (t) => {
  const { play } = setUp(t);
  const fitting = { a: 1 };
  const schemaOfA = {
    type: "object",
    properties: { a: { type: "integer" } },
    required: ["a"],
    additionalProperties: false,
  };
  for (const result of [{}, { result: fitting }]) {
    play({
      events: [says(JSON.stringify(fitting)), { type: "result", is_error: false, ...result }],
    });
    for (const [schema, code] of [
      [schemaOfA, "schema-mismatch"],
      [undefined, "other"],
    ]) {
      const { failure } = await ask({ adapter: claude, question: "Q", schema });
      assert.equal(failure?.code, code);
    }
  }
});

test("another system and an untested version are refused", async (t) => {
  const { starts, play } = setUp(t);
  for (const version of ["2.1.336", "2.0.999", "2.2.0", "3.1.337", "unknown"]) {
    play({ version });
    const { failure } = await ask({ adapter: claude, question: "Q" });
    assert.equal(failure.code, "version-not-supported", version);
  }
  play({ version: "2.1.338", events: answered });
  assert.equal((await ask({ adapter: claude, question: "Q" })).ok, true);
  assert.equal(starts().length, 1);
  play({});
  Object.defineProperty(process, "platform", { value: "linux" });
  const { failure } = await ask({ adapter: claude, question: "Q" });
  assert.equal(failure.code, "version-not-supported");
  assert.equal(starts().length, 1);
});

test("an answer that the limit of the output has cut is too long", () => {
  const cut = (part, tooLarge = true) => {
    const event = says("");
    event.message.content = [part];
    const stdout = `${JSON.stringify(answered[0])}\n${JSON.stringify(event).slice(0, -40)}`;
    const run = { stdout, stderr: "", exitCode: null, tooLarge };
    return claude.program.read(run).error.code;
  };
  const text = "a long answer";
  const tool = (name) => ({ type: "tool_use", id: "1", name, input: { a: text } });
  assert.equal(cut({ type: "text", text }), "answer-too-large");
  assert.equal(cut(tool("StructuredOutput")), "answer-too-large");
  assert.equal(cut({ type: "text", text }, false), undefined);
  // The result can begin with its type or, as in real runs, with another field.
  const { type, ...rest } = answered.at(-1);
  for (const result of [
    { type, ...rest },
    { duration_api_ms: 1, ...rest, type },
  ]) {
    const stdout = `${JSON.stringify(says("Yes."))}\n${JSON.stringify(result).slice(0, -40)}`;
    const run = { stdout, stderr: "", exitCode: null, tooLarge: true };
    assert.equal(claude.program.read(run).error.code, "answer-too-large");
  }
  assert.equal(cut(tool("Read")), undefined);
});

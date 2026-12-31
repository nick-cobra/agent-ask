import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ask, failureCodes } from "../src/index.mjs";
import {
  isAlive,
  standInAdapter,
  stopClock,
  testFolder,
  until,
  workMs,
} from "../test-support/stand-in.mjs";

const EIGHT_MB = 8 * 1024 * 1024;
const schema = {
  type: "object",
  properties: { good: { type: "boolean" } },
  required: ["good"],
  additionalProperties: false,
};

// One case for each failure code. "timed-out" and "cancelled" are also in process.test.mjs.
const failures = {
  "not-installed": { program: { command: "/no/such/program" }, state: "never-started" },
  "version-not-supported": { scenario: { version: "stand-in 2.0.0" }, state: "never-started" },
  "signed-out": { scenario: { errorOutput: "[signed-out] sign in", exitCode: 1 } },
  "limit-reached": { scenario: { errorOutput: "[limit-reached] wait", exitCode: 1 } },
  "model-not-available": { scenario: { errorOutput: "[model-not-available] no", exitCode: 1 } },
  "conversation-not-found": {
    scenario: { errorOutput: "[conversation-not-found] no", exitCode: 1 },
    options: { conversation: "c-1" },
  },
  "timed-out": { scenario: { hang: true }, options: { timeoutMs: 10_000 }, state: "stopped" },
  cancelled: { scenario: { hang: true }, abortAfterStart: true, state: "stopped" },
  "schema-not-supported": { options: { schema: { type: "array" } }, state: "never-started" },
  "schema-mismatch": { scenario: { output: '{"good":1}' }, options: { schema } },
  "answer-too-large": { scenario: { outputBytes: EIGHT_MB + 1 } },
  "option-not-supported": {
    program: { supports: { effort: false } },
    options: { effort: "high" },
    state: "never-started",
  },
  other: { scenario: { errorOutput: "something else", exitCode: 1 } },
};

test("every failure code has a case", () => {
  assert.deepEqual(Object.keys(failures).sort(), [...failureCodes].sort());
});

describe("a failure is a result with its code", { concurrency: true }, () => {
  for (const [
    code,
    { scenario, program, options, state = "ended", abortAfterStart },
  ] of Object.entries(failures)) {
    test(code, async (t) => {
      const { record, wasStarted } = testFolder(t);
      const control = new AbortController();
      const result = await ask({
        adapter: standInAdapter({ record, ...scenario }, program),
        question: "Is this good?",
        signal: control.signal,
        onStart: () => abortAfterStart && control.abort(),
        ...options,
      });
      assert.equal(result.ok, false);
      assert.equal(result.answer, null);
      assert.equal(result.failure.code, code);
      assert.equal(result.failure.agentState, state);
      assert.match(result.failure.message, /^[A-Z].+\.$/);
      if (state === "never-started") assert.equal(wasStarted(), false);
    });
  }
});

test("an answer comes with everything that the agent reports", async (t) => {
  const { record } = testFolder(t);
  const usage = { tokens: 12 };
  // The parsed answer cannot show that a name is repeated.
  const output = '{"good":false, "good":true}\n';
  const adapter = standInAdapter({ record, output, model: "m-1", usage });
  let started = 0;
  const result = await ask({
    adapter,
    question: "Q",
    model: "m-1",
    schema,
    onStart: () => started++,
  });
  assert.equal(started, 1);
  assert.deepEqual(result, {
    ok: true,
    answer: { good: true },
    answerText: output,
    agent: "stand-in",
    agentVersion: "1.0.0",
    requestedModel: "m-1",
    answeredModel: "m-1",
    conversation: null,
    turnStored: "no",
    usage,
    remainingProcesses: [],
    remainingFolder: null,
    failure: null,
  });
});

test("an operating system that is not known to be safe is refused before the search", async (t) => {
  const { record, wasStarted, wasSearched } = testFolder(t);
  const adapter = standInAdapter({ record }, { systems: ["other"] });
  const { failure, agentVersion } = await ask({ adapter, question: "Q" });
  assert.equal(failure.code, "version-not-supported");
  assert.equal(agentVersion, null);
  assert.deepEqual([wasSearched(), wasStarted()], [false, false]);
  // The proof itself: a call that is not refused is noticed.
  await ask({ adapter: standInAdapter({ record }), question: "Q" });
  assert.deepEqual([wasSearched(), wasStarted()], [true, true]);
});

test("each option that an adapter does not support is refused before the start", async (t) => {
  const { folder, record, wasStarted } = testFolder(t);
  const image = join(folder, "image.png");
  writeFileSync(image, "");
  const cases = {
    folders: { folders: [folder] },
    images: { images: [image] },
    schema: { schema },
    effort: { effort: "low" },
    conversations: { keep: true },
  };
  for (const [ability, options] of Object.entries(cases)) {
    const adapter = standInAdapter({ record }, { supports: { [ability]: false } });
    const { failure } = await ask({ adapter, question: "Q", ...options });
    assert.equal(failure.code, "option-not-supported", ability);
    assert.ok(failure.message.includes(ability));
  }
  assert.equal(wasStarted(), false);
});

test("the agent gets the instructions in their order and then the question", async (t) => {
  const { folder, record, starts } = testFolder(t);
  const [first, second] = ["first", "second"].map((name) => {
    writeFileSync(join(folder, name), `Text of ${name}.\n`);
    return join(folder, name);
  });
  await ask({
    adapter: standInAdapter({ record }),
    question: " Why? ",
    instructions: [first, second],
  });
  assert.equal(
    starts()[0].question,
    "# Instructions\n\nText of first.\n\n# Instructions\n\nText of second.\n\n# Question\n\nWhy?\n",
  );
});

test("the agent sees only the listed variables and the passed ones", async (t) => {
  const { folder, record, starts } = testFolder(t);
  const set = { AGENT_ASK_SECRET: "hidden", AGENT_ASK_PASSED: "passed", LC_ALL: "C" };
  // Node.js itself would hand this one on.
  set.NODE_V8_COVERAGE = join(folder, "coverage");
  Object.assign(process.env, set);
  t.after(() => Object.keys(set).forEach((name) => delete process.env[name]));
  const passEnv = ["AGENT_ASK_PASSED"];
  const pending = ask({ adapter: standInAdapter({ record }), question: "Q", passEnv });
  // The values of the moment of the call count.
  process.env.AGENT_ASK_PASSED = "changed later";
  await pending;
  process.env.AGENT_ASK_PASSED = "passed";
  const listed = [
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
  ];
  const expected = Object.fromEntries(
    [...listed, "AGENT_ASK_PASSED"]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  );
  const { environment } = starts()[0];
  // macOS itself adds this one inside of every program. The library does not pass it.
  delete environment.__CF_USER_TEXT_ENCODING;
  assert.deepEqual(environment, { ...expected, SET_BY_ADAPTER: "yes" });
});

describe("the model", () => {
  const cases = [
    ["the same name", "m-1", "m-1", null],
    ["a known alias", "short", "full-name-1", null],
    ["another model", "m-1", "m-2", "model-not-available"],
    ["not reported", "m-1", undefined, null],
    ["no request", undefined, "m-2", null],
  ];
  for (const [name, requested, reported, code] of cases) {
    test(name, async (t) => {
      const { record } = testFolder(t);
      const adapter = standInAdapter({ record, output: "a", model: reported });
      const result = await ask({ adapter, question: "Q", model: requested });
      assert.equal(result.failure?.code ?? null, code);
      assert.equal(result.requestedModel, requested ?? null);
      assert.equal(result.answeredModel, reported ?? "not reported");
    });
  }
});

describe("conversations", { concurrency: true }, () => {
  test("nothing is stored without keep", async (t) => {
    const { record, starts } = testFolder(t);
    const adapter = standInAdapter({ record, output: "a", conversation: "c-1" });
    const result = await ask({ adapter, question: "Q" });
    assert.ok(starts()[0].arguments.includes("--store-nothing"));
    assert.equal(result.conversation, null);
    assert.equal(result.turnStored, "no");
  });

  test("a kept one is reported, and a continued one gets only its own folders", async (t) => {
    const { folder, record, starts } = testFolder(t);
    const [one, two] = ["one", "two"].map((name) => join(realpathSync(folder), name));
    mkdirSync(one);
    mkdirSync(two);
    const adapter = standInAdapter({ record, output: "a", conversation: "c-1" });
    const kept = await ask({ adapter, question: "Q", folders: [one], keep: true });
    assert.equal(kept.conversation, "c-1");
    assert.equal(kept.turnStored, "yes");
    await ask({ adapter, question: "Q2", folders: [two], conversation: kept.conversation });
    assert.deepEqual(starts()[1].arguments, ["--folder", two, "--resume", "c-1"]);
  });

  for (const code of ["timed-out", "cancelled"]) {
    for (const conversation of ["c-1", undefined]) {
      test(`after ${code} with ${conversation ? "an" : "no"} ID, the turn is unknown`, async (t) => {
        const { record, starts, wasStarted } = testFolder(t);
        const control = new AbortController();
        const adapter = standInAdapter({ record, hang: true, conversation });
        // On a slow computer, the start alone can take longer than a second.
        let timer;
        t.after(() => clearTimeout(timer));
        const cancel = () => {
          timer = wasStarted() ? setTimeout(() => control.abort(), 1_000) : setTimeout(cancel, 50);
        };
        const result = await ask({
          adapter,
          question: "Q",
          keep: true,
          timeoutMs: code === "cancelled" ? 60_000 : 5_000,
          signal: control.signal,
          onStart: () => code === "cancelled" && cancel(),
        });
        assert.equal(result.failure.code, code);
        assert.equal(result.turnStored, "unknown");
        assert.equal(result.conversation, conversation ?? null);
        assert.deepEqual(
          starts().map((start) => start.question),
          ["# Question\n\nQ\n"],
        );
      });
    }
  }
});

test("text before a failure is kept, up to 8 MB", async (t) => {
  const { record } = testFolder(t);
  const short = await ask({
    adapter: standInAdapter({ record, output: "half an ans", exitCode: 1 }),
    question: "Q",
  });
  assert.equal(short.failure.uncheckedText, "half an ans");
  assert.equal(short.failure.uncheckedTextCut, false);
  const long = await ask({
    adapter: standInAdapter({ record, outputBytes: EIGHT_MB + 5, exitCode: 1 }),
    question: "Q",
  });
  assert.equal(long.failure.code, "other");
  assert.equal(long.failure.uncheckedText, "a".repeat(EIGHT_MB));
  assert.equal(long.failure.uncheckedTextCut, true);
});

test("a failed program gives no answer, also when its adapter missed the failure", async (t) => {
  const { record } = testFolder(t);
  const scenario = { record, output: "looks fine", errorOutput: "broken", exitCode: 3 };
  for (const read of [
    ({ stdout }) => ({ text: stdout }),
    ({ stdout }) => ({ text: stdout, error: undefined }),
    ({ stdout }) => JSON.parse(stdout),
  ]) {
    const { ok, failure } = await ask({
      adapter: standInAdapter(scenario, { read }),
      question: "Q",
    });
    assert.equal(ok, false);
    assert.equal(failure.code, "other");
    assert.equal(failure.agentError, "broken");
    assert.equal(failure.uncheckedText, "looks fine");
  }
});

test("the message about a wrong version does not repeat text of the agent", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, version: "stand-in 2.0.0" });
  const { agentVersion, failure } = await ask({ adapter, question: "Q" });
  assert.equal(agentVersion, "2.0.0");
  assert.equal(failure.message.includes("2.0.0"), false);
});

test("the last error line is found after a long log", async (t) => {
  const { record } = testFolder(t);
  const scenario = { record, errorBytes: 3 * 1024 * 1024, errorOutput: "the reason", exitCode: 1 };
  const { failure } = await ask({ adapter: standInAdapter(scenario), question: "Q" });
  assert.equal(failure.agentError, "the reason");
});

test("a malformed outcome of an adapter is a failure, not an error", async (t) => {
  const { record } = testFolder(t);
  for (const outcome of [{ text: 5 }, undefined, { text: "a", error: { code: "new", text: 5 } }]) {
    const adapter = standInAdapter({ record }, { read: () => outcome });
    const { failure } = await ask({ adapter, question: "Q", model: "m-1" });
    assert.equal(failure.code, "other");
  }
});

test("a cancellation just before a request over HTTP is not missed", async (t) => {
  const control = new AbortController();
  const { signal } = control;
  // The private folder is created after the first check and before the request.
  const { mkdtemp } = fsPromises;
  t.mock.method(fsPromises, "mkdtemp", (path) => {
    control.abort();
    return mkdtemp(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { supports } = standInAdapter({});
  const request = () => assert.fail("the question was sent");
  const { failure } = await ask({
    adapter: { name: "a", supports, request },
    question: "Q",
    signal,
  });
  assert.equal(failure.code, "cancelled");
  assert.equal(failure.agentState, "never-started");
});

test("an ID that the adapter chose is known after a timeout", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, hang: true });
  const { prepare } = adapter.program;
  adapter.program.prepare = (call) => ({ ...prepare(call), conversation: "chosen" });
  const result = await ask({ adapter, question: "Q", keep: true, timeoutMs: 5_000 });
  assert.equal(result.failure.code, "timed-out");
  assert.equal(result.conversation, "chosen");
});

test("an adapter can refuse before the start", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const error = { code: "signed-out", text: "Sign in with the program first" };
  const adapter = standInAdapter({ record }, { prepare: () => ({ error }) });
  const { failure } = await ask({ adapter, question: "Q" });
  assert.equal(failure.code, "signed-out");
  assert.equal(failure.agentState, "never-started");
  assert.equal(failure.message, "The agent is not signed in.");
  assert.equal(failure.agentError, error.text);
  assert.equal(wasStarted(), false);
});

test("an error while an adapter prepares the start is a failure", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const fails = () => {
    throw new Error("EACCES: /some/folder");
  };
  for (const prepare of [fails, async () => fails()]) {
    const { failure } = await ask({
      adapter: standInAdapter({ record }, { prepare }),
      question: "Q",
    });
    assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
    assert.equal(failure.agentError, "EACCES: /some/folder");
  }
  assert.equal(wasStarted(), false);
});

test("an adapter gets the environment from the beginning of the call", async (t) => {
  const { record } = testFolder(t);
  t.after(() => delete process.env.AGENT_ASK_ACCOUNT);
  const seen = [];
  const prepare = ({ callerEnvironment }) => {
    seen.push(callerEnvironment.AGENT_ASK_ACCOUNT);
    return { error: { text: "enough" } };
  };
  const calls = ["one", "two"].map((account) => {
    process.env.AGENT_ASK_ACCOUNT = account;
    return ask({ adapter: standInAdapter({ record }, { prepare }), question: "Q" });
  });
  await Promise.all(calls);
  assert.deepEqual(seen.sort(), ["one", "two"]);
});

test("a wrong start from an adapter is a failure, and nothing is started", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const supports = { effort: false };
  const { args } = standInAdapter({ record }).program.prepare({ folders: [] });
  const wrong = [
    undefined,
    "start",
    { args, input: { json: 1 } },
    { args, input: 7 },
    {},
    { args: 1 },
    { args: [1] },
    { args: new Set(["-e"]) },
  ];
  for (const start of wrong) {
    const adapter = standInAdapter({ record }, { supports, prepare: () => start });
    const { failure } = await ask({ adapter, question: "Q" });
    assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
  }
  const unreadable = {
    get text() {
      throw new Error("no text");
    },
  };
  const adapter = standInAdapter({ record }, { prepare: () => ({ error: unreadable }) });
  assert.equal((await ask({ adapter, question: "Q" })).failure.agentError, "no text");
  assert.equal(wasStarted(), false);
});

test("a wrong working folder is not a missing program", async (t) => {
  const { folder, record } = testFolder(t);
  mkdirSync(join(folder, "closed"), { mode: 0o600 });
  // The administrator can use every folder.
  const names = process.getuid() === 0 ? ["missing"] : ["missing", "closed"];
  for (const name of names) {
    const prepare = () => ({ args: [], cwd: join(folder, name) });
    const adapter = standInAdapter({ record }, { prepare });
    const { failure } = await ask({ adapter, question: "Q" });
    assert.equal(failure.code, "other");
    assert.match(failure.message, /could not be started/);
  }
});

test("the adapter decides about the folder, the input and the later reading", async (t) => {
  const { folder, record, starts } = testFolder(t);
  const { prepare } = standInAdapter({ record, output: '{"good":true}' }).program;
  const code = "process.kill(process.pid, 'SIGKILL')";
  let call;
  const start = async (given) => {
    call = given;
    return { ...prepare(given), cwd: folder, input: Buffer.from("from the adapter") };
  };
  const schemaWithMore = { ...schema, title: undefined };
  const adapter = standInAdapter({ record }, { prepare: start });
  const { answer } = await ask({ adapter, question: "Q", schema: schemaWithMore });
  assert.deepEqual(answer, { good: true });
  assert.deepEqual(
    [starts()[0].cwd, starts()[0].question],
    [realpathSync(folder), "from the adapter"],
  );
  // The adapter gets what JSON makes of the schema.
  assert.equal("title" in call.schema, false);

  let run;
  const read = (given) => ((run = given), {});
  const killed = standInAdapter({ record }, { prepare: () => ({ args: ["-e", code] }), read });
  assert.equal((await ask({ adapter: killed, question: "Q" })).failure.code, "other");
  assert.deepEqual([run.exitCode, run.exitSignal], [null, "SIGKILL"]);
});

test("a temporary folder that cannot be created is a failure", async (t) => {
  const { folder, record, wasStarted } = testFolder(t);
  const { TMPDIR } = process.env;
  t.after(() => (TMPDIR === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = TMPDIR)));
  process.env.TMPDIR = join(folder, "missing");
  const { failure } = await ask({ adapter: standInAdapter({ record }), question: "Q" });
  assert.equal(failure.code, "other");
  assert.match(failure.message, /temporary folder .*ENOENT/);
  assert.equal(wasStarted(), false);
});

test("no private folder is left when its real path is not known", async (t) => {
  const { folder, record } = testFolder(t);
  const { TMPDIR } = process.env;
  t.after(() => (TMPDIR === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = TMPDIR)));
  process.env.TMPDIR = join(folder, "temporary");
  mkdirSync(process.env.TMPDIR);
  const error = Object.assign(new Error("no"), { code: "EIO" });
  t.mock.method(fsPromises, "realpath", () => Promise.reject(error));
  syncBuiltinESMExports();
  const { failure, remainingFolder } = await ask({
    adapter: standInAdapter({ record }),
    question: "Q",
  });
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.match(failure.message, /temporary folder .*EIO/);
  assert.equal(remainingFolder, null);
  assert.deepEqual(readdirSync(process.env.TMPDIR), []);
});

test("an empty part of PATH is not the current folder", async (t) => {
  const { folder } = testFolder(t);
  writeFileSync(join(folder, "agent"), "#!/bin/sh\n", { mode: 0o755 });
  const { PATH } = process.env;
  const before = process.cwd();
  t.after(() => {
    process.chdir(before);
    process.env.PATH = PATH;
  });
  process.chdir(folder);
  for (const [path, code] of [
    ["", "not-installed"],
    [":/no/such/folder", "not-installed"],
    [folder, "version-not-supported"],
  ]) {
    process.env.PATH = path;
    const adapter = standInAdapter({}, { command: "agent" });
    assert.equal((await ask({ adapter, question: "Q" })).failure.code, code);
  }
});

test("the private folder is gone also when the call throws", async (t) => {
  const { record } = testFolder(t);
  let folder;
  const mistake = new Error("a mistake of the caller");
  const onStart = () => {
    folder = starts.privateFolder;
    // Only the user has access.
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    throw mistake;
  };
  const starts = {};
  const adapter = standInAdapter({ record, hang: true });
  const { prepare } = adapter.program;
  adapter.program.prepare = (call) => ((starts.privateFolder = call.privateFolder), prepare(call));
  await assert.rejects(ask({ adapter, question: "Q", onStart }), mistake);
  assert.equal(existsSync(folder), false);
});

describe(
  "what an agent still prints when it is asked to end is kept",
  { concurrency: true },
  () => {
    for (const code of ["timed-out", "cancelled"]) {
      test(code, async (t) => {
        const { record, starts } = testFolder(t);
        const lastWords = "conversation c-7\npartial text";
        const adapter = standInAdapter({ record, lastWords, hang: true });
        const control = new AbortController();
        const more = code === "cancelled" ? { signal: control.signal } : { timeoutMs: 10_000 };
        const pending = ask({ adapter, question: "Q", keep: true, ...more });
        await until(() => starts().length > 0);
        control.abort();
        const { failure, conversation } = await pending;
        assert.deepEqual([failure.code, failure.uncheckedText], [code, "partial text"]);
        assert.equal(conversation, "c-7");
      });
    }
  },
);

test("a line with private text is left out, also as JSON at any depth", async (t) => {
  const { record } = testFolder(t);
  const question = 'say "hello" to\n\teveryone \\ here';
  let nested = question;
  for (let depth = 0; depth < 4; depth++) {
    nested = JSON.stringify({ prompt: nested });
    const outcome = { usage: { request: nested }, conversation: nested, model: nested };
    const read = () => ({ ...outcome, error: { text: `refused: ${nested}` } });
    const adapter = standInAdapter({ record }, { read });
    const result = await ask({ adapter, question, keep: true });
    assert.deepEqual([result.usage, result.conversation], [null, null]);
    assert.equal(result.answeredModel, "not reported");
    assert.equal(result.failure.agentError, "");
  }
  // Other text with such characters stays.
  const usage = { path: "C:\\new", note: 'a "word"' };
  const read = () => ({ usage, error: { text: 'no "word" in C:\\new' } });
  const other = await ask({ adapter: standInAdapter({ record }, { read }), question });
  assert.deepEqual([other.usage, other.failure.agentError], [usage, 'no "word" in C:\\new']);
});

test("options of the caller stay in the result as they were given", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record }, { read: () => ({ error: { text: "no: word" } }) });
  const same = { question: "word", model: "word", conversation: "word" };
  const { requestedModel, conversation, failure } = await ask({ adapter, ...same });
  assert.deepEqual([requestedModel, conversation, failure.agentError], ["word", "word", ""]);
});

test("a longer line of an instruction file is private text", async (t) => {
  const { folder, record } = testFolder(t);
  const file = join(folder, "rules");
  writeFileSync(file, "short\n  Never name the client.\n");
  for (const [text, agentError] of [
    ["no: Never name the client.", ""],
    ["no: short", "no: short"],
  ]) {
    const adapter = standInAdapter({ record }, { read: () => ({ error: { text } }) });
    const { failure } = await ask({ adapter, question: "Q", instructions: [file] });
    assert.equal(failure.agentError, agentError);
  }
});

test("a call that never started keeps the conversation that the caller gave", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const options = { adapter: standInAdapter({ record }), question: "Q", conversation: "c-1" };
  for (const more of [{ signal: AbortSignal.abort() }, { schema: { type: "no" } }]) {
    const { conversation, turnStored } = await ask({ ...options, ...more });
    assert.deepEqual([conversation, turnStored], ["c-1", "no"]);
  }
  assert.equal(wasStarted(), false);
});

test("a failed continued call names the conversation that the caller gave", async (t) => {
  const { record } = testFolder(t);
  // The last one is another ID with private text.
  for (const conversation of [undefined, "", "about c-1"]) {
    const read = () => ({ conversation, error: { text: "no" } });
    const adapter = standInAdapter({ record }, { read });
    const result = await ask({ adapter, question: "c-1", conversation: "c-1" });
    assert.equal(result.conversation, "c-1");
  }
});

test("an ID that the adapter chose is known when the agent reports none", async (t) => {
  const { record } = testFolder(t);
  const { prepare } = standInAdapter({ record }).program;
  const chosen = (call) => ({ ...prepare(call), conversation: "chosen" });
  for (const [reported, more] of [
    [undefined, { conversation: "c-1" }],
    ["about Q", { keep: true }],
  ]) {
    const read = () => ({ conversation: reported, error: { text: "no" } });
    const adapter = standInAdapter({ record }, { prepare: chosen, read });
    assert.equal((await ask({ adapter, question: "Q", ...more })).conversation, "chosen");
  }
});

test("a change of the schema by the caller or an adapter does not change the check", async (t) => {
  const { record } = testFolder(t);
  const strict = { ...schema, properties: { good: { $ref: "#/$defs/yes" } } };
  strict.$defs = { yes: { type: "string", pattern: "^yes$" } };
  const scenario = { record, output: '{"good":"no"}' };
  const { prepare } = standInAdapter(scenario).program;
  const change = (call) => {
    delete call.schema.$defs;
    call.schema.properties.good = {};
    return prepare(call);
  };
  const adapter = standInAdapter(scenario, { prepare: change });
  const { failure } = await ask({ adapter, question: "Q", schema: strict });
  assert.equal(failure?.code, "schema-mismatch");
  assert.equal(failure.uncheckedText, scenario.output);

  const own = structuredClone(strict);
  const later = await ask({
    adapter: standInAdapter(scenario),
    question: "Q",
    schema: own,
    onStart: () => (own.$defs.yes = {}),
  });
  assert.equal(later.failure?.code, "schema-mismatch");
});

test("a forgotten await in an adapter does not end the program", async (t) => {
  const { record } = testFolder(t);
  const late = () => new Promise((_, reject) => setImmediate(reject, new Error("no")));
  const { supports } = standInAdapter({});
  const outcomes = [
    () => ({ text: late() }),
    () => ({ text: "a", usage: late(), model: late(), conversation: late() }),
    () => ({ error: { text: late() } }),
    () => ({ error: late() }),
    () => ({ text: "a", usage: { tokens: [late()] } }),
  ];
  for (const request of outcomes)
    await ask({ adapter: { name: "a", supports, request }, question: "Q" });
  // The agent does not start without what the adapter wanted to set.
  for (const more of [
    ...["args", "env", "input", "cwd", "conversation"].map((name) => () => ({ [name]: late() })),
    () => ({ env: { LIMITS: late() } }),
    () => ({ args: ["a", late()] }),
  ]) {
    const prepare = () => ({ args: [], ...more() });
    const adapter = standInAdapter({ record }, { prepare });
    const { failure } = await ask({ adapter, question: "Q" });
    assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
  }
  // Also when the answer of the adapter comes after the end of the call.
  let isRead = false;
  const read = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    isRead = true;
    const usage = {
      get cost() {
        throw new Error("no");
      },
      tokens: late(),
    };
    return { text: "a", usage };
  };
  const slow = await ask({ adapter: standInAdapter({ record }, { read }), question: "Q" });
  assert.deepEqual([slow.failure.code, isRead], ["timed-out", false]);
  await until(() => isRead);
  // A failure that nobody handles would fail this test.
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("a usage that cannot be read does not cost the answer", async (t) => {
  const { record } = testFolder(t);
  const unreadable = (name, more) =>
    Object.defineProperty({ ...more }, name, {
      enumerable: true,
      get() {
        throw new Error("no");
      },
    });
  const outcomes = [{ text: "a", usage: unreadable("tokens") }];
  for (const name of ["usage", "model", "conversation"]) {
    outcomes.push(unreadable(name, { text: "a" }));
  }
  for (const outcome of outcomes) {
    const local = standInAdapter({ record }, { read: () => outcome });
    const remote = { name: "a", supports: local.supports, request: () => outcome };
    for (const adapter of [local, remote]) {
      const result = await ask({ adapter, question: "Q" });
      assert.deepEqual([result.answer, result.usage], ["a", null]);
    }
  }
  // Also when the program failed, and the adapter did not notice it.
  const partial = unreadable("usage", { text: "half", conversation: "c-1" });
  const failed = standInAdapter({ record, output: "all", exitCode: 1 }, { read: () => partial });
  const result = await ask({ adapter: failed, question: "Q", keep: true });
  assert.deepEqual([result.failure.uncheckedText, result.conversation], ["half", "c-1"]);
  // What says whether there is an answer must be readable.
  for (const name of ["text", "error"]) {
    const adapter = standInAdapter({ record }, { read: () => unreadable(name, { text: "a" }) });
    assert.equal((await ask({ adapter, question: "Q" })).failure?.code, "other");
  }
});

test("an instruction file that is too large is not read to its end", async (t) => {
  const { folder, record } = testFolder(t);
  const file = join(folder, "rules");
  writeFileSync(file, "");
  // Larger than the longest text of Node.js. It takes no space on the disk.
  truncateSync(file, 600 * 1024 ** 2);
  const { open } = fsPromises;
  const streams = [];
  t.mock.method(fsPromises, "open", async (...args) => {
    const handle = await open(...args);
    const { createReadStream } = handle;
    handle.createReadStream = (options) => {
      streams.push(createReadStream.call(handle, options));
      return streams.at(-1);
    };
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const adapter = standInAdapter({ record });
  for (const question of ["Q", "a".repeat(EIGHT_MB)]) {
    const pending = ask({ adapter, question, instructions: [file] });
    await assert.rejects(pending, /more than 8 MB/);
    // One byte more shows that the file is too large.
    assert.equal(streams.at(-1).bytesRead, EIGHT_MB - question.length + 1);
  }
});

test("the time starts after the files of the caller were read", async (t) => {
  const { folder, record } = testFolder(t);
  const file = join(folder, "rules");
  writeFileSync(file, "Be kind.");
  const { open } = fsPromises;
  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  t.mock.method(fsPromises, "open", (...args) => {
    pause = 60_000;
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const adapter = standInAdapter({ record, output: "a" });
  const options = { question: "Q", instructions: [file], timeoutMs: 30_000 };
  assert.equal((await ask({ adapter, ...options })).ok, true);
});

test("the limit of the kept text cuts no character in two", async (t) => {
  const { record } = testFolder(t);
  const read = () => ({ text: `\ufeff${"é".repeat(EIGHT_MB / 2)}` });
  const { failure } = await ask({ adapter: standInAdapter({ record }, { read }), question: "Q" });
  assert.equal(failure.code, "answer-too-large");
  assert.equal(failure.uncheckedText, `\ufeff${"é".repeat(EIGHT_MB / 2 - 2)}`);
});

test("private text in an early refusal is left out too", async (t) => {
  const { record } = testFolder(t);
  const prepare = ({ question }) => ({ error: { text: `cannot ask: ${question.trim()}` } });
  const adapter = standInAdapter({ record }, { prepare });
  const { failure } = await ask({ adapter, question: "Is this private?" });
  assert.equal(failure.code, "other");
  assert.equal(failure.agentError, "");
});

test("a preparation that ends too late does not start the agent", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const prepare = () => {
    const end = Date.now() + 1_500;
    while (Date.now() < end);
    return { args: [] };
  };
  const adapter = standInAdapter({ record }, { prepare });
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 1_400 });
  assert.equal(failure.code, "timed-out");
  assert.equal(failure.agentState, "never-started");
  assert.equal(wasStarted(), false);
});

test("a cancellation during the search for the program is not a missing program", async () => {
  const control = new AbortController();
  const adapter = standInAdapter({}, { command: "no-such-agent" });
  // The search is the first thing that reads the command after the options are checked.
  let reads = 0;
  Object.defineProperty(adapter.program, "command", {
    get() {
      if (++reads > 0 && adapter.checked) control.abort();
      return "no-such-agent";
    },
  });
  const pending = ask({ adapter, question: "Q", signal: control.signal });
  adapter.checked = true;
  const { failure } = await pending;
  assert.equal(failure.code, "cancelled");
  assert.equal(failure.agentState, "never-started");
});

test("an emoji in an error text counts as one character and is not cut in two", async () => {
  const { supports } = standInAdapter({});
  const errorFor = async (question, text) => {
    const adapter = { name: "a", supports, request: () => ({ error: { text } }) };
    return (await ask({ adapter, question })).failure.agentError;
  };
  for (const start of ["a", "😀"]) {
    const line = `${start.repeat(499)}😀`;
    assert.equal(await errorFor("Q", line), line);
    assert.equal(await errorFor("Q", `${line}😀`), line);
  }
  assert.equal(await errorFor("😀😀😀😀", "no: 😀😀😀😀"), "");
  // As one line of a longer question, seven characters are short and eight are not.
  const seven = "😀".repeat(7);
  assert.equal(await errorFor(`${seven}\nIs it?`, `no: ${seven}`), `no: ${seven}`);
  assert.equal(await errorFor(`${seven}😀\nIs it?`, `no: ${seven}😀`), "");
});

test("a long log of the agent is not called a long answer", async (t) => {
  const { record, starts } = testFolder(t);
  const adapter = standInAdapter(
    { record, outputBytes: 64 * 1024 * 1024 + 1, hang: true },
    { read: () => ({ text: "short" }) },
  );
  const { failure } = await ask({ adapter, question: "Q" });
  assert.equal(isAlive(starts()[0].pid), false);
  assert.equal(failure.code, "other");
  assert.equal(failure.agentState, "stopped");
  assert.match(failure.message, /64 MB/);
});

test("a program that cannot be started is a failure, also when Node.js throws", async (t) => {
  const { record } = testFolder(t);
  // Longer than the system allows for the arguments of a program.
  const args = ["x".repeat(8 * 1024 * 1024)];
  const adapter = standInAdapter({ record }, { prepare: () => ({ args }) });
  const { failure } = await ask({ adapter, question: "Q" });
  assert.equal(failure.code, "other");
  assert.equal(failure.agentState, "never-started");
  assert.match(failure.message, /could not be started: E2BIG/);
});

test("a question with very many lines does not delay the result of a failure", async (t) => {
  const { record } = testFolder(t);
  const lines = Array.from({ length: 20_000 }, (_, index) => `+ line ${index} of a long change`);
  const outcome = { text: "", usage: { note: "u".repeat(5_000_000) }, error: {} };
  const question = lines.join("\n");
  const read = (last) => () => ({ ...outcome, error: { text: `${"e".repeat(500_000)}${last}` } });
  const slow = standInAdapter({ record }, { read: read("") });
  const begin = workMs();
  const long = await ask({ adapter: slow, question });
  assert.ok(workMs() - begin < 5_000);
  // What could not be searched to the end is left out.
  assert.deepEqual([long.usage, long.failure.agentError], [null, ""]);
  for (const [last, agentError] of [
    [`no: ${lines[19_999]}`, ""],
    // The last line that is not empty stays as it is.
    [` the reason  \n \n`, " the reason  "],
  ]) {
    let startClock;
    const readAtOnce = () => {
      startClock = stopClock(t);
      return read(`\n${last}`)();
    };
    const quick = standInAdapter({ record }, { read: readAtOnce });
    const { failure } = await ask({ adapter: quick, question });
    startClock();
    assert.equal(failure.agentError, agentError);
  }
});

test("private text that only the printed JSON has is found", async () => {
  const { supports } = standInAdapter({});
  const errorFor = async (question, text) => {
    const adapter = { name: "a", supports, request: () => ({ error: { text } }) };
    return (await ask({ adapter, question })).failure.agentError;
  };
  assert.equal(await errorFor("blocked\\taccess", "no: blocked\taccess"), "");
  assert.equal(await errorFor("blocked\\naccess", "no: blocked\taccess"), "no: blocked\taccess");
  // Only what is an escape in JSON is read as one.
  assert.equal(await errorFor("C:Users", "no: C:\\Users"), "no: C:\\Users");
  assert.equal(await errorFor("the A", "no: the \\U0041"), "no: the \\U0041");
  assert.equal(await errorFor("the Z", "no: the \\u005A"), "");
  // The quotes around the field are signs of the JSON, not a part of its text.
  assert.equal(await errorFor('"', "no quote"), "no quote");
  assert.equal(await errorFor('blocked"', "blocked"), "blocked");
  // The words of the library do not count, in this form and as they are.
  assert.equal(await errorFor("\\n", "blocked"), "blocked");
  const { failure } = await ask({
    adapter: { name: "a", supports, request: () => ({ error: { text: "blocked" } }) },
    question: "Q",
  });
  const lineEnd = `${failure.message.slice(-5)}\nThe agent said:`;
  assert.equal(await errorFor(lineEnd, "blocked"), "blocked");
});

test("a line of a text can end in each usual way", async (t) => {
  const { folder, record } = testFolder(t);
  const file = join(folder, "rules");
  const error = (text) => standInAdapter({ record }, { read: () => ({ error: { text } }) });
  for (const end of ["\n", "\r\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
    writeFileSync(file, `Be kind.${end}The code word is heron.${end}Be short.`);
    const options = { question: "Q", instructions: [file] };
    const repeated = await ask({ adapter: error("no: The code word is heron."), ...options });
    assert.equal(repeated.failure.agentError, "");
    const last = await ask({ adapter: error(`Be kind.${end}the reason${end}`), ...options });
    assert.equal(last.failure.agentError, "the reason");
  }
});

test("the usage is plain JSON, which looks the same everywhere", async (t) => {
  const { record } = testFolder(t);
  const question = "Is the plan good?";
  const usage = { toJSON: (key) => (key === "usage" ? question : `at ${key}`), more: 1 };
  const read = () => ({ usage, error: { text: "no" } });
  const result = await ask({ adapter: standInAdapter({ record }, { read }), question });
  assert.equal(JSON.stringify(result).includes(question), false);
  assert.equal(result.usage, "at 0");
});

test("a usage that is almost too deep never makes the call throw", async () => {
  const { supports } = standInAdapter({});
  const nested = (depth) => {
    let usage = 1;
    for (let index = 0; index < depth; index++) usage = [usage];
    return usage;
  };
  const report = async (depth, outcome) => {
    const request = () => ({ ...outcome, usage: nested(depth) });
    return ask({ adapter: { name: "a", supports, request }, question: "Is it?" });
  };
  // Where the limit is depends on the computer.
  let low = 1;
  let high = 100_000;
  while (high - low > 1) {
    const depth = Math.floor((low + high) / 2);
    const { usage } = await report(depth, { text: "a" });
    if (usage === null) high = depth;
    else low = depth;
  }
  for (let depth = low - 15; depth < low + 15; depth++) {
    const { failure } = await report(depth, { error: { text: "no" } });
    assert.equal(failure.agentError, "no");
  }
});

test("a long error output counts as output too", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, output: "a", errorBytes: 65 * 1024 * 1024 });
  const { failure } = await ask({ adapter, question: "Q" });
  assert.equal(failure.code, "other");
  assert.match(failure.message, /64 MB/);
});

test("a very large report of a failed agent is searched for private text", async (t) => {
  const { record } = testFolder(t);
  const outcome = { text: "", usage: { note: "a".repeat(60_000_000) }, error: { text: "no" } };
  const adapter = standInAdapter({ record }, { read: () => outcome });
  const { usage, failure } = await ask({ adapter, question: "a" });
  assert.equal(failure.code, "other");
  assert.equal(usage, null);
});

test("an answer of more than 64 MB stops the agent", async (t) => {
  const { record, starts } = testFolder(t);
  const adapter = standInAdapter({ record, outputBytes: 64 * 1024 * 1024 + 1, hang: true });
  const { failure } = await ask({ adapter, question: "Q" });
  assert.equal(failure.code, "answer-too-large");
  assert.equal(failure.agentState, "stopped");
  assert.equal(isAlive(starts()[0].pid), false);
});

test("the check of a large answer has a limit of time, and a right one passes", async (t) => {
  const { record } = testFolder(t);
  const items = { type: "integer" };
  const list = { ...schema, properties: { good: { type: "array", items } } };
  const text = JSON.stringify({ good: Array.from({ length: 1_000_001 }, (_, index) => index) });
  // With the real clock. Other programs can take the time of one try, but not of each.
  let right;
  for (let tries = 0; tries < 3 && !right?.ok; tries++) {
    const adapter = standInAdapter({ record }, { read: () => ({ text }) });
    right = await ask({ adapter, question: "Q", schema: list });
  }
  assert.equal(right.failure, null);
  assert.equal(right.answer.good.length, 1_000_001);
  // The clock runs fast from the moment in which the answer is there.
  const read = () => {
    let now = performance.now();
    t.mock.method(performance, "now", () => (now += 30));
    return { text };
  };
  const late = standInAdapter({ record }, { read });
  const { failure } = await ask({ adapter: late, question: "Q", schema: list });
  assert.equal(failure.code, "schema-mismatch");
  assert.match(failure.message, /too much work/);
});

test("another call works after a check that took too long", async (t) => {
  const { record } = testFolder(t);
  const node = { $ref: "#/$defs/n" };
  const $defs = { n: { type: "array", items: { anyOf: [node, node] } } };
  let good = 1;
  for (let depth = 0; depth < 60; depth++) good = [good];
  const adapter = standInAdapter({ record, output: JSON.stringify({ good }) });
  const branching = { ...schema, properties: { good: node }, $defs };
  const begin = performance.now();
  const { failure } = await ask({ adapter, question: "Q", schema: branching });
  assert.ok(performance.now() - begin < 3_000);
  assert.equal(failure.code, "schema-mismatch");
  assert.match(failure.message, /too much work/);
  assert.equal((await ask({ adapter, question: "Q" })).ok, true);
});

test("a long log that the adapter cannot read is not called a long answer", async (t) => {
  const { record } = testFolder(t);
  const read = ({ stdout }) => ({ text: JSON.parse(stdout).text });
  for (const [scenario, code] of [
    [{ logBytes: 64 * 1024 * 1024 + 1 }, "other"],
    // The answer stands in JSON, and the limit has cut its end.
    [{ output: '{"text":"', outputBytes: 64 * 1024 * 1024 + 1 }, "answer-too-large"],
  ]) {
    const adapter = standInAdapter({ record, ...scenario }, { read });
    const { failure } = await ask({ adapter, question: "Q" });
    assert.equal(failure.code, code);
  }
});

test("an adapter can say that the limit has cut a long answer after a long log", async (t) => {
  const { record } = testFolder(t);
  const start = '{"answer":"';
  const read = ({ stdout, tooLarge }) => {
    const isAnswer = tooLarge && stdout.slice(stdout.lastIndexOf("\n") + 1).startsWith(start);
    return { text: "", error: isAnswer ? { code: "answer-too-large" } : undefined };
  };
  // Less than 8 MB of the answer are left.
  const logBytes = 60_000_000;
  for (const [scenario, code] of [
    [{ logBytes, output: start, outputBytes: 9_000_000 }, "answer-too-large"],
    [{ logBytes: logBytes + 9_000_000 }, "other"],
  ]) {
    const adapter = standInAdapter({ record, ...scenario }, { read });
    const { failure } = await ask({ adapter, question: "Q" });
    assert.equal(failure.code, code);
  }
});

test("over HTTP, onStart runs after the request began, and its error ends the request", async () => {
  const { supports } = standInAdapter({});
  const steps = [];
  const mistake = new Error("a mistake of the caller");
  const request = async (call, signal) => {
    steps.push("request");
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
    await new Promise((resolve) => setTimeout(resolve, 100));
    steps.push("ended");
  };
  const onStart = () => {
    steps.push("onStart");
    throw mistake;
  };
  const pending = ask({ adapter: { name: "a", supports, request }, question: "Q", onStart });
  await assert.rejects(pending, mistake);
  assert.deepEqual(steps, ["request", "onStart", "ended"]);
});

test("over HTTP, a request that ignores the abort holds the call for less than a second", async () => {
  const { supports } = standInAdapter({});
  const measure = async (isCancelled) => {
    const control = new AbortController();
    let begin;
    const request = (call, signal) => {
      signal.addEventListener("abort", () => (begin = Date.now()));
      return new Promise(() => {});
    };
    const adapter = { name: "a", supports, request };
    const onStart = () => isCancelled && setTimeout(() => control.abort(), 50);
    const timeoutMs = isCancelled ? 30_000 : 50;
    await ask({ adapter, question: "Q", onStart, timeoutMs, signal: control.signal });
    return Date.now() - begin;
  };
  for (const isCancelled of [false, true]) {
    // A busy computer can make one of them slow, but not each one.
    const times = await Promise.all([1, 2, 3].map(() => measure(isCancelled)));
    times.push(await measure(isCancelled), await measure(isCancelled));
    assert.ok(Math.min(...times) < 1_000, `${times}`);
  }
});

test("over HTTP, a stopped adapter can still report its conversation", async () => {
  const { supports } = standInAdapter({});
  const request = (call, signal) =>
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ text: "part", conversation: "c-1" }));
    });
  const adapter = { name: "a", supports, request };
  const result = await ask({ adapter, question: "Q", keep: true, timeoutMs: 200 });
  assert.equal(result.failure.code, "timed-out");
  assert.equal(result.failure.uncheckedText, "part");
  assert.equal(result.conversation, "c-1");
});

test("an incomplete character at the end of an answer does not disappear", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, output: '{"good":true}', cutCharacter: true });
  const { failure } = await ask({ adapter, question: "Q", schema });
  assert.equal(failure.code, "schema-mismatch");
});

test("only a clear yes makes a version safe", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const refuse = () => {
    throw new Error("not this one");
  };
  const refuseLater = async () => refuse();
  for (const isSafeVersion of [async () => false, refuse, refuseLater, () => "maybe"]) {
    const adapter = standInAdapter({ record });
    adapter.program.isSafeVersion = isSafeVersion;
    const { failure } = await ask({ adapter, question: "Q" });
    assert.equal(failure.code, "version-not-supported");
  }
  assert.equal(wasStarted(), false);
  for (const isAlias of [async () => false, refuse, refuseLater]) {
    const adapter = { ...standInAdapter({ record, output: "a", model: "other" }), isAlias };
    const { failure } = await ask({ adapter, question: "Q", model: "wanted" });
    assert.equal(failure.code, "model-not-available");
  }
});

test("an answer with very many digits is checked quickly", async (t) => {
  const { record } = testFolder(t);
  const text = JSON.stringify({ good: `${"9".repeat(299)}x`.repeat(27_000) });
  const texts = { ...schema, properties: { good: { type: "string" } } };
  let begin;
  const read = () => {
    begin = workMs();
    return { text };
  };
  const answer = await ask({
    adapter: standInAdapter({ record }, { read }),
    question: "Q",
    schema: texts,
  });
  assert.equal(answer.ok, true);
  assert.ok(workMs() - begin < 1_000);
});

test("an answer that JSON cannot print is refused", async (t) => {
  const { record } = testFolder(t);
  const list = { type: "array", items: { $ref: "#/$defs/list" } };
  const open = { ...schema, properties: { good: { $ref: "#/$defs/list" } }, $defs: { list } };
  const deep = `{"good":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
  const adapter = standInAdapter({ record }, { read: () => ({ text: deep }) });
  const { failure } = await ask({ adapter, question: "Q", schema: open });
  assert.equal(failure.code, "schema-mismatch");
  const none = standInAdapter({ record }, { read: () => ({ text: "null" }) });
  const { message } = (await ask({ adapter: none, question: "Q", schema: open })).failure;
  assert.match(message, /#: not the right "type"/);
});

test("a version is not read from a cut output, and does not show a passed value", async (t) => {
  const { record } = testFolder(t);
  process.env.AGENT_ASK_PRIVATE = "secret-value-123";
  t.after(() => delete process.env.AGENT_ASK_PRIVATE);
  const code = 'console.log("stand-in 1.0.0\\n" + "x".repeat(70_000))';
  const long = standInAdapter({ record }, { versionArguments: ["-e", code] });
  const cut = await ask({ adapter: long, question: "Q" });
  assert.equal(cut.failure.code, "version-not-supported");
  const adapter = standInAdapter({ record, version: "stand-in secret-value-123" });
  const result = await ask({ adapter, question: "Q", passEnv: ["AGENT_ASK_PRIVATE"] });
  assert.equal(result.failure.code, "version-not-supported");
  assert.equal(JSON.stringify(result).includes("secret-value-123"), false);
});

test("a private text that looks like a missing value is removed after a failure", async (t) => {
  const { record } = testFolder(t);
  const read = () => ({
    usage: "not reported",
    conversation: "not reported",
    error: { text: "no" },
  });
  const adapter = standInAdapter({ record }, { read });
  const result = await ask({ adapter, question: "not reported", keep: true });
  assert.equal(result.ok, false);
  assert.deepEqual([result.usage, result.conversation], [null, null]);
});

test("a usage that JSON cannot print is left out", async (t) => {
  const { record } = testFolder(t);
  let usage = {};
  for (let depth = 0; depth < 50_000; depth++) usage = { usage };
  const read = () => ({ text: "a", usage });
  const result = await ask({ adapter: standInAdapter({ record }, { read }), question: "Q" });
  assert.equal(result.ok, true);
  assert.equal(result.usage, null);
  for (const value of [() => {}, Symbol("a"), { toJSON() {} }, 5n]) {
    const outcome = () => ({ usage: value, conversation: value, error: { text: "no" } });
    const local = standInAdapter({ record }, { read: outcome });
    const remote = { name: "a", supports: local.supports, request: outcome };
    for (const adapter of [local, remote]) {
      const {
        usage: shown,
        conversation,
        failure,
      } = await ask({ adapter, question: "Q", keep: true });
      assert.deepEqual([shown, conversation, failure.agentError], [null, null, "no"]);
    }
  }
});

test("an outcome over HTTP that cannot be read is a failure", async () => {
  const outcome = {
    get text() {
      throw new Error("no text");
    },
  };
  const adapter = { name: "a", supports: standInAdapter({}).supports, request: () => outcome };
  const { failure } = await ask({ adapter, question: "Q" });
  assert.deepEqual([failure.code, failure.agentError], ["other", "no text"]);
});

test("an empty model name counts as not reported", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, output: "a", model: "" });
  assert.equal((await ask({ adapter, question: "Q", model: "m-1" })).answeredModel, "not reported");
});

test("over HTTP, the state says how the call ended", async () => {
  const { supports } = standInAdapter({});
  const hangs = () => new Promise(() => {});
  const cases = [
    [() => ({ text: "" }), () => ({}), "other", "ended"],
    [() => Promise.reject(new Error("no")), () => ({}), "other", "ended"],
    [hangs, () => ({ timeoutMs: 200 }), "timed-out", "stopped"],
    [hangs, () => ({ signal: AbortSignal.timeout(200) }), "cancelled", "stopped"],
    [hangs, () => ({ signal: AbortSignal.abort() }), "cancelled", "never-started"],
  ];
  for (const [request, options, code, state] of cases) {
    const adapter = { name: "a", supports, request };
    const begin = Date.now();
    const result = await ask({ adapter, question: "Q", ...options() });
    assert.ok(Date.now() - begin < 5_000);
    assert.deepEqual([result.failure.code, result.failure.agentState], [code, state]);
    assert.deepEqual([result.agentVersion, result.remainingProcesses], [null, []]);
  }
});

test("over HTTP, the check of an outcome does not use the time of the request", async (t) => {
  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  const { supports } = standInAdapter({});
  const usage = { toJSON: () => (pause = 60_000) };
  const adapter = { name: "a", supports, request: () => ({ text: "a", usage }) };
  assert.equal((await ask({ adapter, question: "Q", timeoutMs: 30_000 })).ok, true);
});

test("over HTTP, nothing changes the state of a request that has ended", async (t) => {
  const { supports } = standInAdapter({});
  const settle = (then) => (resolve) =>
    setImmediate(() => {
      resolve({ text: "a" });
      then();
    });
  for (const isLater of [false, true]) {
    const control = new AbortController();
    const abort = () => (isLater ? queueMicrotask(() => control.abort()) : control.abort());
    const adapter = { name: "a", supports, request: () => new Promise(settle(abort)) };
    const { ok } = await ask({ adapter, question: "Q", signal: control.signal });
    assert.deepEqual([ok, control.signal.aborted], [true, true]);
  }

  // Also when both happen before the function returns, with every kind of promise.
  class Other extends Promise {}
  const realm = runInNewContext("Promise");
  const settled = [
    (abort) => new Promise((resolve) => (resolve({ text: "a" }), abort())),
    (abort) => new Other((resolve) => (resolve({ text: "a" }), abort())),
    (abort) => new realm((resolve) => (resolve({ text: "a" }), abort())),
    (abort) => (abort(), { text: "a" }),
  ];
  const failed = (abort) => {
    abort();
    throw new Error("no");
  };
  const pending = (abort) => new Promise(() => abort());
  for (const [create, code] of [
    ...settled.map((create) => [create, undefined]),
    [failed, "other"],
    [pending, "cancelled"],
  ]) {
    const control = new AbortController();
    const adapter = { name: "a", supports, request: () => create(() => control.abort()) };
    const { failure } = await ask({ adapter, question: "Q", signal: control.signal });
    assert.equal(failure?.code, code);
  }

  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  const atOnce = { name: "a", supports, request: async () => ({ text: "a" }) };
  const control = new AbortController();
  const onStart = () => {
    pause = 60_000;
    control.abort();
  };
  const options = { question: "Q", onStart, timeoutMs: 30_000, signal: control.signal };
  assert.equal((await ask({ adapter: atOnce, ...options })).ok, true);
});

test("over HTTP, an answer that onStart itself brings too late does not count", async (t) => {
  const { supports } = standInAdapter({});
  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  let answer;
  const request = () => new Promise((resolve) => (answer = () => resolve({ text: "a" })));
  const adapter = { name: "a", supports, request };
  const pass = () => (pause += 60_000);
  // Nothing shows the order of the two, so the whole time of "onStart" counts.
  for (const onStart of [() => (pass(), answer()), () => (answer(), pass())]) {
    const { failure } = await ask({ adapter, question: "Q", onStart, timeoutMs: 30_000 });
    assert.equal(failure?.code, "timed-out");
  }
});

test("over HTTP, onStart comes before the end of every request that waits", async (t) => {
  const { supports } = standInAdapter({});
  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  const waits = [() => null, () => new Promise((resolve) => setImmediate(resolve))];
  for (const wait of waits) {
    let isEnded = false;
    const request = async () => {
      await wait();
      isEnded = true;
      return { text: "a" };
    };
    const adapter = { name: "a", supports, request };
    const control = new AbortController();
    const cancel = () => {
      assert.equal(isEnded, false);
      control.abort();
    };
    const { signal } = control;
    const cancelled = await ask({ adapter, question: "Q", onStart: cancel, signal });
    assert.equal(cancelled.failure?.code, "cancelled");
    const onStart = () => (pause += 60_000);
    const late = await ask({ adapter, question: "Q", onStart, timeoutMs: 30_000 });
    assert.equal(late.failure?.code, "timed-out");
  }
});

test("over HTTP, an answer after the time is over does not count", async () => {
  const { supports } = standInAdapter({});
  const request = () => {
    const end = Date.now() + 300;
    while (Date.now() < end);
    return { text: "late" };
  };
  const adapter = { name: "a", supports, request };
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 200 });
  assert.equal(failure.code, "timed-out");
  assert.equal(failure.uncheckedText, "late");
});

test("the answer of a reader that works for long without a pause counts", async (t) => {
  const { record } = testFolder(t);
  const read = ({ stdout }) => {
    const end = Date.now() + 800;
    while (Date.now() < end);
    return { text: stdout };
  };
  const adapter = standInAdapter({ record, output: "a" }, { read });
  assert.equal((await ask({ adapter, question: "Q" })).answer, "a");
});

test("a reader that hangs does not hold the call", async (t) => {
  const { record } = testFolder(t);
  let readAt;
  const read = () => {
    readAt = Date.now();
    return new Promise(() => {});
  };
  // Also when the call still has much time.
  for (const [scenario, timeoutMs] of [
    [{ output: "a" }, 60_000],
    [{ output: "a", hang: true }, 10_000],
  ]) {
    const begin = Date.now();
    const adapter = standInAdapter({ record, ...scenario }, { read });
    const { failure, remainingFolder } = await ask({ adapter, question: "Q", timeoutMs });
    assert.ok(Date.now() - begin < 10_000 + 10_000);
    assert.ok(Date.now() - readAt < 2_500);
    assert.equal(failure.code, "timed-out");
    assert.equal(failure.agentState, scenario.hang ? "stopped" : "ended");
    assert.equal(failure.uncheckedText, "a");
    assert.equal(remainingFolder, null);
  }
});

test("a number that JSON cannot represent is refused", async (t) => {
  const { record } = testFolder(t);
  const number = { ...schema, properties: { good: { type: "number" } } };
  for (const value of ["1e400", "-1E+999", "9".repeat(400)]) {
    const adapter = standInAdapter({ record, output: `{"good":${value}}` });
    const { failure } = await ask({ adapter, question: "Q", schema: number });
    assert.equal(failure.code, "schema-mismatch");
  }
});

test("a preparation that hangs ends with the call", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const adapter = standInAdapter({ record }, { prepare: () => new Promise(() => {}) });
  const late = await ask({ adapter, question: "Q", timeoutMs: 1_000 });
  assert.equal(late.failure.code, "timed-out");
  assert.equal(late.failure.agentState, "never-started");
  const cancelled = await ask({ adapter, question: "Q", signal: AbortSignal.timeout(1_000) });
  assert.equal(cancelled.failure.code, "cancelled");
  assert.equal(wasStarted(), false);
});

test("an error that has no text is still a failure of the request", async () => {
  const { supports } = standInAdapter({});
  const thrown = [JSON.parse('{"message":{"toString":1}}'), Object.create(null), undefined];
  for (const error of thrown) {
    const adapter = { name: "a", supports, request: () => Promise.reject(error) };
    const { failure } = await ask({ adapter, question: "Q" });
    assert.deepEqual([failure.code, failure.agentState], ["other", "ended"]);
    assert.equal(failure.agentError, "");
  }
});

test("a request over HTTP does not start after the time is over", async (t) => {
  const { supports } = standInAdapter({});
  const request = () => assert.fail("the question was sent");
  const now = performance.now();
  let calls = 0;
  t.mock.method(performance, "now", () => (calls++ === 0 ? now : now + 5_000));
  const adapter = { name: "a", supports, request };
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 1_000 });
  assert.equal(failure.code, "timed-out");
  assert.equal(failure.agentState, "never-started");
});

test("a version that the adapter cannot read is refused", async (t) => {
  const { record } = testFolder(t);
  const readVersion = (output) => JSON.parse(output).version;
  const { failure } = await ask({
    adapter: standInAdapter({ record }, { readVersion }),
    question: "Q",
  });
  assert.equal(failure.code, "version-not-supported");
  // Only a text is a version, and the failure of a promise does not end the program.
  const fails = async () => {
    throw new Error("later");
  };
  for (const readWrong of [() => ["1.0.0"], () => ({ version: "1.0.0" }), fails]) {
    const adapter = standInAdapter(
      { record },
      { readVersion: readWrong, isSafeVersion: () => true },
    );
    const result = await ask({ adapter, question: "Q" });
    assert.deepEqual([result.failure?.code, result.agentVersion], ["version-not-supported", null]);
  }
});

test("a wrong use throws a TypeError and starts nothing", async (t) => {
  const { folder, record, wasStarted } = testFolder(t);
  const adapter = standInAdapter({ record });
  const wrong = [
    undefined,
    {},
    { question: "Q" },
    { adapter },
    { adapter, question: " " },
    { adapter, question: "Q", unknown: 1 },
    { adapter, question: "Q", folders: "." },
    { adapter, question: "Q", folders: [join(folder, "missing")] },
    { adapter, question: "Q", images: [folder] },
    { adapter, question: "Q", timeoutMs: 0 },
    { adapter, question: "Q", signal: {} },
    { adapter, question: "Q", onStart: 1 },
    { adapter, question: "Q", keep: "false" },
    { adapter, question: "Q", keep: null },
    { adapter, question: "Q", timeoutMs: Infinity },
    { adapter, question: "Q", model: "--option" },
    { adapter, question: "Q", passEnv: ["AGENT_ASK_NOT_SET"] },
    { adapter: { ...adapter, name: "" }, question: "Q" },
    { adapter: { ...adapter, request() {} }, question: "Q" },
  ];
  const locked = join(folder, "locked");
  writeFileSync(locked, "", { mode: 0o000 });
  // The administrator can read every file, so this case needs another user.
  if (process.getuid() !== 0) wrong.push({ adapter, question: "Q", instructions: [locked] });
  for (const options of wrong) await assert.rejects(ask(options), TypeError);
  const half = join(folder, "half");
  writeFileSync(half, "é".repeat(EIGHT_MB / 4));
  const long = { question: "é".repeat(EIGHT_MB / 4), instructions: [half] };
  for (const options of [
    { question: "a".repeat(EIGHT_MB + 1) },
    { question: "é".repeat(EIGHT_MB / 2 + 1) },
    { ...long, instructions: [half, half] },
    { question: "a".repeat(EIGHT_MB + 1), instructions: [half] },
  ]) {
    const expected = { name: "TypeError", message: /more than 8 MB/ };
    await assert.rejects(ask({ adapter, ...options }), expected);
  }
  assert.equal(
    (await ask({ adapter, ...long, signal: AbortSignal.abort() })).failure.code,
    "cancelled",
  );
  // This name belongs to every object.
  await assert.rejects(ask({ adapter, question: "Q", passEnv: ["toString"] }), /is not set/);
  assert.equal(wasStarted(), false);
});

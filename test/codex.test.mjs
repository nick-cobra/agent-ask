import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { adapters, ask } from "../src/index.mjs";
import { isTestedVersion } from "../src/adapters/version.mjs";
import { testFolder, until } from "../test-support/stand-in.mjs";

const codex = adapters.codex;
const standIn = fileURLToPath(new URL("../test-support/codex", import.meta.url));
const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));
const asMac = new URL("../test-support/as-mac.mjs", import.meta.url).href;
const ID = "01a2c783-6d19-7192-b73a-d60fab676287";
const answered = [
  { type: "thread.started", thread_id: ID },
  { type: "turn.started" },
  { type: "item.completed", item: { type: "agent_message", text: "I will look." } },
  { type: "item.completed", item: { type: "command_execution", command: "ls" } },
  { type: "item.completed", item: { type: "agent_message", text: "Yes." } },
  { type: "turn.completed", usage: { input_tokens: 5 } },
];

// The adapter works only on macOS. The stand-in lets these tests run elsewhere.
beforeEach(() => import(`${asMac}?${Math.random()}`));

/** A home folder with a sign-in, and the stand-in as the only `codex`. */
function setUp(t, scenario = {}) {
  const { folder, starts } = testFolder(t);
  const home = join(folder, "home");
  const source = join(home, ".codex");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "auth.json"), "original");
  writeFileSync(join(source, "AGENTS.md"), "personal");
  writeFileSync(join(source, "config.toml"), "personal");
  copyFileSync(standIn, join(folder, "codex"));
  const before = { HOME: process.env.HOME, PATH: process.env.PATH };
  const codexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  Object.assign(process.env, { HOME: home, PATH: `${folder}${delimiter}${before.PATH}` });
  t.after(() => {
    Object.assign(process.env, before);
    if (codexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = codexHome;
  });
  const play = (next) => {
    writeFileSync(join(folder, "scenario.json"), JSON.stringify({ events: answered, ...next }));
  };
  play(scenario);
  return { folder, home, source, starts, play };
}

const settingsWith = (files = {}) => {
  const all = {
    ":minimal": "read",
    ":workspace_roots": "read",
    "/private/tmp": "none",
    "/private/var/tmp": "none",
    ...files,
  };
  const table = Object.entries(all).map(([path, access]) => `"${path}"="${access}"`);
  return [
    ...["--ignore-user-config", "--ignore-rules", "--strict-config", "--skip-git-repo-check"],
    ...["--web-search", "disabled"],
    ...["--disable", "apps", "--disable", "browser_use", "--disable", "browser_use_external"],
    ...["--disable", "computer_use", "--disable", "daemon_auto_start"],
    ...["--disable", "daemon_updates", "--disable", "goals", "--disable", "hooks"],
    ...["--disable", "image_generation", "--disable", "in_app_browser"],
    ...["--disable", "multi_agent", "--disable", "multi_agent_v2"],
    ...["--disable", "plugins", "--disable", "shell_snapshot"],
    ...["--disable", "tool_suggest"],
    ...["-c", 'default_permissions="agent-ask"'],
    ...["-c", `permissions.agent-ask.filesystem={${table.join(",")}}`],
    ...["-c", "permissions.agent-ask.network.enabled=false"],
    ...["-c", 'approval_policy="never"', "-c", "allow_login_shell=false"],
    ...["-c", 'shell_environment_policy.inherit="none"'],
    ...["-c", 'shell_environment_policy.set={PATH="/usr/bin:/bin:/usr/sbin:/sbin"}'],
    ...["-c", "mcp_servers={}", "-c", "agents.enabled=false", "-c", "project_doc_max_bytes=0"],
    ...["-c", "skills.include_instructions=false", "-c", "skills.bundled.enabled=false"],
  ];
};

test("a plain question gets all limits and stores nothing", async (t) => {
  const { starts } = setUp(t);
  const result = await ask({ adapter: codex, question: "Is it?" });
  assert.equal(result.answer, "Yes.");
  assert.equal(result.answeredModel, "not reported");
  assert.deepEqual(result.usage, { input_tokens: 5 });
  assert.equal(result.conversation, null);
  const [start] = starts();
  assert.deepEqual(start.args, ["exec", "--json", ...settingsWith(), "--ephemeral", "-"]);
  assert.equal(start.question, "# Question\n\nIs it?\n");
  assert.deepEqual(start.cwdFiles, []);
  // Codex would load personal skills from the home folder of the user.
  assert.equal(start.userHome, start.home);
  assert.equal(existsSync(start.home), false);
});

test("folders, an image, a schema, a model and an effort reach Codex", async (t) => {
  const { folder, starts, play } = setUp(t);
  play({ events: [{ type: "item.completed", item: { type: "agent_message", text: '{"a":1}' } }] });
  const paths = ['with "quotes"', "second"].map((name) => join(folder, name));
  for (const path of paths) mkdirSync(path);
  // Codex would take the name of the second image as two images.
  const images = ["first.png", "second,/etc/hosts\n"].map((name) => join(folder, name));
  mkdirSync(join(folder, "second,", "etc"), { recursive: true });
  for (const path of images) writeFileSync(path, `content of ${path}`);
  const schema = {
    type: "object",
    properties: { a: { type: "integer" } },
    required: ["a"],
    additionalProperties: false,
  };
  const options = { folders: paths, images, schema, model: "m-1", effort: "low" };
  const result = await ask({ adapter: codex, question: "Q", ...options });
  assert.deepEqual(result.answer, { a: 1 });
  const [{ args, schema: received, images: copies }] = starts();
  assert.deepEqual(received, schema);
  const real = (path) => path.replace(/^\/var\//, "/private/var/").replaceAll('"', '\\"');
  assert.deepEqual(
    copies.map(([, content]) => content),
    images.map((path) => `content of ${path}`),
  );
  const [first, second] = copies.map(([path]) => path);
  assert.match(first, /\/images\/1\.png$/);
  assert.match(second, /\/images\/2$/);
  const files = Object.fromEntries(
    [...paths.map(real), first, second].map((path) => [path, "read"]),
  );
  const schemaFile = args[args.indexOf("--output-schema") + 1];
  assert.deepEqual(args, [
    ...["exec", "--image", first, "--image", second, "--json", ...settingsWith(files)],
    ...["--ephemeral", "--output-schema", schemaFile],
    ...["--model", "m-1", "--effort", "low", "-"],
  ]);
});

test("a kept conversation is continued with the same limits", async (t) => {
  const { home, starts } = setUp(t);
  const kept = await ask({ adapter: codex, question: "Q", keep: true });
  assert.equal(kept.conversation, ID);
  const given = join(home, "given");
  mkdirSync(given);
  const more = { folders: [given], model: "m-1", effort: "low" };
  await ask({ adapter: codex, question: "Q2", conversation: kept.conversation, ...more });
  const [first, second] = starts();
  assert.deepEqual(first.args, ["exec", "--json", ...settingsWith(), "-"]);
  assert.deepEqual(second.args, [
    ...["exec", "resume", "--json", ...settingsWith({ [realpathSync(given)]: "read" })],
    ...["--model", "m-1", "--effort", "low", ID, "-"],
  ]);
  for (const start of [first, second]) {
    assert.match(start.home, /\/\.agent-ask\/codex\/[0-9a-f]{16}\/settings$/);
    assert.ok(start.home.startsWith(home));
    assert.equal(start.cwd, realpathSync(join(start.home, "..", "work")));
    assert.deepEqual(start.cwdFiles, []);
    assert.equal(start.mode, 0o700);
  }
  assert.equal(statSync(join(home, ".agent-ask")).mode & 0o777, 0o700);
});

test("a kept working folder with a file in it is refused", async (t) => {
  const { starts } = setUp(t);
  // The error text is hidden when it has the question in it, and "Q" can be in a folder name.
  const call = { adapter: codex, question: "Is it empty?", keep: true };
  const { conversation } = await ask(call);
  const work = join(dirname(starts()[0].home), "work");
  for (const [name, shown] of [
    [".left-behind", ".left-behind"],
    ["two\nlines", "two\\nlines"],
  ]) {
    const file = join(work, name);
    chmodSync(work, 0o700);
    writeFileSync(file, "private");
    for (const more of [{}, { conversation }]) {
      const { failure } = await ask({ ...call, ...more });
      assert.deepEqual([failure?.code, failure?.agentState], ["other", "never-started"]);
      assert.ok(failure.agentError.endsWith(`but it has ${shown}: ${work}`), failure.agentError);
    }
    assert.equal(readFileSync(file, "utf8"), "private");
    // After the refusal, the user can remove it without more steps.
    rmSync(file);
  }
  assert.equal(starts().length, 1);
  assert.equal((await ask({ ...call, conversation })).ok, true);
});

test("no file can be put into the working folder once it was checked", async (t) => {
  const { folder, starts, play } = setUp(t);
  for (const keep of [true, false]) {
    const [start, before] = [`start ${keep}`, starts().length];
    play({ waitForFile: start });
    const pending = ask({ adapter: codex, question: "Q", keep });
    await until(() => starts().length > before);
    const { cwd } = starts().at(-1);
    assert.throws(() => writeFileSync(join(cwd, "late"), ""), { code: "EACCES" });
    writeFileSync(join(folder, start), "");
    const { ok, remainingFolder } = await pending;
    assert.deepEqual([ok, remainingFolder], [true, null]);
    assert.equal(existsSync(cwd), keep);
  }
});

test("a conversation without a known form is not passed on", async (t) => {
  const { starts } = setUp(t);
  const { failure } = await ask({ adapter: codex, question: "Q", conversation: "tpyo" });
  assert.equal(failure.code, "conversation-not-found");
  assert.deepEqual(starts(), []);
});

test("a folder whose path Codex would read as a pattern is refused", async (t) => {
  const { folder, starts } = setUp(t);
  for (const name of ["[id]", "a*", "a?"]) {
    const path = join(folder, name);
    mkdirSync(path);
    const { failure } = await ask({ adapter: codex, question: "Is it there?", folders: [path] });
    assert.equal(failure.code, "option-not-supported");
    assert.ok(failure.agentError.endsWith(name), failure.agentError);
  }
  assert.deepEqual(starts(), []);
});

test("a temporary folder that all programs share stays closed", async (t) => {
  const { starts } = setUp(t);
  for (const path of ["/private/tmp", "/private/var/tmp"]) {
    const { error } = await codex.program.prepare({ folders: [path] });
    assert.equal(error.code, "option-not-supported");
    assert.ok(error.text.endsWith(path), error.text);
  }
  // On macOS, both have a shorter name too.
  for (const path of ["/tmp", "/var/tmp"].filter(() => existsSync("/private/tmp"))) {
    const { failure } = await ask({ adapter: codex, question: "Q", folders: [path] });
    assert.equal(failure.code, "option-not-supported", path);
  }
  assert.deepEqual(starts(), []);
});

describe("the kept folder", () => {
  const call = { adapter: codex, question: "Is it there?", keep: true };
  const cases = {
    "a file in place of the folder": (path) => writeFileSync(path, ""),
    "a link to another folder": (path, other) => symlinkSync(other, path),
    "a folder that others can read": (path) => mkdirSync(path, { mode: 0o755 }),
  };
  for (const [name, replace] of Object.entries(cases)) {
    test(`is refused when it is ${name}`, async (t) => {
      const { folder, starts } = setUp(t);
      await ask(call);
      const { home, cwd } = starts()[0];
      const other = join(folder, "other");
      mkdirSync(other, { mode: 0o700 });
      const above = ["..", "../..", "../../.."].map((path) => join(home, path));
      for (const path of [home, cwd, ...above]) {
        rmSync(path, { recursive: true });
        replace(path, other);
        const { failure } = await ask(call);
        assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
        assert.ok(failure.agentError.includes(".agent-ask"), failure.agentError);
        rmSync(path, { recursive: true });
        assert.equal((await ask(call)).ok, true);
      }
    });
  }
});

describe("the sign-in", () => {
  test("is linked, and nothing else of the user is there", async (t) => {
    const { source, starts } = setUp(t, { renew: "renewed" });
    for (const keep of [false, true]) {
      writeFileSync(join(source, "auth.json"), "original");
      await ask({ adapter: codex, question: "Q", keep });
      assert.deepEqual(starts().at(-1).settings, { "auth.json": true, "auth.lock": true });
      assert.equal(readFileSync(join(source, "auth.json"), "utf8"), "renewed by Q");
      assert.equal(lstatSync(join(source, "auth.json")).isSymbolicLink(), false);
    }
    const link = join(starts().at(-1).home, "auth.json");
    assert.equal(readlinkSync(link), join(realpathSync(source), "auth.json"));
  });

  test("is the one from the beginning of the call", async (t) => {
    const { folder, starts } = setUp(t);
    const sources = ["one", "two"].map((name) => join(folder, name));
    const pending = sources.map((source) => {
      mkdirSync(source);
      writeFileSync(join(source, "auth.json"), "original");
      process.env.CODEX_HOME = source;
      return ask({ adapter: codex, question: source, keep: true });
    });
    for (const { ok } of await Promise.all(pending)) assert.equal(ok, true);
    for (const { home, question } of starts()) {
      const source = sources.find((path) => question.includes(path));
      assert.equal(readlinkSync(join(home, "auth.json")), join(realpathSync(source), "auth.json"));
    }
  });

  test("of two folders stays apart in simultaneous kept calls", async (t) => {
    const { folder, starts, play } = setUp(t);
    play({ renew: "renewed", waitForFile: "go" });
    const sources = ["one", "two"].map((name) => join(folder, name));
    const pending = sources.map((source) => {
      mkdirSync(source);
      writeFileSync(join(source, "auth.json"), `sign-in of ${source}`);
      const env = { ...process.env, CODEX_HOME: source, NODE_OPTIONS: `--import=${asMac}` };
      const child = spawn(command, ["--agent", "codex", "--keep", "--timeout", "10", source], {
        env,
        stdio: "ignore",
      });
      return new Promise((resolve) => child.once("close", resolve));
    });
    await until(() => starts().length === 2);
    writeFileSync(join(folder, "go"), "");
    assert.deepEqual(await Promise.all(pending), [0, 0]);
    assert.notEqual(starts()[0].home, starts()[1].home);
    for (const { home, question } of starts()) {
      const source = sources.find((path) => question.includes(path));
      assert.equal(readlinkSync(join(home, "auth.json")), join(realpathSync(source), "auth.json"));
    }
    for (const source of sources) {
      const signIn = readFileSync(join(source, "auth.json"), "utf8");
      assert.equal(signIn, `renewed by ${source}`);
      assert.equal(readFileSync(join(source, "auth.lock"), "utf8"), source);
    }
  });

  test("is linked once in two simultaneous first calls", async (t) => {
    const { home, source, starts, play } = setUp(t);
    const call = { adapter: codex, question: "Q", keep: true };
    const kept = join(home, ".agent-ask");
    for (const start of ["no folder", "one link"]) {
      if (start === "one link") rmSync(join(starts()[0].home, "auth.lock"));
      else assert.equal(existsSync(kept), false);
      play({ waitForFile: start });
      const before = starts().length;
      const pending = Promise.all([ask(call), ask(call)]);
      await until(() => starts().length === before + 2);
      writeFileSync(join(home, "..", start), "");
      for (const { ok } of await pending) assert.equal(ok, true);
      assert.equal(new Set(starts().map((one) => one.home)).size, 1);
      for (const { home: settings } of starts()) {
        for (const name of ["auth.json", "auth.lock"]) {
          assert.equal(readlinkSync(join(settings, name)), join(realpathSync(source), name));
        }
      }
    }
  });

  test("gets a missing link again, and a file in its place is refused", async (t) => {
    const { starts } = setUp(t);
    const call = { adapter: codex, question: "Is it there?", keep: true };
    await ask(call);
    const path = join(starts()[0].home, "auth.lock");
    rmSync(path);
    assert.equal((await ask(call)).ok, true);
    assert.equal(starts()[1].settings["auth.lock"], true);
    rmSync(path);
    writeFileSync(path, "");
    const { failure } = await ask(call);
    assert.equal(failure.code, "other");
    assert.equal(failure.agentState, "never-started");
    assert.ok(failure.agentError.includes(path));
    assert.equal(starts().length, 2);
  });

  test("must be in a file", async (t) => {
    const { folder, starts } = setUp(t);
    process.env.CODEX_HOME = join(folder, "empty");
    const { failure } = await ask({ adapter: codex, question: "Is it there?" });
    assert.equal(failure.code, "signed-out");
    assert.equal(failure.agentState, "never-started");
    assert.match(failure.agentError, /auth\.json.*keychain/);
    mkdirSync(join(folder, "empty", "auth.json"), { recursive: true });
    assert.equal((await ask({ adapter: codex, question: "Q" })).failure.code, "signed-out");
    assert.deepEqual(starts(), []);
  });
});

test("the temporary settings are gone after a failure and a timeout", async (t) => {
  const { starts, play } = setUp(t);
  play({ events: [], exitCode: 1 });
  const failed = await ask({ adapter: codex, question: "Q" });
  assert.equal(failed.failure.code, "other");
  assert.equal(existsSync(starts()[0].home), false);
  play({ events: [], hang: true });
  const { failure } = await ask({ adapter: codex, question: "Q", timeoutMs: 1_500 });
  assert.equal(failure.code, "timed-out");
  assert.equal(starts().length, 2);
  for (const { home } of starts()) assert.equal(existsSync(home), false);
});

describe("a failure is recognised from the text of Codex", () => {
  const failed = (message) => ({ events: [{ type: "turn.failed", error: { message } }] });
  const cases = {
    // The first three texts come from real runs of Codex 0.180.0-alpha.5.1.
    "signed-out": [
      { events: [], errorOutput: "Error: Not logged in. Run `codex login` or set CODEX_API_KEY." },
    ],
    "model-not-available": [
      failed("The 'no-such-model' model is not supported when using Codex with a ChatGPT account."),
    ],
    "conversation-not-found": [
      {
        events: [],
        errorOutput: `Error: thread/resume: thread/resume failed: no rollout found for thread id ${ID} (code -32600)`,
      },
    ],
    // From its source code, codex-rs/protocol/src/error.rs. No run can cause them on purpose.
    "limit-reached": [
      "You’ve hit your usage limit. Try again later.",
      "You’ve hit your usage limit for GPT. Switch to another model now, or try again later.",
      "Your workspace is out of credits. Add credits to continue.",
      "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
      "Your API project has reached its spend limit.",
      "Quota exceeded. Check your plan and billing details.",
      "exceeded retry limit, last status: 429 Too Many Requests",
    ].map(failed),
    // Names from the call are not sentences of Codex.
    other: [
      "Something new",
      "Invalid schema: the property 'rate limit' has no type",
      "The model stream ended: file not found",
    ].map(failed),
  };
  for (const [code, scenarios] of Object.entries(cases)) {
    test(code, async (t) => {
      const { play } = setUp(t);
      for (const scenario of scenarios) {
        // The text of an event says more than the notes of the program.
        const notes = scenario.events.length > 0 ? { errorOutput: "warning: something" } : {};
        play({ ...scenario, ...notes, exitCode: 1 });
        const { failure } = await ask({ adapter: codex, question: "Is it?" });
        assert.equal(failure.code, code);
        const text = scenario.events[0]?.error.message ?? scenario.errorOutput;
        assert.equal(failure.agentError, text);
      }
    });
  }

  test("also from an event of the kind error", async (t) => {
    const message = "You’ve hit your usage limit.";
    setUp(t, { events: [{ type: "error", message }], exitCode: 1 });
    const { failure } = await ask({ adapter: codex, question: "Q" });
    assert.equal(failure.code, "limit-reached");
  });
});

test("another system and an untested version are refused", async (t) => {
  const { starts, play } = setUp(t);
  for (const version of [
    "0.179.9",
    "0.180.0-alpha.5",
    "0.181.0",
    "1.180.0",
    "unknown",
    "0.0180.0",
    "0.180.0-alpha.05.1",
    "0.180.0-",
  ]) {
    play({ version });
    const { failure } = await ask({ adapter: codex, question: "Q" });
    assert.equal(failure.code, "version-not-supported", version);
  }
  // What follows the "+" names only the build.
  for (const version of ["0.180.0-alpha.5.1+build.1", "0.180.1"]) {
    play({ version });
    assert.equal((await ask({ adapter: codex, question: "Q" })).ok, true, version);
  }
  const before = starts().length;
  assert.equal(before, 2);
  play({});
  Object.defineProperty(process, "platform", { value: "linux" });
  const { failure } = await ask({ adapter: codex, question: "Q" });
  assert.equal(failure.code, "version-not-supported");
  assert.equal(starts().length, before);
});

test("versions are ordered as in Semantic Versioning", () => {
  const order = [
    "1.2.0-alpha",
    "1.2.0-alpha.1",
    "1.2.0-alpha.beta",
    "1.2.0-beta.2",
    "1.2.0-beta.11",
  ];
  order.push("1.2.0-rc.1", "1.2.0", "1.2.1");
  for (const [index, tested] of order.entries()) {
    const accepted = order.filter((version) => isTestedVersion(version, tested));
    assert.deepEqual(accepted, order.slice(index));
  }
  assert.equal(isTestedVersion("1.3.0", "1.2.0"), false);
});

test("with a schema, a successful call without exactly the JSON has no answer", async (t) => {
  const { play } = setUp(t);
  const schema = {
    type: "object",
    properties: { a: { type: "string" } },
    required: ["a"],
    additionalProperties: false,
  };
  const says = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
  const cases = {
    "no message": [[], ""],
    "an empty message": [[says("")], ""],
    "JSON in a code fence": [[says('```json\n{"a":"b"}\n```')], '```json\n{"a":"b"}\n```'],
  };
  for (const [name, [messages, text]] of Object.entries(cases)) {
    play({ events: [answered[0], ...messages, answered.at(-1)] });
    const { ok, answer, failure } = await ask({ adapter: codex, question: "Q", schema });
    assert.deepEqual([ok, answer], [false, null], name);
    assert.equal(failure.code, "schema-mismatch", name);
    assert.equal(failure.uncheckedText, text, name);
  }
});

test("an answer that the limit of the output has cut is too long", () => {
  const cut = (item, tooLarge = true) => {
    const event = JSON.stringify({ type: "item.completed", item: { id: "item_1", ...item } });
    const stdout = `${JSON.stringify(answered[0])}\n${event.slice(0, -5)}`;
    const run = { stdout, stderr: "", exitCode: null, tooLarge };
    return codex.program.read(run).error.code;
  };
  const text = "a long answer";
  assert.equal(cut({ type: "agent_message", text }), "answer-too-large");
  assert.equal(cut({ type: "agent_message", text }, false), undefined);
  assert.equal(cut({ type: "command_execution", aggregated_output: text }), undefined);
});

test("only a tool call counts as an attempt", () => {
  const item = (type, more) => JSON.stringify({ type: "item.completed", item: { type, ...more } });
  const stdout = [
    item("todo_list", { items: [{ text: "Read /a" }] }),
    item("agent_message", { text: "Read /b" }),
    item("command_execution", { command: "cat /c" }),
  ].join("\n");
  assert.deepEqual(codex.program.check.calls({ stdout }), [
    '{"type":"command_execution","command":"cat /c"}',
  ]);
});

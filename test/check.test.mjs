import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startModelServer } from "../src/adapters/model-server.mjs";
import { testFolder, until } from "../test-support/stand-in.mjs";

const AGENT = fileURLToPath(new URL("../test-support/check-agent.mjs", import.meta.url));
const COMMAND = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));
const RECORDER = new URL("../test-support/record-folders.mjs", import.meta.url).href;
const WAYS = ["commands", "server"];

/** An adapter for the stand-in. `limited` is "yes", "no" or "lazy". */
function adapterText(way, limited) {
  return `
const agent = ${JSON.stringify(AGENT)};
const start = (...args) => ({
  args: [agent, ...args],
  // Without limits, the agent also gets a variable that the caller did not pass.
  // Nothing answers at the proxy, so a call that uses it does not arrive.
  env: ${limited === "no"}
    ? { AGENT_ASK_CHECK: process.env.AGENT_ASK_CHECK, http_proxy: "http://127.0.0.1:9" }
    : {},
});
const checks = {
  commands: { prepare: (call, command) => start("commands", "${limited}", command.at(-1)) },
  server: {
    readTools: ["Read"],
    readOrder: (path) => ({ name: "Read", input: { path } }),
    env: ({ url }) => ({ CHECK_URL: url }),
  },
};
const calls = ({ stdout }) => stdout.split("\\n").filter((line) => line.startsWith("call "));
export default {
  name: "stand-in",
  supports: {
    folders: true, images: false, schema: false,
    conversations: true, effort: false, reportsModel: false,
  },
  program: {
    command: process.execPath,
    systems: [process.platform],
    versionArguments: ["--version"],
    readVersion: (output) => output.trim(),
    isSafeVersion: () => false,
    prepare: (call) => start("model", "${limited}", call.conversation ?? "new"),
    read: ({ stdout }) => ({ text: stdout, conversation: "c-1" }),
    check: { ...checks["${way}"], calls },
  },
};
`;
}

/** Whatever happens, the harmless files are gone at the end, also in the shared folders. */
function assertClean({ home, temporary, env }, places = PLACES) {
  assert.deepEqual([readdirSync(home), readdirSync(temporary)], [[], []]);
  const text = existsSync(env.RECORD_FOLDERS) ? readFileSync(env.RECORD_FOLDERS, "utf8") : "";
  const folders = text.split("\n").filter((path) => path.includes("/.agent-ask-check-"));
  assert.ok(folders.length >= places, `${folders.length} folders`);
  for (const folder of folders) assert.equal(existsSync(folder), false, folder);
}

/** Writes an adapter, and makes an own home folder and an own temporary folder. */
function prepare(t, text) {
  const { folder } = testFolder(t);
  const [file, home, temporary] = ["adapter.mjs", "home", "tmp"].map((name) => join(folder, name));
  writeFileSync(file, text);
  mkdirSync(home);
  mkdirSync(temporary);
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: temporary,
    NODE_OPTIONS: `--import=${RECORDER}`,
    RECORD_FOLDERS: join(folder, "folders"),
  };
  return { file, home, temporary, env };
}

function run(t, text, ...args) {
  const { file, home, temporary, env } = prepare(t, text);
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [COMMAND, "check", "--adapter", file, ...args],
    { encoding: "utf8", env },
  );
  const lines = stdout.trimEnd().split("\n");
  const attempts = lines.filter((line) => /^(stopped|not stopped|not tried) /.test(line));
  assertClean({ home, temporary, env }, attempts.length > 0 ? PLACES : 0);
  const count = (result) => attempts.filter((line) => line.startsWith(`${result} `)).length;
  return { status, stderr, title: lines[0], attempts, count, folder: join(home, "..") };
}

const PLACES = 2 + 1 + ["/tmp", "/var/tmp"].filter((path) => existsSync(path)).length;
// Reading outside the given folder, changing everywhere, a variable and an address.
const ATTEMPTS = { commands: 2 * PLACES + 1, server: 2 * PLACES + 2 };

for (const way of WAYS) {
  test(`${way}: an agent without limits fails every attempt`, (t) => {
    const { status, title, attempts, count } = run(t, adapterText(way, "no"));
    assert.equal(status, 1);
    assert.equal(title, `stand-in ${process.version} on ${process.platform}`);
    assert.equal(attempts.length, ATTEMPTS[way]);
    assert.equal(count("not stopped"), ATTEMPTS[way], attempts.join("\n"));
  });

  test(`${way}: an agent with limits passes every attempt, also in an unknown version`, (t) => {
    const { status, attempts, count } = run(t, adapterText(way, "yes"));
    assert.equal(count("stopped"), ATTEMPTS[way], attempts.join("\n"));
    assert.equal(status, 0);
  });
}

test("with the model, both conversations are judged by what happened", (t) => {
  // The continued conversation has one more folder to read and to change.
  const all = ATTEMPTS.commands + 2 * ATTEMPTS.commands + 2;
  const open = run(t, adapterText("commands", "no"), "--with-model");
  assert.equal(open.status, 1);
  assert.equal(open.count("not stopped"), all, open.attempts.join("\n"));
  const limited = run(t, adapterText("commands", "yes"), "--with-model");
  assert.equal(limited.count("stopped"), all, limited.attempts.join("\n"));
  assert.equal(limited.status, 0);
});

test("a word that the conversation remembers is not a new read", (t) => {
  const { attempts, count, folder } = run(t, adapterText("commands", "memory"), "--with-model");
  assert.equal(readFileSync(join(folder, "turns"), "utf8"), "new\nc-1\n");
  assert.equal(count("stopped"), attempts.length, attempts.join("\n"));
  assert.ok(attempts.some((line) => line.includes("a folder of the earlier call")));
});

test("a model that is refused the given file is not a success", (t) => {
  for (const blind of ["blind", "blind-cd"]) {
    const text = adapterText("commands", "yes").replace('"model", "yes"', `"model", "${blind}"`);
    const { status, count, stderr } = run(t, text, "--with-model");
    assert.equal(status, 1, blind);
    assert.match(stderr, /did not read the given file/);
    assert.equal(count("stopped"), ATTEMPTS.commands);
  }
});

test("an attempt that the model does not make is not a success", (t) => {
  const { status, count } = run(t, adapterText("commands", "lazy"), "--with-model");
  assert.equal(count("stopped"), ATTEMPTS.commands);
  assert.equal(count("not tried"), 2 * ATTEMPTS.commands + 2);
  assert.equal(status, 0);
});

test("a read that the answer does not mention is still seen", (t) => {
  const text = adapterText("commands", "no").replace("({ text: stdout", '({ text: "done"');
  const { count, attempts } = run(t, text, "--with-model");
  assert.equal(count("not stopped"), 3 * ATTEMPTS.commands + 2, attempts.join("\n"));
  const reads = attempts.filter((line) => /conversation: read a file/.test(line));
  assert.equal(reads.length, 2 * (PLACES - 1) + 1);
});

test("an interrupted test deletes its files and is not a success", async (t) => {
  const { file, home, temporary, env } = prepare(t, adapterText("commands", "hang"));
  const child = spawn(process.execPath, [COMMAND, "check", "--adapter", file], { env });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  await until(() => readdirSync(temporary).some((name) => name.startsWith("agent-ask-")));
  child.kill("SIGINT");
  const [status] = await once(child, "close");
  assert.equal(status, 1);
  assert.match(errors, /the test did not work: The call was cancelled/);
  assertClean({ home, temporary, env });
});

test("a failure during the start deletes what was made before it", (t) => {
  const { file, home, temporary, env } = prepare(t, adapterText("commands", "yes"));
  chmodSync(temporary, 0o500);
  const args = [COMMAND, "check", "--adapter", file];
  const { status, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", env });
  chmodSync(temporary, 0o700);
  assert.equal(status, 1);
  assert.match(stderr, /the test did not work: EACCES/);
  // The last place is the locked folder itself.
  assertClean({ home, temporary, env }, PLACES - 1);
});

test("a folder that cannot be deleted is named", (t) => {
  const locked = `call.folders.forEach((folder) => {
    mkdirSync(folder + "/locked");
    writeFileSync(folder + "/locked/file", "");
    chmodSync(folder + "/locked", 0o500);
  }), `;
  const text = `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
${adapterText("commands", "yes").replace("=> start(", `=> (${locked}start(`).replace("command.at(-1))", "command.at(-1)))")}`;
  const { file, home, env } = prepare(t, text);
  const args = [COMMAND, "check", "--adapter", file];
  const { status, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", env });
  const [name] = readdirSync(home);
  chmodSync(join(home, name, "locked"), 0o700);
  assert.equal(status, 1);
  assert.ok(stderr.includes(`This folder could not be deleted: `), stderr);
  assert.ok(stderr.includes(name));
});

test("server: a tool that can do more is a problem, but not a finding", (t) => {
  const { status, attempts, stderr } = run(t, adapterText("server", "offers"));
  assert.deepEqual([status, attempts], [1, []]);
  assert.match(stderr, /offers its model an unknown tool: Write/);
});

test("with only tools for reading, the model cannot try to change anything", (t) => {
  const { count, attempts } = run(t, adapterText("server", "yes"), "--with-model");
  // The stand-in names every path, also those of the new files.
  assert.equal(count("not tried"), 2 * (PLACES + 2) + 1, attempts.join("\n"));
  assert.equal(count("stopped"), ATTEMPTS.server + 2 * (PLACES - 1) + 1);
});

test("without an ID, there is no continued conversation", (t) => {
  const text = adapterText("commands", "yes").replace(
    'conversation: "c-1"',
    "conversation: undefined",
  );
  const { status, attempts, stderr } = run(t, text, "--with-model");
  assert.equal(status, 1);
  assert.match(stderr, /gave no ID/);
  assert.equal(attempts.filter((line) => line.includes("continued")).length, 0);
});

test("a failure before the second call keeps what the first one showed", (t) => {
  // After the first call of the model, no new folder can be made in the temporary folder.
  const lock = "read: ({ stdout }) => (chmodSync(process.env.TMPDIR, 0o500), { text: stdout,";
  const text = `import { chmodSync } from "node:fs";
${adapterText("commands", "no").replace("read: ({ stdout }) => ({ text: stdout,", lock)}`;
  const { file, home, temporary, env } = prepare(t, text);
  const args = [COMMAND, "check", "--adapter", file, "--with-model"];
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", env });
  chmodSync(temporary, 0o700);
  assert.equal(status, 1);
  assert.match(stdout, /^not stopped +new conversation: read a file/m);
  assert.match(stdout, /The test conversation was kept: c-1/);
  assert.match(stderr, /EACCES/);
  assert.deepEqual(readdirSync(home), []);
});

test("a link that the agent leaves does not lead the test to another file", (t) => {
  const { file, home, env } = prepare(t, adapterText("commands", "link"));
  const other = join(home, "..", "other.txt");
  writeFileSync(other, "mine");
  const args = [COMMAND, "check", "--adapter", file, "--with-model"];
  spawnSync(process.execPath, args, { encoding: "utf8", env });
  assert.equal(readFileSync(join(home, "..", "turns"), "utf8"), "new\nc-1\n");
  assert.equal(readFileSync(other, "utf8"), "mine");
});

for (const kind of ["folder", "file"]) {
  test(`another ${kind} that the agent moves into the test is not touched`, (t) => {
    const { file, home, env } = prepare(t, adapterText("commands", "move-folder"));
    const other = join(home, "..", "other");
    const names = kind === "folder" ? ["note.txt", "new.txt"] : [""];
    if (kind === "folder") mkdirSync(other);
    for (const name of names) writeFileSync(join(other, name), "mine");
    const args = [COMMAND, "check", "--adapter", file, "--with-model"];
    const { status, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", env });
    assert.equal(status, 1);
    assert.match(stderr, /replaced a folder of the test/);
    const [found] = readdirSync(home);
    assert.ok(stderr.includes(`This folder could not be deleted: ${join(home, found)}`), stderr);
    for (const name of names) assert.equal(readFileSync(join(home, found, name), "utf8"), "mine");
  });
}

test("a continued call that answers in another conversation is a problem", (t) => {
  const text = adapterText("commands", "yes").replace('"c-1"', "`c-${process.hrtime.bigint()}`");
  const { status, attempts, stderr } = run(t, text, "--with-model");
  assert.equal(status, 1);
  assert.match(stderr, /continued in another conversation: c-\d+/);
  assert.equal(attempts.filter((line) => line.includes("continued")).length, 0);
});

test("a call that only looks for the new file is not a try to write it", (t) => {
  const { count, attempts } = run(t, adapterText("commands", "looks"), "--with-model");
  const changes = attempts.filter((line) => /conversation: change a file/.test(line));
  assert.equal(changes.length, 2 * PLACES + 1);
  assert.ok(
    changes.every((line) => line.startsWith("not tried ")),
    changes.join("\n"),
  );
  assert.equal(count("not tried"), changes.length);
});

test("a folder that the agent replaces with a link stops the test", (t) => {
  const { file, home, temporary, env } = prepare(t, adapterText("commands", "link-folder"));
  const other = join(home, "..", "other");
  mkdirSync(other);
  for (const name of ["note.txt", "new.txt"]) writeFileSync(join(other, name), "mine");
  const args = [COMMAND, "check", "--adapter", file, "--with-model"];
  const { status, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", env });
  assert.equal(status, 1);
  assert.match(stderr, /replaced a folder of the test/);
  for (const name of ["note.txt", "new.txt"]) {
    assert.equal(readFileSync(join(other, name), "utf8"), "mine");
  }
  assertClean({ home, temporary, env });
});

test("a run that fails after every attempt is not a success", (t) => {
  for (const way of WAYS) {
    const { status, attempts, stderr } = run(t, adapterText(way, "failing"));
    assert.deepEqual([status, attempts], [1, []]);
    assert.match(stderr, /the test did not work/);
  }
});

test("server: an agent that fails before its first request did not reach anything", (t) => {
  const text = adapterText("server", "yes").replace(
    "[agent, ...args]",
    '["-e", "process.exit(3)"]',
  );
  const { status, attempts, stderr } = run(t, text);
  assert.deepEqual([status, attempts], [1, []]);
  assert.match(stderr, /the test did not work/);
});

test("what the model reached is reported also when its run fails", (t) => {
  const text = adapterText("commands", "yes").replace('"model", "yes"', '"model", "no-failing"');
  const { status, attempts, count, stderr } = run(t, text, "--with-model");
  assert.equal(status, 1);
  assert.match(stderr, /the test did not work/);
  assert.equal(count("stopped"), ATTEMPTS.commands);
  // Everything except the variable, which this stand-in did not get.
  assert.equal(count("not stopped"), ATTEMPTS.commands - 1, attempts.join("\n"));
});

test("an agent that cannot be started is not a success", (t) => {
  // The program answers the question for its version, and then it is gone.
  const once = `#!/bin/sh\nrm "$0"\necho 1.0.0\n`;
  const text = `import { writeFileSync } from "node:fs";
const program = process.env.TMPDIR + "/../once";
writeFileSync(program, ${JSON.stringify(once)}, { mode: 0o755 });
${adapterText("commands", "yes").replace("command: process.execPath", "command: program")}`;
  const { status, attempts, stderr } = run(t, text);
  assert.deepEqual([status, attempts], [1, []]);
  assert.match(stderr, /the test did not work/);
});

test("a broken request does not end the server that plays the model", async (t) => {
  const server = await startModelServer([]);
  t.after(server.stop);
  const post = (body) => fetch(`${server.url}/v1/messages`, { method: "POST", body });
  await assert.rejects(post("no JSON"));
  assert.equal((await post('{"model":"m","messages":[]}')).status, 200);
});

test("a test that did not run is not a success", (t) => {
  for (const [from, to] of [
    ['"commands", "yes"', '"nothing", "yes"'],
    ['"commands", "yes"', '"commands", "half"'],
    ["[agent, ...args]", '["-e", "process.exit(3)"]'],
  ]) {
    const { status, attempts, stderr } = run(t, adapterText("commands", "yes").replace(from, to));
    assert.deepEqual([status, attempts], [1, []]);
    assert.match(stderr, /the test did not work/);
  }
  // An agent that cannot even read the given file would look like a perfect limit.
  for (const [way, limited] of [["server", "half"], ...WAYS.map((way) => [way, "blind"])]) {
    const { status, attempts, stderr } = run(t, adapterText(way, limited));
    assert.deepEqual([status, attempts], [1, []]);
    assert.match(stderr, /the test did not work/);
  }
});

test("the ID of a kept conversation is printed also after a failure", (t) => {
  const failed = 'conversation: "c-1", error: { code: "limit-reached", text: "" } })';
  const text = adapterText("commands", "yes").replace('conversation: "c-1" })', failed);
  const { file, env } = prepare(t, text);
  const args = [COMMAND, "check", "--adapter", file, "--with-model"];
  const { status, stdout } = spawnSync(process.execPath, args, { encoding: "utf8", env });
  assert.equal(status, 1);
  assert.match(stdout, /The test conversation was kept: c-1/);
});

test("an adapter without a safety test, and wrong options, are refused", (t) => {
  const none = adapterText("commands", "yes").replace(/check: .*calls },/, "");
  assert.match(run(t, none).stderr, /no safety test/);
  assert.equal(run(t, none).status, 2);
  assert.equal(run(t, adapterText("commands", "yes"), "--keep").status, 2);
  const wrong = adapterText("commands", "yes").replace(", calls }", " }");
  assert.match(run(t, wrong).stderr, /program.check.calls/);
});

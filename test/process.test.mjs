import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ask } from "../src/index.mjs";
import { runProgram } from "../src/process.mjs";
import { isAlive, standInAdapter, testFolder, until } from "../test-support/stand-in.mjs";

const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));
const LIMIT_MS = 10_000;

function assertAllEnded({ pid, child }) {
  assert.equal(isAlive(pid), false, "the agent is still running");
  assert.equal(isAlive(child), false, "the child is still running");
}

// The escaped child has left the group, has lost its parent and ignores the
// first request to end. See the helper.
describe("the end of the agent and of its escaped child", { concurrency: true }, () => {
  test("after an answer, also while the child holds the output open", async (t) => {
    const { folder, record, starts } = testFolder(t);
    const endFile = join(folder, "end");
    const adapter = standInAdapter({ record, endFile, escape: "holds-output", output: "yes" });
    const result = await ask({ adapter, question: "Q" });
    assert.equal(result.answer, "yes");
    assert.deepEqual(result.remainingProcesses, []);
    assert.ok(Date.now() - Number(readFileSync(endFile, "utf8")) < LIMIT_MS);
    assertAllEnded(starts()[0]);
  });

  test("after a timeout", async (t) => {
    const { record, starts } = testFolder(t);
    const adapter = standInAdapter({ record, escape: true, hang: true });
    const begin = Date.now();
    const result = await ask({ adapter, question: "Q", timeoutMs: 5_000 });
    assert.ok(Date.now() - begin < 5_000 + LIMIT_MS);
    assert.equal(result.failure.code, "timed-out");
    assert.equal(result.failure.agentState, "stopped");
    assert.deepEqual(result.remainingProcesses, []);
    assertAllEnded(starts()[0]);
  });

  test("after a cancellation through the signal", async (t) => {
    const { record, starts } = testFolder(t);
    const adapter = standInAdapter({ record, escape: true, hang: true });
    const control = new AbortController();
    const pending = ask({ adapter, question: "Q", signal: control.signal });
    const [start] = await until(() => starts().length > 0 && starts());
    const begin = Date.now();
    control.abort();
    const result = await pending;
    assert.ok(Date.now() - begin < LIMIT_MS);
    assert.equal(result.failure.code, "cancelled");
    assert.deepEqual(result.remainingProcesses, []);
    assertAllEnded(start);
  });

  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    test(`after ${name} to the command`, async (t) => {
      // Nothing stays when the test fails. This reads the record before the folder is deleted.
      let child;
      let open = () => [];
      t.after(() => {
        child?.kill("SIGKILL");
        for (const pid of open()) if (isStandIn(pid)) process.kill(pid, "SIGKILL");
      });
      const { folder, record, starts } = testFolder(t);
      // The number of an ended process can belong to another one: look at its arguments.
      const isStandIn = (pid) =>
        spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
          encoding: "utf8",
        }).stdout.includes(record);
      open = () => starts().flatMap((start) => [start.pid, start.child]);
      const scenario = JSON.stringify({ record, escape: true, hang: true });
      const helper = new URL("../test-support/stand-in.mjs", import.meta.url).href;
      const adapterFile = join(folder, "adapter.mjs");
      writeFileSync(
        adapterFile,
        `import { standInAdapter } from ${JSON.stringify(helper)};\nexport default standInAdapter(${scenario});\n`,
      );
      child = spawn(command, ["--adapter", adapterFile, "Q"], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let errorOutput = "";
      child.stderr.on("data", (data) => (errorOutput += data));
      const closed = new Promise((resolve) => child.once("close", resolve));
      const [start] = await until(() => starts().length > 0 && starts());
      const begin = Date.now();
      child.kill(name);
      const late = wait(2 * LIMIT_MS, "too late", { ref: false });
      assert.equal(await Promise.race([closed, late]), 1);
      assert.ok(Date.now() - begin < LIMIT_MS);
      assert.equal(errorOutput, "agent-ask: cancelled: The call was cancelled.\n");
      assertAllEnded(start);
      open = () => [];
    });
  }
});

describe("the search for the version", { concurrency: true }, () => {
  // Writes its number to a file and never answers.
  const hanging = (folder, record) => {
    const file = join(folder, "pid");
    const code = `process.stdin.on("data", (data) => fs.appendFileSync(${JSON.stringify(`${file}.input`)}, data));
      fs.writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`;
    return {
      input: () => existsSync(`${file}.input`),
      adapter: standInAdapter({ record }, { versionArguments: ["-e", code] }),
      pid: () => (existsSync(file) ? Number(readFileSync(file, "utf8")) : null),
    };
  };

  test("ends with the time of the call", async (t) => {
    const { folder, record, wasStarted } = testFolder(t);
    const { adapter, pid, input } = hanging(folder, record);
    const begin = Date.now();
    const result = await ask({ adapter, question: "Q", timeoutMs: 2_000 });
    assert.ok(Date.now() - begin < 2_000 + LIMIT_MS);
    assert.ok(pid());
    assert.equal(isAlive(pid()), false);
    assert.equal(result.failure.code, "timed-out");
    assert.equal(result.failure.agentState, "never-started");
    assert.equal(wasStarted(), false);
    assert.equal(input(), false);
  });

  test("ends with a cancellation", async (t) => {
    const { folder, record, wasStarted } = testFolder(t);
    const { adapter, pid, input } = hanging(folder, record);
    const control = new AbortController();
    const pending = ask({ adapter, question: "Q", signal: control.signal });
    await until(pid);
    const begin = Date.now();
    control.abort();
    const result = await pending;
    assert.ok(Date.now() - begin < LIMIT_MS);
    assert.equal(isAlive(pid()), false);
    assert.equal(result.failure.code, "cancelled");
    assert.equal(result.failure.agentState, "never-started");
    assert.equal(wasStarted(), false);
    assert.equal(input(), false);
  });

  test("does not start with an aborted signal", async (t) => {
    const { folder, record, wasStarted } = testFolder(t);
    const { adapter, pid } = hanging(folder, record);
    const result = await ask({ adapter, question: "Q", signal: AbortSignal.abort() });
    assert.equal(result.failure.code, "cancelled");
    assert.equal(pid(), null);
    assert.equal(wasStarted(), false);
  });
});

test("the looks at the processes go on while the output ends", async (t) => {
  const { folder } = testFolder(t);
  const file = join(folder, "pid");
  const { execFile } = childProcess;
  const { kill } = process;
  let isAsked = false;
  let looks = 0;
  t.mock.method(process, "kill", (pid, name) => {
    isAsked ||= Boolean(name);
    return kill.call(process, pid, name);
  });
  t.mock.method(childProcess, "execFile", (...args) => {
    const pid = existsSync(file) && Number(readFileSync(file, "utf8"));
    if (pid && !isAsked) {
      try {
        kill.call(process, pid, 0);
      } catch {
        looks++;
      }
    }
    return execFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  // The child goes on writing after the end of the agent.
  const child = `setInterval(() => process.stdout.write("."), 10)`;
  const agent = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}],
      { stdio: ["ignore", "inherit", "inherit"] });
    require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid));
    setTimeout(() => process.exit(), 500);`;
  const adapter = standInAdapter({}, { prepare: () => ({ args: ["-e", agent] }) });
  adapter.program.read = () => ({ text: "a" });
  assert.equal((await ask({ adapter, question: "Q" })).ok, true);
  // One of them belongs to the end of the family.
  assert.ok(looks >= 2, `${looks} looks`);
});

test("a later error of an async onStart also ends the call", async (t) => {
  const { record, starts } = testFolder(t);
  const mistake = new Error("a mistake of the caller");
  const onStart = async () => {
    await until(() => starts().length > 0);
    throw mistake;
  };
  const adapter = standInAdapter({ record, hang: true });
  const options = { question: "Q", onStart, timeoutMs: 30_000 };
  await assert.rejects(ask({ adapter, ...options }), mistake);
  assert.equal(isAlive(starts()[0].pid), false);

  let wasStopped = false;
  const request = (call, signal) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => {
        wasStopped = true;
        resolve({ text: "" });
      }),
    );
  const remote = { name: "a", supports: adapter.supports, request };
  await assert.rejects(ask({ adapter: remote, ...options }), mistake);
  assert.equal(wasStopped, true);
});

test("a call does not wait for the promise of onStart, and ignores a later error", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, output: "a" });
  let fail;
  for (const onStart of [
    () => new Promise(() => {}),
    () => new Promise((_, reject) => (fail = () => reject(new Error("too late")))),
  ]) {
    const { ok, answer } = await ask({ adapter, question: "Q", onStart });
    assert.deepEqual([ok, answer], [true, "a"]);
  }
  // A failure that nobody handles would fail this test.
  fail();
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("an error of the caller in onStart ends the agent before the caller gets it", async (t) => {
  const { folder, record } = testFolder(t);
  const startFile = join(folder, "start");
  const mistake = new Error("a mistake of the caller");
  const onStart = () => {
    // This holds the deadline of the call too, so it needs an end of its own.
    const end = Date.now() + 20_000;
    while (Date.now() < end && !(existsSync(startFile) && readFileSync(startFile, "utf8")));
    throw mistake;
  };
  const adapter = standInAdapter({ record, startFile, hang: true });
  await assert.rejects(ask({ adapter, question: "Q", onStart }), mistake);
  assert.equal(isAlive(Number(readFileSync(startFile, "utf8"))), false);
});

test("the program that was checked is the one that is asked", async (t) => {
  const { folder } = testFolder(t);
  const [checked, other] = ["checked", "other"].map((name) => {
    const path = join(folder, name);
    mkdirSync(path);
    writeFileSync(join(path, "some-agent"), `#!/bin/sh\necho "${name}"\n`, { mode: 0o755 });
    return path;
  });
  const path = process.env.PATH;
  process.env.PATH = `${checked}:${path}`;
  t.after(() => (process.env.PATH = path));
  const adapter = standInAdapter(
    {},
    {
      command: "some-agent",
      readVersion: () => "1.0.0",
      prepare: () => ({ args: [], env: { PATH: `${other}:${path}` } }),
    },
  );
  assert.equal((await ask({ adapter, question: "Q" })).answer, "checked\n");
});

test("a program that is replaced after its version was read is not asked", async (t) => {
  const { folder } = testFolder(t);
  const command = join(folder, "some-agent");
  const write = (text) => writeFileSync(command, `#!/bin/sh\necho "${text}"\n`, { mode: 0o755 });
  write("old");
  const prepare = () => {
    write("a new one");
    return { args: [] };
  };
  const adapter = standInAdapter({}, { command, readVersion: () => "1.0.0", prepare });
  const { failure } = await ask({ adapter, question: "Q" });
  assert.equal(failure.code, "version-not-supported");
  assert.equal(failure.agentState, "never-started");
});

test("what a child writes after the end of the agent is not in the answer", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record, lateChild: true, output: "yes" });
  const { answer, remainingProcesses } = await ask({ adapter, question: "Q" });
  assert.equal(answer, "yes");
  assert.deepEqual(remainingProcesses, []);
});

test("the private folder is gone after an answer and after a failure", async (t) => {
  const { record, starts } = testFolder(t);
  const before = new Set(readdirSync(tmpdir()));
  for (const exitCode of [0, 1]) {
    const result = await ask({
      adapter: standInAdapter({ record, output: "a", exitCode }),
      question: "Q",
    });
    assert.equal(result.remainingFolder, null);
  }
  const names = starts().map(({ cwd }) => cwd.split("/").at(-1));
  assert.equal(new Set(names).size, 2);
  for (const name of names) {
    assert.match(name, /^agent-ask-/);
    assert.equal(before.has(name), false);
    assert.equal(readdirSync(tmpdir()).includes(name), false);
  }
});

// The administrator can delete every folder.
const skip = process.getuid() === 0;

test("a private folder that cannot be deleted is reported", { skip }, async (t) => {
  const { record } = testFolder(t);
  let locked;
  const adapter = standInAdapter({ record, output: "a" });
  const { prepare } = adapter.program;
  adapter.program.prepare = (call) => {
    locked = join(call.privateFolder, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o500);
    return prepare(call);
  };
  const result = await ask({ adapter, question: "Q" });
  chmodSync(locked, 0o700);
  t.after(() =>
    import("node:fs").then(({ rmSync }) => rmSync(result.remainingFolder, { recursive: true })),
  );
  assert.equal(result.ok, true);
  assert.equal(locked, join(result.remainingFolder, "locked"));
});

test("the path of a folder stays also when a short question occurs in it", { skip }, async (t) => {
  const { record } = testFolder(t);
  let locked;
  const errorOutput = "[limit-reached] see /help";
  const adapter = standInAdapter({ record, output: "", errorOutput, exitCode: 1 });
  const { prepare } = adapter.program;
  adapter.program.prepare = (call) => {
    locked = join(call.privateFolder, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o500);
    return prepare(call);
  };
  const { failure, remainingFolder } = await ask({ adapter, question: "/" });
  chmodSync(locked, 0o700);
  t.after(() =>
    import("node:fs").then(({ rmSync }) => rmSync(remainingFolder, { recursive: true })),
  );
  assert.deepEqual([failure.code, failure.agentError], ["limit-reached", ""]);
  assert.equal(locked, join(remainingFolder, "locked"));
});

test("output over the limit is noticed also when it arrives after the end", async () => {
  const start = () =>
    runProgram({
      command: "/bin/sh",
      args: ["-c", "/usr/bin/printf '%05000d' 0"],
      cwd: process.cwd(),
      env: {},
      input: "",
      deadline: performance.now() + 10_000,
      outputLimit: 1_000,
    });
  const runs = await Promise.all(Array.from({ length: 8 }, start));
  assert.deepEqual(
    runs.map(({ tooLarge }) => tooLarge),
    Array(8).fill(true),
  );
});

test("a complete last line at the limit of the error output is kept", async () => {
  const limit = 1024 * 1024;
  const run = async (code) => {
    const { stderr } = await runProgram({
      command: process.execPath,
      args: ["-e", `process.stderr.write(${code})`],
      cwd: process.cwd(),
      env: {},
      input: "",
      deadline: performance.now() + 10_000,
      outputLimit: 3 * limit,
    });
    return stderr.trim();
  };
  const spaces = limit - "the reason".length;
  const cases = [
    [`"earlier\\nthe reason" + " ".repeat(${spaces})`, "the reason"],
    [`"earlier\\nthe reason" + " ".repeat(${spaces + 1})`, ""],
    // Each usual end of a line counts.
    ...["\\n", "\\r\\n", "\\r"].map((end) => [
      `"e".repeat(${limit}) + "${end}the reason"`,
      "the reason",
    ]),
  ];
  const lines = await Promise.all(cases.map(([code]) => run(code)));
  assert.deepEqual(
    lines,
    cases.map(([, line]) => line),
  );
});

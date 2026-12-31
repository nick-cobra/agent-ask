import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ask } from "../src/index.mjs";
import { isAlive, standInAdapter, testFolder, until } from "../test-support/stand-in.mjs";

// These tests have a file of their own, because they change process.kill for the whole
// test process. The agent then behaves like a program that the system cannot end.
test("a process that cannot be ended is reported in time", async (t) => {
  const { record, starts } = testFolder(t);
  const sent = [];
  let fail;
  const onStart = () => {
    t.mock.method(process, "kill", (pid, name) => name && sent.push(name));
    return new Promise((_, reject) => (fail = () => reject(new Error("too late"))));
  };

  const adapter = standInAdapter({ record, hang: true });
  const begin = Date.now();
  const result = await ask({ adapter, question: "Q", onStart, timeoutMs: 5_000 });
  assert.ok(Date.now() - begin < 5_000 + 10_000);
  // An error of the caller after the return changes nothing, also when a process remains.
  fail();

  const [{ pid }] = starts();
  t.mock.restoreAll();
  assert.ok(isAlive(pid));
  process.kill(pid, "SIGKILL");
  assert.equal(result.failure.code, "timed-out");
  assert.equal(result.failure.agentState, "stopped");
  assert.deepEqual(result.remainingProcesses, [pid]);
  assert.equal(sent[0], "SIGTERM");
  assert.ok(sent.includes("SIGKILL"));
});

// The version of the agent, and a child in its group that stays.
const versionWithChild = (childFile) => `
  const child = require("node:child_process").spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  require("node:fs").writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
  child.unref();
  console.log("stand-in 1.0.0");`;

test("a process of the search for the version is reported in every result", async (t) => {
  // A look at a process still works.
  const { kill } = process;
  t.mock.method(process, "kill", (pid, name) => name || kill.call(process, pid, 0));
  // Each look has a limit that Node.js accepts, also the shorter ones in the last seconds.
  const { execFile } = childProcess;
  const limits = [];
  t.mock.method(childProcess, "execFile", (...args) => {
    limits.push(args[2].timeout);
    return execFile(...args);
  });
  syncBuiltinESMExports();
  const refusal = { error: { text: "no" } };
  const cases = {
    answer: [{}, null],
    "early refusal": [{ prepare: () => refusal }, "other"],
    "unknown version": [{ isSafeVersion: () => false }, "version-not-supported"],
  };
  const check = async ([program, code], index) => {
    const { folder, record } = testFolder(t);
    const childFile = join(folder, "child");
    const versionArguments = ["-e", versionWithChild(childFile)];
    const adapter = standInAdapter({ record, output: "a" }, { versionArguments, ...program });
    const { failure, remainingProcesses } = await ask({ adapter, question: `Q${index}` });
    const child = Number(readFileSync(childFile, "utf8"));
    return { code, failure, remainingProcesses, child };
  };
  const results = await Promise.all(Object.values(cases).map(check));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.ok(limits.some((limit) => limit < 1_000));
  assert.ok(limits.every((limit) => Number.isInteger(limit) && limit >= 250));
  for (const { child } of results) process.kill(child, "SIGKILL");
  for (const { code, failure, remainingProcesses, child } of results) {
    assert.equal(failure?.code ?? null, code);
    assert.deepEqual(remainingProcesses, [child]);
  }
});

test("a process of the search for the version that has ended is not reported", async (t) => {
  const { kill } = process;
  t.mock.method(process, "kill", (pid, name) => name || kill.call(process, pid, 0));
  const check = async (isRefused) => {
    const { folder, record } = testFolder(t);
    const childFile = join(folder, "child");
    const adapter = standInAdapter({ record, output: "a" });
    const { prepare } = adapter.program;
    adapter.program.versionArguments = ["-e", versionWithChild(childFile)];
    adapter.program.prepare = async (call) => {
      const child = Number(readFileSync(childFile, "utf8"));
      kill.call(process, child, "SIGKILL");
      await until(() => !isAlive(child));
      return isRefused ? { error: { text: "no" } } : prepare(call);
    };
    const { ok, remainingProcesses } = await ask({ adapter, question: "Q" });
    assert.deepEqual([ok, remainingProcesses], [!isRefused, []]);
  };
  await Promise.all([check(false), check(true)]);
});

test("only the rest of a group is reported when its first process has ended", async (t) => {
  const { folder, record } = testFolder(t);
  const childFile = join(folder, "child");
  const { kill } = process;
  t.mock.method(process, "kill", (pid, name) => name || kill.call(process, pid, 0));
  // The first process of a group of its own, with a child in this group.
  const version = `
    const child = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 60 & wait"],
      { stdio: "ignore", detached: true });
    require("node:fs").writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
    setTimeout(() => {
      console.log("stand-in 1.0.0");
      process.exit();
    }, 1_500);`;
  const adapter = standInAdapter({ record, output: "a" }, { versionArguments: ["-e", version] });
  const { prepare } = standInAdapter({ record, output: "a" }).program;
  let first;
  adapter.program.prepare = async (call) => {
    first = Number(readFileSync(childFile, "utf8"));
    kill.call(process, first, "SIGKILL");
    await until(() => !isAlive(first));
    return prepare(call);
  };
  const { remainingProcesses } = await ask({ adapter, question: "Q" });
  assert.equal(remainingProcesses.length, 1);
  assert.notEqual(remainingProcesses[0], first);
  t.mock.restoreAll();
  assert.ok(isAlive(remainingProcesses[0]));
  process.kill(-first, "SIGKILL");
});

test("the command names a process that could not be ended", async (t) => {
  const { folder, record } = testFolder(t);
  const childFile = join(folder, "child");
  const helper = new URL("../test-support/stand-in.mjs", import.meta.url).href;
  const scenario = { record, output: "a", groupChild: true, childFile };
  const adapter = join(folder, "adapter.mjs");
  writeFileSync(
    adapter,
    `import { standInAdapter } from ${JSON.stringify(helper)};
const { kill } = process;
process.kill = (pid, name) => name || kill.call(process, pid, 0);
export default standInAdapter(${JSON.stringify(scenario)});\n`,
  );
  const command = fileURLToPath(new URL("../bin/agent-ask.mjs", import.meta.url));
  const run = spawn(command, ["--adapter", adapter, "Q"], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  run.stderr.on("data", (data) => (stderr += data));
  await new Promise((resolve) => run.once("close", resolve));
  const child = readFileSync(childFile, "utf8");
  process.kill(Number(child), "SIGKILL");
  assert.equal(stderr, `These processes could not be ended: ${child}\n`);
});

// The caller can hold its own process, for example with execSync. The clock then jumps.
for (const [name, scenario, jumpAfter] of [
  ["before the first request to end", {}, "look"],
  ["between the request and the force", { ignoresTheEnd: true }, "SIGTERM"],
]) {
  test(`a pause of the caller ${name} leaves no process`, async (t) => {
    const { record, starts } = testFolder(t);
    const now = performance.now.bind(performance);
    let pause = 0;
    t.mock.method(performance, "now", () => now() + pause);
    const control = new AbortController();
    const sent = [];
    const { kill } = process;
    t.mock.method(process, "kill", (pid, signal) => {
      if (signal) sent.push(signal);
      if (signal === jumpAfter) pause = 6_000;
      return kill.call(process, pid, signal);
    });
    const adapter = standInAdapter({ record, hang: true, ...scenario });
    const answer = ask({ adapter, question: "Q", signal: control.signal });
    await until(() => starts().length > 0);
    if (jumpAfter === "look") {
      const { execFile } = childProcess;
      await new Promise((resolve) => {
        t.mock.method(childProcess, "execFile", (...args) => {
          resolve();
          return execFile(...args);
        });
        syncBuiltinESMExports();
      });
      setImmediate(() => (pause = 6_000));
    }
    control.abort();
    const { remainingProcesses } = await answer;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const [{ pid }] = starts();
    const wasAlive = isAlive(pid);
    if (wasAlive) process.kill(pid, "SIGKILL");
    assert.deepEqual([wasAlive, remainingProcesses], [false, []]);
    assert.equal(sent[0], "SIGTERM");
  });
}

test("an error of the caller during the deletion still reaches the caller", async (t) => {
  const { record } = testFolder(t);
  const { rm } = fsPromises;
  let fail;
  t.mock.method(fsPromises, "rm", async (...args) => {
    fail();
    await new Promise((resolve) => setImmediate(resolve));
    return rm(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const mistake = new Error("a mistake of the caller");
  const onStart = () => new Promise((_, reject) => (fail = () => reject(mistake)));
  const adapter = standInAdapter({ record, output: "a" });
  await assert.rejects(ask({ adapter, question: "Q", onStart }), mistake);
});

test("a deletion that never ends does not hold the call", async (t) => {
  const { record } = testFolder(t);
  const { rm } = fsPromises;
  let begin;
  t.mock.method(fsPromises, "rm", () => {
    begin = Date.now();
    return new Promise(() => {});
  });
  syncBuiltinESMExports();
  const adapter = standInAdapter({ record, output: "a" });
  let fail;
  const onStart = () => new Promise((_, reject) => (fail = () => reject(new Error("too late"))));
  const { ok, remainingFolder } = await ask({ adapter, question: "Q", onStart });
  assert.ok(Date.now() - begin < 3_000);
  // An error of the caller after the return changes nothing, also when the folder remains.
  fail();
  t.mock.restoreAll();
  syncBuiltinESMExports();
  await rm(remainingFolder, { recursive: true });
  assert.equal(ok, true);
});

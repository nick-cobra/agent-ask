import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { ask } from "../src/index.mjs";
import { isAlive, standInAdapter, testFolder } from "../test-support/stand-in.mjs";

// These tests have a file of their own, because they make 20 seconds short for the
// whole test process.
test("the search for the version gets at most 20 seconds of a long call", async (t) => {
  const { setTimeout } = globalThis;
  t.mock.method(globalThis, "setTimeout", (run, delay, ...rest) => {
    const isLimit = delay > 15_000 && delay <= 20_000;
    return setTimeout(run, isLimit ? 1_500 : delay, ...rest);
  });
  const { folder, record, wasStarted } = testFolder(t);
  const file = join(folder, "pid");
  const code = `fs.writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const adapter = standInAdapter({ record }, { versionArguments: ["-e", code] });
  const begin = Date.now();
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 60_000 });
  assert.ok(Date.now() - begin < 1_500 + 10_000);
  assert.equal(failure.code, "timed-out");
  assert.equal(failure.agentState, "never-started");
  assert.ok(existsSync(file));
  assert.equal(isAlive(Number(readFileSync(file, "utf8"))), false);
  assert.equal(wasStarted(), false);
});

test("the time for finding the program is a part of these 20 seconds", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const adapter = standInAdapter({ record });
  const { command } = adapter.program;
  const now = Date.now();
  let later = 0;
  t.mock.method(Date, "now", () => now + later);
  let reads = 0;
  Object.defineProperty(adapter.program, "command", {
    get() {
      // The options are checked first. The next reader is the search.
      if (adapter.checked && ++reads === 1) later = 21_000;
      return command;
    },
  });
  const pending = ask({ adapter, question: "Q", timeoutMs: 60_000 });
  adapter.checked = true;
  const { failure } = await pending;
  assert.equal(failure.code, "timed-out");
  assert.equal(failure.agentState, "never-started");
  assert.equal(wasStarted(), false);
});

test("a start of the agent that takes too long does not send the question", async (t) => {
  const { record } = testFolder(t);
  const adapter = standInAdapter({ record });
  const { prepare } = adapter.program;
  const { spawn } = childProcess;
  let later = 0;
  const now = Date.now.bind(Date);
  t.mock.method(Date, "now", () => now() + later);
  adapter.program.prepare = (call) => {
    t.mock.method(childProcess, "spawn", (...args) => {
      const child = spawn(...args);
      child.prependOnceListener("spawn", () => (later = 60_000));
      sent = t.mock.method(child.stdin, "end");
      return child;
    });
    syncBuiltinESMExports();
    return prepare(call);
  };
  let sent;
  let started = false;
  const onStart = () => (started = true);
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 30_000, onStart });
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(failure.code, "timed-out");
  assert.equal(started, false);
  assert.equal(sent.mock.callCount(), 0);
});

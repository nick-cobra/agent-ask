import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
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
    return setTimeout(run, isLimit ? 5_000 : delay, ...rest);
  });
  const { folder, record, wasStarted } = testFolder(t);
  const file = join(folder, "pid");
  const code = `fs.writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const adapter = standInAdapter({ record }, { versionArguments: ["-e", code] });
  const begin = Date.now();
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 60_000 });
  assert.ok(Date.now() - begin < 5_000 + 10_000);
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
  const now = performance.now();
  let later = 0;
  t.mock.method(performance, "now", () => now + later);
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
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + later);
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
  // The program itself has started.
  assert.equal(started, true);
  assert.equal(failure.agentState, "stopped");
  assert.equal(sent.mock.callCount(), 0);
});

test("a start that fails with an event is a failure, or the end of the call", async (t) => {
  const { record } = testFolder(t);
  const now = performance.now.bind(performance);
  const cases = [
    ["ENOENT", "not-installed"],
    ["EACCES", "not-installed"],
    ["EMFILE", "other"],
    ["EMFILE", "cancelled", ({ control }) => control.abort()],
    ["EMFILE", "timed-out", ({ delay }) => delay()],
    // Also while the library looks whether the folder is the reason.
    ["ENOENT", "cancelled", null, ({ control }) => control.abort()],
    ["ENOENT", "timed-out", null, ({ delay }) => delay()],
  ];
  const { access } = fsPromises;
  for (const [reason, code, before, during] of cases) {
    const control = new AbortController();
    let later = 0;
    const delay = () => (later = 60_000);
    t.mock.method(performance, "now", () => now() + later);
    t.mock.method(fsPromises, "access", (path, mode) => {
      if (/agent-ask-[^/]*$/.test(path)) during?.({ control, delay });
      return access(path, mode);
    });
    t.mock.method(childProcess, "spawn", () => {
      // Node.js gives this program no input and no output.
      const child = new EventEmitter();
      setImmediate(() => {
        before?.({ control, delay });
        child.emit("error", Object.assign(new Error("no start"), { code: reason }));
      });
      return child;
    });
    syncBuiltinESMExports();
    const adapter = standInAdapter({ record });
    const result = await ask({ adapter, question: "Q", timeoutMs: 30_000, signal: control.signal });
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual([result.failure.code, result.failure.agentState], [code, "never-started"]);
    if (code === "other") assert.match(result.failure.message, /could not be started: EMFILE/);
  }
});

test("a cancellation or the end of the time while the version is read is not lost", async (t) => {
  const { record, wasStarted } = testFolder(t);
  const now = performance.now.bind(performance);
  for (const output of ["stand-in 1.0.0", null, "late"]) {
    for (const code of ["cancelled", "timed-out"]) {
      const control = new AbortController();
      let later = 0;
      t.mock.method(performance, "now", () => now() + later);
      const adapter = standInAdapter({ record });
      const end = () => {
        if (code === "cancelled") control.abort();
        // More than the search for the version may take, and less than the call.
        else later = 25_000;
      };
      adapter.program.readVersion = () => {
        if (output !== "late") end();
        return output;
      };
      adapter.program.isSafeVersion = () => {
        end();
        return false;
      };
      const { failure } = await ask({ adapter, question: "Q", signal: control.signal });
      t.mock.restoreAll();
      assert.deepEqual([failure.code, failure.agentState], [code, "never-started"]);
    }
  }
  assert.equal(wasStarted(), false);
});

test(
  "a working folder that never answers does not hold the call",
  { timeout: 20_000 },
  async (t) => {
    const { folder, record } = testFolder(t);
    const { access } = fsPromises;
    const missing = join(folder, "missing");
    t.mock.method(fsPromises, "access", (path, mode) =>
      path === missing ? new Promise(() => {}) : access(path, mode),
    );
    syncBuiltinESMExports();
    const adapter = standInAdapter({ record }, { prepare: () => ({ args: [], cwd: missing }) });
    const begin = Date.now();
    const { failure } = await ask({ adapter, question: "Q" });
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.ok(Date.now() - begin < 5_000);
    assert.deepEqual([failure.code, failure.agentState], ["other", "never-started"]);
  },
);

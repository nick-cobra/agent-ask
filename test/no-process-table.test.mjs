import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { isAlive, standInAdapter, testFolder } from "../test-support/stand-in.mjs";

// These tests have a file of their own, because they take `ps` away from the
// whole test process.
const fails = (file, args, options, done) => done(new Error("no ps"));
const withoutTable = (t, execFile = fails) => {
  t.mock.method(childProcess, "execFile", execFile);
  syncBuiltinESMExports();
};

test("without the process table, the agent and its process group are still ended", async (t) => {
  withoutTable(t);
  const { ask } = await import("../src/index.mjs");
  const { record, starts } = testFolder(t);

  const answer = await ask({
    adapter: standInAdapter({ record, output: "a", groupChild: true }),
    question: "Q",
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.remainingProcesses, []);
  const adapter = standInAdapter({ record, hang: true, groupChild: true });
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 1_500 });
  assert.equal(failure.code, "timed-out");
  for (const { pid, child } of starts()) {
    assert.equal(isAlive(pid), false);
    assert.equal(isAlive(child), false);
  }
});

test("a process table that never comes does not delay the end", async (t) => {
  withoutTable(t, () => {});
  const { ask } = await import("../src/index.mjs");
  const { record, starts } = testFolder(t);
  const adapter = standInAdapter({ record, hang: true });
  const begin = Date.now();
  const { failure, remainingProcesses } = await ask({ adapter, question: "Q", timeoutMs: 3_500 });
  assert.ok(Date.now() - begin < 3_500 + 10_000);
  assert.equal(failure.code, "timed-out");
  assert.deepEqual(remainingProcesses, []);
  assert.equal(isAlive(starts()[0].pid), false);
});

test("without the process table, a process that refuses signals is reported", async (t) => {
  withoutTable(t);
  const { ask } = await import("../src/index.mjs");
  const { record, starts } = testFolder(t);
  const onStart = () =>
    t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("refused"), { code: "EPERM" });
    });
  const adapter = standInAdapter({ record, hang: true });
  const { remainingProcesses } = await ask({ adapter, question: "Q", onStart, timeoutMs: 1_500 });
  t.mock.restoreAll();
  const [{ pid }] = starts();
  process.kill(pid, "SIGKILL");
  assert.deepEqual(remainingProcesses, [pid]);
});

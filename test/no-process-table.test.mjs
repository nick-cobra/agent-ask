import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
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

test("another program that gets the number of the agent is not touched", async (t) => {
  const { folder, record } = testFolder(t);
  const startFile = join(folder, "start");
  let later = 0;
  withoutTable(t, (file, args, options, done) => {
    const pid = existsSync(startFile) && Number(readFileSync(startFile, "utf8"));
    if (!pid) return done(null, "");
    // The agent has ended, and the next program has its number and group.
    const time = isAlive(pid) ? "10:00:00" : "11:00:00";
    // Later looks fail. What is known about the number must stay.
    if (!isAlive(pid) && ++later > 1) return done(new Error("no ps"));
    done(null, `${pid} 1 ${pid} S Thu Dec 31 ${time} 2026\n`);
  });
  const { ask } = await import("../src/index.mjs");
  const kill = t.mock.method(process, "kill");
  const adapter = standInAdapter({ record, startFile, output: "a", waitMs: 1_000 });
  const { ok, remainingProcesses } = await ask({ adapter, question: "Q" });
  const signals = kill.mock.calls.filter((call) => call.arguments[1] !== 0);
  assert.equal(ok, true);
  assert.deepEqual(remainingProcesses, []);
  assert.deepEqual(signals, []);
});

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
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
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 5_000 });
  assert.equal(failure.code, "timed-out");
  for (const { pid, child } of starts()) {
    assert.equal(isAlive(pid), false);
    assert.equal(isAlive(child), false);
  }
});

test("without the process table, a group that ignores the first request is ended", async (t) => {
  withoutTable(t);
  const { ask } = await import("../src/index.mjs");
  const { record, starts } = testFolder(t);
  const adapter = standInAdapter({ record, hang: true, ignoresTheEnd: true });
  const begin = performance.now();
  const result = await ask({ adapter, question: "Q", timeoutMs: 5_000 });
  // It had five seconds after the time of the call.
  assert.ok(performance.now() - begin >= 5_000 + 5_000);
  assert.equal(result.failure.code, "timed-out");
  assert.deepEqual(result.remainingProcesses, []);
  assert.equal(isAlive(starts()[0].pid), false);
});

test("a process table that cannot even start does not end the test process", async (t) => {
  withoutTable(t, () => {
    throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  });
  const { ask } = await import("../src/index.mjs");
  const { record } = testFolder(t);
  const result = await ask({ adapter: standInAdapter({ record, output: "a" }), question: "Q" });
  assert.equal(result.ok, true);
});

test("a process table that never comes does not delay the end", async (t) => {
  withoutTable(t, () => {});
  const { ask } = await import("../src/index.mjs");
  const { record, starts } = testFolder(t);
  const adapter = standInAdapter({ record, hang: true });
  const begin = Date.now();
  const { failure, remainingProcesses } = await ask({ adapter, question: "Q", timeoutMs: 5_000 });
  assert.ok(Date.now() - begin < 5_000 + 10_000);
  assert.equal(failure.code, "timed-out");
  assert.deepEqual(remainingProcesses, []);
  assert.equal(isAlive(starts()[0].pid), false);
});

test("a group of the search for the version that cannot be ended is reported", async (t) => {
  withoutTable(t);
  const { ask } = await import("../src/index.mjs");
  const { folder, record } = testFolder(t);
  const childFile = join(folder, "child");
  // The program ends, and its child stays in the group.
  const version = `
    const child = require("node:child_process").spawn("/bin/sleep", ["60"], { stdio: "ignore" });
    require("node:fs").writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
    child.unref();
    console.log("stand-in 1.0.0");`;
  const { kill } = process;
  let group;
  t.mock.method(process, "kill", (pid, name) => {
    if (name === "SIGTERM") group = -pid;
    return name || kill.call(process, pid, 0);
  });
  const adapter = standInAdapter({ record, output: "a" }, { versionArguments: ["-e", version] });
  const { remainingProcesses } = await ask({ adapter, question: "Q" });
  t.mock.restoreAll();
  process.kill(Number(readFileSync(childFile, "utf8")), "SIGKILL");
  assert.deepEqual(remainingProcesses, [group]);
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
  const { remainingProcesses } = await ask({ adapter, question: "Q", onStart, timeoutMs: 5_000 });
  t.mock.restoreAll();
  const [{ pid }] = starts();
  process.kill(pid, "SIGKILL");
  assert.deepEqual(remainingProcesses, [pid]);
});

const row = (pid, parent, group, { state = "S", hour = 10 } = {}) =>
  `${pid} ${parent} ${group} ${state} Thu Dec 31 ${hour}:00:00 2026\n`;

/**
 * Runs a short agent with an invented process table. `later` describes it after its
 * end, and `ownHour` is then the hour in which this test process started.
 */
async function runWithTable(
  t,
  { during, later, exists = () => false, waitMs = 1_000, delay = 0, ownHour = 10 },
) {
  const own = (hour) => row(process.pid, 1, process.pid, { hour });
  const { folder, record } = testFolder(t);
  const startFile = join(folder, "start");
  const { kill } = process;
  let looks = 0;
  withoutTable(t, (file, args, options, done) => {
    const pid = existsSync(startFile) && Number(readFileSync(startFile, "utf8"));
    if (!pid) return done(null, own(10));
    if (isAlive(pid)) return setTimeout(() => done(null, own(10) + during(pid)), delay);
    const table = later(pid, looks++);
    done(table === null ? new Error("no ps") : null, own(ownHour) + table);
  });
  const signals = [];
  const onStart = () =>
    t.mock.method(process, "kill", (pid, name) => {
      const root = Number(readFileSync(startFile, "utf8"));
      if (name !== 0) return signals.push([pid === -root ? "group" : pid, name]);
      if (Math.abs(pid) === root && pid > 0) return kill.call(process, pid, name);
      if (!exists(pid, signals)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
  const { ask } = await import("../src/index.mjs");
  const adapter = standInAdapter({ record, startFile, output: "a", waitMs });
  const result = await ask({ adapter, question: "Q", onStart });
  t.mock.restoreAll();
  assert.equal(result.ok, true);
  return { signals, remaining: result.remainingProcesses };
}

test("another program that gets the number of the agent is not touched", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid),
    later: (pid) => row(pid, 1, pid, { hour: 11 }),
    exists: () => true,
  });
  assert.deepEqual([signals, remaining], [[], []]);
});

test("a correction of the clock does not hide a member", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
    // Linux shows other start times for all processes after the correction.
    later: (pid, looks) => (looks === 0 ? row(999_999, 1, 999_999, { hour: 11 }) : ""),
    ownHour: 11,
  });
  assert.deepEqual([signals, remaining], [[[999_999, "SIGTERM"]], []]);
});

test("without the table, a number that was a member is not signalled", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
    // The member has ended. Another program has its number when the table is back.
    later: (pid, looks) => (looks < 2 ? null : row(999_999, 1, 999_999, { hour: 11 })),
    exists: (pid) => pid === 999_999,
  });
  assert.deepEqual([signals, remaining], [[], []]);
});

test("a process that the table shows only after five seconds is asked first", async (t) => {
  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
    later: (pid, looks) => {
      if (looks > 0) pause = 6_000;
      // Also after the five seconds, some looks fail.
      if (looks < 2) return null;
      return looks < 4 ? row(999_999, 1, 999_999) : "";
    },
    exists: (pid, sent) => pid === 999_999 && !sent.some(([, name]) => name === "SIGKILL"),
  });
  const expected = ["SIGTERM", "SIGKILL"].map((name) => [999_999, name]);
  assert.deepEqual([signals, remaining], [expected, []]);
});

test("a known process is reported without the number of its group", async (t) => {
  // The table is gone at the end, so the group is signalled, and nothing in it ends.
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, pid),
    later: () => null,
    exists: () => true,
  });
  assert.deepEqual(signals[0], ["group", "SIGTERM"]);
  assert.deepEqual(remaining, [999_999]);

  // A process outside of the group says nothing about what is left in the group.
  let root;
  const other = await runWithTable(t, {
    during: (pid) => row((root = pid), 1, pid) + row(999_999, pid, 999_999),
    later: () => null,
    exists: () => true,
  });
  assert.deepEqual(other.remaining.toSorted(), [root, 999_999].toSorted());

  // The known process ends after the last look, and something else in the group stays.
  const { rm } = fsPromises;
  let isGone = false;
  t.mock.method(fsPromises, "rm", (...args) => {
    isGone = true;
    return rm(...args);
  });
  syncBuiltinESMExports();
  const ended = await runWithTable(t, {
    during: (pid) => row((root = pid), 1, pid) + row(999_999, pid, pid),
    later: () => null,
    exists: (pid) => pid < 0 || !isGone,
  });
  syncBuiltinESMExports();
  assert.deepEqual(ended.remaining, [root]);

  // It left the group between two looks.
  const moved = await runWithTable(t, {
    during: (pid) => row((root = pid), 1, pid) + row(999_999, pid, pid),
    later: (pid, looks) => (looks < 1 ? row(999_999, 1, 999_999) : null),
    exists: () => true,
  });
  assert.deepEqual(moved.remaining.toSorted(), [root, 999_999].toSorted());
});

test("a failed look between the request and the force does not leave a process", async (t) => {
  const now = performance.now.bind(performance);
  let pause = 0;
  t.mock.method(performance, "now", () => now() + pause);
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
    later: (pid, looks) => {
      if (looks > 0) pause = 5_000;
      if (looks < 2 || looks === 3) return null;
      return looks < 5 ? row(999_999, 1, 999_999) : "";
    },
    exists: (pid) => pid === 999_999,
  });
  const expected = ["SIGTERM", "SIGKILL"].map((name) => [999_999, name]);
  assert.deepEqual([signals, remaining], [expected, []]);
});

test("a process that is found at the last moment is still asked to end", async (t) => {
  for (const isNewEachTime of [false, true]) {
    const now = performance.now.bind(performance);
    let pause = 0;
    const clock = t.mock.method(performance, "now", () => now() + pause);
    let last;
    const { signals, remaining } = await runWithTable(t, {
      during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
      later: (pid, looks) => {
        pause = [0, 6_000][looks] ?? 8_500;
        if (looks < 3) return null;
        if (isNewEachTime) return row((last = 999_000 + looks), 1, pid);
        return looks < 4 ? row(999_999, 1, 999_999) : "";
      },
      exists: (pid, sent) => pid > 0 && (isNewEachTime || sent.length === 0),
    });
    clock.mock.restore();
    if (isNewEachTime) {
      // There is always another one, so it ends without the last one.
      assert.deepEqual(remaining, [last]);
      assert.ok(signals.length < 10);
    } else {
      assert.deepEqual([signals, remaining], [[[999_999, "SIGTERM"]], []]);
    }
  }
});

test("a member of the group that the table does not show is ended", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid),
    later: () => "",
    exists: (pid, sent) => pid < 0 && sent.length === 0,
  });
  assert.deepEqual([signals, remaining], [[["group", "SIGTERM"]], []]);
});

test("a member that has ended but is still in the table does not hold the call", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid),
    later: (pid) => row(999_999, 1, pid, { state: "Z" }),
    exists: () => true,
  });
  assert.deepEqual([signals, remaining], [[], []]);
});

test("a program whose first thread has ended is still running", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
    later: (pid, looks) => (looks === 0 ? row(999_999, 1, 999_999, { state: "Zl" }) : ""),
  });
  assert.deepEqual([signals, remaining], [[[999_999, "SIGTERM"]], []]);
});

test("a look that began before the end of the agent still counts", async (t) => {
  const { signals, remaining } = await runWithTable(t, {
    // Only this look sees that the child belongs to the agent, and it comes late.
    during: (pid) => row(pid, 1, pid) + row(999_999, pid, 999_999),
    later: (pid, looks) => (looks === 0 ? row(999_999, 1, 999_999) : ""),
    waitMs: 700,
    delay: 950,
  });
  assert.deepEqual([signals, remaining], [[[999_999, "SIGTERM"]], []]);
});

test("the agent is not reported when only a child of its group is left", async (t) => {
  const table = (pid) => row(pid, 1, pid) + row(999_999, pid, pid);
  const { remaining } = await runWithTable(t, {
    during: table,
    later: table,
    exists: () => true,
  });
  assert.deepEqual(remaining, [999_999]);
});

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ask } from "../src/index.mjs";
import { isAlive, standInAdapter, testFolder } from "../test-support/stand-in.mjs";

// This test has a file of its own, because it makes 20 seconds short for the
// whole test process.
test("the search for the version gets at most 20 seconds of a long call", async (t) => {
  const { setTimeout } = globalThis;
  let limits = 0;
  t.mock.method(globalThis, "setTimeout", (run, delay, ...rest) => {
    if (delay === 20_000) limits++;
    return setTimeout(run, delay === 20_000 ? 1_500 : delay, ...rest);
  });
  const { folder, record, starts } = testFolder(t);
  const file = join(folder, "pid");
  const code = `fs.writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const adapter = standInAdapter({ record }, { versionArguments: ["-e", code] });
  const begin = Date.now();
  const { failure } = await ask({ adapter, question: "Q", timeoutMs: 60_000 });
  assert.ok(Date.now() - begin < 1_500 + 10_000);
  assert.equal(limits, 1);
  assert.equal(failure.code, "timed-out");
  assert.equal(failure.agentState, "never-started");
  assert.ok(existsSync(file));
  assert.equal(isAlive(Number(readFileSync(file, "utf8"))), false);
  assert.deepEqual(starts(), []);
});

// Starts one local program and guarantees an end for everything it started.
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";

const LOOK_EVERY_MS = 400;
const LOOK_TIMEOUT_MS = 1_000;
const FORCE_AFTER_MS = 5_000;
// With one last look, the end of the output and the deletion of the folder, a
// call still returns within 10 seconds.
const GIVE_UP_AFTER_MS = 6_000;
const POLL_MS = 50;
const DRAIN_QUIET_MS = 50;
const DRAIN_LIMIT_MS = 500;
const ERROR_OUTPUT_BYTES = 1024 * 1024;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Finds a program as a shell does. Returns its absolute path, or null. */
export async function findProgram(command, path = "") {
  const candidates = command.includes("/")
    ? [resolvePath(command)]
    : path.split(delimiter).map((folder) => resolvePath(folder, command));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

/** Changes when another file takes the place of a program. Null when it is gone. */
export async function fileIdentity(path) {
  try {
    const { dev, ino, size, mtimeMs } = await stat(path);
    return [dev, ino, size, mtimeMs].join(":");
  } catch {
    return null;
  }
}

/** Every process of this computer: number, parent, group and start time. Null after a failure. */
function processTable() {
  return new Promise((resolve) => {
    // On a busy computer `ps` can also need long to end, so its end is not awaited.
    const timer = setTimeout(() => resolve(null), LOOK_TIMEOUT_MS);
    execFile(
      "/bin/ps",
      ["-axo", "pid=,ppid=,pgid=,stat=,lstart="],
      {
        env: { LC_ALL: "C" },
        maxBuffer: 16 * 1024 * 1024,
        timeout: LOOK_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        clearTimeout(timer);
        if (error) return resolve(null);
        const rows = stdout.split("\n").flatMap((line) => {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
          if (!match || match[4].startsWith("Z")) return [];
          const [pid, parent, group] = match.slice(1, 4).map(Number);
          return [{ pid, parent, group, start: match[5] }];
        });
        resolve(rows);
      },
    );
  });
}

function send(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // It has ended, or the system refuses. The next look tells which.
  }
}

/** The system can refuse a signal to a process that is alive. */
function exists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Follows a program and what it starts. A number is used again by the system
 * after a process ends, so each one is remembered with its start time.
 */
class Family {
  #known = new Map();
  // After the end of the agent, the system can give its number to another program.
  #rootIsOther = false;
  #living;

  constructor(root) {
    this.root = root;
    this.#living = [root];
  }

  /** Looks once and returns the living members. A slow look does not delay the next one. */
  async look() {
    const table = await processTable();
    const living = table ? this.#findIn(table) : this.#guess();
    this.#living = living;
    return living;
  }

  #findIn(table) {
    const living = new Map();
    const root = table.find((row) => row.pid === this.root);
    if (root && (this.#known.get(root.pid) ?? root.start) !== root.start) this.#rootIsOther = true;
    for (const row of table) {
      if (this.#known.get(row.pid) === row.start) living.set(row.pid, row);
    }
    for (let found = true; found;) {
      found = false;
      for (const row of table) {
        if (living.has(row.pid) || row.pid === process.pid) continue;
        const isOwn = !this.#rootIsOther && (row.group === this.root || row.pid === this.root);
        if (isOwn || living.has(row.parent)) {
          living.set(row.pid, row);
          found = true;
        }
      }
    }
    for (const row of living.values()) this.#known.set(row.pid, row.start);
    // A member can start another one while the table is read. The group knows both.
    if (living.size === 0 && !this.#rootIsOther && exists(-this.root)) return [this.root];
    return [...living.keys()];
  }

  /** Without the table: the members of the last look, and the group as a whole. */
  #guess() {
    const living = this.#living.filter((pid) => pid !== this.root && exists(pid));
    if (this.#rootIsOther) return living;
    return exists(this.root) || exists(-this.root) ? [this.root, ...living] : living;
  }

  send(pid, name) {
    send(pid, name);
    // Also reaches a member of the group that no look has seen.
    if (pid === this.root) send(-this.root, name);
  }
}

/** Ends the whole family. Returns the process numbers that are still there. */
async function endFamily(family) {
  const begin = Date.now();
  const asked = new Set();
  let living = [];
  while (Date.now() - begin < GIVE_UP_AFTER_MS) {
    living = await family.look();
    if (living.length === 0) return [];
    const force = Date.now() - begin >= FORCE_AFTER_MS;
    for (const pid of living) {
      if (force) family.send(pid, "SIGKILL");
      else if (!asked.has(pid)) family.send(pid, "SIGTERM");
      asked.add(pid);
    }
    await wait(POLL_MS);
  }
  return living;
}

/** Keeps the first `limit` bytes of a stream and says when there were more. */
function collectStart(stream, limit, onOverflow) {
  const decoder = new StringDecoder("utf8");
  let bytes = 0;
  let text = "";
  stream.on("data", (chunk) => {
    if (bytes > limit || stream.isComplete) return;
    text += decoder.write(chunk.subarray(0, limit - bytes));
    bytes += chunk.length;
    if (bytes > limit) onOverflow();
  });
  // A character that is cut at the end must not disappear without a sign.
  return () => (bytes > limit ? text : text + decoder.end());
}

/** Keeps the last `limit` bytes of a stream, because an error stands at the end. */
function collectEnd(stream, limit) {
  let kept = Buffer.alloc(0);
  let total = 0;
  stream.on("data", (chunk) => {
    if (stream.isComplete) return;
    total += chunk.length;
    kept = Buffer.concat([kept, chunk]);
    if (kept.length > 2 * limit) kept = kept.subarray(-limit);
  });
  return () => {
    if (total <= limit) return kept.toString("utf8");
    // The first line can be cut, and a part of a private text would not be recognised.
    const text = kept.subarray(-limit).toString("utf8");
    return text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : "";
  };
}

/**
 * Waits until everything that the program wrote before its end has arrived.
 * What a child of it writes later is read, so that it does not wait, but not kept.
 */
async function completeOutput(streams, closed) {
  const end = Date.now() + DRAIN_LIMIT_MS;
  let quiet = false;
  while (!quiet && Date.now() < end) {
    quiet = true;
    const arrived = () => (quiet = false);
    for (const stream of streams) stream.on("data", arrived);
    if (await Promise.race([closed.then(() => true), wait(DRAIN_QUIET_MS)])) quiet = true;
    for (const stream of streams) stream.off("data", arrived);
  }
  for (const stream of streams) stream.isComplete = true;
}

/**
 * Runs a program until it ends, the time is over, the signal aborts or the
 * output is too large. Everything it started has ended when this returns.
 */
export async function runProgram({
  command,
  args,
  cwd,
  env,
  input,
  deadline,
  signal,
  outputLimit,
  onStart,
}) {
  if (signal?.aborted) return { started: false, code: "cancelled", remaining: [] };
  if (Date.now() >= deadline) return { started: false, code: "timed-out", remaining: [] };
  const child = spawn(command, args, {
    cwd,
    // Node.js adds this variable by itself when it is not named here.
    env: { NODE_V8_COVERAGE: undefined, ...env },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  for (const stream of child.stdio) stream.on("error", () => {});
  let stop;
  const stopped = new Promise((resolve) => (stop = resolve));
  const readOutput = collectStart(child.stdout, outputLimit, () => stop("output-too-large"));
  const readErrorOutput = collectEnd(child.stderr, ERROR_OUTPUT_BYTES);
  let end = { exitCode: null, exitSignal: null };
  const ended = new Promise((resolve) => {
    child.once("exit", (exitCode, exitSignal) => resolve((end = { exitCode, exitSignal })));
  });
  const closed = new Promise((resolve) => child.once("close", resolve));

  const problem = await new Promise((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", resolve);
  });
  if (problem) return { started: false, code: "not-installed", remaining: [] };

  const family = new Family(child.pid);
  family.look();
  const watch = setInterval(() => family.look(), LOOK_EVERY_MS);
  const timer = setTimeout(() => stop("timed-out"), Math.max(0, deadline - Date.now()));
  const cancel = () => stop("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  let callerError = null;
  // Starting the program can also take long. The question is not sent after the end.
  if (signal?.aborted) cancel();
  else if (Date.now() >= deadline) stop("timed-out");
  else {
    child.stdin.end(input);
    try {
      onStart?.();
    } catch (error) {
      // The agent must end before the caller gets its own error back.
      callerError = { error };
      cancel();
    }
  }

  // The agent is done when its own program has ended. Its children do not count.
  const stopReason = await Promise.race([
    // A busy computer can delay the timer, but not the end of the time.
    ended.then(() => (Date.now() >= deadline ? "timed-out" : null)),
    stopped,
  ]);
  clearTimeout(timer);
  clearInterval(watch);
  signal?.removeEventListener("abort", cancel);

  // Before the end of the children, because they can still write something then.
  await completeOutput([child.stdout, child.stderr], closed);
  const remaining = await endFamily(family);
  // After the end of the family nothing can write any more. The short limit is
  // for a process that could not be ended and still holds the output open.
  await Promise.race([closed, wait(250)]);
  for (const stream of child.stdio) stream.destroy();
  child.unref();
  if (callerError) throw callerError.error;
  return {
    started: true,
    stopped: stopReason,
    ...end,
    stdout: readOutput(),
    stderr: readErrorOutput(),
    remaining,
  };
}

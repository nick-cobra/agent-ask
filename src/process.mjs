// Starts one local program and tries to end everything it started, within a limit of time.
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";

const LOOK_EVERY_MS = 400;
const LOOK_TIMEOUT_MS = 1_000;
const FORCE_AFTER_MS = 5_000;
// At the latest, the family is given up 6.2 seconds after the start of its end. The rest of
// the 10 seconds is for what comes before and after this: the end of the output (0.4), the
// reading of it (0.5), the deletion of the folder (1), the check of the answer (1), and the
// search for private text (0.1 for each of six texts).
const END_AFTER_MS = 5_500;
const SHORT_LOOK_MS = 250;
const POLL_MS = 50;
const DRAIN_QUIET_MS = 50;
const DRAIN_LIMIT_MS = 300;
const CLOSE_LIMIT_MS = 100;
const ERROR_OUTPUT_BYTES = 1024 * 1024;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Finds a program in the folders of `path`. An empty part does not mean the current
 * folder. Returns the absolute path, or null.
 */
export async function findProgram(command, path = "") {
  const candidates = command.includes("/")
    ? [resolvePath(command)]
    : path
        .split(delimiter)
        .filter(Boolean)
        .map((folder) => resolvePath(folder, command));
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
function processTable(limitMs) {
  return new Promise((resolve) => {
    // On a busy computer `ps` can also need long to end, so its end is not awaited.
    const timer = setTimeout(() => resolve(null), limitMs);
    execFile(
      "/bin/ps",
      ["-axo", "pid=,ppid=,pgid=,stat=,lstart="],
      {
        env: { LC_ALL: "C", TZ: "UTC" },
        maxBuffer: 16 * 1024 * 1024,
        timeout: limitMs,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        clearTimeout(timer);
        if (error) return resolve(null);
        const rows = stdout.split("\n").flatMap((line) => {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
          if (!match) return [];
          const [pid, parent, group] = match.slice(1, 4).map(Number);
          const start = Date.parse(`${match[5]} UTC`);
          // On Linux, "Zl" is a program whose first thread has ended, but not the others.
          const hasEnded = /^Z[^l]*$/.test(match[4]);
          return [{ pid, parent, group, hasEnded, start }];
        });
        // Linux calculates start times from its clock. A correction of the clock moves
        // them all, but not their distance to the start of this process.
        const own = rows.find(({ pid }) => pid === process.pid);
        if (!own) return resolve(null);
        resolve(rows.map((row) => ({ ...row, start: row.start - own.start })));
      },
    );
    // The start of `ps` can also fail at once.
  }).catch(() => null);
}

function send(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // It has ended, or the system refuses. The next look tells which.
  }
}

/** Says whether a process, or with a number below zero a group, is still there. */
export function exists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Follows a program and what it starts. A number is used again by the system
 * after a process ends, so each one is remembered with its start time. The number
 * of the group is safe as long as the group has a member.
 */
class Family {
  #known = new Map();
  #living = [];
  #inGroup = new Set();
  // The number of the ended agent belongs to another program now.
  #rootIsOther = false;
  /** The look that has not ended yet, or null. */
  looking = null;

  constructor(root) {
    this.root = root;
  }

  /** Says whether a process was in the group of the agent in the last table. */
  wasInGroup(pid) {
    return this.#inGroup.has(pid);
  }

  hasGroup() {
    return !this.#rootIsOther && exists(-this.root);
  }

  /**
   * Looks once. `members` are the living processes in the table. Without the
   * table, `unsure` are earlier members whose number is still in use. `hidden` says
   * that the group has a member which the table does not show.
   */
  look(limitMs = LOOK_TIMEOUT_MS) {
    // Node.js accepts only a whole number.
    this.looking = this.#look(Math.ceil(Math.min(limitMs, LOOK_TIMEOUT_MS))).finally(
      () => (this.looking = null),
    );
    return this.looking;
  }

  /** Looks again and again, one after the other. Returns a function that ends this. */
  watch() {
    let timer;
    let isOver = false;
    const next = async () => {
      const begin = performance.now();
      await this.look();
      // On a busy computer a look can take longer than the time between two.
      const rest = Math.max(0, LOOK_EVERY_MS - (performance.now() - begin));
      if (!isOver) timer = setTimeout(next, rest);
    };
    next();
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }

  async #look(limitMs) {
    const table = await processTable(limitMs);
    if (table) this.#living = this.#findIn(table);
    const isShown = table?.some((row) => row.group === this.root);
    return {
      members: table ? this.#living : [],
      unsure: table ? [] : this.#living.filter((pid) => pid !== this.root && exists(pid)),
      hidden: !isShown && this.hasGroup(),
    };
  }

  #findIn(table) {
    const root = table.find((row) => row.pid === this.root);
    if (root && (this.#known.get(root.pid) ?? root.start) !== root.start) this.#rootIsOther = true;
    const living = new Set();
    this.#inGroup.clear();
    for (let found = true; found;) {
      found = false;
      for (const { pid, parent, group, start, hasEnded } of table) {
        if (hasEnded || living.has(pid) || pid === process.pid) continue;
        const isInGroup = !this.#rootIsOther && (group === this.root || pid === this.root);
        if (isInGroup) this.#inGroup.add(pid);
        if (isInGroup || this.#known.get(pid) === start || living.has(parent)) {
          living.add(pid);
          this.#known.set(pid, start);
          found = true;
        }
      }
    }
    return [...living];
  }
}

/**
 * Ends the whole family. Returns what is still there: the number of each process, with its
 * group, and the number of the group when it has members that are not known. The numbers of
 * groups are below zero. Some of all this can have ended since the last look.
 * Each process is first asked and later forced. Looks can fail, and the caller can hold
 * this process at any moment. So there are a few more rounds after the time, but the call
 * must also end: a process that is found too late can remain, and is then in the result.
 */
async function endFamily(family) {
  const begin = performance.now();
  // It can know a child that has lost its parent since then.
  await family.looking;
  const asked = new Set();
  for (let lateRounds = 0; ; await wait(POLL_MS)) {
    // A slow look must not delay the next step.
    const before = performance.now() - begin;
    const rest = (before < FORCE_AFTER_MS ? FORCE_AFTER_MS : END_AFTER_MS) - before;
    const { members, unsure, hidden } = await family.look(Math.max(SHORT_LOOK_MS, rest));
    // A number below zero means the group.
    const targets = hidden ? [...members, -family.root] : members;
    const left = [...targets, ...unsure];
    if (left.length === 0) return [];
    const time = performance.now() - begin;
    const isLate = time >= FORCE_AFTER_MS;
    if (isLate) lateRounds++;
    for (const pid of targets) {
      if (!asked.has(pid)) {
        send(pid, "SIGTERM");
        asked.add(pid);
      } else if (isLate) {
        send(pid, "SIGKILL");
      }
    }
    if (lateRounds >= 3 && time >= END_AFTER_MS) {
      // The caller looks once more what is still there.
      await wait(POLL_MS);
      return left.map((pid) => ({ pid, group: family.wasInGroup(pid) ? -family.root : null }));
    }
  }
}

/** Keeps the first `limit` bytes of a stream. */
function collectStart(stream, limit) {
  const decoder = new StringDecoder("utf8");
  let bytes = 0;
  let text = "";
  stream.on("data", (chunk) => {
    if (bytes > limit || stream.isComplete) return;
    text += decoder.write(chunk.subarray(0, limit - bytes));
    bytes += chunk.length;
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
    if (kept.length > 2 * limit) kept = kept.subarray(-(limit + 1));
  });
  return () => {
    if (total <= limit) return kept.toString("utf8");
    // The first line can be cut, and a part of a private text would not be recognised.
    // One byte more shows whether the limit is exactly at the start of a line.
    const text = kept.subarray(-(limit + 1)).toString("utf8");
    const end = /\r?\n|\r/.exec(text);
    return end ? text.slice(end.index + end[0].length) : "";
  };
}

/**
 * Waits until everything that the program wrote before its end has arrived.
 * What a child of it writes later is read, so that it does not wait, but not kept.
 */
async function completeOutput(streams, closed) {
  const end = performance.now() + DRAIN_LIMIT_MS;
  let quiet = false;
  while (!quiet && performance.now() < end) {
    quiet = true;
    const arrived = () => (quiet = false);
    for (const stream of streams) stream.on("data", arrived);
    if (await Promise.race([closed.then(() => true), wait(DRAIN_QUIET_MS)])) quiet = true;
    for (const stream of streams) stream.off("data", arrived);
  }
  for (const stream of streams) stream.isComplete = true;
}

/** Starts a program. Some problems are thrown and some come as an event. */
async function start(command, args, options) {
  try {
    const child = spawn(command, args, options);
    const ended = new Promise((resolve) => child.once("exit", resolve));
    const closed = new Promise((resolve) => child.once("close", resolve));
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    return { child, ended, closed };
  } catch (error) {
    return { error };
  }
}

/** Whether a program can start in this folder. */
async function isFolder(path) {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Runs a program until it ends, the time is over, the signal aborts or the
 * output is too large. Then it ends everything that the program started. What is still
 * there after the limit of time is in "remaining", and the caller must report it.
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
  if (performance.now() >= deadline) return { started: false, code: "timed-out", remaining: [] };
  const { child, ended, closed, error } = await start(command, args, {
    cwd,
    // Node.js adds this variable by itself when it is not named here.
    env: { NODE_V8_COVERAGE: undefined, ...env },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (error) {
    // The same codes also come from a wrong folder. A network folder can take long to answer.
    const isMissing =
      ["ENOENT", "EACCES"].includes(error.code) &&
      (await Promise.race([isFolder(cwd), wait(250).then(() => false)]));
    if (signal?.aborted) return { started: false, code: "cancelled", remaining: [] };
    if (performance.now() >= deadline) return { started: false, code: "timed-out", remaining: [] };
    if (isMissing) {
      return { started: false, code: "not-installed", remaining: [] };
    }
    const detail = `The program could not be started: ${error.code ?? "unknown reason"}.`;
    return { started: false, code: "other", detail, remaining: [] };
  }
  for (const stream of child.stdio) stream.on("error", () => {});
  let stop;
  const stopped = new Promise((resolve) => (stop = resolve));
  let written = 0;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      if (!stream.isComplete) written += chunk.length;
      if (written > outputLimit) stop("output-too-large");
    });
  }
  const readOutput = collectStart(child.stdout, outputLimit);
  const readErrorOutput = collectEnd(child.stderr, ERROR_OUTPUT_BYTES);

  const family = new Family(child.pid);
  const stopWatching = family.watch();
  const timer = setTimeout(() => stop("timed-out"), Math.max(0, deadline - performance.now()));
  const cancel = () => stop("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  // Starting the program can also take long. The question is not sent after the end.
  if (signal?.aborted) cancel();
  else if (performance.now() >= deadline) stop("timed-out");
  else child.stdin.end(input);
  onStart?.();

  // The agent is done when its own program has ended. Its children do not count.
  const stopReason = await Promise.race([
    // A busy computer can delay the timer, but not the end of the time.
    ended.then(() => (performance.now() >= deadline ? "timed-out" : null)),
    stopped,
  ]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", cancel);

  const complete = () => completeOutput([child.stdout, child.stderr], closed);
  // After an answer, a child can still write something that does not belong to it.
  if (!stopReason) await complete();
  stopWatching();
  // An agent that is asked to end can still write what it has.
  const completed = ended.then(complete);
  const remaining = await endFamily(family);
  // The second one is for an agent that could not be ended.
  await Promise.race([completed, complete()]);
  // After the end of the family nothing can write any more. The short limit is
  // for a process that could not be ended and still holds the output open.
  await Promise.race([closed, wait(CLOSE_LIMIT_MS)]);
  for (const stream of child.stdio) stream.destroy();
  child.unref();
  return {
    started: true,
    stopped: stopReason,
    // It can also become clear only after the end of the program.
    tooLarge: written > outputLimit,
    exitCode: child.exitCode,
    exitSignal: child.signalCode,
    stdout: readOutput(),
    stderr: readErrorOutput(),
    remaining,
  };
}

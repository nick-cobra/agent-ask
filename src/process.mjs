// Starts one local program and guarantees an end for everything it started.
import { execFile, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const LOOK_EVERY_MS = 500;
const FORCE_AFTER_MS = 5_000;
const GIVE_UP_AFTER_MS = 9_500;
const POLL_MS = 50;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every process of this computer: number, parent, group and start time. */
function processTable() {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-axo", "pid=,ppid=,pgid=,stat=,lstart="],
      { env: { LC_ALL: "C" }, maxBuffer: 16 * 1024 * 1024, timeout: 2_000 },
      (error, stdout) => {
        if (error) return resolve(null);
        const rows = stdout.split("\n").flatMap((line) => {
          const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
          if (!match || match[4].startsWith("Z")) return [];
          return [
            {
              pid: Number(match[1]),
              parent: Number(match[2]),
              group: Number(match[3]),
              start: match[5],
            },
          ];
        });
        resolve(rows);
      },
    );
  });
}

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
  #living;

  constructor(root) {
    this.root = root;
    this.#living = [root];
  }

  /** Looks once and returns the living members. */
  async look() {
    const table = await processTable();
    if (!table) {
      // Without the table, the members of the last look count until they end.
      this.#living = this.#living.filter(exists);
      return this.#living;
    }
    const living = new Map();
    for (const row of table) {
      if (this.#known.get(row.pid) === row.start) living.set(row.pid, row);
    }
    for (let found = true; found;) {
      found = false;
      for (const row of table) {
        if (living.has(row.pid) || row.pid === process.pid) continue;
        if (row.group === this.root || row.pid === this.root || living.has(row.parent)) {
          living.set(row.pid, row);
          found = true;
        }
      }
    }
    for (const row of living.values()) this.#known.set(row.pid, row.start);
    this.#living = [...living.keys()];
    return this.#living;
  }
}

function send(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // It has ended, or the system refuses. The next look tells which.
  }
}

/** Ends the whole family. Returns the process numbers that are still there. */
async function endFamily(family) {
  const begin = Date.now();
  const askedPids = new Set();
  let living = [];
  while (Date.now() - begin < GIVE_UP_AFTER_MS) {
    living = await family.look();
    if (living.length === 0) return [];
    const force = Date.now() - begin >= FORCE_AFTER_MS;
    for (const pid of living) {
      if (force) send(pid, "SIGKILL");
      else if (!askedPids.has(pid)) {
        askedPids.add(pid);
        send(pid, "SIGTERM");
      }
    }
    await wait(POLL_MS);
  }
  return living;
}

/** Keeps the first `limit` bytes of a stream and says when there were more. */
function collect(stream, limit, onOverflow) {
  const decoder = new StringDecoder("utf8");
  const state = { text: "", bytes: 0, cut: false };
  stream.on("data", (chunk) => {
    if (state.cut) return;
    const room = limit - state.bytes;
    state.bytes += Math.min(chunk.length, room);
    state.text += decoder.write(chunk.length > room ? chunk.subarray(0, room) : chunk);
    if (chunk.length > room) {
      state.cut = true;
      onOverflow?.();
    }
  });
  stream.on("error", () => {});
  return state;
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
  timeoutMs,
  signal: abort,
  outputLimit,
  onStart,
}) {
  if (abort?.aborted) return { started: false, code: "cancelled", remaining: [] };
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  let stop;
  const stopped = new Promise((resolve) => (stop = resolve));
  const stdout = collect(child.stdout, outputLimit, () => stop("answer-too-large"));
  const stderr = collect(child.stderr, 1024 * 1024);

  const problem = await new Promise((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", resolve);
  });
  if (problem) return { started: false, code: "not-installed", remaining: [] };

  const family = new Family(child.pid);
  const ended = new Promise((resolve) => {
    child.once("exit", (exitCode, exitSignal) => resolve({ exitCode, exitSignal }));
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const timer = setTimeout(() => stop("timed-out"), timeoutMs);
  const onAbort = () => stop("cancelled");
  abort?.addEventListener("abort", onAbort, { once: true });
  if (abort?.aborted) onAbort();

  let looking = family.look();
  const watch = setInterval(() => {
    looking = looking.then(() => family.look());
  }, LOOK_EVERY_MS);

  child.stdin.on("error", () => {});
  if (!abort?.aborted) {
    child.stdin.end(input);
    onStart?.();
  }

  // The agent is done when its own program has ended. Its children do not count.
  const stopReason = await Promise.race([ended.then(() => null), stopped]);
  clearTimeout(timer);
  clearInterval(watch);
  abort?.removeEventListener("abort", onAbort);

  await looking;
  const remaining = await endFamily(family);
  // After the end of the family nothing can write any more. The short limit is
  // for a process that could not be ended and still holds the output open.
  await Promise.race([closed, wait(250)]);
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
  const { exitCode, exitSignal } = await Promise.race([
    ended,
    wait(0).then(() => ({ exitCode: null, exitSignal: null })),
  ]);
  return {
    started: true,
    stopped: stopReason,
    exitCode,
    exitSignal,
    stdout: stdout.text,
    stderr: stderr.text,
    remaining,
  };
}

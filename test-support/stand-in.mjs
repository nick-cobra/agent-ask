import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const agent = fileURLToPath(new URL("stand-in-agent.mjs", import.meta.url));

// The first line of the stand-in, when it keeps a conversation.
const CONVERSATION = /^conversation (\S+)\n/;

/** The adapter of the stand-in agent. Its error texts look like `[code] text`. */
export function standInAdapter(scenario, { supports = {}, ...program } = {}) {
  const start = [agent, JSON.stringify(scenario)];
  return {
    name: "stand-in",
    supports: {
      folders: true,
      images: true,
      schema: true,
      conversations: true,
      effort: true,
      reportsModel: true,
      ...supports,
    },
    isAlias: (requested, reported) => requested === "short" && reported === "full-name-1",
    program: {
      command: process.execPath,
      systems: ["darwin", "linux"],
      versionArguments: [...start, "--version"],
      readVersion: (output) => /^stand-in (\S+)$/m.exec(output)?.[1] ?? null,
      isSafeVersion: (version) => version === "1.0.0",
      prepare: (call) => ({
        args: [
          ...start,
          ...call.folders.flatMap((folder) => ["--folder", folder]),
          ...(call.keep ? [] : ["--store-nothing"]),
          ...(call.conversation ? ["--resume", call.conversation] : []),
        ],
        env: { SET_BY_ADAPTER: "yes" },
      }),
      read: ({ stdout, stderr, exitCode }) => ({
        text: stdout.replace(CONVERSATION, ""),
        model: scenario.model,
        conversation: CONVERSATION.exec(stdout)?.[1],
        usage: scenario.usage,
        ...(exitCode !== 0 && {
          error: { code: /\[([a-z-]+)\]/.exec(stderr)?.[1], text: stderr },
        }),
      }),
      ...program,
    },
  };
}

/** A folder for one test. `starts()` returns what the agent recorded. */
export function testFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), "agent-ask-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const record = join(folder, "record.jsonl");
  return {
    folder,
    record,
    /** Also true for an agent that ended before it recorded anything. */
    wasStarted: () => existsSync(`${record}.started`),
    wasSearched: () => existsSync(`${record}.version`),
    starts() {
      try {
        return readFileSync(record, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits until `check` returns something. */
export async function until(check, limitMs = 10_000) {
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the expected state did not come in time");
}

/** The time that this process computed. Other programs on the computer do not change it. */
export function workMs() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
}

/**
 * Lets no more time go by for the library, so a busy computer cannot use up its short
 * limits. Returns a function that starts the clock again.
 */
export function stopClock(t) {
  const time = performance.now();
  Object.defineProperty(performance, "now", { value: () => time, configurable: true });
  const start = () => delete performance.now;
  t.after(start);
  return start;
}

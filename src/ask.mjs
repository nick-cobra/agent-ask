import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAdapter, WrongUse } from "./adapter.mjs";
import { readTextFile } from "./file.mjs";
import { exists, fileIdentity, findProgram, runProgram } from "./process.mjs";
import { failure, failureCodes, lastErrorLine, privacyCheck } from "./result.mjs";
import { checkSchema, checkValue, readSchema } from "./schema.mjs";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
// The question together with the instruction files.
export const MAX_QUESTION_BYTES = 8 * 1024 * 1024;
// The output of an agent contains its answer and its own notes about the work.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const VERSION_TIMEOUT_MS = 20_000;
const MAX_VERSION_BYTES = 64 * 1024;
const READ_TIMEOUT_MS = 500;
const DELETE_TIMEOUT_MS = 1_000;

const PASSED_VARIABLES = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
];

export const OPTIONS = new Set([
  "adapter",
  "question",
  "folders",
  "images",
  "instructions",
  "model",
  "effort",
  "schema",
  "timeoutMs",
  "keep",
  "conversation",
  "passEnv",
  "signal",
  "onStart",
]);

/** A wrong use of the library, not a failure of an agent. */
function readOptions(options) {
  if (typeof options !== "object" || options === null) throw new WrongUse("options are missing");
  for (const key of Object.keys(options)) {
    if (!OPTIONS.has(key)) throw new WrongUse(`unknown option "${key}"`);
  }
  const {
    adapter,
    question,
    folders = [],
    images = [],
    instructions = [],
    model,
    effort,
    schema,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    keep = false,
    conversation,
    passEnv = [],
    signal,
    onStart,
  } = options;
  checkAdapter(adapter);
  if (typeof question !== "string" || question.trim() === "") {
    throw new WrongUse("question must be a text");
  }
  for (const [name, list] of Object.entries({ folders, images, instructions, passEnv })) {
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || item === "")) {
      throw new WrongUse(`${name} must be a list of texts`);
    }
  }
  for (const [name, value] of Object.entries({ model, effort, conversation })) {
    // A leading "-" could be read as an option by the program of an agent.
    if (value !== undefined && (typeof value !== "string" || !/^[^-\s][^\s]*$/.test(value))) {
      throw new WrongUse(`${name} must be one word`);
    }
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new WrongUse("signal must be an AbortSignal");
  }
  if (onStart !== undefined && typeof onStart !== "function") {
    throw new WrongUse("onStart must be a function");
  }
  if (keep !== undefined && typeof keep !== "boolean") {
    throw new WrongUse("keep must be true or false");
  }
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new WrongUse("timeoutMs must be a number of milliseconds above 0");
  }
  for (const name of passEnv) {
    // A name such as "toString" belongs to every object.
    if (typeof process.env[name] !== "string") {
      throw new WrongUse(`the variable "${name}" from passEnv is not set`);
    }
  }
  return {
    adapter,
    question,
    folders,
    images,
    instructions,
    model,
    effort,
    schema,
    timeoutMs,
    keep: Boolean(keep) || conversation !== undefined,
    conversation,
    passEnv,
    signal,
    onStart,
  };
}

async function realPath(path, kind) {
  let real;
  try {
    real = await realpath(path);
    const found = await stat(real);
    if (kind === "folder" ? found.isDirectory() : found.isFile()) return real;
  } catch {
    // Reported below in the same way as a wrong kind.
  }
  throw new WrongUse(`${kind} not found: ${path}`);
}

/** The same text for every agent: the instruction files in their order, then the question. */
export function buildQuestion(instructions, question) {
  const parts = instructions.map((text) => `# Instructions\n\n${text.trim()}`);
  return [...parts, `# Question\n\n${question.trim()}`].join("\n\n") + "\n";
}

function unsupportedOption(supports, options) {
  if (options.folders.length > 0 && !supports.folders) return "folders";
  if (options.images.length > 0 && !supports.images) return "images";
  if (options.schema !== undefined && !supports.schema) return "schema";
  if (options.effort !== undefined && !supports.effort) return "effort";
  if (options.keep && !supports.conversations) return "conversations";
  return null;
}

function childEnvironment(passEnv) {
  const names = [...PASSED_VARIABLES, ...passEnv];
  return Object.fromEntries(
    names
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  );
}

/** Finds the program and its version, or says why the agent must not be started. */
async function findAgent(program, { environment, cwd, signal, deadline }) {
  const refused = (code, more) => ({ code, remaining: [], ...more });
  if (!program.systems.includes(process.platform)) {
    return refused("version-not-supported", { detail: `System: ${process.platform}.` });
  }
  // The search for the program and its version together get this time.
  const versionDeadline = Math.min(deadline, performance.now() + VERSION_TIMEOUT_MS);
  // One absolute path for both starts, so the checked program is the one that is asked.
  const searching = findProgram(program.command, environment.PATH).then(async (command) => ({
    command,
    identity: command && (await fileIdentity(command)),
  }));
  const { value, code } = await withinCall(searching, { deadline: versionDeadline, signal });
  if (code) return refused(code);
  const { command, identity } = value;
  if (!command) return refused("not-installed");
  const run = await runProgram({
    command,
    args: program.versionArguments,
    cwd,
    env: environment,
    input: "",
    deadline: versionDeadline,
    signal,
    outputLimit: MAX_VERSION_BYTES,
  });
  const { remaining } = run;
  if (!run.started) return refused(run.code, { detail: run.detail });
  if (run.stopped === "cancelled" || run.stopped === "timed-out") {
    return refused(run.stopped, { remaining });
  }
  // A cut output could hide the part that shows another version.
  const version = run.exitCode === 0 && !run.tooLarge ? readVersion(program, run.stdout) : null;
  const isSafe = Boolean(version) && saysYes(() => program.isSafeVersion(version));
  // Both can also happen after the end of the program.
  if (signal?.aborted) return refused("cancelled", { remaining });
  if (performance.now() >= versionDeadline) return refused("timed-out", { remaining });
  if (!version) {
    return refused("version-not-supported", { detail: "It could not be read.", remaining });
  }
  if (!isSafe) {
    return refused("version-not-supported", { version, remaining });
  }
  return { command, identity, version, remaining };
}

function readVersion(program, output) {
  try {
    const version = program.readVersion(output);
    ignoreFailures(version);
    return typeof version === "string" ? version : null;
  } catch {
    // The output is not what the adapter knows.
    return null;
  }
}

/** Asks a function of an adapter for yes or no. Only a clear yes counts. */
function saysYes(question) {
  try {
    const answer = question();
    // A promise is not a yes.
    ignoreFailures(answer);
    return answer === true;
  } catch {
    return false;
  }
}

/** Waits for a promise, but not longer than the call may take. */
async function withinCall(promise, { deadline, signal }) {
  let stop;
  const stopped = new Promise((resolve) => (stop = resolve));
  const timer = setTimeout(
    () => stop({ code: "timed-out" }),
    Math.max(0, deadline - performance.now()),
  );
  const cancel = () => stop({ code: "cancelled" });
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    const first = await Promise.race([promise.then((value) => ({ value })), stopped]);
    // A result that comes too late does not count.
    if (signal?.aborted) return { code: "cancelled" };
    return performance.now() >= deadline ? { code: "timed-out" } : first;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * The result must also work as JSON. Returns null for a value that cannot be printed,
 * and "null" for one that JSON does not have.
 */
function jsonOf(value) {
  // The caller can print the result at a deeper place in its own code, so a value
  // that is almost too deep does not count.
  const margin = 50;
  let deeper = value;
  for (let index = 0; index < margin; index++) deeper = [deeper];
  try {
    return JSON.stringify(deeper).slice(margin, -margin);
  } catch {
    return null;
  }
}

/** A number such as 1e400 becomes Infinity, which JSON cannot represent. */
function hasInfinity(answer) {
  const left = [answer];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value === "number" && !Number.isFinite(value)) return true;
    if (typeof value === "object" && value)
      for (const item of Object.values(value)) left.push(item);
  }
  return false;
}

/** The failure of a promise that an adapter gave by mistake must not end the program. */
function ignoreFailures(value) {
  for (const promise of findPromises(value)) Promise.resolve(promise).catch(() => {});
}

/** Returns undefined for a property that throws. */
function readProperty(object, name) {
  try {
    return object?.[name];
  } catch {
    return undefined;
  }
}

/** Finds promises also inside of lists and objects. */
function findPromises(value) {
  const promises = [];
  // The loop also goes through what is added while it runs.
  const found = new Set([value]);
  for (const item of found) {
    if (typeof item !== "object" || !item || ArrayBuffer.isView(item)) continue;
    if (typeof readProperty(item, "then") === "function") promises.push(item);
    else for (const name of Object.keys(item)) found.add(readProperty(item, name));
  }
  return promises;
}

/** Accepts only what the contract allows, because this comes from outside the library. */
function checkOutcome(outcome, defaultError) {
  const text = (value) => (typeof value === "string" ? value : undefined);
  ignoreFailures(outcome);
  const error = outcome?.error || defaultError;
  const checked = {
    text: text(outcome?.text) ?? "",
    model: text(readProperty(outcome, "model")) || undefined,
    conversation: text(readProperty(outcome, "conversation")),
    // Only plain JSON, which looks the same wherever it is printed.
    usage: JSON.parse(jsonOf(readProperty(outcome, "usage")) ?? "null") ?? undefined,
  };
  const malformed = outcome?.text !== undefined && text(outcome.text) === undefined;
  if (error || malformed) {
    const code = failureCodes.includes(error?.code) ? error.code : "other";
    checked.error = { code, text: text(error?.text) ?? "" };
  }
  return checked;
}

async function readOutcome(program, run, call) {
  const error = { text: run.stderr };
  const unread = () => ({ ...checkOutcome({ text: run.stdout, error }), unread: true });
  try {
    // Everything is there already, so a reader that waits must not hold the call. One that
    // works without a pause cannot be stopped, and its answer is complete when it returns.
    const { value: outcome, code } = await withinCall(
      (async () => {
        const answer = await program.read({ ...run, call });
        // It can come too late for the call.
        ignoreFailures(answer);
        return answer;
      })(),
      { deadline: performance.now() + READ_TIMEOUT_MS },
    );
    if (code) return { ...unread(), late: true };
    // A failed program never gives an answer, also when its adapter missed the failure.
    return checkOutcome(outcome, run.exitCode !== 0 ? error : undefined);
  } catch {
    // An agent that fails or is stopped can leave output that its adapter cannot read.
    return unread();
  }
}

function sameModel(adapter, requested, reported) {
  return requested === reported || saysYes(() => adapter.isAlias?.(requested, reported));
}

function limitText(text) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= MAX_ANSWER_BYTES) return { text, cut: false };
  // Streaming mode leaves out a character that the limit cuts in two.
  const kept = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    bytes.subarray(0, MAX_ANSWER_BYTES),
    { stream: true },
  );
  return { text: kept, cut: true };
}

/** Reads one file after the other, so that never more than the limit is in the memory. */
async function readInstructions({ question, instructions }) {
  const texts = [];
  let rest = MAX_QUESTION_BYTES - Buffer.byteLength(question);
  for (const path of instructions) {
    if (rest < 0) break;
    const text = await readTextFile(path, rest).catch(() => {
      throw new WrongUse(`file cannot be read: ${path}`);
    });
    rest -= Buffer.byteLength(text);
    texts.push(text);
  }
  if (rest < 0) throw new WrongUse("the question and its instruction files have more than 8 MB");
  return texts;
}

/** Asks one question. Resolves with a result, also when the agent fails. */
export async function ask(input) {
  const options = readOptions(input);
  const { adapter, signal } = options;
  // Read before the first wait, because the caller can change its environment then.
  const callerEnvironment = { ...process.env };
  const environment = childEnvironment(options.passEnv);
  const values = options.passEnv.map((name) => process.env[name]);
  const folders = await Promise.all(options.folders.map((path) => realPath(path, "folder")));
  const images = await Promise.all(options.images.map((path) => realPath(path, "image")));
  const instructions = await readInstructions(options);
  const isPrivate = privacyCheck({ question: options.question, instructions, values });

  const result = {
    ok: false,
    answer: null,
    answerText: null,
    agent: adapter.name,
    agentVersion: null,
    requestedModel: options.model ?? null,
    answeredModel: "not reported",
    conversation: null,
    turnStored: "no",
    usage: null,
    remainingProcesses: [],
    remainingFolder: null,
    failure: null,
  };
  // The ID that the agent reported, the one that the adapter chose, and the given one.
  const given = options.conversation;
  let conversations = [given].filter(Boolean);
  // After a failure, private text of the agent is only in the unchecked text.
  const reported = () => {
    const mustGo = (value) => {
      const json = jsonOf(value);
      return json === null || (value !== null && isPrivate(json));
    };
    const { answeredModel, agentVersion, usage } = result;
    return {
      answeredModel:
        answeredModel === "not reported" || mustGo(answeredModel) ? "not reported" : answeredModel,
      agentVersion: mustGo(agentVersion) ? null : agentVersion,
      usage: mustGo(usage) ? null : usage,
      conversation: conversations.find((id) => id === given || !mustGo(id)) ?? null,
    };
  };
  const fail = (code, more) => {
    const problem = failure(code, { ...more, isPrivate });
    return { ...result, ...reported(), ok: false, answer: null, failure: problem };
  };

  if (signal?.aborted) return fail("cancelled");
  const unsupported = unsupportedOption(adapter.supports, options);
  if (unsupported) return fail("option-not-supported", { detail: `Option: ${unsupported}.` });
  let schemaCopy;
  if (options.schema !== undefined) {
    const { schema, problem = checkSchema(schema) } = readSchema(options.schema);
    if (problem) {
      return fail("schema-not-supported", { detail: problem });
    }
    options.schema = schema;
    // The adapter can change its copy, for example for an agent that knows fewer keywords.
    schemaCopy = readSchema(schema).schema;
  }

  let privateFolder;
  try {
    // In this order, no folder is left when one of the two fails.
    privateFolder = await mkdtemp(join(await realpath(tmpdir()), "agent-ask-"));
  } catch (error) {
    return fail("other", { detail: `No temporary folder could be created: ${error.code}.` });
  }
  const call = {
    question: buildQuestion(instructions, options.question),
    folders,
    images,
    schema: schemaCopy,
    model: options.model,
    effort: options.effort,
    keep: options.keep,
    conversation: options.conversation,
    privateFolder,
    callerEnvironment,
  };
  let run;
  const caller = watchCaller(options);
  try {
    const start = adapter.program ? askProgram : askRemote;
    const deadline = performance.now() + options.timeoutMs;
    run = await start(adapter, call, { environment, deadline, ...caller });
  } finally {
    result.remainingFolder = await deleteFolder(privateFolder);
  }
  // The agent has ended before the caller gets its own error back.
  if (caller.mistake) throw caller.mistake.error;
  result.agentVersion = run.version ?? null;
  // A process, for example of the search for the version, can have ended in the meantime.
  const remaining = (run.remaining ?? []).filter(({ pid }) => exists(pid));
  // The number of a group says less than the number of a known process in it.
  const named = remaining.map(({ group }) => group);
  const shown = remaining.filter(({ pid }) => !named.includes(pid));
  result.remainingProcesses = [...new Set(shown.map(({ pid }) => Math.abs(pid)))];
  if (run.agentState === "never-started") {
    return fail(run.code, {
      detail: run.detail,
      agentError: lastErrorLine(run.adapterText ?? "", isPrivate),
    });
  }

  const { outcome } = run;
  result.answeredModel = outcome.model ?? "not reported";
  result.usage = outcome.usage ?? null;
  if (options.keep) {
    conversations = [outcome.conversation, run.conversation, given].filter(Boolean);
    result.conversation = conversations[0] ?? null;
    result.turnStored = "unknown";
  }
  const { text, cut } = limitText(outcome.text ?? "");
  const verdict = judge(run, { text, cut, options });
  if (verdict.code) {
    return fail(verdict.code, {
      detail: verdict.detail,
      agentState: run.agentState,
      agentError: lastErrorLine(outcome.error?.text ?? "", isPrivate),
      uncheckedText: text,
      uncheckedTextCut: cut,
    });
  }
  return {
    ...result,
    ok: true,
    answer: verdict.answer,
    answerText: text,
    turnStored: options.keep ? "yes" : "no",
  };
}

/** Decides whether the text of an agent is an answer. */
function judge({ code, outcome }, { text, cut, options }) {
  if (code === "output-too-large") {
    // Without a long answer, only the notes of the agent were too long. An adapter can say
    // that the limit has cut the answer. For one that cannot read the rest, the last line
    // shows it.
    const lastLine = () => outcome.text.slice(outcome.text.lastIndexOf("\n") + 1);
    const isCut = cut && (!outcome.unread || Buffer.byteLength(lastLine()) > MAX_ANSWER_BYTES);
    return isCut || outcome.error?.code === "answer-too-large"
      ? { code: "answer-too-large" }
      : { code: "other", detail: "It printed more than 64 MB." };
  }
  if (code) return { code };
  if (outcome.error) return { code: outcome.error.code };
  if (options.model && outcome.model && !sameModel(options.adapter, options.model, outcome.model)) {
    return { code: "model-not-available", detail: "The agent reports another model." };
  }
  if (cut) return { code: "answer-too-large" };
  if (options.schema === undefined) {
    return text.trim() === "" ? { code: "other", detail: "It gave no answer." } : { answer: text };
  }
  let answer;
  try {
    answer = JSON.parse(text);
  } catch (error) {
    if (error instanceof RangeError) {
      return { code: "schema-mismatch", detail: "#: nested too deeply" };
    }
    return { code: "schema-mismatch", detail: "It is not JSON." };
  }
  if (hasInfinity(answer))
    return { code: "schema-mismatch", detail: "It contains a number that is too large." };
  if (jsonOf(answer) === null) return { code: "schema-mismatch", detail: "#: nested too deeply" };
  const problem = checkValue(options.schema, answer);
  return problem ? { code: "schema-mismatch", detail: problem } : { answer };
}

/** Returns the path when the folder could not be deleted in time. */
async function deleteFolder(folder) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(folder), DELETE_TIMEOUT_MS);
  });
  const deleted = rm(folder, { recursive: true, force: true }).then(
    () => null,
    () => folder,
  );
  try {
    return await Promise.race([deleted, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function askProgram({ program }, call, { environment, deadline, signal, onStart }) {
  const neverStarted = (code, more) => ({ agentState: "never-started", code, ...more });
  const found = await findAgent(program, {
    environment,
    cwd: call.privateFolder,
    signal,
    deadline,
  });
  if (found.code) return neverStarted(found.code, found);
  const { version } = found;

  const preparing = (async () => {
    const prepared = await (async () => readStart(await program.prepare(call)))().catch((error) =>
      readStart({ error: { text: textOf(error) } }),
    );
    // An update can replace the program after its version was read. The system starts a
    // program by its path, so one that is replaced after this look is not noticed.
    return { prepared, replaced: (await fileIdentity(found.command)) !== found.identity };
  })();
  const { value, code } = await withinCall(preparing, { deadline, signal });
  if (code) return neverStarted(code, { version, remaining: found.remaining });
  const { prepared, replaced } = value;
  if (prepared.error) {
    const { code: reason, text } = prepared.error;
    return neverStarted(reason, { version, adapterText: text, remaining: found.remaining });
  }
  if (replaced) {
    const detail = "The program was replaced during the call.";
    return neverStarted("version-not-supported", { version, detail, remaining: found.remaining });
  }
  const run = await runProgram({
    command: found.command,
    args: prepared.args,
    cwd: prepared.cwd ?? call.privateFolder,
    env: { ...environment, ...prepared.env },
    input: prepared.input ?? call.question,
    deadline,
    signal,
    outputLimit: MAX_OUTPUT_BYTES,
    onStart,
  });
  const remaining = [...found.remaining, ...run.remaining];
  if (!run.started) return neverStarted(run.code, { version, detail: run.detail, remaining });
  const outcome = await readOutcome(program, run, call);
  return {
    version,
    remaining,
    agentState: run.stopped ? "stopped" : "ended",
    code: run.stopped ?? (run.tooLarge ? "output-too-large" : outcome.late ? "timed-out" : null),
    conversation: prepared.conversation,
    outcome,
  };
}

/** Reads how to start the agent. A wrong input would be noticed only after the start. */
function readStart(prepared) {
  const { args, cwd, input, conversation, error } = prepared ?? {};
  ignoreFailures(prepared);
  if (findPromises(prepared).length > 0) {
    throw new Error("The adapter gave a promise inside of the start");
  }
  if (error) return { error: checkOutcome({ error }).error };
  // Without the right arguments, the agent could start without its limits.
  if (!Array.isArray(args) || args.some((item) => typeof item !== "string")) {
    throw new Error("The adapter gave arguments that are not a list of texts");
  }
  if (input !== undefined && typeof input !== "string" && !(input instanceof Uint8Array)) {
    throw new Error("The adapter gave an input that is not a text");
  }
  return {
    args,
    env: { ...prepared.env },
    cwd,
    input,
    conversation: checkOutcome({ conversation }).conversation,
  };
}

/** What was thrown can be anything, also something that has no text. */
function textOf(error) {
  try {
    return String(error?.message ?? error ?? "");
  } catch {
    return "";
  }
}

/**
 * An error in "onStart", also a later one of its promise, ends the call like a
 * cancellation. It is then in "mistake".
 */
function watchCaller({ signal, onStart }) {
  const control = new AbortController();
  const stop = (error) => {
    caller.mistake ??= { error };
    control.abort();
  };
  const caller = {
    mistake: null,
    signal: signal ? AbortSignal.any([signal, control.signal]) : control.signal,
    onStart() {
      try {
        Promise.resolve(onStart?.()).catch(stop);
      } catch (error) {
        stop(error);
      }
    },
  };
  return caller;
}

/** Calls the function of the adapter, and "end" as soon as its promise has settled. */
function startRequest(adapter, call, signal, end) {
  return new Promise((resolve, reject) => {
    const settle = (next) => (value) => {
      end();
      next(value);
    };
    const request = adapter.request(call, signal);
    // Its own "then", because a promise around it settles later.
    if (typeof request?.then === "function") request.then(settle(resolve), settle(reject));
    else settle(resolve)(request);
  });
}

async function askRemote(adapter, call, { deadline, signal, onStart }) {
  // Both can have happened before anything listened.
  if (signal?.aborted) return { agentState: "never-started", code: "cancelled" };
  if (performance.now() >= deadline) return { agentState: "never-started", code: "timed-out" };
  const control = new AbortController();
  let code = null;
  const stopped = new Promise((resolve) => {
    control.signal.addEventListener("abort", () => resolve({}), { once: true });
  });
  let isEnded = false;
  const stop = (reason) => {
    if (isEnded) return;
    code ??= reason;
    control.abort();
  };
  // The request ends with its promise, whatever happens while its outcome is checked.
  let timeBeforeStart = null;
  const end = () => {
    // Busy code can delay the timer, but not the end of the time.
    if ((timeBeforeStart ?? performance.now()) >= deadline) stop("timed-out");
    isEnded = true;
  };
  const timer = setTimeout(() => stop("timed-out"), deadline - performance.now());
  // When the promise has settled just before, its end comes first in the queue.
  const cancel = () => queueMicrotask(() => stop("cancelled"));
  try {
    const answer = startRequest(adapter, call, control.signal, end)
      // Also when the function throws. A second call changes nothing.
      .finally(end)
      .then((outcome) => checkOutcome(outcome))
      .catch((error) => checkOutcome({ error: { text: textOf(error) } }));
    // Only now, because the function can settle its promise and then abort before it returns.
    // Nothing shows the order of these two, so an answer that is there counts.
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    // An answer that was there at once has ended before this, however long it takes.
    // One that comes during "onStart" ends after the next line in the queue. Nothing shows
    // when it came, so the whole time of "onStart" counts.
    timeBeforeStart = performance.now();
    queueMicrotask(() => (timeBeforeStart = null));
    onStart();
    await Promise.race([answer, stopped]);
    // An adapter that ends properly after the abort can still report what it has.
    const { value: outcome = checkOutcome() } = await withinCall(answer, {
      deadline: performance.now() + READ_TIMEOUT_MS,
    });
    return { agentState: code ? "stopped" : "ended", code, outcome };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

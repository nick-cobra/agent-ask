// Failure codes, their fixed messages, and the cleaning of an agent's error line.

const MESSAGES = {
  "not-installed": "The program of the agent was not found.",
  "version-not-supported": "This version of the agent is not known to be safe on this system.",
  "signed-out": "The agent is not signed in.",
  "limit-reached": "The usage limit of the agent is reached.",
  "model-not-available": "The requested model did not answer.",
  "timed-out": "The agent did not answer in time.",
  cancelled: "The call was cancelled.",
  "schema-not-supported": "The schema cannot be used.",
  "schema-mismatch": "The answer does not match the schema.",
  "answer-too-large": "The answer is too large.",
  "conversation-not-found": "The agent does not know this conversation.",
  "option-not-supported": "The agent does not support an option of this call.",
  other: "The agent failed.",
};

export const failureCodes = Object.freeze(Object.keys(MESSAGES));

/** `detail` is text of the library or of the caller's schema, never of the agent. */
export function failure(code, { detail, agentState = "never-started", ...rest } = {}) {
  return {
    code,
    agentState,
    message: detail ? `${MESSAGES[code]} ${detail.replace(/\.?$/, ".")}` : MESSAGES[code],
    agentError: "",
    uncheckedText: "",
    uncheckedTextCut: false,
    ...rest,
  };
}

const LONG_ENOUGH = 8;
const MAX_ERROR_LENGTH = 500;
const MAX_SEARCHED_LENGTH = 1024 * 1024;
const MAX_SEARCH_MS = 100;

// A character such as an emoji can count twice in `length`.
const isShortText = (text) => text.length < 2 * LONG_ENOUGH && [...text].length < LONG_ENOUGH;

// An agent often prints its input as JSON, where some characters look different.
const formsOf = (text) => [text, JSON.stringify(text).slice(1, -1)];

const known = new WeakMap();

/** What is in a text when it is JSON, or JSON inside of JSON, to any depth. */
function* layersOf(text) {
  const escape = /\\(?:u([0-9a-f]{4})|(.))/gi;
  const controls = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  const read = (_, code, character) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : (controls[character] ?? character);
  for (let outer = text; ;) {
    const inner = outer.replace(escape, read);
    if (inner === outer) return;
    yield (outer = inner);
  }
}

/** Every private text: the whole texts, and the lines of longer ones. */
function privateTexts(secrets) {
  if (!known.has(secrets)) known.set(secrets, listPrivateTexts(secrets));
  return known.get(secrets);
}

function listPrivateTexts({ question, instructions, values }) {
  const whole = [question, ...values].flatMap((item) => [item, item.trim()]);
  const lines = [question, ...instructions, ...values]
    .flatMap((item) => item.split(/\r?\n/))
    .flatMap((item) => [item, item.trim()])
    .filter((item) => !isShortText(item));
  return [...new Set([...whole, ...lines])]
    .filter(Boolean)
    .flatMap((item) => formsOf(item).map((form) => ({ form, isShort: isShortText(item) })));
}

/**
 * Every place where a private text reaches into the part after `start`, also when
 * two of them overlap. Null when the search takes longer than the limit, because
 * a question can have very many lines.
 */
function findPrivateText(text, secrets, { start = 0, limit }) {
  const texts = privateTexts(secrets);
  const end = performance.now() + limit;
  const found = [];
  for (const { form, isShort } of texts) {
    const first = form.includes("\n") ? Math.max(0, start - form.length + 1) : start;
    let last = null;
    for (let at = text.indexOf(form, first); at !== -1; at = text.indexOf(form, at + 1)) {
      if (performance.now() > end) return null;
      if (last && at <= last.to) last.to = at + form.length;
      else found.push((last = { from: at, to: at + form.length, isShort }));
    }
    if (performance.now() > end) return null;
  }
  return found;
}

function removePlaces(text, places) {
  let result = "";
  let done = 0;
  for (const { from, to } of places.sort((a, b) => a.from - b.from)) {
    if (from >= done) result += `${text.slice(done, from)}[removed]`;
    done = Math.max(done, to);
  }
  return result + text.slice(done);
}

/** Also true when the search takes too long, or when there is too much to read as JSON. */
export function hasPrivateText(text, secrets) {
  const texts = privateTexts(secrets);
  const end = performance.now() + MAX_SEARCH_MS;
  const isIn = (layer) => texts.some(({ form }) => performance.now() > end || layer.includes(form));
  if (isIn(text)) return true;
  if (!text.includes("\\")) return false;
  return text.length > MAX_SEARCHED_LENGTH || layersOf(text).some(isIn);
}

/**
 * Returns a function that gives a name of the schema for a message. A name with a
 * longer private text is hidden, also when the name is JSON with this text inside. A short
 * one is hidden only when it is the whole name, because the message must stay clear. All
 * searches of one call share the limit.
 */
export function nameHider(secrets) {
  const whole = new Set(
    [secrets.question, ...secrets.values].flatMap((item) => [item, item.trim()]),
  );
  let left = MAX_SEARCH_MS;
  return (name) => {
    if (left <= 0) return "[removed]";
    const texts = privateTexts(secrets);
    const begin = performance.now();
    const isIn = (layer) =>
      whole.has(layer) ||
      texts.some(
        ({ form, isShort }) =>
          (!isShort && layer.includes(form)) || performance.now() - begin > left,
      );
    const isHidden = isIn(name) || layersOf(name).some(isIn);
    left -= performance.now() - begin;
    return isHidden ? "[removed]" : name;
  };
}

/**
 * The parts of a message are clean, but together they can still be the question or a
 * value. Then the details are left out. The code of the failure says the same as the
 * fixed words, so these can go too. The command prints all of it in one line, so a text
 * that begins before the message counts too.
 */
export function cleanMessage({ code, message }, { question, values }) {
  const texts = [question, ...values]
    .flatMap((text) => [text, text.trim()])
    .filter((text) => !isShortText(text))
    .flatMap(formsOf);
  const before = `agent-ask: ${code}: `;
  const isClean = (text) => {
    const line = before + text;
    const reaches = (layer, form) =>
      layer.includes(form, Math.max(0, before.length - form.length + 1));
    return ![line, ...layersOf(line)].some((layer) => texts.some((form) => reaches(layer, form)));
  };
  return [message, MESSAGES[code]].find(isClean) ?? "[removed]";
}

/** Limits the work. A first line that is cut could contain an unknown part of a private text. */
function lastPart(text) {
  if (text.length <= MAX_SEARCHED_LENGTH) return text;
  const part = text.slice(-(MAX_SEARCHED_LENGTH + 1));
  return part.includes("\n") ? part.slice(part.indexOf("\n") + 1) : "";
}

/**
 * Removes the question, passed values and longer lines of the question and the
 * instructions from the last line of an agent's error text. Returns nothing when
 * a text that is too short to replace is in that line.
 */
export function cleanError(text, secrets) {
  const all = lastPart(String(text ?? ""));
  if (all.trim() === "") return "";
  const end = all.trimEnd().length;
  const start = all.lastIndexOf("\n", end - 1) + 1;
  // A private text with several lines can begin above the last line.
  const places = findPrivateText(all, secrets, { start, limit: MAX_SEARCH_MS })?.filter(
    ({ from }) => from < end,
  );
  if (!places || places.some(({ isShort }) => isShort)) return "";
  const inLine = places.map(({ from, to }) => ({
    from: Math.max(from - start, 0),
    to: to - start,
  }));
  const line = removePlaces(all.slice(start, end), inLine).trim();
  // Only the usual forms can be replaced. In any other form, the line says nothing.
  if (line.includes("\\") && hasPrivateText(line, secrets)) return "";
  // Without half of a character that the limit cuts in two.
  return line.slice(0, MAX_ERROR_LENGTH).replace(/[\ud800-\udbff]$/, "");
}

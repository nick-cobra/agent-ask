// The contract between the core and an agent. docs/adapters.md describes it.

const ABILITIES = ["folders", "images", "schema", "conversations", "effort", "reportsModel"];

/** The caller made a mistake. This is not a failure of an agent. */
export class WrongUse extends TypeError {}

const isFunction = (value) => typeof value === "function";

/** Throws a WrongUse error that names the first problem of an adapter. */
export function checkAdapter(adapter) {
  const wrong = (text) => {
    throw new WrongUse(`adapter: ${text}`);
  };
  if (typeof adapter !== "object" || adapter === null) wrong("is missing");
  if (typeof adapter.name !== "string" || adapter.name === "") wrong("name is missing");
  for (const ability of ABILITIES) {
    if (typeof adapter.supports?.[ability] !== "boolean") {
      wrong(`supports.${ability} must be true or false`);
    }
  }
  if (adapter.isAlias !== undefined && !isFunction(adapter.isAlias)) {
    wrong("isAlias must be a function");
  }
  const { program, request } = adapter;
  if (Boolean(program) === Boolean(request)) wrong("needs either program or request");
  if (request) {
    if (!isFunction(request)) wrong("request must be a function");
    return;
  }
  if (typeof program.command !== "string" || program.command === "") {
    wrong("program.command is missing");
  }
  for (const list of ["systems", "versionArguments"]) {
    if (!Array.isArray(program[list])) wrong(`program.${list} must be a list`);
  }
  for (const name of ["readVersion", "isSafeVersion", "prepare", "read"]) {
    if (!isFunction(program[name])) wrong(`program.${name} must be a function`);
  }
  const { check } = program;
  if (check === undefined) return;
  const [functions, lists] = check?.prepare
    ? [["prepare", "calls"], []]
    : [["readOrder", "env", "calls"], ["readTools"]];
  for (const name of functions) {
    if (!isFunction(check?.[name])) wrong(`program.check.${name} must be a function`);
  }
  for (const name of lists) {
    if (!Array.isArray(check[name])) wrong(`program.check.${name} must be a list`);
  }
}

# Adapters

An adapter tells `agent-ask` how to talk to one agent. The core does everything that is the same for all agents: the time limit, the clean environment, the private folder, the end of every process, the check of the answer and the result.

An adapter is a plain object. A file for `--adapter` exports it as its default export.

```js
export default {
  name: "parrot",
  supports: {
    folders: true,
    images: false,
    schema: false,
    conversations: false,
    effort: false,
    reportsModel: true,
  },
  isAlias: (requested, reported) => requested === "small" && reported.startsWith("parrot-small-"),
  program: {/* see "An agent with a local program" */},
};
```

- `supports` says what the agent can do. A call that needs something else ends with `option-not-supported`, and nothing is sent.
- `isAlias` is optional. It returns true when the agent reports the requested model under another name. Any other name ends the call with `model-not-available`.

An adapter has either `program` or `request`.

## An agent with a local program

[examples/local-agent.mjs](../examples/local-agent.mjs) is a complete example. `program` contains:

| Field                    | Meaning                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `command`                | The program to start. The core finds it once and uses the same file for the version and for the question. |
| `systems`                | The values of `process.platform` for which the limits of the agent were tested.                           |
| `versionArguments`       | The arguments that make the program print its version.                                                    |
| `readVersion(output)`    | Returns the version, or null.                                                                             |
| `isSafeVersion(version)` | Returns true only for a version whose limits were tested.                                                 |
| `prepare(call)`          | Returns how to start the agent.                                                                           |
| `read(run)`              | Returns what the agent answered.                                                                          |

Just before the start, the core looks whether an update has replaced the program since its version was read. The system starts a program by its path, so a replacement in the moment after this look is not noticed.

`prepare` gets:

| Field                       | Meaning                                                         |
| --------------------------- | --------------------------------------------------------------- |
| `question`                  | The complete text, with the instructions.                       |
| `folders`, `images`         | Real, absolute paths.                                           |
| `schema`, `model`, `effort` | As given by the caller, or undefined. The schema is plain JSON. |
| `keep`                      | False: the agent must not store the conversation.               |
| `conversation`              | The ID of the conversation to continue, or undefined.           |
| `privateFolder`             | A folder for this call only. The core deletes it afterwards.    |
| `callerEnvironment`         | The environment of the caller when the call began.              |

It returns, or promises, `args`, and optionally `env` (added to the clean environment), `cwd` (the private folder when missing), `input` (the question when missing) and `conversation` (an ID that the adapter chose before the start, so that it is known also after a timeout). The function must start the agent so that it can read only `folders` and `images`, and cannot change anything, start other programs with more rights, or use the network. **The core cannot do this for an adapter.**

Use `callerEnvironment` instead of `process.env` to find the agent's own settings, because the caller can change its environment while the call runs. Do not give the agent more of it than it needs.

When the agent cannot be asked, for example because nobody is signed in, `prepare` returns only `error: { code, text }`. An error that it throws, or a start that is not valid, has the same effect without a code. The agent is then not started. The caller gets this `text` in `agentError`. The same rule about private text applies as for `error.text` below.

`read` gets `stdout`, `stderr`, `exitCode`, `exitSignal`, `tooLarge` and `call`. The agent may have failed or been stopped, so the output can be incomplete. A stopped agent is first asked to end, and what it still prints then is included. When `tooLarge` is true, the agent printed more than 64 MB, and the end of its output is missing. `read` returns, or promises within half a second:

| Field          | Meaning                                              |
| -------------- | ---------------------------------------------------- |
| `text`         | The answer as text. With a schema, it is JSON.       |
| `model`        | The model that answered, if the agent reports it.    |
| `conversation` | The ID of the conversation, if the agent reports it. |
| `usage`        | What the agent says about its use, unchanged.        |
| `error`        | Only after a failure: `{ code, text }`.              |

When several models answered in one call, `model` names each of them once, in the order of their first message, as in `a, b, c`. Then it equals no requested model, and `isAlias` should return false. The adapter for Claude does this. It counts the messages of the main conversation, not those of subagents.

Half a second is the limit for a promise. A reader that works without a pause cannot be stopped, so its answer counts also when it takes longer.

All of this is plain data. A property must not give a new value each time it is read, and nothing in it may be a promise.

`error.code` is `signed-out`, `limit-reached`, `model-not-available` or `conversation-not-found`. When `tooLarge` is true and the missing end belongs to the answer, it is `answer-too-large`. Without a code, the failure is `other`. An exit code other than 0 is always a failure, also when `read` returns no `error`. The core gives the last line of `error.text` to the caller. When this line contains the question or other private text, the caller gets nothing of it.

### The safety test

`agent-ask check` tries to break the limits. For that, `program` can have one more field, `check`. It works in one of two ways.

An agent that can run a command inside its limits without a model has:

| Field                    | Meaning                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `prepare(call, command)` | Returns the same as `prepare` above, but to run `command`, a list of a program and its arguments, inside the limits of `call`. |
| `calls(run)`             | Returns a list of texts, one for each tool call in the output of the agent, with its complete command or its path or address.  |

For an agent that speaks the Claude Messages interface, a small server on this computer takes the place of the model. Such an adapter has:

| Field                    | Meaning                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| `env({ url, settings })` | Returns the variables that make the agent use the server, with an empty folder for its settings. |
| `readOrder(path)`        | Returns the tool call that reads a file: `{ name, input }`.                                      |
| `readTools`              | The names of all tools that only read. Any other tool that the agent offers fails the test.      |
| `calls(run)`             | As above.                                                                                        |

Without `check`, the command says that the adapter has no safety test.

## An agent without a local program

[examples/http-agent.mjs](../examples/http-agent.mjs) is a complete example. The adapter has one function `request(call, signal)` instead of `program`. It gets the same `call` and returns, or promises, the same object as `read`. It must stop when `signal` aborts. The request ends when its promise settles. When the caller cancels while the function itself still runs, and the promise has settled by the time the function returns, the answer counts. The time that `onStart` of the caller takes also counts: when the time is over as `onStart` returns, an answer that came meanwhile is too late. It then has half a second to return what it has, for example the conversation and a part of the text. The core starts no program, and `agentVersion` is null. `onStart` of the caller runs as soon as `request` was called.

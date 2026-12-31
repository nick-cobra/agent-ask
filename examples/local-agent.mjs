// An adapter for an imaginary agent with a local program, "parrot".
// `parrot ask --read DIR --model NAME` reads the question from the standard
// input and prints one JSON object.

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
  // "small" is a short name. The agent reports the full name.
  isAlias: (requested, reported) => requested === "small" && /^parrot-small-\d+$/.test(reported),
  program: {
    command: "parrot",
    systems: ["darwin", "linux"],
    versionArguments: ["--version"],
    readVersion: (output) => /^parrot (\d+\.\d+\.\d+)$/m.exec(output)?.[1] ?? null,
    isSafeVersion: (version) => version.startsWith("1."),
    prepare(call) {
      return {
        args: [
          "ask",
          ...call.folders.flatMap((folder) => ["--read", folder]),
          ...(call.model ? ["--model", call.model] : []),
        ],
      };
    },
    read({ stdout, stderr, exitCode }) {
      if (exitCode !== 0) {
        const code = /not signed in/i.test(stderr) ? "signed-out" : "other";
        return { text: stdout, error: { code, text: stderr } };
      }
      const { answer, model } = JSON.parse(stdout);
      return { text: answer, model };
    },
  },
};

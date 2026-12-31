// Lets a test of an adapter for macOS run on another system.
Object.defineProperty(process, "platform", { value: "darwin", configurable: true });

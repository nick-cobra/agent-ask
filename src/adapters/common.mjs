import { copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Both agents also take a title for a conversation, and Codex begins a new
 * conversation when it does not know one. So only an ID is passed on.
 */
export function wrongConversation({ conversation }) {
  if (conversation === undefined || UUID.test(conversation)) return null;
  return {
    error: { code: "conversation-not-found", text: "This is not the ID of a conversation" },
  };
}

/** The begin of the line that the limit of the output has cut, or nothing. */
export function cutLine({ stdout, tooLarge }) {
  if (!tooLarge) return "";
  const begin = stdout.lastIndexOf("\n") + 1;
  return stdout.slice(begin, begin + 1_000);
}

/**
 * Copies the images to the private folder. The agent gets only names from here,
 * because a character in the original name could have a meaning for it.
 */
export async function copyImages({ images, privateFolder }) {
  const folder = join(privateFolder, "images");
  await mkdir(folder);
  const copies = images.map((image, index) => {
    const extension = /^\.[a-z0-9]+$/i.exec(extname(image))?.[0] ?? "";
    return join(folder, `${index + 1}${extension}`);
  });
  await Promise.all(images.map((image, index) => copyFile(image, copies[index])));
  return { folder, copies };
}

/** Something else in this place could open the folder for others, or bring settings into the call. */
export async function createFolder(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const found = await lstat(path);
  const isOwn = found.uid === process.getuid() && (found.mode & 0o077) === 0;
  if (!found.isDirectory() || !isOwn) {
    throw new Error(`This is not a folder for the user only: ${path}`);
  }
}

/**
 * Creates a folder inside `~/.agent-ask`. The folders above it are checked too,
 * because someone who can change one of them could replace the kept one.
 */
export async function createKeptFolder(home, path) {
  let folder = home;
  for (const name of relative(home, path).split(sep)) {
    folder = join(folder, name);
    await createFolder(folder);
  }
}

/** An agent can read its working folder, so nothing that the caller did not give may be there. */
export async function checkEmpty(folder) {
  // The name helps with a hidden file, such as .DS_Store from the Finder of macOS.
  const [name] = await readdir(folder);
  // The caller gets only the last line, so a line break in a name must not start one.
  const shown = [name ?? "", folder].map((text) => JSON.stringify(text).slice(1, -1));
  if (name) throw new Error(`This folder must be empty, but it has ${shown[0]}: ${shown[1]}`);
}

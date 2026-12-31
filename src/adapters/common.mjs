import { copyFile, mkdir } from "node:fs/promises";
import { extname, join } from "node:path";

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

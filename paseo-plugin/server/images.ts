import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, link, unlink, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stateDirectory } from "./config.js";

const extensions: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const maxBytes = 32 * 1024 * 1024;

/** Use received bytes only: a VM path must never become a host file read. */
export function splitToolImages(content: unknown) {
  const images: { data?: string; mimeType?: string }[] = [];
  const sanitized = Array.isArray(content)
    ? content.map((part) => {
        if (part?.type !== "image") return part;
        images.push({
          data: part.source?.type === "base64" ? part.source.data : part.data,
          mimeType: part.source?.media_type ?? part.mimeType,
        });
        return { type: "text", text: "[image]" };
      })
    : content;
  return { content: sanitized, images };
}

/** Native Paseo markdown renders local attachments on the selected daemon host. */
export async function renderToolImage(
  image: { data?: string; mimeType?: string },
  directory = join(stateDirectory(), "paseo-attachments"),
): Promise<string> {
  const extension = extensions[image.mimeType ?? ""];
  const data = image.data;
  if (
    !extension ||
    typeof data !== "string" ||
    !data.length ||
    data.length > Math.ceil(maxBytes / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(data) ||
    data.length % 4 === 1
  )
    throw new Error("Unsupported or invalid image attachment");
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || bytes.length > maxBytes)
    throw new Error("Image attachment exceeds size limit");
  const hash = createHash("sha256").update(bytes).digest("hex");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${hash}.${extension}`);
  const temporary = join(directory, `.pending-${randomUUID()}`);
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    // Publish without replacing an attachment another result/session is using.
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readFile(path);
      if (!existing.equals(bytes)) throw new Error("Image attachment content mismatch");
    }
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  const source = pathToFileURL(path).href.replace(/\(/gu, "%28").replace(/\)/gu, "%29");
  return `\n\n![Image](${source})\n\n`;
}

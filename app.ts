import { execFile, execPath, processStatus } from "@exact/child-process";
import type { Answer, Sources, Storage } from "./app.contract.d.ts";
import {
  availableFilename, convertSticker, instagramURL, makeTrimPreview, prepareMedia,
  stickerFilename, validateSticker,
  type Media, type Process, type Source, type Workspace,
} from "./src/sticker.ts";

const ROOT = "app:/tmp/stickers";
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export const grants = `
fs.read doc:/
fs.write doc:/
fs.read ${ROOT}
fs.write ${ROOT}
process.spawn path:ffmpeg
process.spawn path:ffprobe
process.spawn path:gallery-dl
process.spawn /opt/homebrew/bin/ffmpeg
process.spawn /opt/homebrew/bin/ffprobe
process.spawn /opt/homebrew/bin/gallery-dl
process.spawn /usr/local/bin/ffmpeg
process.spawn /usr/local/bin/ffprobe
process.spawn /usr/local/bin/gallery-dl
process.spawn /opt/local/bin/ffmpeg
process.spawn /opt/local/bin/ffprobe
process.spawn /opt/local/bin/gallery-dl
process.spawn home:/.local/bin/ffmpeg
process.spawn home:/.local/bin/ffprobe
process.spawn home:/.local/bin/gallery-dl
`;

const spawnPrefix = "process.spawn ";
const toolTargets = grants.split("\n")
  .filter((line) => line.startsWith(spawnPrefix))
  .map((line) => line.slice(spawnPrefix.length));

async function findTool(tool: Process): Promise<string> {
  for (const target of toolTargets) {
    if ((target === `path:${tool}` || target.endsWith(`/${tool}`)) && await execPath(target)) return target;
  }
  throw new Error(tool === "gallery-dl"
    ? "Couldn’t find gallery-dl. You can still add a local copy."
    : `Couldn’t find ${tool}. Check that FFmpeg and ffprobe are both installed.`);
}

function jobFolder(bucket: string): string {
  return `${ROOT}/${bucket}`;
}

function workspace(storage: Storage, bucket: string, id: string): Workspace {
  const dir = jobFolder(bucket);
  return {
    async run(tool: Process, args) {
      const target = await findTool(tool);
      const result = await execFile(target, args, {
        cwd: dir, encoding: "utf8", timeout: tool === "ffmpeg" ? 300_000 : 90_000,
      });
      if (result.code !== 0) {
        throw new Error(result.stderr.trim().split("\n").at(-1) || `${tool} stopped before finishing.`);
      }
      return result.stdout;
    },
    list: () => storage.fs.readdir(dir),
    read: async (file) => new Uint8Array(await storage.fs.readFile(`${dir}/${file}`)),
    size: async (file) => (await storage.fs.stat(`${dir}/${file}`)).size,
    report: async (stage) => {
      await storage.fs.atomicWriteFile(`${dir}/${id}.stage`, encoder.encode(stage));
    },
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try adding the file again.";
}

const sources: Sources = {
  async prepare([uri, name, isLink], _store, storage) {
    let url = "";
    try {
      if (isLink) url = instagramURL(uri);
      if (!processStatus().available) throw new Error("Open the macOS app to convert stickers.");
      await findTool("ffmpeg");
      await findTool("ffprobe");
      if (isLink) await findTool("gallery-dl");
      const bucket = crypto.randomUUID();
      await storage.fs.mkdir(jobFolder(bucket));

      const source: Source = isLink
        ? { kind: "instagram", url }
        : { kind: "file", path: await storage.fs.realpath(uri), name };
      const media = await prepareMedia(workspace(storage, bucket, "import"), source);
      return { error: "", url, items: media.map((item, index) => ({
        ...item, bucket, id: `${bucket}-${index + 1}`,
      })) };
    } catch (error) {
      return { error: message(error), url, items: [] };
    }
  },
  async trimPreview([bucket, id, path, name, duration], _store, storage) {
    try {
      const media: Media = { path, name, duration, still: false };
      const file = `${id}-preview.mp4`;
      await makeTrimPreview(workspace(storage, bucket, id), media, file);
      return { path: `${jobFolder(bucket)}/${file}`, error: "" };
    } catch {
      return { path: "", error: "Couldn’t make a video preview. You can still choose the time range." };
    }
  },
  async encode([bucket, id, path, name, duration, still, start, length], _store, storage) {
    try {
      const media: Media = { path, name, duration, still };
      const output = stickerFilename(id);
      const job = workspace(storage, bucket, id);
      const sticker = await convertSticker(job, media, output, { start, duration: length });
      const folder = jobFolder(bucket);
      let preview = "";
      if (!still) {
        const animated = `${id}-sticker.webp`;
        // Exact's macOS image view plays animated WebP but only shows frame one of an APNG.
        try {
          await job.run("ffmpeg", [
            "-v", "error", "-nostdin", "-y", "-ignore_loop", "1", "-i", output,
            "-c:v", "libwebp_anim", "-lossless", "1", "-loop", "0",
            "-fps_mode", "passthrough", animated,
          ]);
          preview = `${folder}/${animated}`;
        } catch {
          // Keep the validated APNG available to save when preview encoding is unavailable.
        }
      }
      return { ...sticker, file: `${folder}/${output}`, preview, error: "" };
    } catch (error) {
      return { file: "", preview: "", bytes: 0, width: 0, duration: 0, error: message(error) };
    }
  },
  async stage([bucket, id], _store, storage) {
    const dir = jobFolder(bucket);
    try {
      storage.fs.watch(dir);
      return { text: decoder.decode(await storage.fs.readFile(`${dir}/${id}.stage`)) };
    } catch {
      return { text: "" };
    }
  },
  async exportBatch([folder, entries], _store, storage) {
    let saved = 0;
    try {
      const used = new Set((await storage.fs.readdir(folder)).map((name) => name.normalize("NFC").toLowerCase()));
      for (const entry of entries) {
        const name = availableFilename(stickerFilename(entry.name), used);
        const bytes = await storage.fs.readFile(entry.file);
        validateSticker(new Uint8Array(bytes));
        await storage.fs.atomicWriteFile(`${folder}/${name}`, bytes);
        used.add(name.normalize("NFC").toLowerCase());
        saved++;
      }
      return { text: `Saved ${saved} ${saved === 1 ? "sticker" : "stickers"}.` };
    } catch {
      return { text: `Saved ${saved} of ${entries.length}. Check that you can write to the folder and try again.` };
    }
  },
  async saveName([name]) {
    return { text: stickerFilename(name) };
  },
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);

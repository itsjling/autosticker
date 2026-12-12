import { execFile, execPath, processStatus, spawn } from "@exact/child-process";
import type { Answer, Sources, Storage } from "./app.contract.d.ts";
import {
  availableFilename, checkSticker, clipFor, ENCODE_PASSES, instagramURL, prepareMedia,
  progressPercent, STICKER_SIZE_ERROR, stickerFilename, stickerPass, trimPreviewArgs, validateSticker,
  type Media, type Process, type ProcessProgress, type Source, type Workspace,
} from "./src/sticker.ts";

const ROOT = "app:/tmp/stickers";

export const grants = `
fs.read doc:/
fs.write doc:/
fs.read ${ROOT}
fs.write ${ROOT}
process.spawn bundle:/Helpers/media/ffmpeg
process.spawn bundle:/Helpers/media/ffprobe
process.spawn path:gallery-dl
process.spawn /opt/homebrew/bin/gallery-dl
process.spawn /usr/local/bin/gallery-dl
process.spawn /opt/local/bin/gallery-dl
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
    : "This copy of autosticker is missing its media tools. Reinstall autosticker.");
}

function jobFolder(bucket: string): string {
  return `${ROOT}/${bucket}`;
}

function workspace(storage: Storage, bucket: string): Workspace {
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
    async report() {},
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Try adding the file again.";
}

function streamFFmpeg(target: string, dir: string, args: string[], progress: ProcessProgress) {
  let percent = 0;
  let done = false;
  let error = "";
  let output = "";
  let stderr = "";
  return spawn(target, ["-nostats", "-stats_period", "0.25", "-progress", "pipe:1", ...args], {
    cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    exactStream(event) {
      if (event.type === "stdout") {
        output = (output + String(event.data)).slice(-4096);
        percent = Math.max(percent, progressPercent(output, progress));
      } else if (event.type === "stderr") {
        stderr = (stderr + String(event.data)).slice(-2048);
      } else if (event.type === "error") {
        done = true;
        error = event.message;
      } else if (event.type === "close") {
        done = true;
        if (event.code !== 0) error ||= stderr.trim().split("\n").at(-1) || "FFmpeg stopped before finishing.";
        if (!error) percent = 100;
      }
      return { percent, done, error };
    },
  });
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
      const media = await prepareMedia(workspace(storage, bucket), source);
      return { error: "", url, items: media.map((item, index) => ({
        ...item, bucket, id: `${bucket}-${index + 1}`,
      })) };
    } catch (error) {
      return { error: message(error), url, items: [] };
    }
  },
  async runMedia([bucket, id, path, name, duration, still, start, length, attempt, preparing]) {
    try {
      const target = await findTool("ffmpeg");
      const dir = jobFolder(bucket);
      if (preparing) {
        return await streamFFmpeg(target, dir, trimPreviewArgs(path, `${id}-preview.mp4`), {
          stage: "Preparing preview", seconds: duration,
        });
      }
      const media: Media = { path, name, duration, still };
      const clip = clipFor(media, { start, duration: length });
      const pass = stickerPass(media, stickerFilename(id), clip, attempt);
      return await streamFFmpeg(target, dir, pass.args, pass.progress);
    } catch (error) {
      return { percent: -1, done: true, error: message(error) };
    }
  },
  async trimPreview([bucket, id, duration], _store, storage) {
    const job = workspace(storage, bucket);
    const preview = `${id}-preview.mp4`;
    const folder = jobFolder(bucket);
    const result = { path: `${folder}/${preview}`, poster: "", aspect: 16 / 9, filmstrip: "", error: "" };
    const poster = `${id}-poster.png`;
    try {
      await job.run("ffmpeg", ["-v", "error", "-nostdin", "-y", "-i", preview, "-frames:v", "1", poster]);
      const png = await job.read(poster);
      const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
      result.aspect = header.getUint32(16) / header.getUint32(20);
      result.poster = `${folder}/${poster}`;
    } catch {
      // The video can play without a poster.
    }
    const filmstrip = `${id}-timeline.png`;
    try {
      await job.run("ffmpeg", [
        "-v", "error", "-nostdin", "-y", ...(duration > 24 ? ["-skip_frame", "nokey"] : []),
        "-i", preview,
        "-vf", `fps=${8 / duration}:round=up,scale=96:64:force_original_aspect_ratio=increase,crop=96:64,setsar=1,tile=8x1`,
        "-frames:v", "1", filmstrip,
      ]);
      result.filmstrip = `${folder}/${filmstrip}`;
    } catch {
      // The timeline still supports scrubbing and trimming without thumbnails.
    }
    return result;
  },
  async finishSticker([bucket, id, still, attempt], _store, storage) {
    const empty = { file: "", preview: "", bytes: 0, width: 0, duration: 0, retry: false, error: "" };
    try {
      const output = stickerFilename(id);
      const job = workspace(storage, bucket);
      const sticker = await checkSticker(job, output);
      if (!sticker) {
        if (attempt < ENCODE_PASSES) return { ...empty, retry: true };
        throw new Error(STICKER_SIZE_ERROR);
      }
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
      return { ...empty, ...sticker, file: `${folder}/${output}`, preview };
    } catch (error) {
      return { ...empty, error: message(error) };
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

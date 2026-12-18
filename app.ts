import { execFile, execPath, processStatus, spawn } from "@exact/child-process";
import type { Answer, Result, Sources, Storage } from "./app.contract.d.ts";
import {
  availableFilename, checkSticker, clipFor, cropFor, defaultCrop, ENCODE_PASSES, instagramURL,
  MissingInstagramDownloader, prepareMedia, progressPercent, STICKER_SIZE_ERROR, stickerFilename,
  stickerPass, stillPreviewArgs, trimPreviewArgs, validateSticker,
  type Crop, type Media, type Process, type ProcessProgress, type Source, type Workspace,
} from "./src/sticker.ts";

const ROOT = "app:/data/stickers";
const LIBRARY = "app:/data/sticker-library.json";
const instagramImportFlag = import.meta.env.AUTOSTICKER_INSTAGRAM_IMPORT ?? "0";
const buildTrust = import.meta.env.EXACT_UPDATE_TRUST ?? "development";
const instagramImportEnabled = buildTrust === "development" && instagramImportFlag === "1";
const instagramImportUnavailable = "Link import is unavailable. Choose a local file.";
const decoder = new TextDecoder();
const encoder = new TextEncoder();

type Job = Parameters<Sources["processJob"]>[0][0];
type JobUpdate = Result<"processJob">;

function jobUpdate(key: string): JobUpdate {
  return {
    key, done: true, percent: -1, error: "", url: "", items: [],
    preview: { path: "", poster: "", aspect: 1, filmstrip: "", error: "" },
    sticker: { file: "", preview: "", bytes: 0, width: 0, duration: 0, retry: false, error: "" },
    encoding: { size: 0, fps: 0, colors: 0 },
  };
}

export const grants = `
fs.read doc:/
fs.write doc:/
fs.read ${ROOT}
fs.write ${ROOT}
fs.read ${LIBRARY}
fs.write ${LIBRARY}
process.spawn bundle:/Helpers/media/ffmpeg
process.spawn bundle:/Helpers/media/ffprobe
process.spawn path:gallery-dl
process.spawn /opt/homebrew/bin/gallery-dl
process.spawn /usr/local/bin/gallery-dl
process.spawn /opt/local/bin/gallery-dl
process.spawn home:/.local/bin/gallery-dl
process.spawn home:/.local/bin/yt-dlp
process.spawn path:yt-dlp
process.spawn /opt/homebrew/bin/yt-dlp
process.spawn /usr/local/bin/yt-dlp
process.spawn /opt/local/bin/yt-dlp
`;

const spawnPrefix = "process.spawn ";
const toolTargets = grants.split("\n")
  .filter((line) => line.startsWith(spawnPrefix))
  .map((line) => line.slice(spawnPrefix.length));

async function findTool(tool: Process): Promise<string> {
  for (const target of toolTargets) {
    if ((target === `path:${tool}` || target.endsWith(`/${tool}`)) && await execPath(target)) return target;
  }
  if (tool === "gallery-dl" || tool === "yt-dlp") throw new MissingInstagramDownloader(`Couldn’t find ${tool}.`);
  throw new Error("This copy of autosticker is missing its media tools. Reinstall autosticker.");
}

function jobFolder(bucket: string): string {
  return `${ROOT}/${bucket}`;
}

function sourceFile(name: string): string {
  return `source${name.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? ""}`;
}

function outputName(job: Job): string {
  return `${job.id}-${job.generation}`;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function ensureFolder(storage: Storage, path: string): Promise<void> {
  try {
    await storage.fs.mkdir(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
}

function normalizeJob(raw: Job): Job {
  const mediaWidth = typeof raw.mediaWidth === "number" && raw.mediaWidth > 0 ? raw.mediaWidth : 0;
  const mediaHeight = typeof raw.mediaHeight === "number" && raw.mediaHeight > 0 ? raw.mediaHeight : 0;
  const fallback = defaultCrop(mediaWidth, mediaHeight, raw.cropMode === "fit" ? "fit" : "crop");
  const crop = cropFor({ width: mediaWidth, height: mediaHeight }, {
    mode: raw.cropMode === "fit" ? "fit" : "crop",
    x: typeof raw.cropX === "number" ? raw.cropX : fallback.x,
    y: typeof raw.cropY === "number" ? raw.cropY : fallback.y,
    size: typeof raw.cropSize === "number" ? raw.cropSize : fallback.size,
  });
  return {
    ...raw,
    mediaWidth,
    mediaHeight,
    cropMode: crop.mode,
    cropX: crop.x,
    cropY: crop.y,
    cropSize: crop.size,
  };
}

async function restoreJob(storage: Storage, raw: Job): Promise<Job> {
  const job = normalizeJob(raw);
  if (job.state === "ready" || job.state === "trim" || job.state === "failed") return job;
  if (job.isLink && !instagramImportEnabled) {
    return { ...job, state: "failed", deadline: 0, error: instagramImportUnavailable };
  }
  if (job.trimPreview.path || job.trimPreview.poster || job.trimPreview.error) {
    return { ...job, state: "trim", deadline: 0 };
  }
  if (job.isLink || job.still || job.duration > 0) return { ...job, state: "paused", deadline: 0 };
  const local = sourceFile(job.name);
  try {
    await storage.fs.stat(`${jobFolder(job.bucket)}/${local}`);
    return { ...job, state: "paused", source: local, deadline: 0 };
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { ...job, state: "failed", deadline: 0, error: "Import was interrupted. Choose Replace File to try again." };
  }
}

async function removeLibraryFiles(storage: Storage, jobs: Job[], removed: Job[]): Promise<void> {
  for (const bucket of new Set(removed.map(job => job.bucket))) {
    if (!/^[a-f0-9-]{36}-[0-9]+$/.test(bucket)) continue;
    const folder = jobFolder(bucket);
    const kept = jobs.filter(job => job.bucket === bucket);
    const deleted = removed.filter(job => job.bucket === bucket);
    try {
      for (const name of await storage.fs.readdir(folder)) {
        const belongsToRemovedJob = deleted.some(job =>
          name.startsWith(`${job.id}-`) || (name === job.source && !kept.some(item => item.source === name)));
        if (kept.length === 0 || belongsToRemovedJob) await storage.fs.rm(`${folder}/${name}`);
      }
      if (kept.length === 0) await storage.fs.rm(folder);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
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

function streamFFmpeg(target: string, dir: string, args: string[], progress: ProcessProgress, update: JobUpdate) {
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
      return { ...update, percent, done, error };
    },
  });
}

async function prepareJob(job: Job, storage: Storage, update: JobUpdate): Promise<JobUpdate> {
  const { source: uri, name, isLink } = job;
  let url = "";
  try {
    if (isLink) {
      if (!instagramImportEnabled) throw new Error(instagramImportUnavailable);
      url = instagramURL(uri);
    }
    if (!processStatus().available) throw new Error("Open the macOS app to convert stickers.");
    await findTool("ffmpeg");
    await findTool("ffprobe");
    const bucket = job.bucket;
    await ensureFolder(storage, ROOT);
    await ensureFolder(storage, jobFolder(bucket));
    const local = sourceFile(name);
    if (!isLink && uri !== local) {
      await storage.fs.copyFile(uri, `${jobFolder(bucket)}/${local}`);
    }
    const source: Source = isLink
      ? { kind: "instagram", url }
      : { kind: "file", path: local, name };
    const media = await prepareMedia(workspace(storage, bucket), source);
    return { ...update, url, items: media.map((item, index) => ({
      ...item, bucket, id: `${bucket}-${index + 1}`,
    })) };
  } catch (error) {
    return { ...update, error: message(error), url };
  }
}

async function prepareStillPreview(job: Job, storage: Storage, update: JobUpdate): Promise<JobUpdate> {
  const { bucket, source: path, mediaWidth, mediaHeight } = job;
  const id = outputName(job);
  const ws = workspace(storage, bucket);
  const folder = jobFolder(bucket);
  const poster = `${id}-preview.png`;
  await ws.run("ffmpeg", stillPreviewArgs(path, poster));
  const png = await ws.read(poster);
  const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const w = header.getUint32(16);
  const h = header.getUint32(20);
  const aspect = w > 0 && h > 0 ? w / h : (mediaWidth > 0 && mediaHeight > 0 ? mediaWidth / mediaHeight : 1);
  return {
    ...update,
    percent: 100,
    preview: { path: "", poster: `${folder}/${poster}`, aspect, filmstrip: "", error: "" },
  };
}

async function runMedia(job: Job, storage: Storage, update: JobUpdate): Promise<JobUpdate> {
  const { bucket, source: path, name, duration, still, start, clipLength, attempt, mediaWidth, mediaHeight } = job;
  if (job.state === "preparing" && still) {
    return prepareStillPreview(job, storage, update);
  }
  const target = await findTool("ffmpeg");
  const dir = jobFolder(bucket);
  if (job.state === "preparing") {
    return streamFFmpeg(target, dir, trimPreviewArgs(path, `${outputName(job)}-preview.mp4`), {
      stage: "Preparing preview", seconds: duration,
    }, update);
  }
  const media: Media = { path, name, duration, still, width: mediaWidth, height: mediaHeight };
  const clip = clipFor(media, { start, duration: clipLength });
  const crop: Crop = cropFor(media, {
    mode: job.cropMode === "fit" ? "fit" : "crop",
    x: job.cropX,
    y: job.cropY,
    size: job.cropSize,
  });
  const pass = stickerPass(media, stickerFilename(outputName(job)), clip, attempt, crop);
  return streamFFmpeg(target, dir, pass.args, pass.progress, { ...update, encoding: pass.encoding });
}

async function finishPreview(media: Job, storage: Storage) {
  const { bucket, duration } = media;
  const id = outputName(media);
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
}
async function finishSticker(media: Job, storage: Storage, empty: JobUpdate["sticker"]) {
  const { bucket, still, attempt } = media;
  const id = outputName(media);
  try {
    const output = stickerFilename(id);
    const job = workspace(storage, bucket);
    const sticker = await checkSticker(job, output, { animated: !still });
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
}

const sources: Sources = {
  async buildFeatures() {
    return { instagramImport: instagramImportEnabled };
  },
  updateState(_args, _store, _storage, native) {
    return native?.available ? native.call({}) as Result<"updateState"> : { available: false };
  },
  checkForUpdates(_args, _store, _storage, native) {
    return native?.available ? native.call({ check: true }) as Result<"checkForUpdates"> : { available: false };
  },
  async readLibrary(_args, _store, storage) {
    const session = crypto.randomUUID();
    try {
      let bytes: ArrayBuffer;
      try {
        bytes = await storage.fs.readFile(LIBRARY);
      } catch (error) {
        if (isMissing(error)) return { jobs: [], session, nextId: 0, error: "" };
        throw error;
      }
      const record = JSON.parse(decoder.decode(bytes)) as { version: number; jobs: Job[] };
      if (record.version !== 1 || !Array.isArray(record.jobs)) throw new Error("Unknown library format.");
      const jobs = await Promise.all(record.jobs.map(job => restoreJob(storage, job)));
      const nextId = jobs.reduce((next, job) =>
        Math.max(next, Number(/^input-(\d+)$/.exec(job.id)?.[1] ?? "-1") + 1), 0);
      return { jobs, session, nextId, error: "" };
    } catch {
      return { jobs: [], session, nextId: 0, error: "Couldn’t open the sticker library." };
    }
  },
  async writeLibrary([jobs, removed], _store, storage) {
    try {
      const record = { version: 1, jobs: jobs.map(job => ({ ...job, deadline: 0 })) };
      await storage.fs.atomicWriteFile(LIBRARY, encoder.encode(JSON.stringify(record)));
      await removeLibraryFiles(storage, jobs, removed);
      return { jobs, removed, error: "" };
    } catch {
      return { jobs, removed: [], error: "Couldn’t save library changes." };
    }
  },
  async processJob([job, key], _store, storage) {
    const update = jobUpdate(key);
    try {
      switch (job.state) {
        case "reading":
          return await prepareJob(job, storage, update);
        case "preparing":
        case "encoding":
          return await runMedia(job, storage, update);
        case "filmstrip":
          return { ...update, preview: await finishPreview(job, storage) };
        case "checking": {
          const sticker = await finishSticker(job, storage, update.sticker);
          return { ...update, sticker, error: sticker.error };
        }
        default:
          return { ...update, error: "Couldn’t start this file." };
      }
    } catch (error) {
      return { ...update, error: message(error) };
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
      return { text: `Saved ${saved} ${saved === 1 ? "sticker" : "stickers"}.`, ok: true };
    } catch {
      return { text: `Saved ${saved} of ${entries.length}. Check that you can write to the folder and try again.`, ok: false };
    }
  },
  async saveName([name]) {
    return { text: stickerFilename(name) };
  },
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);

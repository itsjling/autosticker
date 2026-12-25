export const MAX_BYTES = 300 * 1024;
const STICKER_EXTENSION = ".png";

export type Source =
  | { kind: "file"; path: string; name: string }
  | { kind: "instagram"; url: string };

export type Stage = "Downloading" | "Reading" | "Preparing preview" | "Building filmstrip"
  | "Converting" | "Checking" | "Preparing sticker preview";
export type ProcessProgress =
  | { stage: "Preparing preview"; seconds: number }
  | { stage: "Converting"; attempt: number; frames: number };
export type Clip = { start: number; duration: number };
export type CropMode = "crop" | "fit";
export type Crop = { mode: CropMode; x: number; y: number; size: number };
export type Media = { path: string; name: string; duration: number; still: boolean; width: number; height: number };
export type Sticker = { file: string; width: number; duration: number; bytes: number };
export type Process = "ffmpeg" | "ffprobe" | "gallery-dl" | "yt-dlp";
export class MissingInstagramDownloader extends Error {}

export interface Workspace {
  run(tool: Process, args: string[], progress?: ProcessProgress): Promise<string>;
  list(): Promise<string[]>;
  read(file: string): Promise<Uint8Array>;
  size(file: string): Promise<number>;
  report(stage: Stage): Promise<void>;
}

const settings = [
  { size: 512, fps: 24, colors: 0 },
  { size: 512, fps: 20, colors: 192 },
  { size: 512, fps: 15, colors: 128 },
  { size: 384, fps: 15, colors: 128 },
  { size: 320, fps: 12, colors: 96 },
  { size: 256, fps: 10, colors: 64 },
  { size: 192, fps: 8, colors: 48 },
  { size: 128, fps: 6, colors: 32 },
  { size: 96, fps: 6, colors: 24 },
];
export const ENCODE_PASSES = settings.length;
export const STICKER_SIZE_ERROR = "Couldn’t fit this sticker within 307,200 bytes. Try a shorter clip or a tighter crop.";

export function progressPercent(output: string, progress: ProcessProgress): number {
  if (/^progress=end\r?$/m.test(output)) return 100;
  const samples = progress.stage === "Converting"
    ? [...output.matchAll(/^frame= *(\d+)\r?\n/gm)]
    : [...output.matchAll(/^out_time_us= *(\d+)\r?\n/gm)];
  const total = progress.stage === "Converting" ? progress.frames : progress.seconds * 1_000_000;
  if (!Number.isFinite(total) || total <= 0) return -1;
  return Math.min(99, Math.floor(100 * Number(samples.at(-1)?.[1] ?? 0) / total));
}

export function instagramURL(input: string): string {
  const error = "Paste a link to an Instagram post or Reel.";
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error(error);
  }
  if (url.protocol !== "https:" || !["www.instagram.com", "instagram.com", "m.instagram.com"].includes(url.host)
      || url.username || url.password || !/^\/(p|reel|tv)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
    throw new Error(error);
  }
  return `https://www.instagram.com${url.pathname.replace(/\/$/, "")}/`;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value));
  return {};
}

function positive(value: unknown): number {
  const number = typeof value === "number" || typeof value === "string" ? Number(value) : 0;
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function displayDimensions(stream: Record<string, unknown>): { width: number; height: number } {
  const width = positive(stream.width);
  const height = positive(stream.height);
  let rotation = 0;
  const tags = record(stream.tags);
  if (typeof tags.rotate === "number" || typeof tags.rotate === "string") {
    const parsed = Number(tags.rotate);
    if (Number.isFinite(parsed)) rotation = parsed;
  }
  if (Array.isArray(stream.side_data_list)) {
    for (const entry of stream.side_data_list) {
      const data = record(entry);
      if (typeof data.rotation === "number" && Number.isFinite(data.rotation)) {
        rotation = data.rotation;
        break;
      }
    }
  }
  return Math.abs(Math.round(rotation)) % 180 === 90 ? { width: height, height: width } : { width, height };
}

function probeMedia(probe: string, path: string, name: string): { media: Media; formatName: string } {
  const parsed: unknown = JSON.parse(probe);
  const { streams, format } = record(parsed);
  const stream = Array.isArray(streams)
    ? streams.map(record).find((candidate) => candidate.codec_type === "video" && record(candidate.disposition).attached_pic !== 1)
    : undefined;
  if (!stream || !positive(stream.width) || !positive(stream.height)) {
    throw new Error("This file does not contain a readable image or video.");
  }
  const { width, height } = displayDimensions(stream);
  const container = record(format);
  const formatName = typeof container.format_name === "string" ? container.format_name : "";
  const still = positive(stream.nb_frames) === 1 || formatName.endsWith("_pipe")
    || formatName === "image2" || formatName === "image2pipe";
  const duration = positive(stream.duration) || positive(container.duration);
  return {
    media: { path, name, still, duration: still ? 0 : duration, width, height },
    formatName,
  };
}

export function inspectMedia(probe: string, path: string, name: string): Media {
  return probeMedia(probe, path, name).media;
}

type ParsedPNG = {
  width: number;
  height: number;
  end: boolean;
  invalidChunk: boolean;
  idatCount: number;
  actlCount: number;
  frameCount: number;
  plays: number;
  fctlCount: number;
  fdatCount: number;
  duration: number;
};

function parsePNG(data: Uint8Array): ParsedPNG | null {
  const bytes = data.byteLength;
  const view = new DataView(data.buffer, data.byteOffset, bytes);
  if (bytes < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
      || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
    return null;
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  let invalidChunk = false;
  let idatCount = 0;
  let actlCount = 0;
  let frameCount = 0;
  let plays = 0;
  let fctlCount = 0;
  let fdatCount = 0;
  let duration = 0;
  let end = false;
  for (let offset = 8; offset + 12 <= bytes;) {
    const length = view.getUint32(offset);
    const kind = view.getUint32(offset + 4);
    const start = offset + 8;
    const next = start + length + 4;
    if (next > bytes) break;
    if (kind === 0x49444154) {
      idatCount++;
    } else if (kind === 0x6163544c) {
      if (length !== 8 || actlCount > 0 || idatCount > 0) {
        invalidChunk = true;
      } else {
        frameCount = view.getUint32(start);
        plays = view.getUint32(start + 4);
      }
      actlCount++;
    } else if (kind === 0x6663544c) {
      if (length !== 26) {
        invalidChunk = true;
      } else {
        fctlCount++;
        duration += view.getUint16(start + 20) / (view.getUint16(start + 22) || 100);
      }
    } else if (kind === 0x66644154) {
      if (length < 4 || idatCount === 0) invalidChunk = true;
      else fdatCount++;
    } else if (kind === 0x49454e44) {
      end = length === 0 && next === bytes;
      break;
    }
    offset = next;
  }
  return {
    width, height, end, invalidChunk, idatCount, actlCount, frameCount, plays, fctlCount, fdatCount,
    duration: Math.round(duration * 1e9) / 1e9,
  };
}

function inspectAnimatedWebP(data: Uint8Array): { frames: number; duration: number } | null {
  const bytes = data.byteLength;
  const view = new DataView(data.buffer, data.byteOffset, bytes);
  if (bytes < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250) {
    return null;
  }
  let frames = 0;
  let durationMs = 0;
  for (let offset = 12; offset + 8 <= bytes;) {
    const kind = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const next = start + length + (length & 1);
    if (start + length > bytes) break;
    if (kind === 0x414e4d46 && length >= 16) {
      frames++;
      durationMs += data[start + 12]! | (data[start + 13]! << 8) | (data[start + 14]! << 16);
    }
    offset = next;
  }
  return { frames, duration: Math.round(durationMs) / 1000 };
}

async function downloadInstagram(workspace: Workspace, url: string): Promise<string[]> {
  const downloaders: { tool: Process; prefix: string; args: string[] }[] = [
    {
      tool: "gallery-dl",
      prefix: "instagram-",
      args: [
        "--config-ignore", "--no-input", "--no-mtime", "--range", "1-20", "--directory", ".",
        "--filename", "instagram-{shortcode}-{num}.{extension}",
        "-o", "extractor.instagram.videos=merged",
      ],
    },
    {
      tool: "yt-dlp",
      prefix: "reel-",
      args: [
        "--ignore-config", "--no-playlist", "--playlist-items", "1", "--no-progress", "--no-cache-dir",
        "--socket-timeout", "15", "--retries", "0", "--format", "best[protocol=https][ext=mp4]/best[protocol=https]",
        "--output", "reel-%(id)s.%(ext)s",
      ],
    },
  ];
  const errors: unknown[] = [];
  for (const { tool, prefix, args } of downloaders) {
    try {
      await workspace.run(tool, [...args, "--", url]);
    } catch (error) {
      errors.push(error);
      continue;
    }
    const files = (await workspace.list()).filter((name) => name.startsWith(prefix)
      && /\.(avif|gif|heic|jpe?g|mov|mp4|png|webm|webp)$/i.test(name));
    if (files.length) return files.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  }
  const detail = errors.filter((error) => error instanceof Error).map((error) => error.message).join("\n");
  let reason = "Couldn’t download this Instagram post.";
  if (errors.length === downloaders.length && errors.every((error) => error instanceof MissingInstagramDownloader)) {
    reason = "Install gallery-dl or yt-dlp to import Instagram links.";
  } else if (/HTTP(?: Error)?\s*429|429 Too Many Requests|rate.limit/i.test(detail)) {
    reason = "Instagram is limiting downloads right now. Try again later.";
  } else if (/401 Unauthorized|403 Forbidden|login required|log in to|redirect to login/i.test(detail)) {
    reason = "Instagram refused the download.";
  }
  throw new Error(`${reason} You can add a local copy.`, { cause: new AggregateError(errors) });
}

export async function prepareMedia(workspace: Workspace, source: Source): Promise<Media[]> {
  let files: { path: string; name: string }[];
  if (source.kind === "instagram") {
    const url = instagramURL(source.url);
    await workspace.report("Downloading");
    files = (await downloadInstagram(workspace, url)).map((name) => ({ path: name, name }));
  } else {
    files = [source];
  }
  await workspace.report("Reading");
  const media: Media[] = [];
  for (const file of files) {
    try {
      const result = await workspace.run("ffprobe", [
        "-v", "error", "-protocol_whitelist", "file,pipe",
        "-show_format", "-show_streams", "-of", "json", "-i", file.path,
      ]);
      const probed = probeMedia(result, file.path, file.name);
      let item = probed.media;
      if (!item.still && !item.duration && (probed.formatName === "apng" || probed.formatName === "webp_anim")) {
        const bytes = await workspace.read(file.path);
        if (probed.formatName === "apng") {
          const png = parsePNG(bytes);
          if (png && png.actlCount === 1 && png.frameCount >= 2 && png.fctlCount > 0) {
            if (png.duration > 0) item = { ...item, duration: png.duration };
          } else if (png && png.idatCount > 0) {
            item = { ...item, still: true, duration: 0 };
          }
        } else {
          const webp = inspectAnimatedWebP(bytes);
          if (webp && webp.frames >= 2) {
            if (webp.duration > 0) item = { ...item, duration: webp.duration };
          } else if (webp) {
            item = { ...item, still: true, duration: 0 };
          }
        }
      }
      if (!item.still && !item.duration) {
        const progress = await workspace.run("ffmpeg", [
          ...decoder(file.path, 0), "-stats_period", "60", "-progress", "pipe:1", "-f", "null", "-",
        ]);
        const duration = positive([...progress.matchAll(/^out_time_us=(\d+)\r?$/gm)].at(-1)?.[1]) / 1_000_000;
        if (!duration) throw new Error("Couldn’t determine the video duration.");
        item = { ...item, duration };
      }
      media.push(item);
    } catch (cause) {
      if (files.length === 1) {
        throw new Error("Couldn’t read this file. Check that it opens as an image or video.", { cause });
      }
    }
  }
  if (!media.length) throw new Error("None of the items in this post could be read.");
  return media;
}

export function clipFor(media: Media, selection?: Clip): Clip {
  if (media.still) return { start: 0, duration: 0 };
  const { start, duration } = selection ?? { start: 0, duration: media.duration };
  if (!Number.isFinite(start) || !Number.isFinite(duration) || start < 0 || duration <= 0
      || start + duration > media.duration + 1e-7) {
    throw new Error("Choose a clip within this video.");
  }
  return { start, duration };
}

function decoder(path: string, start: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-protocol_whitelist", "file,pipe",
    ...(start > 0 ? ["-ss", String(start)] : []), "-i", path,
    "-map", "0:V:0", "-an", "-map_metadata", "-1",
  ];
}

export const MIN_CROP_SIZE = 0.15;

export function defaultCrop(width: number, height: number, mode: CropMode = "crop"): Crop {
  const aspect = width > 0 && height > 0 ? width / height : 1;
  const fracW = Math.min(1, 1 / aspect);
  const fracH = Math.min(1, aspect);
  return { mode, x: (1 - fracW) / 2, y: (1 - fracH) / 2, size: 1 };
}

export function cropFor(media: Pick<Media, "width" | "height">, selection?: Partial<Crop>): Crop {
  const mode: CropMode = selection?.mode === "fit" ? "fit" : "crop";
  const aspect = media.width > 0 && media.height > 0 ? media.width / media.height : 1;
  if (mode === "fit") return defaultCrop(media.width, media.height, "fit");
  const size = typeof selection?.size === "number" && Number.isFinite(selection.size)
    ? Math.min(1, Math.max(MIN_CROP_SIZE, selection.size))
    : 1;
  const fracW = size * Math.min(1, 1 / aspect);
  const fracH = size * Math.min(1, aspect);
  const fallbackX = (1 - fracW) / 2;
  const fallbackY = (1 - fracH) / 2;
  const x = typeof selection?.x === "number" && Number.isFinite(selection.x)
    ? Math.min(Math.max(0, 1 - fracW), Math.max(0, selection.x))
    : fallbackX;
  const y = typeof selection?.y === "number" && Number.isFinite(selection.y)
    ? Math.min(Math.max(0, 1 - fracH), Math.max(0, selection.y))
    : fallbackY;
  return { mode, x, y, size };
}

function cropFilter(media: Pick<Media, "width" | "height">, crop?: Crop): string[] {
  const resolved = cropFor(media, crop);
  if (resolved.mode === "fit") return [];
  const isFullSquare = media.width > 0 && media.width === media.height
    && resolved.size >= 1 - 1e-6 && resolved.x <= 1e-6 && resolved.y <= 1e-6;
  if (isFullSquare) return [];
  const size = Number(resolved.size.toFixed(6));
  const x = Number(resolved.x.toFixed(6));
  const y = Number(resolved.y.toFixed(6));
  const side = `max(2,min(iw,min(ih,round(${size}*min(iw,ih)))))`;
  return [`crop=w='${side}':h='${side}':x='max(0,min(iw-ow,round(${x}*iw)))':y='max(0,min(ih-oh,round(${y}*ih)))'`];
}

export function stillPreviewArgs(path: string, file: string): string[] {
  return [
    ...decoder(path, 0), "-vf",
    "scale='if(gt(max(iw,ih),1024),1024,iw)':'if(gt(max(iw,ih),1024),1024,ih)':force_original_aspect_ratio=decrease,setsar=1,format=rgba,sidedata=mode=delete",
    "-frames:v", "1", "-c:v", "png", "-update", "1", file,
  ];
}

export function trimPreviewArgs(path: string, file: string): string[] {
  return [
    ...decoder(path, 0), "-vf",
    "fps=24,scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
    "-c:v", "h264_videotoolbox", "-allow_sw", "1", "-b:v", "900k", "-pix_fmt", "yuv420p",
    "-g", "24", "-movflags", "+faststart", file,
  ];
}

export async function makeTrimPreview(workspace: Workspace, media: Media, file: string): Promise<void> {
  await workspace.report("Preparing preview");
  await workspace.run("ffmpeg", trimPreviewArgs(media.path, file), { stage: "Preparing preview", seconds: media.duration });
}

export function validateSticker(data: Uint8Array, options?: { animated?: boolean }): Omit<Sticker, "file"> {
  const bytes = data.byteLength;
  if (bytes > MAX_BYTES) throw new Error(STICKER_SIZE_ERROR);
  const png = parsePNG(data);
  if (!png) {
    throw new Error("The encoder did not produce a PNG.");
  }
  if (png.width !== png.height || png.width < 10 || png.width > 512) {
    throw new Error("The sticker must be square and at most 512 × 512.");
  }
  if (!png.end || png.invalidChunk || png.idatCount === 0) {
    throw new Error("The encoder did not produce a complete PNG.");
  }
  if (png.actlCount === 0) {
    if (png.fctlCount > 0 || png.fdatCount > 0) {
      throw new Error("The encoder did not produce a complete PNG.");
    }
    if (options?.animated === true) {
      throw new Error("The encoder didn’t produce a complete animation.");
    }
    return { width: png.width, bytes, duration: 0 };
  }
  if (options?.animated === false) {
    throw new Error("The encoder did not produce a static PNG.");
  }
  if (png.plays !== 0) {
    throw new Error("The sticker must loop forever.");
  }
  if (png.frameCount < 2 || png.fctlCount !== png.frameCount || png.fdatCount === 0
      || png.duration <= 0) {
    throw new Error("The encoder didn’t produce a complete animation.");
  }
  return { width: png.width, bytes, duration: png.duration };
}

export function stickerPass(media: Media, file: string, clip: Clip, attempt: number, crop?: Crop) {
  const setting = settings[attempt - 1];
  if (!setting) throw new Error("Unknown conversion pass.");
  const { size, fps, colors } = setting;
  const margin = Math.max(3, Math.round(size / 32));
  const edge = size - 2 * margin;
  const frames = media.still ? 1 : Math.max(2, Math.floor(clip.duration * fps + 1e-7));
  const frameRate = media.still ? 0 : frames < 3 ? Math.max(fps, Math.ceil(frames / clip.duration)) : fps;
  const timing = media.still
    ? []
    : [`trim=duration=${clip.duration}`, "setpts=PTS-STARTPTS", "tpad=stop_mode=clone:stop_duration=1", `fps=${frameRate}`];
  let filter = [
    ...timing,
    ...cropFilter(media, crop),
    `scale=${edge}:${edge}:force_original_aspect_ratio=decrease`, "setsar=1", "format=rgba", "sidedata=mode=delete",
    `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
  ].join(",");
  if (colors) {
    filter += `,split[frames][palette_input];[palette_input]palettegen=max_colors=${colors}[palette];[frames][palette]paletteuse=dither=bayer`;
  }
  const outputArgs = media.still
    ? ["-frames:v", "1", "-c:v", "png", "-compression_level", "9", "-update", "1", file]
    : ["-r", String(frameRate), "-frames:v", String(frames), "-compression_level", "9", "-plays", "0", "-f", "apng", file];
  return {
    encoding: { size, fps: frameRate, colors },
    args: [...decoder(media.path, clip.start), "-vf", filter, ...outputArgs],
    progress: { stage: "Converting", attempt, frames } as const,
  };
}

export async function checkSticker(
  workspace: Workspace, file: string, options?: { animated?: boolean },
): Promise<Sticker | null> {
  if (await workspace.size(file) > MAX_BYTES) return null;
  await workspace.report("Checking");
  return { file, ...validateSticker(await workspace.read(file), options) };
}

export async function convertSticker(
  workspace: Workspace, media: Media, file: string, selection?: Clip, crop?: Crop,
): Promise<Sticker> {
  const clip = clipFor(media, selection);
  await workspace.report("Converting");
  for (let attempt = 1; attempt <= ENCODE_PASSES; attempt++) {
    const { args, progress } = stickerPass(media, file, clip, attempt, crop);
    await workspace.run("ffmpeg", args, progress);
    const sticker = await checkSticker(workspace, file, { animated: !media.still });
    if (sticker) return sticker;
  }
  throw new Error(STICKER_SIZE_ERROR);
}

export function stickerFilename(name: string): string {
  const stem = name.replace(/\.[^.]+$/, "").replace(/(?:\.a?png)+$/i, "")
    .replace(/[\u0000-\u001f/:\\]/g, "-").replace(/^\.+/, "").trim();
  return `${Array.from(stem).slice(0, 60).join("") || "sticker"}${STICKER_EXTENSION}`;
}

export function availableFilename(name: string, used: ReadonlySet<string>): string {
  const stem = name.slice(0, -STICKER_EXTENSION.length);
  let next = name;
  for (let suffix = 2; used.has(next.normalize("NFC").toLowerCase()); suffix++) {
    next = `${stem} ${suffix}${STICKER_EXTENSION}`;
  }
  return next;
}

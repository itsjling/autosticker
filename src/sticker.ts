export const MAX_BYTES = 300_000;
export const MAX_SECONDS = 3;
const STICKER_EXTENSION = ".apng";

export type Source =
  | { kind: "file"; path: string; name: string }
  | { kind: "instagram"; url: string };

export type Stage = "Downloading" | "Reading" | "Preparing preview" | "Building filmstrip"
  | "Converting" | "Checking" | "Preparing sticker preview";
export type ProcessProgress =
  | { stage: "Preparing preview"; seconds: number }
  | { stage: "Converting"; attempt: number; frames: number };
export type Clip = { start: number; duration: number };
export type Media = { path: string; name: string; duration: number; still: boolean };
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
export const STICKER_SIZE_ERROR = "Couldn’t fit this clip under 300 KB. Try a shorter selection.";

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

export function inspectMedia(probe: string, path: string, name: string): Media {
  const parsed: unknown = JSON.parse(probe);
  const { streams, format } = record(parsed);
  const stream = Array.isArray(streams)
    ? streams.map(record).find((candidate) => candidate.codec_type === "video" && record(candidate.disposition).attached_pic !== 1)
    : undefined;
  if (!stream || !positive(stream.width) || !positive(stream.height)) {
    throw new Error("This file does not contain a readable image or video.");
  }
  const container = record(format);
  const formatName = typeof container.format_name === "string" ? container.format_name : "";
  const still = positive(stream.nb_frames) === 1 || formatName.endsWith("_pipe")
    || formatName === "image2" || formatName === "image2pipe";
  const duration = positive(stream.duration) || positive(container.duration);
  return { path, name, still, duration: still ? 0 : duration || MAX_SECONDS };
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
      media.push(inspectMedia(result, file.path, file.name));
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
  if (media.still) return { start: 0, duration: 1 };
  const { start, duration } = selection ?? { start: 0, duration: Math.min(media.duration, MAX_SECONDS) };
  if (!Number.isFinite(start) || !Number.isFinite(duration) || start < 0 || duration <= 0
      || duration > MAX_SECONDS || start + duration > media.duration + 1e-7) {
    throw new Error("Choose a clip of up to 3 seconds within this video.");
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

export function validateSticker(data: Uint8Array): Omit<Sticker, "file"> {
  const bytes = data.byteLength;
  if (bytes >= MAX_BYTES) throw new Error("Couldn’t fit this clip under 300 KB. Try a shorter selection.");
  const view = new DataView(data.buffer, data.byteOffset, bytes);
  if (bytes < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
      || view.getUint32(12) !== 0x49484452) {
    throw new Error("The encoder did not produce a PNG.");
  }
  const width = view.getUint32(16);
  if (width !== view.getUint32(20) || width < 10 || width > 512) {
    throw new Error("The sticker must be square and at most 512 × 512.");
  }
  let frameCount = 0;
  let delays = 0;
  let duration = 0;
  let end = false;
  for (let offset = 8; offset + 12 <= bytes;) {
    const length = view.getUint32(offset);
    const kind = view.getUint32(offset + 4);
    const start = offset + 8;
    const next = start + length + 4;
    if (next > bytes) break;
    if (kind === 0x6163544c && length === 8) {
      frameCount = view.getUint32(start);
      if (view.getUint32(start + 4) !== 0) throw new Error("The sticker must loop forever.");
    }
    if (kind === 0x6663544c && length === 26) {
      delays++;
      duration += (view.getUint16(start + 20) || 1) / (view.getUint16(start + 22) || 100);
    }
    if (kind === 0x49454e44 && length === 0) {
      end = next === bytes;
      break;
    }
    offset = next;
  }
  if (!end || frameCount < 2 || delays !== frameCount || duration > MAX_SECONDS + 1e-7) {
    throw new Error("The encoder didn’t produce a complete animation of up to 3 seconds.");
  }
  return { width, bytes, duration: Math.round(duration * 1e9) / 1e9 };
}

export function stickerPass(media: Media, file: string, clip: Clip, attempt: number) {
  const setting = settings[attempt - 1];
  if (!setting) throw new Error("Unknown conversion pass.");
  const { size, fps, colors } = setting;
  const margin = Math.max(3, Math.round(size / 32));
  const edge = size - 2 * margin;
  const frames = media.still ? 2 : Math.max(2, Math.floor(clip.duration * fps + 1e-7));
  const frameRate = media.still ? 2 : frames < 3 ? Math.max(fps, Math.ceil(frames / clip.duration)) : fps;
  const timing = media.still
    ? ["loop=loop=1:size=1:start=0", "setpts=N/(2*TB)"]
    : [`trim=duration=${clip.duration}`, "setpts=PTS-STARTPTS", "tpad=stop_mode=clone:stop_duration=1", `fps=${frameRate}`];
  let filter = [
    ...timing,
    `scale=${edge}:${edge}:force_original_aspect_ratio=decrease`, "setsar=1", "format=rgba",
    `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
  ].join(",");
  if (colors) {
    filter += `,split[frames][palette_input];[palette_input]palettegen=max_colors=${colors}[palette];[frames][palette]paletteuse=dither=bayer`;
  }
  return {
    encoding: { size, fps: frameRate, colors },
    args: [
      ...decoder(media.path, clip.start), "-vf", filter,
      "-r", String(frameRate), "-frames:v", String(frames), "-compression_level", "9",
      "-plays", "0", "-f", "apng", file,
    ],
    progress: { stage: "Converting", attempt, frames } as const,
  };
}

export async function checkSticker(workspace: Workspace, file: string): Promise<Sticker | null> {
  if (await workspace.size(file) >= MAX_BYTES) return null;
  await workspace.report("Checking");
  return { file, ...validateSticker(await workspace.read(file)) };
}

export async function convertSticker(
  workspace: Workspace, media: Media, file: string, selection?: Clip,
): Promise<Sticker> {
  const clip = clipFor(media, selection);
  await workspace.report("Converting");
  for (let attempt = 1; attempt <= ENCODE_PASSES; attempt++) {
    const { args, progress } = stickerPass(media, file, clip, attempt);
    await workspace.run("ffmpeg", args, progress);
    const sticker = await checkSticker(workspace, file);
    if (sticker) return sticker;
  }
  throw new Error(STICKER_SIZE_ERROR);
}

export function stickerFilename(name: string): string {
  const stem = name.replace(/\.[^.]+$/, "").replace(/(?:\.apng)+$/i, "")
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

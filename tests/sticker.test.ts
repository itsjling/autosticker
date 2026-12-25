import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  availableFilename, checkSticker, convertSticker, cropFor, defaultCrop, inspectMedia, instagramURL, makeTrimPreview,
  MIN_CROP_SIZE, prepareMedia, progressPercent, stickerFilename, stillPreviewArgs, validateSticker,
  type Stage, type Workspace,
} from "../src/sticker.ts";

let dir: string;
const stages: Stage[] = [];

async function run(tool: string, args: string[]): Promise<string> {
  const process = Bun.spawn([tool, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([process.exited, process.stdout.text(), process.stderr.text()]);
  if (code !== 0) throw new Error(stderr);
  return stdout;
}

const workspace: Workspace = {
  run,
  list: () => readdir(dir),
  read: (name) => readFile(join(dir, name)),
  size: async (name) => (await stat(join(dir, name))).size,
  report: async (stage) => { stages.push(stage); },
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "autosticker-test-"));
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=25:d=2",
    "-f", "lavfi", "-i", "color=blue:s=320x180:r=25:d=3",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
    "-c:v", "libx264", "split.mp4",
  ]);
  await run("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3",
    "-c:v", "libx264", "motion.mp4",
  ]);
  await run("ffmpeg", ["-v", "error", "-i", "split.mp4", "-frames:v", "1", "photo.png"]);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function media(name: string) {
  const [item] = await prepareMedia(workspace, { kind: "file", path: name, name });
  if (!item) throw new Error("Fixture was empty");
  return item;
}

describe("sticker conversion", () => {
  test("reports completed FFmpeg samples for the current pass", () => {
    const encoding = { stage: "Converting", attempt: 2, frames: 24 } as const;
    const preview = { stage: "Preparing preview", seconds: 8 } as const;
    expect(progressPercent("", encoding)).toBe(0);
    expect(progressPercent("frame=6\r\nprogress=continue\r\nframe=12\nframe=2", encoding)).toBe(50);
    expect(progressPercent("frame=24\nprogress=continue\n", encoding)).toBe(99);
    expect(progressPercent("frame=24\nprogress=end\n", encoding)).toBe(100);
    expect(progressPercent("out_time_us=2000000\n", preview)).toBe(25);
  });

  test("uses the chosen part of a long clip", async () => {
    const video = await media("split.mp4");
    expect(video.duration).toBe(5);
    await makeTrimPreview(workspace, video, "preview.mp4");
    expect((await media("preview.mp4")).duration).toBeCloseTo(5, 1);
    const sticker = await convertSticker(workspace, video, "trimmed.png", { start: 2.1, duration: 2.5 });
    expect(sticker.duration).toBeCloseTo(2.5);
    expect(sticker.bytes).toBeLessThanOrEqual(307_200);
    const process = Bun.spawn([
      "ffmpeg", "-v", "error", "-i", "trimmed.png",
      "-vf", "crop=2:2:(iw-2)/2:(ih-2)/2,scale=1:1", "-frames:v", "1",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], { cwd: dir, stdout: "pipe", stderr: "inherit" });
    const pixel = new Uint8Array(await new Response(process.stdout).arrayBuffer());
    expect(await process.exited).toBe(0);
    expect(pixel[2]).toBeGreaterThan(200);
    expect(pixel[0]).toBeLessThan(20);
    const longer = await convertSticker(workspace, video, "long-selection.png", { start: 1, duration: 4 });
    expect(longer.duration).toBeCloseTo(4);
    expect(longer.bytes).toBeLessThanOrEqual(307_200);
    await expect(convertSticker(workspace, video, "past-end.png", { start: 4, duration: 2 }))
      .rejects.toThrow("within this video");
  }, 120_000);

  test("fits motion under the byte cap and validates the real file", async () => {
    const sticker = await convertSticker(workspace, await media("motion.mp4"), "motion.png");
    expect(sticker.bytes).toBeLessThanOrEqual(307_200);
    expect(sticker.width).toBeLessThanOrEqual(512);
    expect(sticker.duration).toBeCloseTo(3);
    expect(stages).toContain("Converting");
    expect(stages.at(-1)).toBe("Checking");
    const bytes = await workspace.read(sticker.file);
    expect(validateSticker(bytes).bytes).toBe(bytes.length);
    expect(() => validateSticker(bytes.subarray(0, bytes.length - 12))).toThrow();
  }, 120_000);

  test("accepts the exact byte limit and rejects one byte over", async () => {
    const square = await convertSticker(workspace, await media("photo.png"), "square.png");
    const data = await workspace.read(square.file);
    async function checkPaddedSticker(bytes: number) {
      const chunk = Buffer.alloc(bytes - data.length, 32);
      chunk.writeUInt32BE(chunk.length - 12, 0);
      chunk.write("tEXtPad\0", 4);
      chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)), chunk.length - 4);
      const sticker = Buffer.concat([data.subarray(0, -12), chunk, data.subarray(-12)]);
      await writeFile(join(dir, "boundary.png"), sticker);
      return checkSticker(workspace, "boundary.png");
    }
    const limit = 307_200;
    expect(await checkPaddedSticker(limit)).toMatchObject({ bytes: limit });
    expect(await checkPaddedSticker(limit + 1)).toBeNull();
  });

  test("exports a still as a static PNG and strips EXIF metadata", async () => {
    const photo = await media("photo.png");
    expect(photo.still).toBe(true);
    const result = await convertSticker(workspace, photo, "still.png");
    expect(result.duration).toBe(0);
    expect(result.width).toBe(512);
    const stillBytes = await workspace.read("still.png");
    expect(Buffer.from(stillBytes).includes(Buffer.from("acTL"))).toBe(false);
    expect(validateSticker(stillBytes, { animated: false }).duration).toBe(0);
    expect(() => validateSticker(stillBytes, { animated: true })).toThrow();

    await copyFile(resolve("assets/orange-sticker.png"), join(dir, "with-exif.png"));
    const exifSource = await workspace.read("with-exif.png");
    expect(Buffer.from(exifSource).includes(Buffer.from("eXIf"))).toBe(true);
    const cleaned = await convertSticker(workspace, await media("with-exif.png"), "cleaned.png");
    expect(cleaned.duration).toBe(0);
    const cleanedBytes = await workspace.read("cleaned.png");
    expect(Buffer.from(cleanedBytes).includes(Buffer.from("eXIf"))).toBe(false);
  });

  test("reads real duration of APNG inputs and trims without adding a frozen tail", async () => {
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=10:d=1",
      "-plays", "0", "-f", "apng", "one-sec.png",
    ]);
    await run("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=10:d=2",
      "-f", "lavfi", "-i", "color=blue:s=64x64:r=10:d=3",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
      "-plays", "0", "-f", "apng", "five-sec.apng",
    ]);

    const shortApng = await media("one-sec.png");
    expect(shortApng.still).toBe(false);
    expect(shortApng.duration).toBeCloseTo(1, 2);
    const shortSticker = await convertSticker(workspace, shortApng, "short-out.png");
    expect(shortSticker.duration).toBeCloseTo(1, 2);

    const longApng = await media("five-sec.apng");
    expect(longApng.still).toBe(false);
    expect(longApng.duration).toBeCloseTo(5, 2);
    const fullSticker = await convertSticker(workspace, longApng, "full-out.png");
    expect(fullSticker.duration).toBeCloseTo(5, 2);
    expect(fullSticker.bytes).toBeLessThanOrEqual(307_200);
    const longSticker = await convertSticker(workspace, longApng, "long-out.png", { start: 2.1, duration: 2 });
    expect(longSticker.duration).toBeCloseTo(2, 2);
    const longBytes = await workspace.read("long-out.png");
    expect(validateSticker(longBytes, { animated: true }).duration).toBeCloseTo(2, 2);
    expect(() => validateSticker(longBytes, { animated: false })).toThrow();
  }, 120_000);

  test("measures the full length when a video has no duration metadata", async () => {
    await run("ffmpeg", ["-v", "error", "-i", "split.mp4", "-c:v", "copy", "-f", "h264", "no-duration.h264"]);
    const video = await media("no-duration.h264");
    expect(video.duration).toBeCloseTo(5);
  });

  test("rejects malformed APNG chunk order and zero-duration animations", async () => {
    const chunk = (type: string, payload: Uint8Array): Uint8Array => {
      const out = new Uint8Array(12 + payload.length);
      const view = new DataView(out.buffer);
      view.setUint32(0, payload.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(payload, 8);
      return out;
    };
    const concat = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
      let off = 0;
      for (const part of parts) { out.set(part, off); off += part.length; }
      return out;
    };
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdrPayload = new Uint8Array(13);
    new DataView(ihdrPayload.buffer).setUint32(0, 64);
    new DataView(ihdrPayload.buffer).setUint32(4, 64);
    const ihdr = chunk("IHDR", ihdrPayload);
    const actlPayload = new Uint8Array(8);
    new DataView(actlPayload.buffer).setUint32(0, 2);
    const actl = chunk("acTL", actlPayload);
    const makeFctl = (seq: number, num: number, den: number) => {
      const p = new Uint8Array(26);
      const v = new DataView(p.buffer);
      v.setUint32(0, seq);
      v.setUint32(4, 64);
      v.setUint32(8, 64);
      v.setUint16(20, num);
      v.setUint16(22, den);
      return chunk("fcTL", p);
    };
    const idat = chunk("IDAT", new Uint8Array([1, 2, 3, 4]));
    const fdat = chunk("fdAT", new Uint8Array([0, 0, 0, 2, 1, 2, 3, 4]));
    const iend = chunk("IEND", new Uint8Array(0));

    // Valid APNG with delay_den = 0 (spec treats 0 as 100 -> 50/100 + 50/100 = 1s)
    const validDenZero = concat(sig, ihdr, actl, makeFctl(0, 50, 0), idat, makeFctl(1, 50, 0), fdat, iend);
    expect(validateSticker(validDenZero, { animated: true }).duration).toBeCloseTo(1, 5);

    // Invalid: acTL appears after IDAT
    const actlAfterIdat = concat(sig, ihdr, idat, actl, makeFctl(0, 50, 100), makeFctl(1, 50, 100), fdat, iend);
    expect(() => validateSticker(actlAfterIdat)).toThrow();

    // Invalid: delay_num = 0 on all frames -> 0 duration
    const zeroDelay = concat(sig, ihdr, actl, makeFctl(0, 0, 100), idat, makeFctl(1, 0, 100), fdat, iend);
    expect(() => validateSticker(zeroDelay)).toThrow();
  });

  test("accepts post and Reel links and rejects lookalike hosts", () => {
    expect(instagramURL(" https://instagram.com/reel/ABC_1/?igsh=example ")).toBe("https://www.instagram.com/reel/ABC_1/");
    expect(instagramURL("https://www.instagram.com/p/abc/")).toBe("https://www.instagram.com/p/abc/");
    expect(() => instagramURL("https://www.instagram.com.example.org/p/abc/")).toThrow();
  });

  test("passes downloaded photos and clips through the same media probe", async () => {
    const instagram: Workspace = {
      ...workspace,
      async run(tool, args) {
        if (tool !== "gallery-dl") return run(tool, args);
        expect(args.at(-1)).toBe("https://www.instagram.com/p/test/");
        await copyFile(join(dir, "photo.png"), join(dir, "instagram-test-1.png"));
        await copyFile(join(dir, "split.mp4"), join(dir, "instagram-test-2.mp4"));
        return "";
      },
    };
    const items = await prepareMedia(instagram, { kind: "instagram", url: "https://instagram.com/p/test/" });
    expect(items.map(({ still, duration }) => [still, duration])).toEqual([[true, 0], [false, 5]]);
  });

  test("uses yt-dlp when gallery-dl gets a 401 for a public Reel", async () => {
    const url = "https://www.instagram.com/reel/DXcgsZEJKP2/";
    const name = "reel-DXcgsZEJKP2.mp4";
    const instagram: Workspace = {
      ...workspace,
      async run(tool, args) {
        if (tool === "ffprobe") return run(tool, args);
        expect(args.at(-1)).toBe(url);
        if (tool === "gallery-dl") throw new Error("HttpError: '401 Unauthorized'");
        expect(tool).toBe("yt-dlp");
        await copyFile(join(dir, "split.mp4"), join(dir, name));
        return "";
      },
    };
    expect(await prepareMedia(instagram, { kind: "instagram", url })).toEqual([
      { path: name, name, duration: 5, still: false, width: 320, height: 180 },
    ]);
  });

  test("reports a rate limit when neither download route returns the Reel", async () => {
    const instagram: Workspace = {
      ...workspace,
      async run(tool) {
        throw new Error(tool === "gallery-dl" ? "HttpError: '401 Unauthorized'" : "HTTP Error 429: Too Many Requests");
      },
    };
    await expect(prepareMedia(instagram, { kind: "instagram", url: "https://instagram.com/reel/test/" }))
      .rejects.toThrow("Instagram is limiting downloads right now.");
  });

  test("crops non-square media by default, supports pan/zoom crops, and preserves fit padding", async () => {
    // Build a 320x160 3-band image: [0..80) red, [80..240) green, [240..320) blue
    await run("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=red:s=80x160:d=1",
      "-f", "lavfi", "-i", "color=green:s=160x160:d=1",
      "-f", "lavfi", "-i", "color=blue:s=80x160:d=1",
      "-filter_complex", "[0:v][1:v][2:v]hstack=inputs=3",
      "-frames:v", "1", "bands.png",
    ]);
    const bands = await media("bands.png");
    expect(bands.width).toBe(320);
    expect(bands.height).toBe(160);

    async function sampleRGBA(file: string, x: number, y: number): Promise<[number, number, number, number]> {
      const proc = Bun.spawn([
        "ffmpeg", "-v", "error", "-i", file,
        "-vf", `crop=1:1:${x}:${y}`, "-frames:v", "1",
        "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
      ], { cwd: dir, stdout: "pipe", stderr: "inherit" });
      const buf = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      expect(await proc.exited).toBe(0);
      return [buf[0]!, buf[1]!, buf[2]!, buf[3]!];
    }

    // Default: centered 1:1 square -> pure green filling the 480x480 inner square (16px outer margin)
    await convertSticker(workspace, bands, "bands-center.png");
    const centerTop = await sampleRGBA("bands-center.png", 256, 32);
    expect(centerTop[1]).toBeGreaterThan(100);
    expect(centerTop[0]).toBeLessThan(20);
    expect(centerTop[3]).toBe(255);
    const outerMargin = await sampleRGBA("bands-center.png", 4, 4);
    expect(outerMargin[3]).toBe(0);

    // Zoomed-in right band: x=0.75 (240px), y=0, size=0.5 (80x80) -> pure blue
    await convertSticker(workspace, bands, "bands-blue.png", undefined, { mode: "crop", x: 0.75, y: 0, size: 0.5 });
    const blueCenter = await sampleRGBA("bands-blue.png", 256, 256);
    expect(blueCenter[2]).toBeGreaterThan(200);
    expect(blueCenter[0]).toBeLessThan(20);
    expect(blueCenter[3]).toBe(255);

    // Fit mode: letterboxed horizontally inside 480x480 -> top inside 480x480 is transparent, center green, left red
    await convertSticker(workspace, bands, "bands-fit.png", undefined, { mode: "fit", x: 0, y: 0, size: 1 });
    const fitTop = await sampleRGBA("bands-fit.png", 256, 40);
    expect(fitTop[3]).toBe(0);
    const fitLeft = await sampleRGBA("bands-fit.png", 40, 256);
    expect(fitLeft[0]).toBeGreaterThan(200);
    expect(fitLeft[3]).toBe(255);
    const fitMid = await sampleRGBA("bands-fit.png", 256, 256);
    expect(fitMid[1]).toBeGreaterThan(100);
    expect(fitMid[3]).toBe(255);

    // Still preview produces an upright RGBA PNG preserving aspect ratio
    await run("ffmpeg", stillPreviewArgs("bands.png", "bands-preview.png"));
    const preview = await media("bands-preview.png");
    expect(preview.width).toBe(320);
    expect(preview.height).toBe(160);
  });

  test("clamps crop coordinates and swaps rotated video display dimensions", () => {
    expect(defaultCrop(1600, 900)).toEqual({ mode: "crop", x: (1 - 900 / 1600) / 2, y: 0, size: 1 });
    expect(defaultCrop(900, 1600)).toEqual({ mode: "crop", x: 0, y: (1 - 900 / 1600) / 2, size: 1 });
    const clamped = cropFor({ width: 1600, height: 900 }, { mode: "crop", x: 5, y: -2, size: 0.01 });
    expect(clamped.size).toBe(MIN_CROP_SIZE);
    expect(clamped.y).toBe(0);
    expect(clamped.x).toBeCloseTo(1 - MIN_CROP_SIZE * (900 / 1600), 6);

    const portrait = inspectMedia(JSON.stringify({
      streams: [{
        codec_type: "video", width: 1920, height: 1080, duration: "2.5",
        side_data_list: [{ side_data_type: "Display Matrix", rotation: -90 }],
      }],
      format: { format_name: "mov,mp4", duration: "2.5" },
    }), "reel.mp4", "reel.mp4");
    expect(portrait.width).toBe(1080);
    expect(portrait.height).toBe(1920);
  });

  test("keeps output names distinct on a case-insensitive destination", () => {
    expect(stickerFilename("Portrait.heic")).toBe("Portrait.png");
    expect(stickerFilename("thegoat.APNG.apng")).toBe("thegoat.png");
    expect(stickerFilename("thegoat.PNG.png")).toBe("thegoat.png");
    expect(availableFilename("Portrait.png", new Set(["portrait.png", "portrait 2.png"]))).toBe("Portrait 3.png");
  });
});

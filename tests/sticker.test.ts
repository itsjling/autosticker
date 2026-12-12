import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  availableFilename, convertSticker, instagramURL, makeTrimPreview, prepareMedia,
  progressPercent, stickerFilename, validateSticker, type Stage, type Workspace,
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
    expect(sticker.bytes).toBeLessThan(300_000);
    const process = Bun.spawn([
      "ffmpeg", "-v", "error", "-i", "trimmed.png",
      "-vf", "crop=2:2:(iw-2)/2:(ih-2)/2,scale=1:1", "-frames:v", "1",
      "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ], { cwd: dir, stdout: "pipe", stderr: "inherit" });
    const pixel = new Uint8Array(await new Response(process.stdout).arrayBuffer());
    expect(await process.exited).toBe(0);
    expect(pixel[2]).toBeGreaterThan(200);
    expect(pixel[0]).toBeLessThan(20);
    await expect(convertSticker(workspace, video, "too-long.png", { start: 0, duration: 3.1 }))
      .rejects.toThrow("up to 3 seconds");
    await expect(convertSticker(workspace, video, "past-end.png", { start: 4, duration: 2 }))
      .rejects.toThrow("within this video");
  }, 120_000);

  test("fits motion under the byte cap and validates the real file", async () => {
    const sticker = await convertSticker(workspace, await media("motion.mp4"), "motion.png");
    expect(sticker.bytes).toBeLessThan(300_000);
    expect(sticker.width).toBeLessThanOrEqual(512);
    expect(sticker.duration).toBeLessThanOrEqual(3);
    expect(stages).toContain("Converting");
    expect(stages.at(-1)).toBe("Checking");
    const bytes = await workspace.read(sticker.file);
    expect(validateSticker(bytes).bytes).toBe(bytes.length);
    expect(() => validateSticker(bytes.subarray(0, bytes.length - 12))).toThrow();
  }, 120_000);

  test("exports a still as a looping APNG", async () => {
    const photo = await media("photo.png");
    expect(photo.still).toBe(true);
    const result = await convertSticker(workspace, photo, "still.png");
    expect(result.duration).toBe(1);
    expect(result.width).toBe(512);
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
      { path: name, name, duration: 5, still: false },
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

  test("keeps output names distinct on a case-insensitive destination", () => {
    expect(stickerFilename("Portrait.heic")).toBe("Portrait.apng");
    expect(stickerFilename("thegoat.APNG.apng")).toBe("thegoat.apng");
    expect(availableFilename("Portrait.apng", new Set(["portrait.apng", "portrait 2.apng"]))).toBe("Portrait 3.apng");
  });
});

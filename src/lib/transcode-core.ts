import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";

import { eq } from "drizzle-orm";
import ffmpegStatic from "ffmpeg-static";

import * as schema from "../db/schema";
import { isBrowserPlayable } from "./media";
import { walkVideos } from "./fs-scan";
import type { DB, Logger } from "./scan";

/**
 * Resolve the ffmpeg binary. In Docker we install the system package (apk) and
 * point `FFMPEG_PATH` at it; locally `ffmpeg-static` ships a bundled binary;
 * otherwise fall back to whatever `ffmpeg` is on PATH.
 */
export function resolveFfmpeg(): string {
  return process.env.FFMPEG_PATH ?? ffmpegStatic ?? "ffmpeg";
}

/** The transcoded output path for a source file: same dir + basename, .mp4. */
export function outputFor(filePath: string): string {
  const dir = dirname(filePath);
  const base = filePath.slice(0, filePath.length - extname(filePath).length);
  return join(dir, `${base.slice(dir.length + 1)}.mp4`);
}

/**
 * The containers ffmpeg may open. Without a limit it goes by content, so a
 * playlist renamed to `.avi` would make it read whatever other files that lists.
 * Covers everything in `VIDEO_EXTENSIONS`, plus what mislabelled files often are.
 */
const INPUT_FORMATS =
  "avi,asf,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpeg,mpegts,mpegvideo,flv,ogg,rm,dv,mxf,wtv,nut";

/** Run ffmpeg to the end. Its messages go to our stderr too if `echo` is set. */
function runFfmpeg(args: string[], echo = false): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(resolveFfmpeg(), args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      if (echo) process.stderr.write(chunk);
      if (stderr.length < 64_000) stderr += chunk;
    });
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stderr }));
  });
}

/** Whether a video opens and has a picture. A conversion that was cut off doesn't. */
async function isPlayableVideo(file: string): Promise<boolean> {
  const { code } = await runFfmpeg([
    "-v", "error", "-abort_on", "empty_output", "-format_whitelist", INPUT_FORMATS,
    "-i", file, "-map", "0:v:0", "-frames:v", "1", "-f", "null", "-",
  ]);
  return code === 0;
}

/** A video's length in seconds, or null if its container doesn't say. */
async function durationOf(file: string): Promise<number | null> {
  // With no output, ffmpeg describes the input and exits with an error.
  const { stderr } = await runFfmpeg(["-hide_banner", "-format_whitelist", INPUT_FORMATS, "-i", file]);
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Move a file out of the way, to a name scans ignore. */
async function setAside(file: string): Promise<string> {
  let target = `${file}.old`;
  for (let n = 2; existsSync(target); n++) target = `${file}.old${n}`;
  await rename(file, target);
  return target;
}

/** Drop what interrupted runs left in a folder. One still running keeps its file fresh. */
async function removeStalePartials(dir: string) {
  const hourAgo = Date.now() - 3_600_000;
  for (const name of await readdir(dir)) {
    if (!/^\.converting-\d+\.mp4$/.test(name)) continue;
    const file = join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info && info.mtimeMs < hourAgo) await unlink(file).catch(() => {});
  }
}

/**
 * Transcode one file to MP4 (H.264/AAC, faststart) via ffmpeg. It's written under
 * a hidden name, which scans skip, and only gets its real name once complete. A
 * file that already has that name is kept, as `.mp4.old`.
 */
async function transcodeFile(input: string, output: string, log: Logger): Promise<void> {
  const dir = dirname(output);
  await removeStalePartials(dir);
  // Not based on the file's own name, which can already be as long as is allowed.
  const partial = join(dir, `.converting-${process.pid}.mp4`);
  const args = [
    "-y",
    "-format_whitelist", INPUT_FORMATS,
    "-i", input,
    // Old camera files (MJPEG) use full-range colour; bring it to the usual range.
    "-vf", "scale=out_range=tv",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "23",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "192k",
    "-movflags", "+faststart",
    partial,
  ];
  try {
    const { code } = await runFfmpeg(args, true);
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
    if (existsSync(output)) log(`  ⚠ the .mp4 already there doesn't play, kept as ${await setAside(output)}`);
    await rename(partial, output);
  } catch (err) {
    await unlink(partial).catch(() => {});
    throw err;
  }
}

export interface TranscodeSummary {
  transcoded: number;
  alreadyDone: number;
  failed: number;
}

/** Another file can share the name, so only a file converted in this run is deleted. */
const KEPT_NOTE = "    kept the original: the .mp4 was already there, so it may be from a different file";

interface DbJob {
  kind: "movie" | "episode" | "version";
  id: number;
  filePath: string;
}

export interface DbTranscodeOptions {
  /** Delete the original (e.g. `.avi`) after a successful convert + repoint. */
  deleteOriginals?: boolean;
}

/**
 * DB mode: transcode every library row whose `filePath` isn't browser-playable
 * and repoint the row at the `.mp4`. Idempotent — an existing `.mp4` is reused,
 * unless it doesn't play (left by an interrupted run), when it's made again.
 */
export async function runDbTranscode(
  db: DB,
  opts: DbTranscodeOptions,
  log: Logger,
): Promise<TranscodeSummary> {
  const movies = db
    .select({ id: schema.movies.id, filePath: schema.movies.filePath })
    .from(schema.movies)
    .all()
    .filter((r) => !isBrowserPlayable(r.filePath))
    .map((r): DbJob => ({ kind: "movie", id: r.id, filePath: r.filePath }));
  const episodes = db
    .select({ id: schema.episodes.id, filePath: schema.episodes.filePath })
    .from(schema.episodes)
    .all()
    .filter((r) => !isBrowserPlayable(r.filePath))
    .map((r): DbJob => ({ kind: "episode", id: r.id, filePath: r.filePath }));
  const versions = db
    .select({ id: schema.mediaFiles.id, filePath: schema.mediaFiles.filePath })
    .from(schema.mediaFiles)
    .all()
    .filter((r) => !isBrowserPlayable(r.filePath))
    .map((r): DbJob => ({ kind: "version", id: r.id, filePath: r.filePath }));
  const jobs = [...movies, ...episodes, ...versions];

  const summary: TranscodeSummary = { transcoded: 0, alreadyDone: 0, failed: 0 };
  if (jobs.length === 0) {
    log("Nothing to transcode — all library files are already browser-playable.");
    return summary;
  }

  log(`Transcoding ${jobs.length} file(s) to MP4 (H.264/AAC)…`);
  for (const job of jobs) {
    const output = outputFor(job.filePath);
    const original = job.filePath;

    if (existsSync(output) && (await isPlayableVideo(output))) {
      repoint(db, job, output);
      log(`  ↺ already transcoded: ${output}`);
      if (opts.deleteOriginals && existsSync(original)) log(KEPT_NOTE);
      summary.alreadyDone += 1;
      continue;
    }
    if (!existsSync(original)) {
      log(`  ⚠ source missing, skipping: ${original}`);
      summary.failed += 1;
      continue;
    }

    log(`  → ${original}`);
    try {
      await transcodeFile(original, output, log);
      repoint(db, job, output);
      if (opts.deleteOriginals) await deleteOriginal(original, output, log);
      log(`  ✓ ${output}`);
      summary.transcoded += 1;
    } catch (err) {
      log(`  ✗ failed: ${original} — ${err instanceof Error ? err.message : err}`);
      summary.failed += 1;
    }
  }

  log(`Done. transcoded=${summary.transcoded} alreadyDone=${summary.alreadyDone} failed=${summary.failed}`);
  return summary;
}

function repoint(db: DB, job: DbJob, output: string) {
  const fileSize = statSync(output).size;
  const set = { filePath: output, mimeType: "video/mp4", fileSize };
  if (job.kind === "movie") {
    db.update(schema.movies).set(set).where(eq(schema.movies.id, job.id)).run();
  } else if (job.kind === "version") {
    db.update(schema.mediaFiles).set(set).where(eq(schema.mediaFiles.id, job.id)).run();
  } else {
    db.update(schema.episodes).set(set).where(eq(schema.episodes.id, job.id)).run();
  }
}

export interface FolderTranscodeOptions {
  deleteOriginals?: boolean;
  dryRun?: boolean;
}

/**
 * Folder/prep mode: walk a directory (symlink-aware), transcode every
 * non-playable file to a sibling `.mp4`, and optionally delete the original.
 * Purely filesystem — touches no database. Useful before a scan.
 */
export async function transcodeFolder(
  dir: string,
  opts: FolderTranscodeOptions,
  log: Logger,
): Promise<TranscodeSummary> {
  const files = (await walkVideos(dir)).filter((f) => !isBrowserPlayable(f));
  const summary: TranscodeSummary = { transcoded: 0, alreadyDone: 0, failed: 0 };

  if (files.length === 0) {
    log(`No non-playable files found under ${dir}.`);
    return summary;
  }

  log(`Found ${files.length} non-playable file(s) under ${dir}.`);
  for (const input of files) {
    const output = outputFor(input);

    if (existsSync(output) && (await isPlayableVideo(output))) {
      log(`  ↺ already has MP4: ${output}`);
      if (opts.deleteOriginals) log(KEPT_NOTE);
      summary.alreadyDone += 1;
      continue;
    }

    if (opts.dryRun) {
      log(`  • would transcode: ${input} -> ${output}${opts.deleteOriginals ? " (then delete original)" : ""}`);
      summary.transcoded += 1;
      continue;
    }

    log(`  → ${input}`);
    try {
      await transcodeFile(input, output, log);
      log(`  ✓ ${output}`);
      if (opts.deleteOriginals) await deleteOriginal(input, output, log);
      summary.transcoded += 1;
    } catch (err) {
      log(`  ✗ failed: ${input} — ${err instanceof Error ? err.message : err}`);
      summary.failed += 1;
    }
  }

  log(`Done. transcoded=${summary.transcoded} alreadyDone=${summary.alreadyDone} failed=${summary.failed}`);
  return summary;
}

/**
 * Delete an original this run has just converted, unless the result is shorter:
 * ffmpeg also reports success when the source stopped being readable halfway.
 */
async function deleteOriginal(original: string, output: string, log: Logger) {
  if (original === output) return;
  try {
    const [before, after] = await Promise.all([durationOf(original), durationOf(output)]);
    if (before === null || after === null || after < before - Math.max(2, before * 0.01)) {
      log(`  ⚠ kept the original: can't confirm the .mp4 is as long (${after ?? "?"}s of ${before ?? "?"}s) — ${original}`);
      return;
    }
    await unlink(original);
    log(`  🗑 deleted original: ${original}`);
  } catch (err) {
    log(`  ⚠ could not delete original ${original} — ${err instanceof Error ? err.message : err}`);
  }
}

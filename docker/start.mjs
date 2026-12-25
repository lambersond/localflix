/**
 * Container entry point: stop being root, check the mounted folders, then start
 * the server.
 *
 * With `user:` set in compose.yaml it never was root, and the folders have to
 * belong to that user already. When they don't, say exactly what to do. Without
 * this the database fails to open with a bare "unable to open database file".
 */
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { leaveRoot } from "./leave-root.mjs";

const { R_OK, W_OK, X_OK } = constants;

const databasePath = process.env.DATABASE_PATH ?? "/data/media.sqlite";
const dataDir = dirname(databasePath);
const mediaDir = process.env.MEDIA_DIR ?? "/media";
const cacheDir = "/data/cache"; // `.next/cache` in the image is a link to this
const databaseFiles = ["", "-wal", "-shm"].map((suffix) => databasePath + suffix);

if (process.getuid() === 0) {
  const { IMAGE_DIR, AVATAR_DIR, LOG_DIR } = process.env;
  leaveRoot({ dataDir, mediaDir, databaseFiles, appDirs: [IMAGE_DIR, AVATAR_DIR, LOG_DIR, cacheDir] });
}
const uid = process.getuid();
const gid = process.getgid();

function allows(path, mode) {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** Really create a file: on a NAS the mode bits can say one thing and the ACL another. */
function canCreateIn(dir) {
  const probe = join(dir, `.write-test-${process.pid}`);
  try {
    closeSync(openSync(probe, "w"));
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** What stops the database from working, or null. The app can't run without it. */
function findBlocker() {
  if (!allows(dataDir, R_OK | X_OK) || !canCreateIn(dataDir)) return dataDir;
  return databaseFiles.find((file) => existsSync(file) && !allows(file, R_OK | W_OK)) ?? null;
}

const blocker = findBlocker();
if (blocker && uid === 0) {
  const owner = statSync(existsSync(blocker) ? blocker : "/");
  console.error(`
[start] Can't write to ${blocker}, so LocalFlix can't start. Nothing was changed.

  The container runs as root but without root's usual abilities. Either remove
  \`cap_drop\` from its settings, or set its user to ${owner.uid}:${owner.gid}, who that belongs to.
`);
  process.exit(1);
}
if (blocker) {
  console.error(`
[start] Can't write to ${blocker}, so LocalFlix can't start. Nothing was changed.

  This container runs as user ${uid}, group ${gid}, and the data folder has to belong
  to that user. Either remove \`user:\` and \`cap_drop\` from the container's settings,
  and the app sorts this out by itself, or stop the container and hand over the
  folder you mount at ${dataDir}:

       sudo chown -R ${uid}:${gid} /path/to/your/data/folder

  See "Choose who the app runs as" in DEPLOY.md.
`);
  process.exit(1);
}

// Everything below only costs a feature, so it's a warning.
for (const [dir, consequence] of [
  [process.env.IMAGE_DIR, "artwork won't be saved for offline use"],
  [process.env.AVATAR_DIR, "profile pictures can't be uploaded"],
  [process.env.LOG_DIR, "scans won't leave a log"],
  [cacheDir, "artwork will load slower"],
]) {
  if (!dir) continue;
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // Reported just below.
  }
  if (!canCreateIn(dir)) {
    console.warn(
      `[start] user ${uid}:${gid} can't write to ${dir}, so ${consequence}. If you mount that folder ` +
        `separately, run \`sudo chown -R ${uid}:${gid}\` on it on the host.`,
    );
  }
}
if (!allows(mediaDir, R_OK | X_OK)) {
  console.warn(
    `[start] user ${uid}:${gid} can't read ${mediaDir}, so scans will find nothing. ` +
      "Give that user access to it, or run the app as one who has it.",
  );
} else {
  if (!allows(mediaDir, W_OK)) {
    console.warn(`[start] ${mediaDir} is read-only for user ${uid}:${gid}; converting videos won't work.`);
  }
  try {
    const unreadable = readdirSync(mediaDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !/^(\.|@eaDir$|#recycle$)/.test(entry.name))
      .map((entry) => join(mediaDir, entry.name))
      .filter((dir) => !allows(dir, R_OK | X_OK));
    if (unreadable.length > 0) {
      console.warn(
        `[start] user ${uid}:${gid} can't read ${unreadable.join(", ")}, so those videos won't play or be ` +
          "scanned. Give that user access to the folder.",
      );
    }
  } catch (err) {
    console.warn(`[start] can't list ${mediaDir}:`, err.message);
  }
}

// `.next/server/route-cache` in the image is a link to this. Next rewrites a few
// static files there, such as the app manifest, and can remake them any time.
try {
  mkdirSync("/tmp/route-cache", { recursive: true });
} catch (err) {
  console.warn("[start] can't write to /tmp:", err.message);
}

await import("./next-server.js");

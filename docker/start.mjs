/**
 * Container entry point: check the mounted folders, then start the server.
 *
 * The container doesn't run as root, so the folders it's given have to belong to
 * the user it runs as. When they don't (above all after upgrading from an image
 * that did run as root), say exactly what to do. Without this the database fails
 * to open with a bare "unable to open database file".
 */
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

const { R_OK, W_OK, X_OK } = constants;
const uid = process.getuid();
const gid = process.getgid();

const databasePath = process.env.DATABASE_PATH ?? "/data/media.sqlite";
const dataDir = dirname(databasePath);
const mediaDir = process.env.MEDIA_DIR ?? "/media";
const cacheDir = "/data/cache"; // `.next/cache` in the image is a link to this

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
  const files = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`];
  return files.find((file) => existsSync(file) && !allows(file, R_OK | W_OK)) ?? null;
}

const blocker = findBlocker();
if (blocker) {
  console.error(`
[start] Can't write to ${blocker}, so LocalFlix can't start. Nothing was changed.

  This container runs as user ${uid}, group ${gid}, and the data folder has to belong
  to that user. Newer images no longer run as root, so this is expected once,
  after upgrading. To fix it:

  1. In compose.yaml, set \`user:\` to a user who can read and write your media
     folder (run \`id <username>\` over SSH to see the numbers).
  2. Stop the container and give that user the folder you mount at ${dataDir}:

       sudo chown -R ${uid}:${gid} /path/to/your/data/folder

     (use the numbers from step 1 if you changed them)
  3. Start it again.

  See "Upgrading to the non-root image" in DEPLOY.md.
`);
  process.exit(1);
}

// Everything below only costs a feature, so it's a warning.
if (uid === 0) {
  console.warn("[start] running as root. Set `user:` in compose.yaml (see DEPLOY.md).");
}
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
      "Set `user:` in compose.yaml to a user with access to the media folder.",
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

await import("./server.js");

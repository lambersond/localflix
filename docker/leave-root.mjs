/**
 * Swap root for an ordinary user, without anyone having to set one up.
 *
 * Images used to run as root, so existing containers have a data folder that
 * belongs to root and no `user:` setting. They have to keep working after an
 * update. So: find a user who can do everything with the media folder that root
 * can, give them the app's own files, and carry on as them. If there's no such
 * user, stay root and say so; an update must never cost someone their library.
 */
import { spawnSync } from "node:child_process";
import { accessSync, chownSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const { R_OK, W_OK, X_OK } = constants;
const MAX_ENTRIES = 200_000;
const VIDEO = /\.(mp4|m4v|mov|webm|mkv|ogv|avi)$/i; // as in src/lib/fs-scan.ts

function allows(path, mode) {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/** Every folder and video in the media folder, or null if there are too many to check. */
function mediaEntries(mediaDir) {
  const found = [];
  const seen = new Set(); // links can go round in circles
  const visit = (path, isVideo, parent) => {
    let info;
    try {
      info = statSync(path);
    } catch {
      return; // gone, or a dangling link
    }
    if (info.isDirectory()) {
      const id = `${info.dev}:${info.ino}`;
      if (seen.has(id)) return;
      seen.add(id);
    } else if (!isVideo) return;

    const isDir = info.isDirectory();
    // In a "sticky" folder you can only delete or rename what's yours.
    const sticky = parent && parent.mode & 0o1000 ? [parent.uid, info.uid] : null;
    found.push({ path, uid: info.uid, gid: info.gid, isDir, sticky });
    if (!isDir) return;

    let children;
    try {
      children = readdirSync(path, { withFileTypes: true });
    } catch {
      return; // not even root can read it
    }
    for (const child of children) {
      if (found.length > MAX_ENTRIES) return;
      if (/^(\.|@eaDir$|#recycle$)/.test(child.name)) continue;
      const isVideoName = VIDEO.test(child.name);
      if (child.isFile() && !isVideoName) continue;
      visit(join(path, child.name), isVideoName, info);
    }
  };
  visit(mediaDir, false, null);
  return found.length > MAX_ENTRIES ? null : found;
}

/** Of these [path, mode] pairs, the first that user can't access; or null. Throws if we can't become them. */
function firstDenied(checks, uid, gid) {
  // Asked in a process of its own: only the system really knows, ACLs included.
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--check"], {
    uid,
    gid,
    cwd: "/",
    input: JSON.stringify(checks),
    encoding: "utf8",
    maxBuffer: 1 << 24,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr.trim().split("\n")[0] || "the access check failed");
  return JSON.parse(child.stdout);
}

/** Goes into every folder each time: a start as root in between leaves files of its own. */
function handOver(path, uid, gid) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) handOver(join(path, name), uid, gid);
  }
  if (info.uid !== uid || info.gid !== gid) chownSync(path, uid, gid);
}

function candidates(entries, dataDir) {
  const byCount = new Map();
  for (const { uid, gid } of entries) {
    if (uid !== 0) byCount.set(`${uid}:${gid}`, (byCount.get(`${uid}:${gid}`) ?? 0) + 1);
  }
  const owners = [...byCount].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id]) => id);
  // Whoever has the data folder already goes first, so the choice doesn't change between starts.
  const data = statSync(dataDir, { throwIfNoEntry: false });
  if (data && data.uid !== 0) owners.unshift(`${data.uid}:${data.gid}`);
  return [...new Set([...owners, "1000:1000"])].map((id) => id.split(":").map(Number));
}

/** PUID and PGID, as many NAS images have them; null if not set. */
function chosenUser() {
  const { PUID, PGID = PUID } = process.env;
  if (!PUID) return null;
  if (/^\d+$/.test(PUID) && /^\d+$/.test(PGID)) return [Number(PUID), Number(PGID)];
  console.warn(`[start] ignoring PUID=${PUID} PGID=${PGID}: they have to be numbers.`);
  return null;
}

/** Whether the server's port is one that only root may use. Docker usually allows them all. */
function needsRootForPort() {
  let firstOpen = 1024;
  try {
    firstOpen = Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8"));
  } catch {
    // An older kernel, where it's always 1024.
  }
  return (Number.parseInt(process.env.PORT, 10) || 3000) < firstOpen;
}

/**
 * @param {{ dataDir: string, mediaDir: string, databaseFiles: string[], appDirs: (string | undefined)[] }} paths
 */
export function leaveRoot(paths) {
  const chosen = chosenUser();
  if (chosen?.[0] === 0) return; // root on purpose
  if (needsRootForPort()) return stayRoot(`port ${process.env.PORT} needs it`);

  const dataDir = resolve(paths.dataDir);
  const mediaDir = resolve(paths.mediaDir);
  const databaseFiles = paths.databaseFiles.map((file) => resolve(file));

  const entries = mediaEntries(mediaDir) ?? (chosen ? [] : null);
  if (!entries) return stayRoot("the media folder is too big to check who can use it. Set PUID and PGID");
  // Only ask for what root can do itself: the media folder may be mounted read-only.
  const mediaChecks = entries.map(({ path, isDir }) => {
    if (!isDir) return [path, R_OK];
    return [path, R_OK | X_OK | (allows(path, W_OK) ? W_OK : 0)];
  });

  // The folder itself changes hands, but never other things in it, and not at all
  // if someone keeps the database in with their media.
  const inside = (dir, parent) => dir === parent || dir.startsWith(parent === "/" ? parent : parent + sep);
  const ownsDataDir = !inside(mediaDir, dataDir);
  const dirs = paths.appDirs.filter(Boolean).map((dir) => resolve(dir)).filter((dir) => !inside(mediaDir, dir));
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true }); // while we still can
    } catch {
      // A read-only disk, say. start.mjs warns about it.
    }
  }

  const problems = [];
  for (const [uid, gid] of chosen ? [chosen] : candidates(entries, dataDir)) {
    try {
      const denied =
        firstDenied(mediaChecks, uid, gid) ??
        entries.find(({ sticky }) => sticky && !sticky.includes(uid))?.path;
      if (denied && !chosen) {
        problems.push(`${uid}:${gid} can't use ${denied}`);
        continue;
      }
      for (const file of databaseFiles) handOver(file, uid, gid);
      for (const dir of dirs) handOver(dir, uid, gid);
      if (ownsDataDir && existsSync(dataDir)) chownSync(dataDir, uid, gid);

      const deniedData = firstDenied(
        [
          ...[dataDir, ...(chosen ? [] : dirs.filter((dir) => allows(dir, W_OK)))].map((dir) => [dir, R_OK | W_OK | X_OK]),
          ...databaseFiles.filter((file) => existsSync(file)).map((file) => [file, R_OK | W_OK]),
        ],
        uid,
        gid,
      );
      if (deniedData) {
        problems.push(`${uid}:${gid} can't write to ${deniedData}`);
        continue;
      }
      process.setgroups([gid]);
      process.setgid(gid);
      process.setuid(uid);
      process.env.HOME = "/tmp";
      console.log(`[start] running as user ${uid}:${gid}${chosen ? "" : ", who can use both folders. Set PUID and PGID to pick another"}.`);
      return;
    } catch (err) {
      problems.push(`can't switch to ${uid}:${gid}: ${err.message}`);
    }
  }
  stayRoot(`no other user fits: ${problems.join("; ")}`);
}

function stayRoot(reason) {
  console.warn(
    `[start] running as root, which works but is less safe, because ${reason}. ` +
      'See "Choose who the app runs as" in DEPLOY.md.',
  );
}

if (process.argv[2] === "--check") {
  const denied = JSON.parse(readFileSync(0, "utf8")).find(([path, mode]) => !allows(path, mode));
  process.stdout.write(JSON.stringify(denied ? denied[0] : null));
}

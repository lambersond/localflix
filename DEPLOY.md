# Deploying to a Synology DS425+ (Container Manager)

This runs the app as a single container on the NAS. The media library is an
**externally-managed CMS** — you add/organize files on the NAS share, and the
container scans it. Nothing about the library lives inside the container.

## 1. Build & publish the image

See [PUBLISH.md](PUBLISH.md). Merging to `main` publishes `:latest` by itself; a manual build from a Mac is covered
there too. The DS425+ is **x86-64 (amd64)**.

## 2. Prepare NAS shared folders

| Purpose            | Example NAS path                                | Notes |
|--------------------|-------------------------------------------------|-------|
| Media library      | `/volume1/media`                                | The CMS share you manage. |
| App data (SQLite)  | `/volume1/docker/personal-media-host/data`      | **Must be local volume**, not SMB/NFS. |

Create them in **Control Panel → Shared Folder / File Station** if they don't
exist. The `data` folder holds `media.sqlite` (+ WAL) and the cached artwork.

### Choose who the app runs as

The app doesn't need to be root. You can leave the choice to it, or make it yourself.

**Leave it to the app.** If you set nothing, the container starts as root, hands its own files in `/data` to an
ordinary user, and continues as that user. It takes the owner of your media, after checking they can use every folder
and video in it. If nobody fits, it stays root and the log says why.

**Pick the user, still without `user:`.** Set the environment variables `PUID` and `PGID`. This is the way for a
container made by hand in Container Manager.

**Never root at all.** This is what `compose.yaml` does, and the safest. Best is a user made just for the app:

1. *Control Panel → User & Group → Create*, e.g. `mediahost`. Give it **Read/Write** on the `media` and `docker`
   shared folders, and no application permissions. Set the access on the user itself: access that comes from a
   group doesn't reach the container unless you also list that group's number under `group_add`.
2. Over SSH, look up its numbers and put them in `compose.yaml`, e.g. `user: "1027:100"`:
   ```bash
   id mediahost    # uid=1027(mediahost) gid=100(users) …
   ```
3. Give it the data folder, with the container stopped. Don't `chmod` it (that can wipe Synology's own permissions),
   and leave the media folder's owner alone.
   ```bash
   sudo chown -R 1027:100 /volume1/docker/personal-media-host/data
   ```
   If you mount artwork from another disk (`/data/images`), do the same for that folder.

The container log starts with who it runs as, and warns when that user can't use a folder.

## 3. Deploy in Container Manager

Easiest: **Project → Create**, upload `compose.yaml` from this repo, and edit the
`image`, `user`, host paths, and `TMDB_API_TOKEN` for your NAS. Container Manager pulls
the image from Docker Hub and starts it.

The project is the way to get the locked-down setup: a non-root user of your choice, a read-only container and no
special privileges (see the comments in `compose.yaml`).

Manual alternative (**Image → pull from Docker Hub**, then **Container → Create**):
- **Port:** map host `3000` → container `3000` (change the host side to avoid conflicts).
- **Volumes:**
  - `/volume1/media` → `/media` (read-write)
  - `/volume1/docker/personal-media-host/data` → `/data` (read-write)
- **Environment:** `TMDB_API_TOKEN` (your TMDB v4 read token), `SCAN_AT_HOUR=3`,
  and `SCAN_ON_STARTUP=true` **for the first run** (set back to `false` after).

Open `http://<nas-ip>:3000`. On boot the container applies DB migrations, builds
the search index, and (with `SCAN_ON_STARTUP=true`) scans `/media`.

The **admin page is unauthenticated by design (LAN trust)** and not linked in the
navbar — reach it directly at `http://<nas-ip>:3000/admin` to trigger scans,
transcodes, and artwork caching, and to see the last scan time.

## 4. HTTPS (installing the app on Android & desktop)

This is optional. Watching, casting to a Chromecast, and an iPhone's *Add to Home Screen* all work on plain
`http://<nas-ip>:3000`. Android and desktop Chrome only **install** the app from an HTTPS page. DSM can do this
without exposing the app to the internet:

1. **Get a hostname and certificate.** *Control Panel → External Access → DDNS → Add*, provider **Synology**,
   and request a Let's Encrypt certificate for it. A wildcard certificate for a Synology DDNS name is validated
   through DNS, so no router ports need opening.
2. **Make the name resolve to the NAS at home.** Add a local DNS override on your router (or Pi-hole etc.)
   pointing `<name>.synology.me` at the NAS's LAN IP.
3. **Add a reverse proxy.** *Control Panel → Login Portal → Advanced → Reverse Proxy → Create*:
   - Source: `HTTPS`, hostname `<name>.synology.me`, port `3443` (any free port)
   - Destination: `HTTP`, `localhost`, port `3000`
4. **Set `CAST_BASE_URL`** on the container to the plain LAN address, e.g. `http://192.168.1.50:3000`, and give the
   NAS a fixed IP. Chromecasts use Google's DNS and ignore your local override, so without this they can't find
   the server.

Then open `https://<name>.synology.me:3443` on each device and install from there. Don't forward the port on your
router: the app has no login.

### If no TVs show up when casting

The container has to reach the TV on ports 8008, 8009 and 8443, and the TV has to reach the NAS on port 3000. If the
**DSM firewall** is on (*Control Panel → Security → Firewall*), allow port 3000 from your LAN. To check the first
half, run this over SSH with your TV's IP address (a printed name means it works):

```bash
sudo docker exec personal-media-host node -e "fetch('http://192.168.1.60:8008/setup/eureka_info?params=name').then(r=>r.text()).then(console.log,console.error)"
```

If that works but the picker is still empty, add the address to `CAST_DEVICES`.

If the TV is found but says it couldn't play the video, open `http://<nas-ip>:3000` on another device on the same
Wi-Fi as the TV. If that fails too, the firewall is the likely cause: the TV downloads the video itself.

## Caveats (read before first scan)

- **Symlinks:** the scanner follows symlinks, but a symlink only resolves inside
  the container if its **target is also under `/media`**. If your library uses
  symlinks pointing elsewhere on the NAS, mount a **parent folder that contains
  both the links and their targets** as `/media` (or point links inside the tree).
- **`/data` must be local storage.** SQLite in WAL mode needs real file locking;
  do **not** put `/data` on an SMB/NFS network share (risk of corruption/locking
  errors). Only `/media` is the external share.
- **First run is empty.** The DB is created fresh; populate it with a scan
  (`SCAN_ON_STARTUP=true` or the admin page) — a valid `TMDB_API_TOKEN` is
  required for metadata + artwork.
- **One `/data` mount holds everything.** `media.sqlite` (+ WAL), cached artwork
  (`/data/images`), uploaded avatars (`/data/avatars`, served by the app's
  `/avatars` route) and per-run job logs (`/data/logs`) all live under it. No
  separate artwork, avatar, or log mount is needed.
- **Check the paths on boot.** The container logs a line like
  `[instrumentation] paths: db=/data/media.sqlite … logs=/data/logs`. Anything
  resolving under `/app` instead of `/data` means that env var isn't reaching
  the container.
- **Time zone:** `SCAN_AT_HOUR` is local time. If the daily scan fires at the
  wrong hour, set the container `TZ` env (e.g. `TZ=America/New_York`).

## Upgrading to the non-root image

Images built before 24 December 2026 ran as root. **Updating needs no changes**: the new image takes care of the old
data folder by itself, whether you use a project or a container made by hand.

To also get the locked-down setup, stop the project, follow the "Never root at all" steps in
[Choose who the app runs as](#choose-who-the-app-runs-as), copy `pull_policy`, `user`, `read_only`, `tmpfs`,
`cap_drop` and `security_opt` from this repo's `compose.yaml` into yours, and **Build**.

To go back to the last image that ran as root, use the tag `sha-cf30fc2`. It works with the new settings and with
the handed-over folder.

If you already made a container with `cap_drop` but no `user:`, add `user:` (or drop `cap_drop`): without it the app
can't leave root by itself, and may not be allowed to open your data.

The images `sha-11110e7`, `sha-7d8b4eb` and `sha-b35e39f` don't start with an old data folder (`unable to open
database file`, or a message about `chown`). Use a newer one.

If the container stops at once with `operation not permitted`, remove the `no-new-privileges` line and try again.

## Upgrading from an image with a nested `/data/images` volume

Earlier images had two defects that kept data out of your `/data` mount:

- `VOLUME` listed `/data/images` **nested inside** `/data`. Docker honours that
  by mounting an *anonymous volume* over that subdirectory, so cached artwork
  went to `/var/lib/docker/volumes/<hash>/_data` and the NAS folder showed an
  empty `images/` directory (the shadowed mountpoint).
- `LOG_DIR` was never set in the image, so its relative default resolved to
  `/app/data/logs` inside the container — wiped on every recreate.

Both are fixed, but the old artwork is still in the anonymous volume. Recover it
over **SSH** (File Station can't browse `/volume1/@docker`), *before* deploying
the new image — the new container won't mount that volume at all.

```bash
# 1. Confirm the shadowing: a "volume" row with a 64-hex name at /data/images.
sudo docker inspect personal-media-host \
  --format '{{range .Mounts}}{{.Type}} {{.Name}} -> {{.Destination}}{{"\n"}}{{end}}'

# 2. Where that volume actually lives on disk.
sudo docker volume inspect <name-from-step-1> --format '{{.Mountpoint}}'

# 3. Stop the container, then copy the cache into your bind mount.
sudo docker stop personal-media-host
sudo cp -a <mountpoint>/. /volume1/docker/personal-media-host/data/images/
```

Deploy the new image, then confirm `data/images/` and `data/logs/` on the NAS
fill up while the container runs. Each earlier redeploy likely orphaned another
anonymous volume; list and reclaim them once you're happy:

```bash
sudo docker volume ls -qf dangling=true   # look before you delete
sudo docker volume prune
```

If the copy in step 3 turns out to be small or empty, the cache was being
re-fetched from TMDB all along (`/tmdb-img` falls back to the CDN on a miss, so
this is invisible in the UI) — skip it and run **Cache artwork now** from
`/admin` after redeploying.

#!/bin/sh
# Start an image the way compose.yaml does (not root, read-only, no privileges),
# and in place of an old container, and check that it works.
# Usage: docker/smoke-test.sh <image>
set -eu
image=${1:?usage: docker/smoke-test.sh <image>}
name=localflix-smoke-$$

finish() {
  status=$?
  [ "$status" -eq 0 ] || docker logs "$name" 2>&1 | tail -40 || true
  docker rm -fv "$name" >/dev/null 2>&1 || true
  docker volume rm "$name-data" "$name-media" >/dev/null 2>&1 || true
  exit "$status"
}
trap finish EXIT

# A uid other than the image's own, like on a NAS. In-memory folders stand in
# for the two mounts.
docker run -d --name "$name" --user 1026:100 \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp --tmpfs /data:uid=1026,gid=100 --tmpfs /media:uid=1026,gid=100 \
  -e SCAN_AT_HOUR=off "$image" >/dev/null

wait_for_server() {
  tries=0
  until docker exec "$name" wget -q -O /dev/null http://127.0.0.1:3000/ 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "FAIL: the server didn't start"; exit 1; }
    sleep 1
  done
}
wait_for_server
echo "ok: the server starts and answers"

for page in /movies /shows /admin /manifest.webmanifest /icons/icon-192.png; do
  docker exec "$name" wget -q -O /dev/null "http://127.0.0.1:3000$page" || { echo "FAIL: $page"; exit 1; }
done
echo "ok: pages load"

# The two native parts that depend on the base image.
docker exec "$name" node -e '
  require("/app/node_modules/sharp")({ create: { width: 8, height: 8, channels: 3, background: "red" } })
    .webp().toBuffer().catch((err) => { console.error(err); process.exit(1); })'
docker exec "$name" ffmpeg -v error -f lavfi -i testsrc=d=1:s=64x64 -f lavfi -i sine=d=1 \
  -c:v mpeg4 -c:a libmp3lame /media/in.avi
docker exec "$name" ffmpeg -v error -i /media/in.avi -c:v libx264 -c:a aac -movflags +faststart /media/out.mp4
echo "ok: image resizing and video conversion work"

if docker logs "$name" 2>&1 | grep -iE 'migration failed|EROFS|EACCES|SQLITE_'; then
  echo "FAIL: errors in the log"
  exit 1
fi
echo "ok: no errors in the log"

# An update of a container from when images ran as root: a private data folder
# that belongs to root, no `user:`, and the old start command, which containers
# keep. It has to start without anyone changing anything.
docker rm -fv "$name" >/dev/null
docker run --rm --user 0 --entrypoint sh -v "$name-data:/data" -v "$name-media:/media" "$image" -c '
  cd /data && node -e "new (require(\"/app/node_modules/better-sqlite3\"))(\"media.sqlite\").pragma(\"journal_mode = WAL\")" &&
  chown -R 0:0 /data && chmod 700 /data && chmod 600 media.sqlite &&
  mkdir /media/film && chown -R 1026:100 /media && chmod 700 /media'
docker run -d --name "$name" -v "$name-data:/data" -v "$name-media:/media" \
  -e SCAN_AT_HOUR=off "$image" node server.js >/dev/null
wait_for_server
user=$(docker exec "$name" stat -c %u /proc/1)
[ "$user" = 1026 ] || { echo "FAIL: after an update it runs as user $user, not the media folder's 1026"; exit 1; }
docker exec "$name" sh -c '[ "$(stat -c %u /data/media.sqlite)" = 1026 ]' || { echo "FAIL: the database wasn't handed over"; exit 1; }
echo "ok: an old container starts after an update, and stops being root"

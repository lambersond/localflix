#!/bin/sh
# Start an image the way compose.yaml does (not root, read-only, no privileges)
# and check that it works. Usage: docker/smoke-test.sh <image>
set -eu
image=${1:?usage: docker/smoke-test.sh <image>}
name=localflix-smoke-$$

finish() {
  status=$?
  [ "$status" -eq 0 ] || docker logs "$name" 2>&1 | tail -40 || true
  docker rm -fv "$name" >/dev/null 2>&1 || true
  exit "$status"
}
trap finish EXIT

# A uid other than the image's own, like on a NAS. In-memory folders stand in
# for the two mounts.
docker run -d --name "$name" --user 1026:100 \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp --tmpfs /data:uid=1026,gid=100 --tmpfs /media:uid=1026,gid=100 \
  -e SCAN_AT_HOUR=off "$image" >/dev/null

tries=0
until docker exec "$name" wget -q -O /dev/null http://127.0.0.1:3000/ 2>/dev/null; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo "FAIL: the server didn't start"; exit 1; }
  sleep 1
done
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

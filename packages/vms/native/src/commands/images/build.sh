#!/bin/bash
# kyora vms image build, in the builder sandbox, as root
set -euo pipefail
B=@REMOTE_DIR@
S=/mnt/scratch/kyora-image-build
R=/run/kyora-image-build
undo() {
  local m
  for m in "$R/base" "$R/root"; do
    if mountpoint -q "$m"; then umount "$m" 2>/dev/null || umount -l "$m" || true; fi
  done
}
trap undo EXIT
undo
rm -rf "$S" "@OUTPUT@"
mkdir -p "$S" "$R/root" "$R/base"
# the base is this sandbox's own image, read-only, without what the sandbox wrote or mounted:
# kyora-init keeps it at /run/kyora/image under the writable root (older inits: a bind of / alone)
image=/
if mountpoint -q /run/kyora/image; then
  image=/run/kyora/image
elif [[ $(findmnt -no FSTYPE /) == overlay ]]; then
  echo "the base image is not mounted at /run/kyora/image, and / holds this sandbox's own writes" >&2
  exit 1
fi
mount --bind "$image" "$R/root"
mount -o remount,bind,ro "$R/root"
base="$R/root"
if [[ -s $B/files.list ]]; then
  # the spec's files, root's, as a layer over the base: in the image at their paths, and there for the steps
  mkdir -p "$S/files"
  while read -r index mode path; do
    sub=""
    IFS=/ read -r -a parts <<<"${path#/}"
    for part in "${parts[@]:0:${#parts[@]}-1}"; do
      sub="$sub/$part"
      if [[ -L $R/root$sub ]]; then echo "files: $path: $sub is a link in the base; give the path it points to" >&2; exit 2; fi
      if [[ -e $R/root$sub && ! -d $R/root$sub ]]; then echo "files: $path: $sub is a file in the base" >&2; exit 2; fi
    done
    install -D -o root -g root -m "$mode" "$B/files/$index" "$S/files$path"
  done <"$B/files.list"
  find "$S/files" -type d -exec chown root:root {} + -exec chmod 0755 {} +
  mount -t overlay overlay -o "ro,lowerdir=$S/files:$R/root" "$R/base"
  base="$R/base"
fi
cd /
KYORA_IMAGE_LIB="$B/lib" python3 -B "$B/kyora-image-build" --spec "$B/spec.json" --base "$base" --output @OUTPUT@ \
  --work "$S/build" --name @NAME@ --base-ref @BASE_REF@ --timeout @TIMEOUT@ --max-root-gb @MAX_ROOT_GB@
chmod 0644 @OUTPUT@

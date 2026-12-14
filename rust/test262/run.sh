#!/usr/bin/env bash
# Runs the reference's pinned test262 file set through ForkScript and checks both gap lists:
# test262/rust-skipped.txt (fails here, passes in the reference) and test262/reference-gaps.txt (passes here, skipped by
# the reference, and still failing when the reference runs it).
# Usage: bash test262/run.sh [--write] [prefix]. Extra arguments go to the runner; see test262/src/main.rs.
#
# - Clones tc39/test262 at the reference manifest's revision into TEST262_CHECKOUT (default: a cache directory).
# - Runs the reference's own sync script into TEST262_FILES (default: target/test262), so the file set and its
#   filters are exactly the reference's.
# - The reference is the repository root; set FORKSCRIPT_REF to another package directory to override it.
# Needs git, bun, cargo, and the reference package's dependencies installed (bun install).
set -euo pipefail
[ -n "${FORKSCRIPT_REF:-}" ] && FORKSCRIPT_REF=$(cd "$FORKSCRIPT_REF" && pwd)
cd "$(dirname "$0")/.."
REF_PKG=${FORKSCRIPT_REF:-..}
MANIFEST=$REF_PKG/test/test262/manifest.json
[ -f "$MANIFEST" ] || { echo "reference test262 manifest not found at $MANIFEST" >&2; exit 1; }
REVISION=$(sed -nE 's/^ *"revision": *"([0-9a-f]+)".*/\1/p' "$MANIFEST")
CHECKOUT=${TEST262_CHECKOUT:-${XDG_CACHE_HOME:-$HOME/.cache}/test262-$REVISION}
FILES=${TEST262_FILES:-target/test262}

# A shallow sparse checkout omits tests needing source helpers. Set TEST262_CHECKOUT
# to a full checkout of this revision to include them, using a private TEST262_FILES.
if [ "$(git -C "$CHECKOUT" rev-parse HEAD 2>/dev/null)" != "$REVISION" ]; then
  echo "fetching tc39/test262 at $REVISION into $CHECKOUT" >&2
  rm -rf "$CHECKOUT"
  git init -q "$CHECKOUT"
  git -C "$CHECKOUT" remote add origin https://github.com/tc39/test262.git
  git -C "$CHECKOUT" sparse-checkout set test/built-ins test/language
  git -C "$CHECKOUT" fetch -q --depth 1 --filter=blob:none origin "$REVISION"
  git -C "$CHECKOUT" checkout -q FETCH_HEAD
fi

# The sync script writes next to the manifest it reads, so give it a private copy of both.
SYNCED="$FILES/test/test262"
scope=sparse
if [ -d "$CHECKOUT/harness" ]; then scope=full; fi
if [ "$(cat "$FILES/stamp" 2>/dev/null)" != "$REVISION $scope $(cksum <"$MANIFEST") $(cksum <"$REF_PKG/script/sync-test262.ts")" ]; then
  echo "syncing the reference's file set into $FILES" >&2
  rm -rf "$FILES"
  mkdir -p "$FILES/script" "$SYNCED"
  cp "$REF_PKG/script/sync-test262.ts" "$FILES/script/"
  cp "$MANIFEST" "$SYNCED/"
  bun run "$FILES/script/sync-test262.ts" "$CHECKOUT" >&2
  echo "$REVISION $scope $(cksum <"$MANIFEST") $(cksum <"$REF_PKG/script/sync-test262.ts")" >"$FILES/stamp"
fi

cargo build --release --locked -p forkscript-test262 >&2
status=0
target/release/forkscript-test262 \
  --root "$SYNCED" \
  --reference-skipped "$REF_PKG/test/test262/skipped.txt" \
  --skipped test262/rust-skipped.txt \
  --reference-gaps test262/reference-gaps.txt \
  "$@" || status=$?

# The other direction: every listed reference gap must still fail in the reference itself.
WRITE="" PREFIX="" SKIP=""
for arg in "$@"; do
  if [ -n "$SKIP" ]; then SKIP=""; continue; fi
  case $arg in
    --write) WRITE=1 ;;
    --jobs) SKIP=1 ;;
    --*) ;;
    *) PREFIX=$arg ;;
  esac
done
if [ -z "$WRITE" ]; then
  bun test262/reference.ts "$REF_PKG" "$SYNCED" test262/reference-gaps.txt "$PREFIX" >"$FILES/reference.txt" || status=1
  passing=$(grep -c '^pass' "$FILES/reference.txt" || true)
  sed -n 's/^pass\t/PASSES IN THE REFERENCE NOW, remove it from reference-gaps.txt  /p' "$FILES/reference.txt"
  echo "the reference fails $(grep -c '^fail' "$FILES/reference.txt" || true) of the listed reference gaps and passes $passing"
  [ "$passing" = 0 ] || status=1
fi
exit "$status"

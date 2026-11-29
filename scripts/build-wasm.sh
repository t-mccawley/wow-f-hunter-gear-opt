#!/usr/bin/env bash
# Builds web/sim/gearopt.wasm.gz (+ wasm_exec.js) from wowsims/forever at the pinned commit.
# Needs: git, go (version per wowsims go.mod), protoc, protoc-gen-go.
#   WOWSIMS_REF=<sha>  override the pinned commit
#   WOWSIMS_DIR=<dir>  reuse an existing checkout
#   GEAROPT_CLI=1      also build a native CLI at build/gearopt for testing
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REF="${WOWSIMS_REF:-$(cat "$ROOT/sim/WOWSIMS_REF")}"
DIR="${WOWSIMS_DIR:-$ROOT/build/wowsims-forever}"
OUT="$ROOT/web/sim"

if [ ! -d "$DIR/.git" ]; then
  git init -q "$DIR"
  git -C "$DIR" remote add origin https://github.com/wowsims/forever
fi
if [ "$(git -C "$DIR" rev-parse HEAD 2>/dev/null || true)" != "$REF" ]; then
  git -C "$DIR" fetch -q --depth 1 origin "$REF"
  git -C "$DIR" checkout -q --force FETCH_HEAD
fi

cd "$DIR"
export PATH="$PATH:$(go env GOPATH)/bin"
command -v protoc-gen-go >/dev/null || go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.12
if [ ! -f sim/core/proto/api.pb.go ] || [ proto/api.proto -nt sim/core/proto/api.pb.go ]; then
  protoc -I=./proto \
    --go_opt=Mgoogle/protobuf/descriptor.proto=google.golang.org/protobuf/types/descriptorpb \
    --go_out=./sim/core ./proto/*.proto
fi

rm -rf sim/gearopt && cp -r "$ROOT/sim/gearopt" sim/gearopt
mkdir -p "$OUT"
GOOS=js GOARCH=wasm go build --tags=with_db -ldflags "-w -s" -o "$OUT/gearopt.wasm" ./sim/gearopt
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -O3 --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals --enable-bulk-memory \
    "$OUT/gearopt.wasm" -o "$OUT/gearopt.wasm.tmp" && mv "$OUT/gearopt.wasm.tmp" "$OUT/gearopt.wasm"
fi
gzip -9 -f "$OUT/gearopt.wasm"
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$OUT/wasm_exec.js"
echo "$REF" > "$OUT/WOWSIMS_REF"

if [ "${GEAROPT_CLI:-}" = 1 ]; then
  go build --tags=with_db -o "$ROOT/build/gearopt" ./sim/gearopt
fi
ls -la "$OUT"

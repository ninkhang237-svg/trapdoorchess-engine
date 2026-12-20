#!/usr/bin/env bash
# Builds the Trap Door Chess engine for the browser (WebAssembly) and copies it into site/engine/.
# Needs the Emscripten SDK (emcc/em++) on PATH. In GitHub Actions this is done by the workflow.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${WORK:-$ROOT/build}"
NET="nn-5af11540bbfe.nnue"

mkdir -p "$WORK"
if [ ! -d "$WORK/Stockfish" ]; then
  git clone --depth 1 --branch sf_16 https://github.com/official-stockfish/Stockfish.git "$WORK/Stockfish"
  git -C "$WORK/Stockfish" apply "$ROOT/trapdoor.patch"
fi

cd "$WORK/Stockfish/src"
OUT="$ROOT/site/engine"
mkdir -p "$OUT"

SRCS=$(ls *.cpp nnue/*.cpp nnue/features/*.cpp syzygy/*.cpp)

# Single-file WebAssembly build with SIMD (supported by all current browsers) and threads
# (search runs in its own worker; needs cross-origin isolation, see site/coi-serviceworker.js).
em++ -O3 -std=c++17 -DNDEBUG \
  -DNO_PREFETCH -DUSE_POPCNT -DUSE_SSE41 -DUSE_SSSE3 -DUSE_SSE2 \
  -DNNUE_EMBEDDING_OFF \
  -msimd128 -msse4.1 -mssse3 -msse2 -mbulk-memory -mnontrapping-fptoint \
  -pthread \
  $SRCS \
  -o "$OUT/stockfish-trapdoor.js" \
  -pthread \
  -sPROXY_TO_PTHREAD=1 \
  -sPTHREAD_POOL_SIZE=3 \
  -sDEFAULT_PTHREAD_STACK_SIZE=8388608 \
  -sSTACK_SIZE=2097152 \
  -sEXIT_RUNTIME=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=268435456 \
  -sMAXIMUM_MEMORY=1073741824 \
  -sMODULARIZE=1 \
  -sEXPORT_NAME=TrapDoorEngine \
  -sENVIRONMENT=web,worker \
  -sFORCE_FILESYSTEM=1 \
  -sEXPORTED_FUNCTIONS=_main,_uci_command \
  -sEXPORTED_RUNTIME_METHODS=ccall,FS

ls -la "$OUT"
echo "engine built into $OUT"

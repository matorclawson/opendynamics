#!/usr/bin/env bash
# Isolated integration test. Build only default libraries from the archived source.
set -eu
zip=$1
test "$(shasum -a 256 "$zip" | cut -d' ' -f1)" = 2f581d90693449d38fc8640574bc1e45437506d478281693c78575d2f43034e9 || exit 2
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for name in format core memory; do
  crate=dostoevsky-$name
  unzip -q "$zip" "P15/p11/dostoevsky/rust/crates/$crate/src/*" -d "$tmp"
  mv "$tmp/P15/p11/dostoevsky/rust/crates/$crate" "$tmp/$crate"
  printf '[package]\nname="%s"\nversion="0.0.0"\nedition="2021"\nautobins=false\n[lints.rust]\nunexpected_cfgs="allow"\n[dependencies]\n' "$crate" > "$tmp/$crate/Cargo.toml"
  if [ "$name" != format ]; then echo 'dostoevsky-format={path="../dostoevsky-format"}' >> "$tmp/$crate/Cargo.toml"; fi
  if [ "$name" = memory ]; then echo 'dostoevsky-core={path="../dostoevsky-core"}' >> "$tmp/$crate/Cargo.toml"; fi
done
cd "$(dirname "$0")"
cp Cargo.lock "$tmp/"
sed -e "/^crc32fast=/d" -e "/^reqwest=/,/^tempfile=/d" Cargo.toml > "$tmp/Cargo.toml"
sed -i.bak '/^.dependencies.$/a\
dostoevsky-memory={path="dostoevsky-memory"}
' "$tmp/Cargo.toml"
mkdir "$tmp/src"
cp probe.rs "$tmp/src/main.rs"
export DOST_TARGET="$(rustc -vV | sed -n "s/^host: //p")" DOST_RELEASE_TAG=unqualified DOST_GIT_SHA=unknown
export OD_BIN="${OD_BIN:-${CARGO_TARGET_DIR:-$PWD/target}/debug/opendynamics}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}/probe"
cargo build --manifest-path "$tmp/Cargo.toml" --quiet
OD_PROBE="$CARGO_TARGET_DIR/debug/opendynamics" node parity.mjs

#!/usr/bin/env bash
set -euo pipefail

android_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_dir="$(dirname "$android_dir")"
output_dir="$1"
mkdir -p "$output_dir"
output_dir="$(cd "$output_dir" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

cp -R "$repo_dir/src" "$repo_dir/public" "$repo_dir/package.json" "$repo_dir/package-lock.json" "$stage/"
cd "$stage"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
zip -qr "$stage/backend.zip" src public package.json package-lock.json node_modules -x 'node_modules/.bin/*'
mv "$stage/backend.zip" "$output_dir/backend.zip"

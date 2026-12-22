#!/usr/bin/env bash
set -euo pipefail

android_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
output_dir="$1"
version="24.22.1-0"
archive_name="nodejs-mobile-android-lite-${version}.zip"
expected_sha="87ac319660b9dbff1c3a878d5dec2e15560a42f04d7660c8ddaf87c24627ac82"
cache_dir="$android_dir/.runtime"
archive="$cache_dir/$archive_name"
release="https://github.com/fogtape/nodejs-mobile/releases/download/v${version}"

checksum() {
  if command -v sha256sum >/dev/null; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

mkdir -p "$cache_dir"
if [ ! -f "$archive" ] || [ "$(checksum "$archive")" != "$expected_sha" ]; then
  curl --fail --location --retry 3 "$release/$archive_name" --output "$archive.part"
  if [ "$(checksum "$archive.part")" != "$expected_sha" ]; then
    echo "Node.js Mobile archive checksum mismatch" >&2
    exit 1
  fi
  mv "$archive.part" "$archive"
fi

python3 "$android_dir/fetch-libcxx.py" "$cache_dir/libcxx"

for abi in arm64-v8a armeabi-v7a x86_64; do
  mkdir -p "$output_dir/jniLibs/$abi"
  unzip -p "$archive" "bin/$abi/libnode.so" > "$output_dir/jniLibs/$abi/libnode.so"
  cp "$cache_dir/libcxx/$abi/libc++_shared.so" "$output_dir/jniLibs/$abi/"
done

mkdir -p "$output_dir/assets/licenses"
cp "$cache_dir/libcxx/NOTICE.toolchain" "$output_dir/assets/licenses/android-ndk.txt"
curl --fail --location --retry 3 "https://raw.githubusercontent.com/fogtape/nodejs-mobile/v${version}/LICENSE" \
  --output "$output_dir/assets/licenses/nodejs-mobile.txt"

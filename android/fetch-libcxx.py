"""Extract the three C++ runtime libraries from Google's pinned Android NDK."""
import hashlib
import io
from pathlib import Path
import subprocess
import sys
import zipfile

NDK_URL = "https://dl.google.com/android/repository/android-ndk-r27d-darwin.zip"
NDK_SIZE = 839006233
LIBRARY_DIR = "android-ndk-r27d/toolchains/llvm/prebuilt/darwin-x86_64/sysroot/usr/lib"
LIBRARIES = {
    "arm64-v8a": ("aarch64-linux-android", "d523468d62d9b603cb3354294d70d4b2feabf2c3f1e43b0c96c9aabf32813708"),
    "armeabi-v7a": ("arm-linux-androideabi", "fd7bbe2586a529ed0eb98ca8a9d1507468173069f80e58db1c007ce874fa1588"),
    "x86_64": ("x86_64-linux-android", "3d8817f3a50515665b9152c620dedfd8509f84b68307f5f7ef20a75d9ae08f69"),
}


class RemoteZip(io.RawIOBase):
    """Allow zipfile to fetch individual members using HTTP range requests."""

    def __init__(self):
        self.position = 0

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=io.SEEK_SET):
        bases = {io.SEEK_SET: 0, io.SEEK_CUR: self.position, io.SEEK_END: NDK_SIZE}
        self.position = bases[whence] + offset
        return self.position

    def read(self, size=-1):
        remaining = NDK_SIZE - self.position
        count = remaining if size < 0 else min(size, remaining)
        if count <= 0:
            return b""
        data = subprocess.check_output([
            "curl", "--fail", "--silent", "--show-error", "--retry", "3",
            "--range", f"{self.position}-{self.position + count - 1}", NDK_URL,
        ])
        if len(data) != count:
            raise OSError("Unexpected Android NDK archive range length")
        self.position += count
        return data


def matches(path, checksum):
    return path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == checksum


def main():
    cache = Path(sys.argv[1])
    missing = {
        abi: (triple, checksum)
        for abi, (triple, checksum) in LIBRARIES.items()
        if not matches(cache / abi / "libc++_shared.so", checksum)
    }
    notice = cache / "NOTICE.toolchain"
    if not missing and notice.is_file():
        return

    with zipfile.ZipFile(RemoteZip()) as archive:
        for abi, (triple, checksum) in missing.items():
            data = archive.read(f"{LIBRARY_DIR}/{triple}/libc++_shared.so")
            if hashlib.sha256(data).hexdigest() != checksum:
                raise ValueError(f"Android NDK C++ runtime checksum mismatch for {abi}")
            destination = cache / abi / "libc++_shared.so"
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
        notice.write_bytes(archive.read("android-ndk-r27d/NOTICE.toolchain"))


if __name__ == "__main__":
    main()

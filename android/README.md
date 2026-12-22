# Pocket Remote for Android

The APK embeds the repository's Node.js backend and web interface. It discovers
Android TV Remote Service v2 devices over Wi-Fi and runs the HTTP API on a
private loopback address. Each installation keeps its own pairing credentials
in app-private storage. No external Pocket Remote server is needed.

## Build

Install JDK 17, Android SDK Platform 35, Android SDK Build Tools 35, Node.js 20+
and npm. The build scripts use Bash, Python 3, curl, unzip, and zip.

Set `JAVA_HOME` and `ANDROID_HOME` to your installed JDK and Android SDK, then run
from this directory:

```sh
./gradlew assembleDebug
```

The build downloads the pinned Node.js Mobile 24.22.1 lite runtime and the
required C++ runtime libraries from Android NDK r27d. It verifies their SHA-256
checksums and packages the current repository sources and locked npm
dependencies into the APK. The runtime and generated outputs are ignored by
Git. Devices running Android 7.0 (API 24) and later with arm64-v8a, armeabi-v7a,
or x86_64 processors are supported.

The build produces separate APKs in `app/build/outputs/apk/debug/` so each
installation only includes the runtime for its device's CPU.

| APK | Device |
| --- | --- |
| `app-arm64-v8a-debug.apk` | Most current Android phones and tablets |
| `app-armeabi-v7a-debug.apk` | Older 32-bit ARM devices |
| `app-x86_64-debug.apk` | x86-64 Android devices and emulators |

Check the connected device's architecture with `adb shell getprop ro.product.cpu.abi`.
For a typical ARM64 device:

```sh
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
```

Open Pocket Remote on a phone connected to the same Wi-Fi network as your TV
and follow the pairing instructions. Android's system Network Service Discovery
finds the TV automatically. If discovery cannot find it, choose **Enter TV IP
address** and use the IPv4 address shown in the TV's network settings.

The embedded Node.js runtime is sourced from the
[Node.js Mobile 24.22.1-0 release](https://github.com/fogtape/nodejs-mobile/releases/tag/v24.22.1-0).
The Android wrapper uses [JNA](https://github.com/java-native-access/jna) to
start the runtime in a background thread.

package com.pocketremote.app;

import android.content.Context;
import android.system.Os;
import android.util.Log;

import com.sun.jna.Function;
import com.sun.jna.Memory;
import com.sun.jna.Native;
import com.sun.jna.NativeLibrary;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.ServerSocket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CompletableFuture;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

final class NodeRuntime {
    private static final String TAG = "PocketRemote";
    private static CompletableFuture<Integer> ready;

    private NodeRuntime() {}

    // Node.js Mobile supports a single instance of the runtime per process.
    static synchronized CompletableFuture<Integer> start(Context context) {
        if (ready != null) {
            return ready;
        }

        Context app = context.getApplicationContext();
        ready = new CompletableFuture<>();
        CompletableFuture<Integer> result = ready;

        new Thread(() -> {
            try {
                File project = new File(app.getFilesDir(), "backend");
                unpackBackend(app, project);

                File data = new File(app.getNoBackupFilesDir(), "pairing");
                createDirectory(data);
                int port;
                try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
                    port = socket.getLocalPort();
                }

                Os.setenv("BIND_HOST", "127.0.0.1", true);
                Os.setenv("POCKET_REMOTE_ANDROID", "1", true);
                Os.setenv("PORT", Integer.toString(port), true);
                Os.setenv("POCKET_REMOTE_DATA_DIR", data.getAbsolutePath(), true);
                Os.setenv("SELF_HEAL_RESTART_MS", "0", true);
                Os.setenv("NODE_ENV", "production", true);
                Os.setenv("HOME", app.getFilesDir().getAbsolutePath(), true);
                Os.setenv("TMPDIR", app.getCacheDir().getAbsolutePath(), true);

                Thread node = new Thread(() -> {
                    try {
                        int code = runNode(app, new File(project, "src/server.js"));
                        throw new IOException("Node.js exited with code " + code);
                    } catch (Throwable error) {
                        Log.e(TAG, "Local backend stopped", error);
                        result.completeExceptionally(error);
                    }
                }, "pocket-remote-node");
                node.start();
                waitUntilReady(port, node, result);
            } catch (Throwable error) {
                Log.e(TAG, "Could not start local backend", error);
                result.completeExceptionally(error);
            }
        }, "pocket-remote-startup").start();
        return result;
    }

    private static void createDirectory(File directory) throws IOException {
        if (!directory.isDirectory() && !directory.mkdirs()) {
            throw new IOException("Could not create " + directory);
        }
    }

    private static void unpackBackend(Context app, File project) throws IOException {
        createDirectory(project);
        String root = project.getCanonicalPath() + File.separator;

        try (ZipInputStream zip = new ZipInputStream(app.getAssets().open("backend.zip"))) {
            ZipEntry entry;
            byte[] buffer = new byte[16384];
            while ((entry = zip.getNextEntry()) != null) {
                File file = new File(project, entry.getName());
                if (!file.getCanonicalPath().startsWith(root)) {
                    throw new IOException("Invalid backend file");
                }
                if (entry.isDirectory()) {
                    createDirectory(file);
                } else {
                    createDirectory(file.getParentFile());
                    try (FileOutputStream output = new FileOutputStream(file)) {
                        int count;
                        while ((count = zip.read(buffer)) != -1) {
                            output.write(buffer, 0, count);
                        }
                    }
                }
                zip.closeEntry();
            }
        }
    }

    private static int runNode(Context app, File entry) {
        File library = new File(app.getApplicationInfo().nativeLibraryDir, "libnode.so");
        NativeLibrary node = NativeLibrary.getInstance(library.getAbsolutePath());

        // The pinned Node.js Mobile build exports int node::Start(int, char**).
        Function start = node.getFunction("_ZN4node5StartEiPPc");
        byte[] executable = "node".getBytes(StandardCharsets.UTF_8);
        byte[] script = entry.getAbsolutePath().getBytes(StandardCharsets.UTF_8);

        // libuv expects the argument strings to occupy contiguous native memory.
        try (Memory strings = new Memory(executable.length + script.length + 2L);
             Memory argv = new Memory(3L * Native.POINTER_SIZE)) {
            strings.clear();
            strings.write(0, executable, 0, executable.length);
            long scriptOffset = executable.length + 1L;
            strings.write(scriptOffset, script, 0, script.length);
            argv.setPointer(0, strings);
            argv.setPointer(Native.POINTER_SIZE, strings.share(scriptOffset));
            argv.setPointer(2L * Native.POINTER_SIZE, null);
            return start.invokeInt(new Object[]{2, argv});
        }
    }

    private static void waitUntilReady(int port, Thread node, CompletableFuture<Integer> result)
            throws IOException, InterruptedException {
        URL status = new URL("http://127.0.0.1:" + port + "/api/status");
        long deadline = android.os.SystemClock.elapsedRealtime() + 30_000;

        while (node.isAlive() && !result.isDone()
                && android.os.SystemClock.elapsedRealtime() < deadline) {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) status.openConnection(Proxy.NO_PROXY);
                connection.setConnectTimeout(500);
                connection.setReadTimeout(500);
                if (connection.getResponseCode() == 200) {
                    Log.i(TAG, "Local backend listening on port " + port);
                    result.complete(port);
                    return;
                }
            } catch (IOException ignored) {
                // Node.js is still starting.
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
            }
            Thread.sleep(150);
        }

        if (!result.isDone()) {
            throw new IOException("The local backend did not start.");
        }
    }
}

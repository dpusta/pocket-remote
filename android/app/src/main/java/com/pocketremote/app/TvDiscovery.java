package com.pocketremote.app;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONObject;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Discovers TVs using Android's system mDNS service while the app is visible. */
final class TvDiscovery {
    private static final String TAG = "PocketRemoteDiscovery";
    private static final String REMOTE_SERVICE = "_androidtvremote2._tcp.";
    private static final String CAST_SERVICE = "_googlecast._tcp.";
    private final NsdManager nsd;
    private final int backendPort;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService sender = Executors.newSingleThreadExecutor();
    private final List<NsdManager.DiscoveryListener> listeners = new ArrayList<>();
    private final ArrayDeque<NsdServiceInfo> pending = new ArrayDeque<>();
    private final Set<String> visibleServices = new HashSet<>();
    private boolean resolving;
    private boolean closed;

    TvDiscovery(Context context, int backendPort) {
        this.nsd = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
        this.backendPort = backendPort;
    }

    void start() {
        if (nsd == null) {
            Log.w(TAG, "Network Service Discovery is unavailable");
            return;
        }
        browse(REMOTE_SERVICE);
        browse(CAST_SERVICE);
    }

    private void browse(String type) {
        if (closed) return;
        NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
            @Override
            public void onDiscoveryStarted(String serviceType) {
                Log.d(TAG, "Browsing " + serviceType);
            }

            @Override
            public void onStartDiscoveryFailed(String serviceType, int errorCode) {
                handler.post(() -> {
                    listeners.remove(this);
                    Log.w(TAG, "Could not browse " + type + ": " + errorCode);
                    if (!closed) handler.postDelayed(() -> browse(type), 5_000);
                });
            }

            @Override
            public void onServiceFound(NsdServiceInfo service) {
                handler.post(() -> {
                    if (closed || !visibleServices.add(serviceKey(service))) return;
                    pending.add(service);
                    resolveNext();
                });
            }

            @Override
            public void onServiceLost(NsdServiceInfo service) {
                handler.post(() -> {
                    String key = serviceKey(service);
                    visibleServices.remove(key);
                    pending.removeIf(item -> serviceKey(item).equals(key));
                });
            }

            @Override
            public void onDiscoveryStopped(String serviceType) {}

            @Override
            public void onStopDiscoveryFailed(String serviceType, int errorCode) {
                Log.w(TAG, "Could not stop browsing " + serviceType + ": " + errorCode);
            }
        };
        try {
            listeners.add(listener);
            nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, listener);
        } catch (RuntimeException error) {
            listeners.remove(listener);
            Log.w(TAG, "Could not start discovery for " + type, error);
            if (!closed) handler.postDelayed(() -> browse(type), 5_000);
        }
    }

    private static String serviceKey(NsdServiceInfo service) {
        return service.getServiceType() + service.getServiceName();
    }

    // Older Android versions support only a single simultaneous resolution.
    private void resolveNext() {
        if (closed || resolving || pending.isEmpty()) return;
        NsdServiceInfo service = pending.remove();
        resolving = true;

        try {
            nsd.resolveService(service, new NsdManager.ResolveListener() {
                @Override
                public void onResolveFailed(NsdServiceInfo info, int errorCode) {
                    handler.post(() -> {
                        Log.d(TAG, "Could not resolve " + info.getServiceName() + ": " + errorCode);
                        scheduleResolution(service, 5_000);
                        resolving = false;
                        resolveNext();
                    });
                }

                @Override
                public void onServiceResolved(NsdServiceInfo info) {
                    handler.post(() -> {
                        if (!closed && visibleServices.contains(serviceKey(service))) {
                            InetAddress address = ipv4Address(info);
                            if (address != null) {
                                boolean castService = service.getServiceType().contains("googlecast");
                                sender.execute(() -> reportDevice(info, address, castService));
                                scheduleResolution(service, 60_000);
                            } else {
                                scheduleResolution(service, 5_000);
                            }
                        }
                        resolving = false;
                        resolveNext();
                    });
                }
            });
        } catch (RuntimeException error) {
            Log.w(TAG, "Could not resolve service", error);
            resolving = false;
            scheduleResolution(service, 5_000);
            resolveNext();
        }
    }

    private void scheduleResolution(NsdServiceInfo service, long delay) {
        handler.postDelayed(() -> {
            if (!closed && visibleServices.contains(serviceKey(service))) {
                pending.add(service);
                resolveNext();
            }
        }, delay);
    }

    private static InetAddress ipv4Address(NsdServiceInfo service) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            for (InetAddress address : service.getHostAddresses()) {
                if (address instanceof Inet4Address) return address;
            }
        } else if (service.getHost() instanceof Inet4Address) {
            return service.getHost();
        }
        return null;
    }

    private void reportDevice(NsdServiceInfo service, InetAddress address, boolean castService) {
        // Google Cast discovery also finds speakers and older cast-only devices.
        // Confirm that these advertisements actually expose Android TV Remote v2.
        if (castService) {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress(address, 6466), 1_500);
            } catch (IOException error) {
                return;
            }
        }

        String name = service.getServiceName();
        if (name == null || name.isEmpty()) name = "Google TV";
        byte[] friendlyName = service.getAttributes().get("fn");
        if (friendlyName != null) name = new String(friendlyName, StandardCharsets.UTF_8);

        HttpURLConnection connection = null;
        try {
            JSONObject body = new JSONObject();
            body.put("host", address.getHostAddress());
            body.put("name", name);
            byte[] data = body.toString().getBytes(StandardCharsets.UTF_8);
            URL url = new URL("http://127.0.0.1:" + backendPort + "/api/device");
            connection = (HttpURLConnection) url.openConnection(Proxy.NO_PROXY);
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(2_000);
            connection.setReadTimeout(2_000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setFixedLengthStreamingMode(data.length);
            try (java.io.OutputStream output = connection.getOutputStream()) {
                output.write(data);
            }
            int status = connection.getResponseCode();
            Log.i(TAG, "Discovered " + name + " at " + address.getHostAddress() + " (HTTP " + status + ")");
        } catch (Exception error) {
            Log.w(TAG, "Could not report discovered TV", error);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    void stop() {
        closed = true;
        handler.removeCallbacksAndMessages(null);
        for (NsdManager.DiscoveryListener listener : listeners) {
            try {
                nsd.stopServiceDiscovery(listener);
            } catch (RuntimeException error) {
                Log.d(TAG, "Discovery already stopped", error);
            }
        }
        listeners.clear();
        pending.clear();
        visibleServices.clear();
        sender.shutdownNow();
    }
}

package com.pocketremote.app;

import android.app.Activity;
import android.content.Context;
import android.graphics.Color;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Bundle;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.TextView;

public final class MainActivity extends Activity {
    private WifiManager.MulticastLock multicastLock;
    private WebView webView;
    private TextView startupMessage;
    private TvDiscovery discovery;
    private boolean started;
    private int backendPort;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        startupMessage = new TextView(this);
        startupMessage.setGravity(Gravity.CENTER);
        startupMessage.setPadding(32, 32, 32, 32);
        startupMessage.setTextColor(Color.rgb(40, 42, 37));
        startupMessage.setTextSize(17);
        startupMessage.setText("Starting Pocket Remote…");
        setContentView(startupMessage);

        NodeRuntime.start(this).whenComplete((port, error) -> runOnUiThread(() -> {
            if (isDestroyed() || isFinishing()) {
                return;
            }
            if (error != null) {
                startupMessage.setText("Could not start Pocket Remote. Close and reopen the app.");
                return;
            }
            showRemote(port);
        }));
    }

    @Override
    protected void onStart() {
        super.onStart();
        started = true;
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifi != null) {
            multicastLock = wifi.createMulticastLock("pocket-remote-discovery");
            multicastLock.setReferenceCounted(false);
            multicastLock.acquire();
        }
        startDiscovery();
    }

    private void startDiscovery() {
        if (started && backendPort != 0 && discovery == null) {
            discovery = new TvDiscovery(this, backendPort);
            discovery.start();
        }
    }

    @Override
    protected void onStop() {
        started = false;
        if (discovery != null) {
            discovery.stop();
            discovery = null;
        }
        if (multicastLock != null) {
            multicastLock.release();
            multicastLock = null;
        }
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
    }

    private void showRemote(int port) {
        backendPort = port;
        startDiscovery();
        webView = new WebView(this);
        webView.setBackgroundColor(Color.rgb(232, 231, 223));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                return !"http".equals(uri.getScheme())
                        || !"127.0.0.1".equals(uri.getHost())
                        || uri.getPort() != port;
            }
        });

        setContentView(webView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.loadUrl("http://127.0.0.1:" + port + "/");
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}

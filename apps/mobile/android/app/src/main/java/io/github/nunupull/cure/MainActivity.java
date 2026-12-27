package io.github.nunupull.cure;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CureNativeHttpPlugin.class);
        registerPlugin(CureIntentBridgePlugin.class);
        super.onCreate(savedInstanceState);

        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            WebSettings settings = webView.getSettings();
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            settings.setDomStorageEnabled(true);
            settings.setDatabaseEnabled(true);
        }

        Intent launchIntent = getIntent();
        CureIntentBridgePlugin.captureAndConsumeActivityIntent(launchIntent, savedInstanceState != null);
        setIntent(launchIntent);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        CureIntentBridgePlugin.captureAndConsumeActivityIntent(intent, false);
        setIntent(intent);
    }
}

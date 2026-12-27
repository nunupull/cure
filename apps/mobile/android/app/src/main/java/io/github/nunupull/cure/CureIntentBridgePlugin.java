package io.github.nunupull.cure;

import android.content.Intent;
import android.net.Uri;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * One-shot Android system intent bridge for Cure Mobile:
 * Dispatches ACTION_SEND (text/plain), cure-sync://v1/... deep links, and home-screen
 * static app shortcuts (cure-app://shortcut/...) across both cold launch and live onNewIntent,
 * consuming each intent atomically so rotation or Recents resume never duplicates an action.
 */
@CapacitorPlugin(name = "CureIntentBridge")
public class CureIntentBridgePlugin extends Plugin {
    private static final AtomicLong SEQ = new AtomicLong(1L);
    private static final AtomicReference<JSObject> PENDING_INTENT = new AtomicReference<>(null);
    private static volatile CureIntentBridgePlugin activeInstance = null;

    @Override
    public void load() {
        activeInstance = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
    }

    public static void captureAndConsumeActivityIntent(Intent intent, boolean isRecreatedState) {
        if (intent == null || isRecreatedState) {
            return;
        }
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return;
        }

        String action = intent.getAction();
        JSObject payload = null;

        if (Intent.ACTION_SEND.equals(action)) {
            String mime = intent.getType();
            if (mime != null && mime.startsWith("text/")) {
                CharSequence rawTextCs = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                String text = rawTextCs != null ? rawTextCs.toString() : intent.getStringExtra(Intent.EXTRA_TEXT);
                String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
                if ((text != null && !text.trim().isEmpty()) || (subject != null && !subject.trim().isEmpty())) {
                    payload = new JSObject();
                    payload.put("intentId", "intent-" + SEQ.getAndIncrement());
                    payload.put("kind", "share-text");
                    payload.put("text", text != null ? text : "");
                    payload.put("subject", subject != null ? subject : "");
                }
            }
            intent.removeExtra(Intent.EXTRA_TEXT);
            intent.removeExtra(Intent.EXTRA_SUBJECT);
            intent.setAction(Intent.ACTION_MAIN);
            intent.setType(null);
        } else if (Intent.ACTION_VIEW.equals(action)) {
            Uri uri = intent.getData();
            if (uri != null) {
                String scheme = uri.getScheme();
                String uriStr = uri.toString();
                if ("cure-sync".equalsIgnoreCase(scheme)) {
                    payload = new JSObject();
                    payload.put("intentId", "intent-" + SEQ.getAndIncrement());
                    payload.put("kind", "sync-uri");
                    payload.put("uri", uriStr);
                } else if ("cure-app".equalsIgnoreCase(scheme)) {
                    payload = new JSObject();
                    payload.put("intentId", "intent-" + SEQ.getAndIncrement());
                    payload.put("kind", "shortcut");
                    payload.put("uri", uriStr);
                    payload.put("target", uri.getLastPathSegment() != null ? uri.getLastPathSegment() : "");
                }
            }
            intent.setData(null);
            intent.setAction(Intent.ACTION_MAIN);
        }

        if (payload == null) {
            return;
        }

        CureIntentBridgePlugin plugin = activeInstance;
        if (plugin != null && plugin.hasListeners("incomingIntent")) {
            plugin.notifyListeners("incomingIntent", payload, false);
        } else {
            PENDING_INTENT.set(payload);
        }
    }

    @PluginMethod
    public void consumePendingIntent(PluginCall call) {
        JSObject pending = PENDING_INTENT.getAndSet(null);
        JSObject res = new JSObject();
        res.put("intent", pending);
        call.resolve(res);
    }
}

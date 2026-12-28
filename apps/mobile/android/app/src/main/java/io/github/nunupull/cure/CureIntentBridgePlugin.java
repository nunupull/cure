package io.github.nunupull.cure;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * One-shot Android system intent & media permission bridge for Cure Mobile:
 * - Dispatches ACTION_SEND / ACTION_SEND_MULTIPLE (text/plain, image/*, application/pdf, audio/*)
 *   by safely streaming foreign content:// URIs into an app-private cache folder (64 MiB cap)
 * - Dispatches cure-sync://v1/... deep links and cure-app://shortcut/... launcher shortcuts
 * - Requests runtime RECORD_AUDIO permission for WebView offline voice-memo recording
 */
@CapacitorPlugin(
    name = "CureIntentBridge",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone")
    }
)
public class CureIntentBridgePlugin extends Plugin {
    private static final long MAX_SHARED_FILE_BYTES = 64L * 1024L * 1024L;
    private static final long STALE_CACHE_TTL_MS = 30L * 60L * 1000L;
    private static final AtomicLong SEQ = new AtomicLong(1L);
    private static final AtomicReference<JSObject> PENDING_INTENT = new AtomicReference<>(null);
    private static volatile CureIntentBridgePlugin activeInstance = null;
    private final ExecutorService ioExecutor = Executors.newCachedThreadPool();

    @Override
    public void load() {
        activeInstance = this;
        cleanStaleSharedCache(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
    }

    private static File getSharedCacheDir(Context context) {
        File dir = new File(context.getCacheDir(), "cure-shared");
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private static void cleanStaleSharedCache(Context context) {
        if (context == null) return;
        File dir = new File(context.getCacheDir(), "cure-shared");
        File[] files = dir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - STALE_CACHE_TTL_MS;
        for (File f : files) {
            if (f.isFile() && f.lastModified() < cutoff) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    @SuppressWarnings("deprecation")
    private static List<Uri> extractStreamUris(Intent intent) {
        List<Uri> out = new ArrayList<>();
        String action = intent.getAction();
        if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) {
                for (Uri u : list) {
                    if (u != null && !out.contains(u)) out.add(u);
                }
            }
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri single = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (single != null) out.add(single);
        }
        ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null && !out.contains(u)) out.add(u);
            }
        }
        return out;
    }

    private static String resolveDisplayName(ContentResolver resolver, Uri uri, String mime) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        String last = uri.getLastPathSegment();
        if (last != null && last.contains(".")) {
            return last;
        }
        String ext = "bin";
        if (mime != null) {
            if (mime.contains("pdf")) ext = "pdf";
            else if (mime.contains("png")) ext = "png";
            else if (mime.contains("jpeg") || mime.contains("jpg")) ext = "jpg";
            else if (mime.contains("webp")) ext = "webp";
            else if (mime.contains("audio")) ext = "m4a";
        }
        return "shared-" + System.currentTimeMillis() + "." + ext;
    }

    private static String toHex(byte[] digest) {
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    private static JSObject stageSharedUriToCache(Context context, Uri uri, String fallbackMime) {
        ContentResolver resolver = context.getContentResolver();
        String detectedMime = resolver.getType(uri);
        String mime = (detectedMime != null && !detectedMime.isEmpty())
            ? detectedMime
            : (fallbackMime != null && !fallbackMime.contains("*") ? fallbackMime : "application/octet-stream");
        String filename = resolveDisplayName(resolver, uri, mime);
        String tempName = UUID.randomUUID().toString().replace("-", "") + ".bin";
        File outFile = new File(getSharedCacheDir(context), tempName);

        try (InputStream in = resolver.openInputStream(uri);
             FileOutputStream out = new FileOutputStream(outFile)) {
            if (in == null) return null;
            MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[32 * 1024];
            long total = 0L;
            int read;
            while ((read = in.read(buf)) != -1) {
                total += read;
                if (total > MAX_SHARED_FILE_BYTES) {
                    out.close();
                    //noinspection ResultOfMethodCallIgnored
                    outFile.delete();
                    return null;
                }
                sha256.update(buf, 0, read);
                out.write(buf, 0, read);
            }
            out.flush();
            JSObject entry = new JSObject();
            entry.put("tempName", tempName);
            entry.put("filename", filename);
            entry.put("mime", mime);
            entry.put("size", total);
            entry.put("sha256", toHex(sha256.digest()));
            return entry;
        } catch (Exception ex) {
            //noinspection ResultOfMethodCallIgnored
            outFile.delete();
            return null;
        }
    }

    public static void captureAndConsumeActivityIntent(Context context, Intent intent, boolean isRecreatedState) {
        if (intent == null || isRecreatedState || context == null) {
            return;
        }
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return;
        }

        String action = intent.getAction();
        JSObject payload = null;

        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            String mime = intent.getType();
            CharSequence rawTextCs = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            String text = rawTextCs != null ? rawTextCs.toString() : intent.getStringExtra(Intent.EXTRA_TEXT);
            String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            List<Uri> streamUris = extractStreamUris(intent);

            boolean isBinaryShare = !streamUris.isEmpty() && (mime == null || !mime.startsWith("text/plain"));
            if (isBinaryShare) {
                JSArray stagedFiles = new JSArray();
                int count = 0;
                for (Uri uri : streamUris) {
                    if (count >= 8) break;
                    JSObject staged = stageSharedUriToCache(context, uri, mime);
                    if (staged != null) {
                        stagedFiles.put(staged);
                        count++;
                    }
                }
                if (count > 0) {
                    payload = new JSObject();
                    payload.put("intentId", "intent-" + SEQ.getAndIncrement());
                    payload.put("kind", "share-files");
                    payload.put("caption", text != null ? text : (subject != null ? subject : ""));
                    payload.put("files", stagedFiles);
                }
            } else if ((text != null && !text.trim().isEmpty()) || (subject != null && !subject.trim().isEmpty())) {
                payload = new JSObject();
                payload.put("intentId", "intent-" + SEQ.getAndIncrement());
                payload.put("kind", "share-text");
                payload.put("text", text != null ? text : "");
                payload.put("subject", subject != null ? subject : "");
            }

            intent.removeExtra(Intent.EXTRA_TEXT);
            intent.removeExtra(Intent.EXTRA_SUBJECT);
            intent.removeExtra(Intent.EXTRA_STREAM);
            intent.setClipData(null);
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

    @PluginMethod
    public void readSharedTempFile(final PluginCall call) {
        final String tempName = call.getString("tempName", "");
        if (tempName == null || !tempName.matches("^[a-fA-F0-9]{32}\\.bin$")) {
            call.reject("Invalid shared temp file key");
            return;
        }
        ioExecutor.execute(() -> {
            File target = new File(getSharedCacheDir(getContext()), tempName);
            if (!target.exists() || !target.isFile()) {
                call.reject("Shared temp file not found");
                return;
            }
            try (FileInputStream in = new FileInputStream(target);
                 ByteArrayOutputStream bos = new ByteArrayOutputStream((int) Math.min(target.length(), 16 * 1024 * 1024))) {
                byte[] buf = new byte[32 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) {
                    bos.write(buf, 0, n);
                }
                String b64 = Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
                JSObject res = new JSObject();
                res.put("base64", b64);
                call.resolve(res);
            } catch (Exception ex) {
                call.reject("Failed to read shared temp file", ex);
            } finally {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
        });
    }

    @PluginMethod
    public void sharePayload(final PluginCall call) {
        final String chooserTitle = call.getString("title", "分享自 Cure");
        final String subject = call.getString("subject", "");
        final String text = call.getString("text", "");
        final String filename = call.getString("filename", "");
        final String mime = call.getString("mime", "");
        final String base64 = call.getString("base64", "");
        final String fileContent = call.getString("fileContent", "");

        final boolean hasFileBytes =
            (base64 != null && !base64.trim().isEmpty()) ||
            (fileContent != null && !fileContent.isEmpty());

        if (!hasFileBytes && (text == null || text.trim().isEmpty())) {
            call.reject("Nothing to share");
            return;
        }

        ioExecutor.execute(() -> {
            try {
                Context context = getContext();
                if (context == null) {
                    call.reject("Android context unavailable");
                    return;
                }
                cleanStaleSharedCache(context);

                final Intent sendIntent = new Intent(Intent.ACTION_SEND);
                if (hasFileBytes) {
                    String cleanName = (filename != null ? filename.trim() : "")
                        .replaceAll("[\\\\/:*?\"<>|]+", "-");
                    if (cleanName.isEmpty()) {
                        cleanName = "cure-export.md";
                    }
                    byte[] rawBytes = (base64 != null && !base64.trim().isEmpty())
                        ? Base64.decode(base64.trim(), Base64.DEFAULT)
                        : fileContent.getBytes(StandardCharsets.UTF_8);

                    File outFile = new File(getSharedCacheDir(context), cleanName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(rawBytes);
                        fos.flush();
                    }

                    Uri contentUri = FileProvider.getUriForFile(
                        context,
                        context.getPackageName() + ".fileprovider",
                        outFile
                    );
                    String resolvedMime = (mime != null && !mime.trim().isEmpty())
                        ? mime.trim()
                        : "application/octet-stream";
                    sendIntent.setType(resolvedMime);
                    sendIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
                    sendIntent.setClipData(ClipData.newRawUri(cleanName, contentUri));
                    sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    if (text != null && !text.trim().isEmpty()) {
                        sendIntent.putExtra(Intent.EXTRA_TEXT, text);
                    }
                } else {
                    sendIntent.setType("text/plain");
                    sendIntent.putExtra(Intent.EXTRA_TEXT, text);
                }

                if (subject != null && !subject.trim().isEmpty()) {
                    sendIntent.putExtra(Intent.EXTRA_SUBJECT, subject.trim());
                }

                final Intent chooser = Intent.createChooser(
                    sendIntent,
                    chooserTitle != null && !chooserTitle.isEmpty() ? chooserTitle : "分享"
                );
                Activity activity = getActivity();
                if (activity != null) {
                    activity.runOnUiThread(() -> {
                        try {
                            activity.startActivity(chooser);
                            JSObject res = new JSObject();
                            res.put("shared", true);
                            call.resolve(res);
                        } catch (Exception uiEx) {
                            call.reject("Failed to launch Android share sheet", uiEx);
                        }
                    });
                } else {
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(chooser);
                    JSObject res = new JSObject();
                    res.put("shared", true);
                    call.resolve(res);
                }
            } catch (Exception ex) {
                call.reject("Failed to prepare outbound share payload", ex);
            }
        });
    }

    @PluginMethod
    public void ensureMicrophonePermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            JSObject res = new JSObject();
            res.put("granted", true);
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("microphone", call, "onMicPermissionResult");
    }

    @PermissionCallback
    private void onMicPermissionResult(PluginCall call) {
        JSObject res = new JSObject();
        res.put("granted", getPermissionState("microphone") == PermissionState.GRANTED);
        call.resolve(res);
    }
}

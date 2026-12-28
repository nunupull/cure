package io.github.nunupull.cure;

import android.content.Context;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.Iterator;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Native OkHttp3 bridge for Cure Android:
 * - Executes HTTP/HTTPS and WebDAV (PROPFIND, MKCOL, PUT, GET, HEAD, POST, PATCH, DELETE)
 *   directly through Android's native socket stack without WebView CORS or Mixed-Content blocks.
 * - Streams large binary responses (> 2 MiB, e.g. scanned academic PDFs) directly into
 *   `cacheDir/cure-http-temp/*.bin` so WebView reads raw bytes via Capacitor's local asset bridge
 *   without Base64 JSON string heap spikes.
 */
@CapacitorPlugin(name = "CureNativeHttp")
public class CureNativeHttpPlugin extends Plugin {
    private static final int LARGE_BODY_THRESHOLD_BYTES = 2 * 1024 * 1024;
    private static final long MAX_RESPONSE_BYTES = 128L * 1024L * 1024L;
    private static final long STALE_TEMP_TTL_MS = 15L * 60L * 1000L;

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final OkHttpClient baseClient = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .build();

    @Override
    public void load() {
        cleanStaleHttpTempFiles(getContext());
    }

    private static File getHttpTempDir(Context context) {
        File dir = new File(context.getCacheDir(), "cure-http-temp");
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    private static void cleanStaleHttpTempFiles(Context context) {
        if (context == null) return;
        File dir = new File(context.getCacheDir(), "cure-http-temp");
        File[] files = dir.listFiles();
        if (files == null) return;
        long cutoff = System.currentTimeMillis() - STALE_TEMP_TTL_MS;
        for (File f : files) {
            if (f.isFile() && f.lastModified() < cutoff) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    @PluginMethod
    public void deleteTempBodyFile(PluginCall call) {
        String tempFileName = call.getString("tempFileName", "");
        Context context = getContext();
        if (context != null && tempFileName != null && tempFileName.matches("^[a-fA-F0-9]{32}\\.bin$")) {
            File f = new File(getHttpTempDir(context), tempFileName);
            if (f.exists()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @PluginMethod
    public void request(final PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Missing request url");
            return;
        }
        final String method = call.getString("method", "GET").toUpperCase(Locale.ROOT);
        final JSObject headersObj = call.getObject("headers", new JSObject());
        final String bodyBase64 = call.getString("bodyBase64", null);
        final boolean followRedirects = Boolean.TRUE.equals(call.getBoolean("followRedirects", true));
        final int timeoutMs = call.getInt("timeoutMs", 15000);

        executor.execute(() -> {
            try {
                Context context = getContext();
                cleanStaleHttpTempFiles(context);

                OkHttpClient client = baseClient.newBuilder()
                    .followRedirects(followRedirects)
                    .followSslRedirects(followRedirects)
                    .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .readTimeout(Math.max(timeoutMs, 25000), TimeUnit.MILLISECONDS)
                    .build();

                Request.Builder reqBuilder = new Request.Builder().url(url);
                String contentTypeHeader = null;
                Iterator<String> keys = headersObj.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    String val = headersObj.getString(key);
                    if (val != null) {
                        reqBuilder.header(key, val);
                        if ("content-type".equalsIgnoreCase(key)) {
                            contentTypeHeader = val;
                        }
                    }
                }

                byte[] bodyBytes = null;
                if (bodyBase64 != null && !bodyBase64.isEmpty()) {
                    bodyBytes = Base64.decode(bodyBase64, Base64.DEFAULT);
                }

                RequestBody reqBody = null;
                boolean forbidsBody = "GET".equals(method) || "HEAD".equals(method);
                boolean requiresBody = "POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method);
                if (!forbidsBody) {
                    if (bodyBytes != null) {
                        MediaType mediaType = contentTypeHeader != null
                            ? MediaType.parse(contentTypeHeader)
                            : MediaType.parse("application/octet-stream");
                        reqBody = RequestBody.create(bodyBytes, mediaType);
                    } else if (requiresBody) {
                        reqBody = RequestBody.create(new byte[0], null);
                    }
                }

                reqBuilder.method(method, reqBody);

                try (Response response = client.newCall(reqBuilder.build()).execute()) {
                    JSObject resHeaders = new JSObject();
                    Headers headers = response.headers();
                    for (int i = 0; i < headers.size(); i++) {
                        resHeaders.put(headers.name(i).toLowerCase(Locale.ROOT), headers.value(i));
                    }

                    JSObject result = new JSObject();
                    result.put("status", response.code());
                    result.put("headers", resHeaders);

                    ResponseBody responseBody = response.body();
                    if (responseBody == null || "HEAD".equals(method)) {
                        result.put("bodyBase64", "");
                        call.resolve(result);
                        return;
                    }

                    long declaredLen = responseBody.contentLength();
                    if (declaredLen > MAX_RESPONSE_BYTES) {
                        call.reject("HTTP response exceeds 128 MiB mobile safety limit");
                        return;
                    }

                    try (InputStream in = responseBody.byteStream()) {
                        byte[] chunk = new byte[32 * 1024];
                        long total = 0L;

                        if (context != null && declaredLen > LARGE_BODY_THRESHOLD_BYTES) {
                            String tempName = UUID.randomUUID().toString().replace("-", "") + ".bin";
                            File tempFile = new File(getHttpTempDir(context), tempName);
                            try (FileOutputStream fos = new FileOutputStream(tempFile)) {
                                int n;
                                while ((n = in.read(chunk)) != -1) {
                                    total += n;
                                    if (total > MAX_RESPONSE_BYTES) {
                                        fos.close();
                                        //noinspection ResultOfMethodCallIgnored
                                        tempFile.delete();
                                        call.reject("HTTP response exceeds 128 MiB mobile safety limit");
                                        return;
                                    }
                                    fos.write(chunk, 0, n);
                                }
                                fos.flush();
                            }
                            result.put("bodyBase64", "");
                            result.put("tempFileName", tempName);
                            result.put("tempFilePath", tempFile.getAbsolutePath());
                            result.put("bodyByteLength", total);
                            call.resolve(result);
                            return;
                        }

                        ByteArrayOutputStream memBuf = new ByteArrayOutputStream(
                            declaredLen > 0 ? (int) Math.min(declaredLen, LARGE_BODY_THRESHOLD_BYTES) : 32 * 1024
                        );
                        File spilledFile = null;
                        String spilledName = null;
                        FileOutputStream spillOut = null;
                        try {
                            int n;
                            while ((n = in.read(chunk)) != -1) {
                                total += n;
                                if (total > MAX_RESPONSE_BYTES) {
                                    if (spillOut != null) {
                                        spillOut.close();
                                        spillOut = null;
                                    }
                                    if (spilledFile != null) {
                                        //noinspection ResultOfMethodCallIgnored
                                        spilledFile.delete();
                                    }
                                    call.reject("HTTP response exceeds 128 MiB mobile safety limit");
                                    return;
                                }
                                if (spillOut != null) {
                                    spillOut.write(chunk, 0, n);
                                } else if (context != null && total > LARGE_BODY_THRESHOLD_BYTES) {
                                    spilledName = UUID.randomUUID().toString().replace("-", "") + ".bin";
                                    spilledFile = new File(getHttpTempDir(context), spilledName);
                                    spillOut = new FileOutputStream(spilledFile);
                                    byte[] prior = memBuf.toByteArray();
                                    memBuf.reset();
                                    spillOut.write(prior);
                                    spillOut.write(chunk, 0, n);
                                } else {
                                    memBuf.write(chunk, 0, n);
                                }
                            }
                            if (spillOut != null && spilledFile != null) {
                                spillOut.flush();
                                spillOut.close();
                                spillOut = null;
                                result.put("bodyBase64", "");
                                result.put("tempFileName", spilledName);
                                result.put("tempFilePath", spilledFile.getAbsolutePath());
                                result.put("bodyByteLength", total);
                                call.resolve(result);
                                return;
                            }
                        } finally {
                            if (spillOut != null) {
                                try {
                                    spillOut.close();
                                } catch (Exception ignored) {
                                }
                            }
                        }

                        byte[] outBytes = memBuf.toByteArray();
                        result.put(
                            "bodyBase64",
                            outBytes.length > 0 ? Base64.encodeToString(outBytes, Base64.NO_WRAP) : ""
                        );
                        call.resolve(result);
                    }
                }
            } catch (Exception ex) {
                call.reject(ex.getMessage() != null ? ex.getMessage() : "Native HTTP request failed", ex);
            }
        });
    }
}

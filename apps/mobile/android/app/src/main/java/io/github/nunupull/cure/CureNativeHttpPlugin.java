package io.github.nunupull.cure;

import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Iterator;
import java.util.Locale;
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
 * Executes HTTP/HTTPS and WebDAV (PROPFIND, MKCOL, PUT, GET, HEAD, POST, PATCH, DELETE)
 * directly through Android's native socket stack without WebView CORS or Mixed-Content blocks.
 */
@CapacitorPlugin(name = "CureNativeHttp")
public class CureNativeHttpPlugin extends Plugin {
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final OkHttpClient baseClient = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .build();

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
                OkHttpClient client = baseClient.newBuilder()
                    .followRedirects(followRedirects)
                    .followSslRedirects(followRedirects)
                    .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .readTimeout(Math.max(timeoutMs, 20000), TimeUnit.MILLISECONDS)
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

                    ResponseBody responseBody = response.body();
                    byte[] outBytes = (responseBody != null && !"HEAD".equals(method))
                        ? responseBody.bytes()
                        : new byte[0];
                    String outB64 = outBytes.length > 0
                        ? Base64.encodeToString(outBytes, Base64.NO_WRAP)
                        : "";

                    JSObject result = new JSObject();
                    result.put("status", response.code());
                    result.put("headers", resHeaders);
                    result.put("bodyBase64", outB64);
                    call.resolve(result);
                }
            } catch (Exception ex) {
                call.reject(ex.getMessage() != null ? ex.getMessage() : "Native HTTP request failed", ex);
            }
        });
    }
}

package io.tracera.probe

import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.widget.TextView
import io.tracera.sdk.BuildIdentity
import io.tracera.sdk.TraceraClient
import io.tracera.sdk.TraceraOkHttpInterceptor
import io.tracera.sdk.TraceraOptions
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

object NativeCrashTrigger {
    @Volatile
    var loaded: Boolean = false
        private set

    fun ensureLoaded(): Boolean {
        if (!loaded) {
            loaded = runCatching {
                System.loadLibrary("tracera_probe_jni")
                true
            }.getOrDefault(false)
        }
        return loaded
    }

    external fun triggerRealNativeSegv(markerCode: Int): Int
}

/** Intentionally NOT kept by proguard-rules.pro so R8 obfuscates class/method names. */
class ProbeCheckoutEngine {
    fun executeObfuscatedCheckout(marker: String, fatal: Boolean): String {
        val label = computePaymentStep(marker)
        if (fatal) {
            throw IllegalStateException("TRACERA_ANDROID_JAVA_CRASH_$label")
        }
        return label
    }

    private fun computePaymentStep(marker: String): String {
        val code = marker.hashCode() and 0xffff
        if (code == -1) {
            return "impossible"
        }
        return "ORDER_${marker}_$code"
    }
}

class MainActivity : Activity() {
    companion object {
        private const val TAG = "TraceraAndroidProbe"
        @Volatile
        private var started = false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val view = TextView(this)
        view.text = "Tracera Android Live Probe"
        setContentView(view)

        if (started) return
        started = true

        val mode = intent.getStringExtra("mode") ?: "recover"
        val serverUrl = intent.getStringExtra("server_url") ?: ""
        val businessUrl = intent.getStringExtra("business_url") ?: ""
        val accessKey = intent.getStringExtra("access_key") ?: ""
        val marker = intent.getStringExtra("marker") ?: "android-live-probe"
        val mappingId = intent.getStringExtra("mapping_id")?.takeIf { it.isNotBlank() }
        val resultName = intent.getStringExtra("result_name") ?: "probe_result.json"

        val resultDir = getExternalFilesDir(null) ?: filesDir
        thread(name = "tracera-android-probe-runner") {
            runProbe(
                mode = mode,
                serverUrl = serverUrl,
                businessUrl = businessUrl,
                accessKey = accessKey,
                marker = marker,
                mappingId = mappingId,
                resultFile = File(resultDir, resultName),
            )
        }
    }

    private fun writeJson(file: File, payload: JSONObject) {
        val tmp = File(file.parentFile, ".${file.name}.tmp")
        tmp.writeText(payload.toString(2), Charsets.UTF_8)
        tmp.renameTo(file)
    }

    private fun runProbe(
        mode: String,
        serverUrl: String,
        businessUrl: String,
        accessKey: String,
        marker: String,
        mappingId: String?,
        resultFile: File,
    ) {
        if (serverUrl.isBlank() || accessKey.isBlank()) {
            writeJson(
                resultFile,
                JSONObject()
                    .put("ok", false)
                    .put("mode", mode)
                    .put("error", "MISSING_PROBE_INTENT_EXTRAS"),
            )
            finishAffinity()
            return
        }

        // Load our JNI probe library BEFORE starting TraceraClient so its ELF Build ID is indexed in binaryImages.
        val jniLoaded = NativeCrashTrigger.ensureLoaded()
        val traceraDir = File(noBackupFilesDir, "tracera-sdk")
        val pendingJavaBefore = File(traceraDir, "pending-java-crash.bin").let { it.exists() && it.length() > 0L }
        val pendingNativeBefore = File(traceraDir, "pending-native-crash.bin").let { it.exists() && it.length() > 0L }

        try {
            val client = TraceraClient.start(
                application,
                TraceraOptions(
                    serverUrl = serverUrl,
                    accessKey = accessKey,
                    environment = "development",
                    appVersion = "1.0.0",
                    framework = "android-live-probe",
                    build = BuildIdentity(
                        applicationId = "io.tracera.android.liveprobe",
                        applicationVersion = "1.0.0",
                        buildNumber = "100",
                        nativeArchitecture = "arm64-v8a",
                        mappingId = mappingId,
                    ),
                    mappingId = mappingId,
                    batchMaxEvents = 50,
                    flushIntervalMs = 2_000L,
                    enableLifecycleIntegration = true,
                    enableNetworkStatusIntegration = true,
                    enableActivityScreenIntegration = true,
                    enableCrashIntegration = true,
                    enableAnrIntegration = false,
                ),
            )

            when (mode) {
                "normal_then_java_crash" -> {
                    client.appStartPerformance("cold", 285L)
                    client.screenView("ProbeHome", "Android 活体探针首页")
                    client.screenRender("ProbeHome", 122L, "first_frame")
                    client.setUser("android-probe-user-$marker", "Android Probe User")
                    client.addBreadcrumb("custom", "android_live_probe_$marker")
                    client.captureEvent(
                        "android_live_probe",
                        mapOf("marker" to marker, "phase" to mode),
                    )

                    // Real OkHttp request through TraceraOkHttpInterceptor with traceparent + x-request-id
                    val httpClient = OkHttpClient.Builder()
                        .addInterceptor(TraceraOkHttpInterceptor(client))
                        .connectTimeout(10, TimeUnit.SECONDS)
                        .readTimeout(10, TimeUnit.SECONDS)
                        .build()
                    val targetUrl = businessUrl.ifBlank { "${serverUrl.trimEnd('/')}/healthz" }
                    val probeTraceId = "6ac92f3577b34da6a3ce929d0e0e4736"
                    val request = Request.Builder()
                        .url(targetUrl)
                        .header("traceparent", "00-$probeTraceId-00f067aa0ba902b7-01")
                        .header("x-request-id", "android-probe-req-$marker")
                        .get()
                        .build()
                    val httpStatus = httpClient.newCall(request).execute().use { it.code }
                    // Also trigger a deterministic 500 HTTP failure so failure telemetry is verified live
                    val failUrl = targetUrl.replace("/business/checkout", "/business/error")
                    if (failUrl != targetUrl) {
                        val failReq = Request.Builder()
                            .url(failUrl)
                            .header("traceparent", "00-$probeTraceId-00f067aa0ba902b8-01")
                            .header("x-request-id", "android-probe-fail-$marker")
                            .get()
                            .build()
                        httpClient.newCall(failReq).execute().use { it.code }
                    }

                    // Handled obfuscated error via R8-minified ProbeCheckoutEngine
                    val engine = ProbeCheckoutEngine()
                    try {
                        engine.executeObfuscatedCheckout(marker, fatal = true)
                    } catch (handled: Throwable) {
                        client.captureError(handled, mapOf("scene" to "android_handled_r8"))
                    }
                    client.screenEnd("navigation")

                    client.flush().get(15, TimeUnit.SECONDS)
                    Thread.sleep(300L)

                    writeJson(
                        resultFile,
                        JSONObject()
                            .put("ok", true)
                            .put("mode", mode)
                            .put("marker", marker)
                            .put("jniLoaded", jniLoaded)
                            .put("httpStatus", httpStatus)
                            .put("mappingId", mappingId ?: "")
                            .put("diagnostics", serializeDiagnostics(client)),
                    )
                    Thread.sleep(200L)

                    // Trigger real uncaught Java exception (obfuscated by R8) caught by UncaughtExceptionIntegration
                    engine.executeObfuscatedCheckout(marker, fatal = true)
                }

                "recover_java_then_native_crash" -> {
                    // Wait for crash recovery on startup, flush recovered Java crash to live collector
                    Thread.sleep(500L)
                    client.flush().get(15, TimeUnit.SECONDS)
                    Thread.sleep(300L)
                    client.flush().get(15, TimeUnit.SECONDS)

                    val pendingJavaAfter = File(traceraDir, "pending-java-crash.bin").let { it.exists() && it.length() > 0L }
                    writeJson(
                        resultFile,
                        JSONObject()
                            .put("ok", true)
                            .put("mode", mode)
                            .put("marker", marker)
                            .put("jniLoaded", jniLoaded)
                            .put("pendingJavaBefore", pendingJavaBefore)
                            .put("pendingJavaAfter", pendingJavaAfter)
                            .put("diagnostics", serializeDiagnostics(client)),
                    )
                    Thread.sleep(200L)

                    // Trigger real native SIGSEGV inside libtracera_probe_jni.so caught by libtracera_crash.so
                    NativeCrashTrigger.triggerRealNativeSegv(42)
                }

                else -> {
                    // Final recovery phase: recover pending-native-crash.bin and flush to live collector
                    Thread.sleep(600L)
                    client.flush().get(15, TimeUnit.SECONDS)
                    Thread.sleep(400L)
                    client.flush().get(15, TimeUnit.SECONDS)

                    val pendingNativeAfter = File(traceraDir, "pending-native-crash.bin").let { it.exists() && it.length() > 0L }
                    val diags = serializeDiagnostics(client)
                    client.clearUser()
                    client.close()

                    val traceraFiles = traceraDir.list()?.sorted()?.map { name ->
                        val f = File(traceraDir, name)
                        "$name:${f.length()}"
                    } ?: emptyList()
                    writeJson(
                        resultFile,
                        JSONObject()
                            .put("ok", true)
                            .put("mode", mode)
                            .put("marker", marker)
                            .put("jniLoaded", jniLoaded)
                            .put("pendingNativeBefore", pendingNativeBefore)
                            .put("pendingNativeAfter", pendingNativeAfter)
                            .put("traceraFiles", JSONArray(traceraFiles))
                            .put("diagnostics", diags),
                    )
                    finishAffinity()
                }
            }
        } catch (err: Throwable) {
            // Re-throw intentional uncaught crash in normal_then_java_crash so UncaughtExceptionHandler captures it!
            if (mode == "normal_then_java_crash" && err.message?.contains("TRACERA_ANDROID_JAVA_CRASH_") == true) {
                throw err
            }
            Log.e(TAG, "Probe failed in mode=$mode", err)
            writeJson(
                resultFile,
                JSONObject()
                    .put("ok", false)
                    .put("mode", mode)
                    .put("error", "${err.javaClass.name}: ${err.message}"),
            )
            finishAffinity()
        }
    }

    private fun serializeDiagnostics(client: TraceraClient): JSONArray {
        val arr = JSONArray()
        for (diag in client.diagnostics()) {
            arr.put(
                JSONObject()
                    .put("code", diag.code)
                    .put("count", diag.count)
                    .put("lastMessage", diag.lastMessage ?: ""),
            )
        }
        return arr
    }
}

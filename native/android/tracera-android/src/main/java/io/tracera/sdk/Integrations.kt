package io.tracera.sdk

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Bundle
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import okhttp3.Interceptor
import okhttp3.Response
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InterruptedIOException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal class TraceraActivityLifecycleCallbacks(
    private val client: TraceraClient,
    private val observeActivityScreens: Boolean,
) : Application.ActivityLifecycleCallbacks {
    private var started = 0
    private var startupReported = false
    private var foregroundStartedAt: Long? = null

    override fun onActivityStarted(activity: Activity) {
        if (started++ == 0) {
            foregroundStartedAt = SystemClock.elapsedRealtime()
            observe { client.appForeground() }
        }
    }

    override fun onActivityStopped(activity: Activity) {
        started = (started - 1).coerceAtLeast(0)
        if (started == 0) {
            observe { client.appBackground() }
            observe { client.flush() }
        }
    }

    override fun onActivityResumed(activity: Activity) {
        if (observeActivityScreens) observe { client.screenView(activity.javaClass.name) }
        if (!startupReported) {
            startupReported = true
            if (android.os.Build.VERSION.SDK_INT >= 24) {
                val coldDurationMs = SystemClock.uptimeMillis() - Process.getStartUptimeMillis()
                // Filter background-started / content-provider pseudo-cold-starts (duration > 60s or negative).
                if (coldDurationMs in 1..60_000L) {
                    observe { client.appStartPerformance("cold", coldDurationMs) }
                }
            }
        } else {
            foregroundStartedAt?.let { startedAt ->
                val warmDurationMs = SystemClock.elapsedRealtime() - startedAt
                if (warmDurationMs > 0) {
                    observe { client.appStartPerformance("warm", warmDurationMs) }
                }
            }
        }
        foregroundStartedAt = null
    }

    override fun onActivityPaused(activity: Activity) {
        if (observeActivityScreens) observe { client.screenEnd("background") }
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit

    private fun observe(action: () -> Unit) {
        runCatching(action).onFailure { error ->
            client.recordDiagnostic("LIFECYCLE_INTEGRATION_FAILED", error.message)
        }
    }
}

internal object LifecycleIntegration {
    fun install(application: Application, client: TraceraClient, observeActivityScreens: Boolean): (() -> Unit)? {
        val callbacks = TraceraActivityLifecycleCallbacks(client, observeActivityScreens)
        application.registerActivityLifecycleCallbacks(callbacks)
        return { application.unregisterActivityLifecycleCallbacks(callbacks) }
    }
}

internal object NetworkStatusIntegration {
    fun install(application: Application, client: TraceraClient): (() -> Unit)? {
        val connectivity = application.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return null
        fun update(network: Network?) {
            val capabilities = network?.let(connectivity::getNetworkCapabilities)
            val type = when {
                capabilities == null -> "none"
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH) -> "bluetooth"
                else -> "other"
            }
            client.updateNetworkType(type)
        }
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = update(network)
            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) = update(network)
            override fun onLost(network: Network) = update(connectivity.activeNetwork)
        }
        return runCatching {
            update(connectivity.activeNetwork)
            if (android.os.Build.VERSION.SDK_INT >= 24) {
                connectivity.registerDefaultNetworkCallback(callback)
            } else {
                @Suppress("DEPRECATION")
                connectivity.registerNetworkCallback(NetworkRequest.Builder().build(), callback)
            }
            val cleanup: () -> Unit = {
                runCatching { connectivity.unregisterNetworkCallback(callback) }
                client.updateNetworkType(null)
            }
            cleanup
        }.getOrElse { error ->
            client.recordDiagnostic("NETWORK_STATUS_INTEGRATION_FAILED", error.message)
            null
        }
    }
}

internal object UncaughtExceptionIntegration {
    private const val RECORD_VERSION = 1
    private const val MAX_NAME_BYTES = 300
    private const val MAX_MESSAGE_BYTES = 2_000
    private const val MAX_STACK_BYTES = 32_000

    fun installHandlerOnly(directory: File): (() -> Unit) {
        val record = File(directory, "pending-java-crash.bin")
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        val recorded = AtomicBoolean(false)
        val handler = Thread.UncaughtExceptionHandler { thread, error ->
            if (recorded.compareAndSet(false, true)) persist(record, error)
            previous?.uncaughtException(thread, error)
        }
        Thread.setDefaultUncaughtExceptionHandler(handler)
        return {
            if (Thread.getDefaultUncaughtExceptionHandler() === handler) {
                Thread.setDefaultUncaughtExceptionHandler(previous)
            }
        }
    }

    internal fun formatJavaThrowableStack(error: Throwable): String {
        val sb = StringBuilder()
        var current: Throwable? = error
        var depth = 0
        val visited = mutableSetOf<Throwable>()
        while (current != null && depth <= 3 && visited.add(current)) {
            if (depth > 0) sb.append("\nCaused by: ")
            sb.append(current.javaClass.name)
            current.message?.takeIf { it.isNotEmpty() }?.let { sb.append(": ").append(it) }
            current.stackTrace.take(if (depth == 0) 96 else 32).forEach { frame ->
                sb.append("\n    at ").append(frame.toString())
            }
            current = current.cause
            depth += 1
        }
        return sb.toString()
    }

    internal fun persist(file: File, error: Throwable) {
        runCatching {
            val temporary = File(file.parentFile, ".${file.name}.tmp")
            try {
                FileOutputStream(temporary).use { stream ->
                    DataOutputStream(stream).use { output ->
                        output.writeInt(RECORD_VERSION)
                        output.writeLong(System.currentTimeMillis())
                        writeText(output, error.javaClass.name, MAX_NAME_BYTES)
                        writeText(output, error.message ?: error.javaClass.simpleName, MAX_MESSAGE_BYTES)
                        writeText(output, formatJavaThrowableStack(error), MAX_STACK_BYTES)
                        output.flush()
                        stream.fd.sync()
                    }
                }
                temporary.setReadable(false, false)
                temporary.setReadable(true, true)
                temporary.setWritable(false, false)
                temporary.setWritable(true, true)
                check(temporary.renameTo(file)) { "CRASH_RECORD_ATOMIC_RENAME_FAILED" }
            } finally {
                temporary.delete()
            }
        }
    }

    internal fun consume(client: TraceraClient, file: File, sidecar: CrashSidecar? = null) {
        if (!file.isFile) return
        if (file.length() !in 1..(MAX_NAME_BYTES + MAX_MESSAGE_BYTES + MAX_STACK_BYTES + 64).toLong()) {
            file.delete()
            return
        }
        val parsed = runCatching {
            DataInputStream(FileInputStream(file)).use { input ->
                check(input.readInt() == RECORD_VERSION)
                val occurredAt = input.readLong()
                check(occurredAt > 0)
                val name = readText(input, MAX_NAME_BYTES)
                val message = readText(input, MAX_MESSAGE_BYTES)
                val stack = readText(input, MAX_STACK_BYTES)
                check(input.read() == -1)
                Triple(occurredAt, name to message, stack)
            }
        }.getOrNull()
        if (parsed == null) {
            file.delete()
            return
        }
        val committed = client.commitCrashRecoverySynchronously(
            errorName = parsed.second.first,
            message = parsed.second.second,
            mechanism = "uncaught_exception",
            stack = parsed.third,
            frames = emptyList(),
            crashReportId = sidecar?.crashReportId ?: "crash-${java.util.UUID.randomUUID().toString().lowercase()}",
            occurredAt = parsed.first,
            sidecar = sidecar,
        )
        // Crash-safe recovery: ONLY delete pending Java crash file AFTER SQLite WAL COMMIT succeeds.
        if (committed) {
            file.delete()
        }
    }

    private fun writeText(output: DataOutputStream, value: String, maximum: Int) {
        val bytes = value.toByteArray(Charsets.UTF_8).let { if (it.size <= maximum) it else it.copyOf(maximum) }
        output.writeInt(bytes.size)
        output.write(bytes)
    }

    private fun readText(input: DataInputStream, maximum: Int): String {
        val size = input.readInt()
        check(size in 0..maximum)
        val bytes = ByteArray(size)
        input.readFully(bytes)
        return bytes.toString(Charsets.UTF_8)
    }
}

internal class AnrIntegration(
    private val client: TraceraClient,
    private val probeIntervalMs: Long = 2_000,
    private val minimumReportIntervalMs: Long = 60_000,
    private val now: () -> Long = System::currentTimeMillis,
    private val postToMain: ((() -> Unit) -> Unit) = { callback ->
        Handler(Looper.getMainLooper()).post(callback)
    },
) {
    private val running = AtomicBoolean(false)
    private val paused = AtomicBoolean(false)
    private val acknowledged = AtomicLong(0)
    private val generation = AtomicLong(0)
    private val lastReported = AtomicLong(0)
    private var thread: Thread? = null

    fun setPaused(value: Boolean) {
        paused.set(value)
        val gen = generation.incrementAndGet()
        acknowledged.set(gen)
    }

    fun start() {
        if (!running.compareAndSet(false, true)) return
        thread = Thread({
            while (running.get()) {
                if (paused.get()) {
                    try { Thread.sleep(probeIntervalMs.coerceAtLeast(50)) } catch (_: InterruptedException) { continue }
                    continue
                }
                val value = generation.incrementAndGet()
                val startedAt = now()
                postToMain { acknowledged.set(value) }
                try { Thread.sleep(probeIntervalMs.coerceAtLeast(1)) } catch (_: InterruptedException) { continue }
                if (paused.get()) continue
                if (runCatching { Debug.isDebuggerConnected() }.getOrDefault(false)) continue
                val observedAt = now()
                val previous = lastReported.get()
                if (acknowledged.get() < value && observedAt - previous >= minimumReportIntervalMs && lastReported.compareAndSet(previous, observedAt)) {
                    val mainThread = Looper.getMainLooper().thread
                    val stack = mainThread.stackTrace.take(128).joinToString("\n") { "    at $it" }
                    client.captureNativeFailure("anr", "ApplicationNotResponding", "Main thread unresponsive", "main_looper_watchdog", stack, observedAt - startedAt)
                }
            }
        }, "tracera-anr-watchdog").apply { isDaemon = true; start() }
    }

    fun stop() {
        running.set(false)
        thread?.interrupt()
        thread = null
    }
}

internal object ApplicationExitInfoIntegration {
    private const val MARKER_FILE = "last-exit-info-ts"

    fun inspectAndReport(application: Application, storageRoot: File, client: TraceraClient, sidecar: CrashSidecar?) {
        if (android.os.Build.VERSION.SDK_INT < 30) return
        runCatching {
            val am = application.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return
            val marker = File(storageRoot, MARKER_FILE)
            val lastProcessed = runCatching { marker.takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull() ?: 0L }.getOrDefault(0L)
            val exits = am.getHistoricalProcessExitReasons(application.packageName, 0, 10)
                .filter { it.timestamp > lastProcessed }
                .sortedBy { it.timestamp }
            var maxSeen = lastProcessed
            for (info in exits) {
                if (info.timestamp > maxSeen) maxSeen = info.timestamp
                val mapped: Triple<String, String, String>? = when (info.reason) {
                    ApplicationExitInfo.REASON_CRASH_NATIVE -> Triple("native_crash", "ApplicationExitNativeCrash", "application_exit_info")
                    ApplicationExitInfo.REASON_CRASH -> Triple("native_crash", "ApplicationExitCrash", "application_exit_info")
                    ApplicationExitInfo.REASON_ANR -> Triple("anr", "ApplicationExitAnr", "application_exit_info")
                    ApplicationExitInfo.REASON_LOW_MEMORY -> Triple("native_crash", "ApplicationExitLowMemory", "application_exit_info_lmk")
                    else -> null
                }
                if (mapped == null) continue
                val (eventName, errorName, mechanism) = mapped
                val traceText = runCatching {
                    info.traceInputStream?.bufferedReader()?.use { it.readText().take(32_000) }
                }.getOrNull()?.takeIf { it.isNotBlank() } ?: (info.description ?: "Process exited with reason=${info.reason} status=${info.status}")
                val reasonLabel = when (info.reason) {
                    ApplicationExitInfo.REASON_CRASH_NATIVE -> "REASON_CRASH_NATIVE"
                    ApplicationExitInfo.REASON_CRASH -> "REASON_CRASH"
                    ApplicationExitInfo.REASON_ANR -> "REASON_ANR"
                    ApplicationExitInfo.REASON_LOW_MEMORY -> "REASON_LOW_MEMORY"
                    else -> "REASON_${info.reason}"
                }
                client.commitApplicationExitInfo(
                    eventName = eventName,
                    errorName = errorName,
                    message = info.description?.take(2_000) ?: "Historical process exit: $reasonLabel",
                    mechanism = mechanism,
                    stack = traceText,
                    occurredAt = info.timestamp,
                    exitReason = reasonLabel,
                    exitStatus = info.status,
                    importance = info.importance,
                    pssKb = info.pss.takeIf { it >= 0 },
                    rssKb = info.rss.takeIf { it >= 0 },
                    sidecar = sidecar,
                )
            }
            if (maxSeen > lastProcessed) {
                runCatching { marker.writeText(maxSeen.toString()) }
            }
        }
    }
}

class TraceraOkHttpInterceptor(private val client: TraceraClient) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val span = runCatching {
            client.beginRequest(request.url.toString(), request.method)
        }.getOrElse { error ->
            client.recordDiagnostic("HTTP_INTEGRATION_FAILED", error.message)
            null
        }
        try {
            val response = chain.proceed(request)
            if (span != null) {
                runCatching {
                    client.finishRequest(
                        span,
                        response.code,
                        response.body?.contentLength()?.takeIf { it >= 0 },
                        responseRequestId = response.header("x-request-id") ?: request.header("x-request-id"),
                        responseTraceparent = response.header("traceparent") ?: response.header("traceresponse") ?: request.header("traceparent"),
                    )
                }.onFailure { error ->
                    client.recordDiagnostic("HTTP_INTEGRATION_FAILED", error.message)
                }
            }
            return response
        } catch (error: Throwable) {
            if (span != null) {
                val state = when {
                    chain.call().isCanceled() -> "aborted"
                    error is InterruptedIOException -> "timeout"
                    else -> "network_error"
                }
                runCatching {
                    client.finishRequest(
                        span,
                        null,
                        transportState = state,
                        responseRequestId = request.header("x-request-id"),
                        responseTraceparent = request.header("traceparent"),
                    )
                }.onFailure { telemetryError ->
                    client.recordDiagnostic("HTTP_INTEGRATION_FAILED", telemetryError.message)
                }
            }
            throw error
        }
    }
}

package io.tracera.sdk

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.util.AtomicFile
import io.tracera.protocol.HttpUrls
import io.tracera.protocol.ProtocolValidationException
import io.tracera.protocol.ProtocolValidator
import io.tracera.protocol.RemoteCollectionPolicy
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

enum class AuthenticationMode { TRACERA, CUSTOM }

data class Breadcrumb @JvmOverloads constructor(
    val timestamp: Long = System.currentTimeMillis(),
    val category: String,
    val message: String,
    val level: String? = "info",
    val data: Map<String, Any?>? = null,
) {
    fun toMap(): Map<String, Any?> = linkedMapOf<String, Any?>(
        "timestamp" to timestamp,
        "category" to category,
        "message" to message.take(300),
    ).apply {
        level?.let { put("level", it) }
        data?.takeIf { it.isNotEmpty() }?.let { put("data", it) }
    }
}

data class CollectionOptions @JvmOverloads constructor(
    val basePerformanceEnabled: Boolean? = null,
    val networkEnabled: Boolean? = null,
    val errorEnabled: Boolean? = null,
    val behaviorCustomEnabled: Boolean? = null,
    val detailSessionSampleRate: Double? = null,
    val ignoredPageUrlPrefixes: List<String>? = null,
    val ignoredHttpUrlPrefixes: List<String>? = null,
    val ignoredErrorPatterns: List<String>? = null,
)

data class RequestClassificationContext(
    val url: String,
    val method: String,
    val status: Int?,
    val transportState: String,
    val defaultOutcome: String,
    val requestId: String?,
    val traceId: String?,
)

data class RequestClassification @JvmOverloads constructor(
    val outcome: String,
    val message: String? = null,
    val requestId: String? = null,
    val traceId: String? = null,
)

fun interface RequestClassifier {
    fun classify(context: RequestClassificationContext): RequestClassification
}

data class TraceraOptions @JvmOverloads constructor(
    val serverUrl: String,
    val accessKey: String? = null,
    val authentication: AuthenticationMode = AuthenticationMode.TRACERA,
    val environment: String? = null,
    val appVersion: String? = null,
    val framework: String = "android-native",
    val build: BuildIdentity? = null,
    val debugArtifactId: String? = null,
    val initialUserId: String? = null,
    val initialUserName: String? = null,
    val initialTags: Map<String, Any?> = emptyMap(),
    val requestExtensions: Map<String, Any?>? = null,
    val collection: CollectionOptions = CollectionOptions(),
    val batchMaxEvents: Int = 100,
    val flushIntervalMs: Long = 10_000,
    val sessionIdleTimeoutMs: Long = 30 * 60_000,
    val sessionScope: String? = null,
    val enableLifecycleIntegration: Boolean = true,
    val enableNetworkStatusIntegration: Boolean = true,
    val enableActivityScreenIntegration: Boolean = true,
    val enableCrashIntegration: Boolean = true,
    val enableAnrIntegration: Boolean = true,
    val beforeEvent: ((TelemetryEvent) -> TelemetryEvent?)? = null,
    val checkRequest: RequestClassifier? = null,
    val resolveRequestHeaders: ((Map<String, String>) -> Map<String, String>)? = null,
    val mappingId: String? = null,
    val initialOptOut: Boolean = false,
)

data class Diagnostic(val code: String, val count: Int, val lastMessage: String?)

class NetworkSpan internal constructor(
    internal val url: String,
    internal val method: String,
    internal val startedAt: Long,
    internal val context: EventContext,
    internal val viewId: String?,
    internal val route: String?,
    internal val pageIdentity: PageIdentity? = null,
)

private data class ViewState(
    val id: String,
    val name: String,
    val pageIdentity: PageIdentity?,
    var visibleStartedAt: Long?,
    var visibleDurationMs: Long,
    /** Stays the same when a session rotation reopens this screen under a new view ID. */
    val screenId: String = id,
)
private data class FrozenView(val id: String, val route: String, val pageIdentity: PageIdentity? = null)
private data class StoredSession(
    val id: String,
    val startedAt: Long,
    val lastActivityAt: Long,
    val detailSessionSelected: Boolean,
    val detailSessionSampleRate: Double,
)
private data class EffectiveCollection(
    val basePerformanceEnabled: Boolean,
    val networkEnabled: Boolean,
    val errorEnabled: Boolean,
    val behaviorCustomEnabled: Boolean,
    val ignoredPageUrlPrefixes: List<String>,
    val ignoredHttpUrlPrefixes: List<String>,
    val ignoredErrorPatterns: List<String>,
    val nextDetailSessionSampleRate: Double,
    val state: CollectionPolicyState,
)

class TraceraClient private constructor(
    private val application: Application,
    private val options: TraceraOptions,
    private val normalizedServerUrl: String,
    private val outbox: Outbox,
    private val transport: Transport,
) : AutoCloseable {
    companion object {
        const val VERSION = "1.0.0"
        private const val SESSION_ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60_000L
        private const val SESSION_PERSIST_THROTTLE_MS = 1_000L
        private const val MAX_EVENT_BYTES = 64 * 1024
        private val NATIVE_FAILURES = setOf("native_crash", "anr", "app_hang")
        private val activeLock = Any()
        @Volatile private var active: TraceraClient? = null

        internal fun normalizeServerUrl(input: String): String {
            require(input.isNotEmpty() && input == input.trim()) { "serverUrl is invalid" }
            val url = HttpUrls.parse(input)
            require(url != null && !url.hasUserInfo && !url.hasQuery && !url.hasFragment && !url.path.contains("//")) { "serverUrl is invalid" }
            val trimmed = url.path.trimEnd('/')
            val normalizedPath = when {
                trimmed == "/api" || trimmed.endsWith("/api") -> trimmed
                trimmed.isEmpty() -> "/api"
                else -> "$trimmed/api"
            }
            return url.copy(path = normalizedPath).toString()
        }

        /** `null` for the main process, otherwise the name of this secondary process. */
        internal fun secondaryProcessName(application: Application, current: String? = currentProcessName(application)): String? =
            current?.takeIf { it.isNotEmpty() && it != (application.applicationInfo?.processName ?: application.packageName) && it != application.packageName }

        internal fun currentProcessName(application: Application): String? = runCatching {
            if (Build.VERSION.SDK_INT >= 28) return@runCatching Application.getProcessName()
            val manager = application.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            manager?.runningAppProcesses?.firstOrNull { it.pid == Process.myPid() }?.processName
        }.getOrNull()

        /** Each secondary process owns its queue, session and crash evidence. */
        internal fun storageDirectory(application: Application, process: String? = secondaryProcessName(application)): File {
            val root = File(application.noBackupFilesDir, "tracera-sdk")
            return if (process == null) root else File(root, "process-${hash(process)}")
        }

        private fun hash(value: String): String = MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .take(20)
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }

        private fun truncate(value: String, maximum: Int): String =
            if (value.codePointCount(0, value.length) <= maximum) value else value.substring(0, value.offsetByCodePoints(0, maximum))

        @JvmStatic
        fun start(application: Application, options: TraceraOptions): TraceraClient = start(application, options, null)

        internal fun start(application: Application, options: TraceraOptions, injectedTransport: Transport?): TraceraClient = synchronized(activeLock) {
            check(active == null) { "only one active Tracera client is allowed" }
            val canonicalServerUrl = normalizeServerUrl(options.serverUrl)
            if (options.authentication == AuthenticationMode.TRACERA) {
                require(options.accessKey != null && options.accessKey.isNotEmpty() && options.accessKey == options.accessKey.trim() && options.accessKey.length <= 256 && options.accessKey.none { it.code < 0x20 || it.code == 0x7f }) { "accessKey is invalid" }
            }
            val rate = options.collection.detailSessionSampleRate ?: 1.0
            require(rate.isFinite() && rate in 0.0..1.0) { "collection.detailSessionSampleRate is invalid" }
            require(options.batchMaxEvents in 1..200) { "batchMaxEvents is invalid" }
            require(options.flushIntervalMs in 1_000..300_000) { "flushIntervalMs is invalid" }
            require(options.sessionIdleTimeoutMs in 60_000..24 * 60 * 60_000L) { "sessionIdleTimeoutMs is invalid" }
            require(options.sessionScope == null || (options.sessionScope.isNotEmpty() && options.sessionScope == options.sessionScope.trim() && options.sessionScope.length <= 200 && options.sessionScope.none { it.code < 0x20 || it.code == 0x7f })) { "sessionScope is invalid" }
            require(options.collection.ignoredPageUrlPrefixes.orEmpty().size <= 64) { "collection.ignoredPageUrlPrefixes is invalid" }
            options.collection.ignoredPageUrlPrefixes.orEmpty().forEach { prefix ->
                require(prefix.isNotEmpty() && prefix == prefix.trim() && prefix.length <= 2_000 && prefix.none { it.code < 0x20 || it.code == 0x7f }) { "collection.ignoredPageUrlPrefixes is invalid" }
            }
            require(options.collection.ignoredHttpUrlPrefixes.orEmpty().size <= 64) { "collection.ignoredHttpUrlPrefixes is invalid" }
            options.collection.ignoredHttpUrlPrefixes.orEmpty().forEach { prefix ->
                val value = HttpUrls.parse(prefix)
                require(value != null && !value.hasUserInfo && !value.hasQuery && !value.hasFragment) { "collection.ignoredHttpUrlPrefixes is invalid" }
            }
            val outbox = Outbox(File(storageDirectory(application), "outbox"))
            val transport = injectedTransport ?: HttpTransport(
                canonicalServerUrl,
                options.accessKey.takeIf { options.authentication == AuthenticationMode.TRACERA },
                options.resolveRequestHeaders ?: { it },
            )
            val client = TraceraClient(application, options, canonicalServerUrl, outbox, transport)
            try {
                client.validateInitialConfiguration()
                if (!options.initialOptOut) {
                    client.schedulePersistSession()
                }
                client.installIntegrations()
                if (!options.initialOptOut) {
                    client.appStart("cold")
                }
                active = client
                client.startFlushTimer()
                client
            } catch (error: Throwable) {
                client.close()
                throw error
            }
        }

        internal fun debugArtifactId(applicationId: String, applicationVersion: String, buildNumber: String): String {
            val content = "tracera-debug-v1\u0000$applicationId\u0000$applicationVersion\u0000$buildNumber"
            val digest = MessageDigest.getInstance("SHA-256").digest(content.toByteArray(Charsets.UTF_8))
            return "debug-" + digest.take(20).joinToString("") { "%02x".format(it.toInt() and 0xff) }
        }
    }

    private val lock = Any()
    private val storageExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "tracera-storage").apply { isDaemon = true } }
    private val breadcrumbExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "tracera-breadcrumbs").apply { isDaemon = true } }
    private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable -> Thread(runnable, "tracera-delivery").apply { isDaemon = true } }
    private var activeFlush: CompletableFuture<Void>? = null
    private val diagnostics = linkedMapOf<String, Pair<Int, String?>>()
    private val storageRoot = storageDirectory(application).also { it.mkdirs() }
    // One installation is one client, whichever process reports.
    private val clientIdFile = File(storageDirectory(application, null), "client-id")
    private val crashSidecarFile = File(storageRoot, "crash-sidecar.json")
    private val breadcrumbsFile = File(storageRoot, "breadcrumbs.json")
    private val previousCrashSidecarFile = File(storageRoot, "previous-crash-sidecar.json")
    private val previousBreadcrumbsFile = File(storageRoot, "previous-breadcrumbs.json")
    private val pendingJavaCrashFile = File(storageRoot, "pending-java-crash.bin")
    private val pendingNativeCrashFile = File(storageRoot, "pending-native-crash.bin")
    private val manifestMappingId: String? = runCatching {
        @Suppress("DEPRECATION")
        application.packageManager.getApplicationInfo(application.packageName, PackageManager.GET_META_DATA)
            .metaData?.getString("io.tracera.MAPPING_ID")?.takeIf(String::isNotBlank)
    }.getOrNull()
    private var clientId = if (options.initialOptOut) "client-${UUID.randomUUID().toString().lowercase()}" else loadClientId(clientIdFile)
    private val sessionStorageKey = hash(options.sessionScope ?: "$normalizedServerUrl\u0000default")
    private val sessionFile = File(storageRoot, "session-$sessionStorageKey.json")
    private val restoredSession = if (options.initialOptOut) null else loadSession(System.currentTimeMillis())
    @Volatile private var crashReportId = "crash-${UUID.randomUUID().toString().lowercase()}"
    private var sessionId = restoredSession?.id ?: "session-${UUID.randomUUID().toString().lowercase()}"
    private var sessionStartedAt = restoredSession?.startedAt ?: System.currentTimeMillis()
    private var lastActivityAt = restoredSession?.lastActivityAt ?: sessionStartedAt
    private var lastSessionPersistAt = 0L
    private var detailSessionSampleRate = restoredSession?.detailSessionSampleRate ?: (options.collection.detailSessionSampleRate ?: 1.0)
    private var detailSessionSelected = restoredSession?.detailSessionSelected ?: selectDetailSession(sessionId, detailSessionSampleRate)
    private var rotatingSession = false
    private var userId: String? = options.initialUserId?.takeIf(String::isNotBlank)
    private var userName: String? = options.initialUserName?.takeIf(String::isNotBlank)?.takeIf { userId != null }
    private val tags = linkedMapOf<String, Any?>().apply { putAll(options.initialTags) }
    private val requestExtensions = options.requestExtensions?.let(::jsonObject)
    private var view: ViewState? = null
    private var networkType: String? = null
    private var closed = false
    @Volatile private var optedOut = options.initialOptOut
    private var pendingUser: Pair<String?, String?>? = null
    private var crashRecoveryPending = options.enableCrashIntegration
    @Volatile private var retryNotBefore = 0L
    @Volatile private var cachedBuild: BuildIdentity? = null
    private val breadcrumbs = ArrayDeque<Breadcrumb>(32)
    private val errorRateWindowByKey = linkedMapOf<String, MutableList<Long>>()
    private val errorRateGlobalWindow = mutableListOf<Long>()
    private var anrIntegration: AnrIntegration? = null
    private val cleanups = mutableListOf<() -> Unit>()
    private val localLocks = (if (options.collection.basePerformanceEnabled != null) 1 shl 0 else 0) or
        (if (options.collection.networkEnabled != null) 1 shl 1 else 0) or
        (if (options.collection.errorEnabled != null) 1 shl 2 else 0) or
        (if (options.collection.behaviorCustomEnabled != null) 1 shl 3 else 0) or
        (if (options.collection.detailSessionSampleRate != null) 1 shl 4 else 0) or
        (if (options.collection.ignoredPageUrlPrefixes != null) 1 shl 5 else 0) or
        (if (options.collection.ignoredHttpUrlPrefixes != null) 1 shl 6 else 0) or
        (if (options.collection.ignoredErrorPatterns != null) 1 shl 10 else 0)
    private val localIgnoredPageUrlPrefixes = options.collection.ignoredPageUrlPrefixes.orEmpty().sorted()
    private val localIgnoredHttpUrlPrefixes = options.collection.ignoredHttpUrlPrefixes.orEmpty().sorted()
    private val localIgnoredErrorPatterns = options.collection.ignoredErrorPatterns.orEmpty().take(64).map { it.take(200) }
    private var remoteCollectionPolicy: RemoteCollectionPolicy? = null

    @JvmOverloads
    fun captureEvent(name: String, data: Map<String, Any?> = emptyMap(), attributes: Map<String, Any?>? = null): String? = capture("custom", name, data, attributes)

    @JvmOverloads
    fun captureMetric(name: String, value: Double, unit: String? = null, attributes: Map<String, Any?>? = null): String? = capture("performance", "custom_metric", buildMap {
        put("metricName", name); put("value", value); unit?.let { put("unit", it) }
    }, attributes)

    @JvmOverloads
    fun captureError(error: Throwable, attributes: Map<String, Any?>? = null, fingerprint: List<String>? = null): String? {
        val data = linkedMapOf<String, Any?>(
            "severity" to "error",
            "errorName" to truncate(error.javaClass.name, 160),
            "message" to truncate(error.message ?: error.javaClass.simpleName, 2_000),
            "stack" to UncaughtExceptionIntegration.formatJavaThrowableStack(error).take(16_000),
        )
        fingerprint?.takeIf { it.isNotEmpty() }?.let { fp ->
            data["fingerprint"] = fp.take(8).map { it.take(160) }
        }
        return capture("error", "handled", data, attributes)
    }

    @JvmOverloads
    fun addBreadcrumb(category: String, message: String, level: String? = "info", data: Map<String, Any?>? = null) {
        val validCategory = if (category in setOf("navigation", "click", "http", "console", "lifecycle", "custom")) category else "custom"
        val validLevel = level?.takeIf { it in setOf("info", "warning", "error") }
        val crumb = Breadcrumb(System.currentTimeMillis(), validCategory, message.take(300), validLevel, breadcrumbData(data))
        val snapshot = synchronized(lock) {
            if (closed || optedOut) return
            if (breadcrumbs.size >= 30) breadcrumbs.removeFirst()
            breadcrumbs.addLast(crumb)
            breadcrumbs.toList()
        }
        schedulePersistBreadcrumbs(snapshot)
    }

    /**
     * Stops capture and delivery at once and deletes everything not yet delivered: queued
     * events, breadcrumbs and pending crash evidence. A batch the collector already
     * received cannot be recalled.
     */
    fun optOut() {
        synchronized(lock) {
            if (closed) return
            optedOut = true
            crashRecoveryPending = false
            breadcrumbs.clear()
        }
        NativeCrashIntegration.uninstall()
        runCatching {
            if (!breadcrumbExecutor.isShutdown) {
                breadcrumbExecutor.execute { runCatching { breadcrumbsFile.delete() } }
            }
        }
        submitStorageTask {
            runCatching { transport.cancel() }
            NativeCrashIntegration.discard(pendingNativeCrashFile)
            listOf(pendingJavaCrashFile, crashSidecarFile, previousCrashSidecarFile, previousBreadcrumbsFile, File(storageRoot, ApplicationExitInfoIntegration.MARKER_FILE)).forEach { file ->
                runCatching { AtomicFile(file).delete() }
            }
            runCatching { outbox.clear() }.onFailure { diagnostic("OUTBOX_CLEAR_FAILED", it.message) }
        }
    }

    private fun breadcrumbData(data: Map<String, Any?>?): Map<String, Any?>? {
        if (data.isNullOrEmpty()) return null
        if (runCatching { ProtocolValidator.acceptsBreadcrumbData(jsonObject(data)) }.getOrDefault(false)) return data
        diagnostic("BREADCRUMB_DATA_DROPPED")
        return null
    }

    fun optIn() {
        val resumed = synchronized(lock) {
            if (closed || !optedOut) return@synchronized false
            optedOut = false
            breadcrumbs.clear()
            clientId = loadClientId(clientIdFile)
            true
        }
        if (resumed) {
            if (options.enableCrashIntegration) {
                runCatching { NativeCrashIntegration.installHandlerOnly(storageRoot, crashReportId) }
                    .onFailure { diagnostic("NATIVE_CRASH_INTEGRATION_FAILED", it.message) }
                scheduleCrashRecovery()
            }
            schedulePersistSession(force = true)
            schedulePersistBreadcrumbs(emptyList())
            schedulePersistCrashSidecar()
        }
    }

    fun isOptedOut(): Boolean = synchronized(lock) { optedOut }

    fun clearUser() = setUser(null, null)

    fun captureJavaScriptError(name: String, errorName: String, message: String, stack: String?, correlationId: String): String? = capture(
        "error",
        name,
        buildMap { put("severity", "error"); put("errorName", errorName); put("message", message.take(2_000)); stack?.let { put("stack", it.take(16_000)) } },
        mapOf("correlationId" to correlationId),
    )

    @JvmOverloads
    fun appStartPerformance(kind: String, durationMs: Long, at: Long = System.currentTimeMillis()): String? = capture(
        "performance",
        "app_start",
        mapOf("startKind" to kind, "durationMs" to durationMs.coerceAtLeast(0)),
        at = at,
        useCurrentView = false,
    )

    @JvmOverloads
    fun screenRender(name: String, durationMs: Long, milestone: String = "first_frame", at: Long = System.currentTimeMillis()): String? = capture(
        "performance",
        "screen_render",
        mapOf("screenName" to name, "durationMs" to durationMs.coerceAtLeast(0), "milestone" to milestone),
        at = at,
    )

    @JvmOverloads
    fun setUser(id: String?, name: String? = null) {
        if (id != null && id.isNotEmpty() && !validIdentityText(id, 200)) {
            diagnostic("USER_ID_REJECTED")
            return
        }
        if (name != null && !validIdentityText(name, 200)) {
            diagnostic("USER_NAME_REJECTED")
            return
        }
        val normalizedId = id?.takeIf(String::isNotEmpty)
        val normalizedName = name?.takeIf { normalizedId != null }
        val (updated, shouldRotate) = synchronized(lock) {
            if (closed) return@synchronized false to false
            if (rotatingSession) {
                // Applied once the rotation in progress has finished; the last change wins.
                pendingUser = normalizedId to normalizedName
                return@synchronized false to false
            }
            val prev = userId
            val isLogout = prev != null && normalizedId == null
            val isSwitch = prev != null && normalizedId != null && prev != normalizedId
            if (isLogout || isSwitch) {
                true to true
            } else {
                userId = normalizedId
                userName = normalizedName
                true to false
            }
        }
        if (shouldRotate) {
            val rotated = rotateSession(System.currentTimeMillis()) {
                userId = normalizedId
                userName = normalizedName
                breadcrumbs.clear()
                errorRateWindowByKey.clear()
                errorRateGlobalWindow.clear()
            }
            // Another thread began rotating first: queue behind it instead of losing the change.
            if (!rotated) return setUser(id, name)
            if (!synchronized(lock) { optedOut }) {
                schedulePersistBreadcrumbs(emptyList())
            }
        } else if (updated) {
            schedulePersistCrashSidecar()
        }
    }

    fun setTags(values: Map<String, Any?>) {
        val accepted = synchronized(lock) {
            if (closed) return@synchronized true
            val next = tags.toMutableMap()
            values.forEach { (key, value) -> if (value == null) next.remove(key) else next[key] = value }
            if (!validTags(next)) return@synchronized false
            tags.clear()
            tags.putAll(next)
            true
        }
        if (!accepted) {
            diagnostic("TAGS_REJECTED")
        } else {
            schedulePersistCrashSidecar()
        }
    }

    internal fun updateNetworkType(value: String?) {
        val updated = synchronized(lock) {
            if (closed) return@synchronized false
            val next = value?.trim()?.lowercase()?.takeIf { it.isNotEmpty() && it.length <= 80 }
            if (next == networkType) return@synchronized false
            networkType = next
            true
        }
        if (updated) schedulePersistCrashSidecar()
    }

    @JvmOverloads
    fun resetSession(at: Long = System.currentTimeMillis()) {
        rotateSession(at)
    }

    @JvmOverloads
    fun appStart(kind: String = "unknown", at: Long = System.currentTimeMillis()): String? = capture("lifecycle", "app_start", mapOf("startKind" to kind), at = at, useCurrentView = false)

    @JvmOverloads
    fun appForeground(at: Long = System.currentTimeMillis()): String? {
        if (synchronized(lock) { closed }) return null
        anrIntegration?.setPaused(false)
        ensureSession()
        refreshImages()
        synchronized(lock) { if (view?.visibleStartedAt == null) view?.visibleStartedAt = at }
        addBreadcrumb("lifecycle", "app_foreground", "info")
        return capture("lifecycle", "app_foreground", mapOf("reason" to "platform"), at = at, useCurrentView = false)
    }

    @JvmOverloads
    fun appBackground(at: Long = System.currentTimeMillis()): String? {
        if (synchronized(lock) { closed }) return null
        anrIntegration?.setPaused(true)
        ensureSession()
        refreshImages()
        synchronized(lock) {
            view?.visibleStartedAt?.let { view?.visibleDurationMs = (view?.visibleDurationMs ?: 0) + (at - it).coerceAtLeast(0) }
            view?.visibleStartedAt = null
        }
        schedulePersistSession(force = true)
        addBreadcrumb("lifecycle", "app_background", "info")
        return capture("lifecycle", "app_background", mapOf("reason" to "platform"), at = at, useCurrentView = false)
    }

    @JvmOverloads
    fun screenView(route: String, name: String? = null, at: Long = System.currentTimeMillis()): String? = openScreen(route, name, at, null)

    /** Opens a screen and returns an ID that [exitScreen] can later close, even after a session rotation. */
    internal fun enterScreen(route: String): String? {
        openScreen(route, null, System.currentTimeMillis(), null)
        return synchronized(lock) { view?.takeIf { it.name == route }?.screenId }
    }

    internal fun exitScreen(screenId: String, reason: String) {
        if (synchronized(lock) { view?.screenId == screenId }) screenEnd(reason)
    }

    private fun openScreen(route: String, name: String?, at: Long, screenId: String?): String? {
        if (synchronized(lock) { closed }) return null
        ensureSession()
        screenEnd("navigation", at)
        val id = "view-${UUID.randomUUID().toString().lowercase()}"
        val normalizedName = name?.trim()?.takeIf(String::isNotEmpty)
        val identity = normalizedName?.let { PageIdentity(key = route, name = it) }
        synchronized(lock) { view = ViewState(id, route, identity, at, 0, screenId ?: id) }
        addBreadcrumb("navigation", route, "info")
        return capture("view", "screen_view", mapOf("screenName" to route), at = at)
    }

    fun screenView(route: String, at: Long): String? = screenView(route, null, at)

    @JvmOverloads
    fun screenEnd(reason: String = "navigation", at: Long = System.currentTimeMillis()): String? {
        if (!synchronized(lock) { rotatingSession }) ensureSession()
        val current = synchronized(lock) {
            if (closed) return null
            val value = view ?: return null
            value.visibleStartedAt?.let { value.visibleDurationMs += (at - it).coerceAtLeast(0) }
            view = null
            value
        }
        return capture("view", "screen_end", mapOf("screenName" to current.name, "durationMs" to current.visibleDurationMs, "reason" to reason), at = at, frozenView = FrozenView(current.id, current.name, current.pageIdentity))
    }

    fun beginRequest(url: String, method: String = "GET", at: Long = System.currentTimeMillis()): NetworkSpan? {
        ensureSession()
        val collection = effectiveCollection(at)
        if (!collection.networkEnabled || !collection.state.detailSessionSelected) return null
        val sanitized = sanitizeUrl(url) ?: return null
        val collector = sanitizeUrl(normalizedServerUrl)?.trimEnd('/') ?: return null
        if (sanitized == collector || sanitized.startsWith("$collector/") || collection.ignoredHttpUrlPrefixes.any(sanitized::startsWith)) return null
        return synchronized(lock) {
            if (closed) null else NetworkSpan(sanitized, method.uppercase(), at, context(collection.state), view?.id, view?.name, view?.pageIdentity)
        }
    }

    @JvmOverloads
    fun finishRequest(span: NetworkSpan, status: Int?, responseSize: Long? = null, transportState: String = "completed", responseRequestId: String? = null, responseTraceparent: String? = null, at: Long = System.currentTimeMillis()): String? {
        val success = transportState == "completed" && status != null && status in 200..399
        val defaultOutcome = if (success) "success" else "failure"
        val defaultRequestId = responseRequestId?.takeIf { validClassificationText(it, 300) }
        val defaultTraceId = traceId(responseTraceparent)
        var classification = RequestClassification(defaultOutcome, requestId = defaultRequestId, traceId = defaultTraceId)
        var outcomeSource = "sdk_default"
        options.checkRequest?.let { hook ->
            val changed = runCatching {
                hook.classify(RequestClassificationContext(span.url, span.method, status, transportState, defaultOutcome, defaultRequestId, defaultTraceId))
            }.getOrNull()
            if (changed == null || changed.outcome !in setOf("success", "failure") ||
                !validClassificationText(changed.message, 300) || !validClassificationText(changed.requestId, 300) || !validClassificationText(changed.traceId, 300)) {
                outcomeSource = "sdk_default_after_hook_failure"
                diagnostic("CHECK_REQUEST_FAILED")
            } else {
                classification = changed
                outcomeSource = "check_request"
            }
        }
        val data = linkedMapOf<String, Any?>(
            "url" to span.url, "method" to span.method, "status" to status, "durationMs" to (at - span.startedAt).coerceAtLeast(0), "transportState" to transportState, "outcome" to classification.outcome, "outcomeSource" to outcomeSource,
        )
        classification.message?.let { data["outcomeMessage"] = it }
        classification.requestId?.let { data["requestId"] = it }
        classification.traceId?.let { data["traceId"] = it }
        responseSize?.let { data["responseSize"] = it.coerceAtLeast(0) }
        return capture("network", "http", data, at = span.startedAt, frozenView = span.viewId?.let { FrozenView(it, span.route ?: "", span.pageIdentity) }, frozenContext = span.context, useCurrentView = false)
    }

    fun flush(): CompletableFuture<Void> {
        val (future, ownsAttempt) = claimFlush()
        if (!ownsAttempt) return future
        return try {
            executor.execute { performFlush(future) }
            future
        } catch (error: Throwable) {
            finishFlush(future, error)
            future
        }
    }

    fun diagnostics(): List<Diagnostic> {
        val values = synchronized(lock) { diagnostics.toMutableMap() }
        outbox.diagnostics().forEach { (code, count) ->
            val current = values[code]
            values[code] = ((current?.first ?: 0).toLong() + count).coerceAtMost(Int.MAX_VALUE.toLong()).toInt() to current?.second
        }
        return values.toSortedMap().map { Diagnostic(it.key, it.value.first, it.value.second) }
    }

    override fun close() {
        screenEnd("destroy")
        schedulePersistSession(force = true)
        val (cleanup, pendingFlush) = synchronized(lock) {
            if (closed) return
            closed = true
            val values = cleanups.reversed().also { cleanups.clear() }
            val pending = activeFlush
            activeFlush = null
            values to pending
        }
        cleanup.forEach { runCatching(it) }
        pendingFlush?.completeExceptionally(IllegalStateException("Tracera client closed"))
        executor.shutdownNow()
        storageExecutor.shutdown()
        breadcrumbExecutor.shutdown()
        runCatching { storageExecutor.awaitTermination(2, TimeUnit.SECONDS) }
        runCatching { breadcrumbExecutor.awaitTermination(1, TimeUnit.SECONDS) }
        outbox.close()
        synchronized(activeLock) { if (active === this) active = null }
    }

    internal fun captureNativeFailure(
        name: String,
        errorName: String,
        message: String,
        mechanism: String,
        stack: String,
        durationMs: Long? = null,
        instructionAddress: Long? = null,
        imageId: String? = null,
        frames: List<Map<String, Any?>> = emptyList(),
        crashReportId: String? = null,
        mappingId: String? = null,
        binaryImages: List<NativeBinaryImage>? = null,
        occurredAt: Long = System.currentTimeMillis(),
        frozenContext: EventContext? = null,
        useCurrentView: Boolean = true,
    ): String? {
        val effectiveFrames = when {
            frames.isNotEmpty() -> frames.take(128)
            instructionAddress != null && instructionAddress != 0L -> listOf(buildMap<String, Any?> {
                put("instructionAddress", "0x${instructionAddress.toULong().toString(16)}")
                imageId?.let { put("imageId", it) }
            })
            else -> emptyList()
        }
        val thread = linkedMapOf<String, Any?>("id" to "main", "name" to "main", "crashed" to true, "stack" to stack.take(32_000))
        if (effectiveFrames.isNotEmpty()) {
            thread["frames"] = effectiveFrames
        }
        val resolvedImages = binaryImages ?: NativeCrashIntegration.binaryImages().takeIf { it.isNotEmpty() }
        val resolvedMapping = mappingId ?: resolvedMappingId()
        val data = linkedMapOf<String, Any?>(
            "severity" to if (name == "native_crash") "fatal" else "error",
            "errorName" to truncate(errorName, 160),
            "message" to truncate(message, 2_000),
            "mechanism" to mechanism,
            "crashedThreadId" to "main",
            "threads" to listOf(thread),
        )
        crashReportId?.takeIf(String::isNotEmpty)?.let { data["crashReportId"] = it }
        resolvedMapping?.takeIf(String::isNotEmpty)?.let { data["mappingId"] = it }
        resolvedImages?.takeIf { it.isNotEmpty() }?.let { imgs -> data["binaryImages"] = imgs.take(256).map(NativeBinaryImage::toMap) }
        durationMs?.let { data["durationMs"] = it }
        return capture("error", name, data, at = occurredAt, frozenContext = frozenContext, useCurrentView = useCurrentView)
    }

    internal fun commitCrashRecoverySynchronously(
        errorName: String,
        message: String,
        mechanism: String,
        stack: String,
        frames: List<Map<String, Any?>>,
        crashReportId: String,
        occurredAt: Long,
        sidecar: CrashSidecar?,
    ): Boolean {
        if (synchronized(lock) { closed || optedOut }) return false
        val collection = effectiveCollection(occurredAt)
        val frozenContext = previousRunContext(sidecar, collection.state)
        val crashBuild = frozenContext.build
        val thread = linkedMapOf<String, Any?>(
            "id" to "main",
            "name" to "main",
            "crashed" to true,
            "stack" to stack.take(32_000),
        )
        if (frames.isNotEmpty()) {
            thread["frames"] = frames.take(128)
        }
        val binaryImages = sidecar?.binaryImages?.takeIf { it.isNotEmpty() }
            ?: crashBuild?.binaryImages?.takeIf { it.isNotEmpty() }
            // Load addresses of this process say nothing about the previous one.
            ?: NativeCrashIntegration.binaryImages().map { it.copy(loadAddress = null) }.takeIf { it.isNotEmpty() }
        val mappingId = crashBuild?.mappingId ?: resolvedMappingId()
        val data = linkedMapOf<String, Any?>(
            "severity" to "fatal",
            "errorName" to truncate(errorName, 160),
            "message" to truncate(message, 2_000),
            "mechanism" to mechanism,
            "crashedThreadId" to "main",
            "crashReportId" to crashReportId,
            "threads" to listOf(thread),
        )
        mappingId?.takeIf(String::isNotEmpty)?.let { data["mappingId"] = it }
        binaryImages?.let { imgs -> data["binaryImages"] = imgs.take(256).map(NativeBinaryImage::toMap) }
        if (sidecar != null) {
            loadBreadcrumbs(previousBreadcrumbsFile).takeIf { it.isNotEmpty() }?.let { data["breadcrumbs"] = it.map(Breadcrumb::toMap) }
        }
        var event = TelemetryEvent(
            timestamp = occurredAt,
            type = "error",
            name = "native_crash",
            viewId = null,
            route = null,
            data = data,
            attributes = null,
        )
        options.beforeEvent?.let { hook ->
            val transformed = runCatching { hook(event) }.getOrNull()
            if (transformed == null ||
                transformed.eventId != event.eventId ||
                transformed.timestamp != event.timestamp ||
                transformed.type != event.type ||
                transformed.name != event.name ||
                transformed.viewId != event.viewId ||
                transformed.route != event.route
            ) {
                diagnostic("BEFORE_EVENT_REJECTED")
                return true
            }
            event = transformed
        }
        return enqueueRecovered(event, frozenContext, occurredAt)
    }

    /**
     * The identity of the run that failed. Adopted evidence is used as a whole: what it leaves
     * empty was empty then, and must not be filled in from the user or tags of this run.
     */
    private fun previousRunContext(sidecar: CrashSidecar?, policy: CollectionPolicyState): EventContext {
        val current = synchronized(lock) { context(policy) }
        if (sidecar == null) {
            return current.copy(userId = null, userName = null, networkType = null, tags = emptyMap())
        }
        val build = sidecar.build ?: current.build
        return EventContext(
            clientId = sidecar.clientId,
            sessionId = sidecar.sessionId,
            userId = sidecar.userId,
            userName = sidecar.userName,
            environment = sidecar.environment,
            networkType = sidecar.networkType,
            tags = sidecar.tags,
            collectionPolicy = sidecar.collectionPolicy,
            build = build,
            appVersion = sidecar.appVersion ?: build?.applicationVersion,
        )
    }

    /** `false` only when storing failed, so that the evidence is kept and tried again. */
    private fun enqueueRecovered(event: TelemetryEvent, context: EventContext, occurredAt: Long): Boolean = runCatching {
        val fitted = fitNativeFailure(event)
        val envelope = JSONObject()
            .put("schemaVersion", 2)
            .put("meta", meta(context, occurredAt))
            .put("events", JSONArray().put(fitted.toJson()))
        ProtocolValidator.validateCollect(envelope.toString())
        outbox.enqueue(fitted, context, critical = true, now = occurredAt)
    }.getOrElse {
        diagnostic("CRASH_RECOVERY_FAILED", it.message)
        // An invalid event stays invalid on every later launch.
        it is ProtocolValidationException
    }

    /** Keeps a crash within the event limit by giving up its least useful evidence first. */
    @Suppress("UNCHECKED_CAST")
    private fun fitNativeFailure(event: TelemetryEvent): TelemetryEvent {
        val data = event.data.toMutableMap()
        fun threads() = (data["threads"] as? List<Map<String, Any?>>).orEmpty()
        fun crumbs() = (data["breadcrumbs"] as? List<Any?>).orEmpty()
        fun updateThreads(change: (MutableMap<String, Any?>) -> Unit) {
            data["threads"] = threads().map { it.toMutableMap().also(change) }
        }
        val images = data["binaryImages"] as? List<Map<String, Any?>>
        if (images != null) {
            val used = threads().flatMap { (it["frames"] as? List<Map<String, Any?>>).orEmpty() }.mapNotNull { it["imageId"] }.toSet()
            val hits = images.filter { it["imageId"] in used }
            if (hits.isEmpty()) data.remove("binaryImages") else data["binaryImages"] = hits
        }
        fun fits() = event.copy(data = data).toJson().toString().toByteArray(Charsets.UTF_8).size <= MAX_EVENT_BYTES
        val reductions = listOf<() -> Unit>(
            { data["breadcrumbs"] = crumbs().takeLast(10) },
            { data.remove("breadcrumbs") },
            { data["threads"] = threads().filter { it["crashed"] == true }.ifEmpty { threads().take(1) } },
            { updateThreads { thread -> (thread["stack"] as? String)?.let { thread["stack"] = it.take(16_000) } } },
            { updateThreads { thread -> (thread["frames"] as? List<Any?>)?.let { thread["frames"] = it.take(48) } } },
            { updateThreads { thread -> (thread["stack"] as? String)?.let { thread["stack"] = it.take(4_000) } } },
            { updateThreads { thread -> (thread["frames"] as? List<Any?>)?.let { thread["frames"] = it.take(16) } } },
        )
        for (reduce in reductions) {
            if (fits()) break
            reduce()
        }
        if (crumbs().isEmpty()) data.remove("breadcrumbs")
        return event.copy(data = data)
    }

    internal fun commitApplicationExitInfo(
        eventName: String,
        errorName: String,
        message: String,
        mechanism: String,
        stack: String,
        occurredAt: Long,
        exitReason: String,
        exitStatus: Int,
        importance: Int,
        pssKb: Long?,
        rssKb: Long?,
        sidecar: CrashSidecar?,
    ): Boolean {
        if (synchronized(lock) { closed || optedOut }) return false
        val collection = effectiveCollection(occurredAt)
        if (!collection.errorEnabled) return true
        if (collection.ignoredErrorPatterns.isNotEmpty() && matchesIgnoredErrorPattern(errorName, message, collection.ignoredErrorPatterns)) {
            diagnostic("ERROR_IGNORED_BY_POLICY")
            return true
        }
        val frozenContext = previousRunContext(sidecar, collection.state)
        val thread = linkedMapOf<String, Any?>("id" to "main", "name" to "main", "crashed" to true, "stack" to stack.take(32_000))
        val data = linkedMapOf<String, Any?>(
            "severity" to if (eventName == "native_crash") "fatal" else "error",
            "errorName" to errorName,
            "message" to truncate(message, 2_000),
            "mechanism" to mechanism,
            "crashedThreadId" to "main",
            "threads" to listOf(thread),
            "exitReason" to exitReason,
            "exitStatus" to exitStatus,
            "importance" to importance,
        )
        pssKb?.let { data["pssKb"] = it }
        rssKb?.let { data["rssKb"] = it }
        if (sidecar != null) {
            loadBreadcrumbs(previousBreadcrumbsFile).takeIf { it.isNotEmpty() }?.let { data["breadcrumbs"] = it.map(Breadcrumb::toMap) }
        }
        var event = TelemetryEvent(timestamp = occurredAt, type = "error", name = eventName, data = data)
        options.beforeEvent?.let { hook ->
            val transformed = runCatching { hook(event) }.getOrNull()
            if (transformed == null ||
                transformed.eventId != event.eventId ||
                transformed.timestamp != event.timestamp ||
                transformed.type != event.type ||
                transformed.name != event.name ||
                transformed.viewId != event.viewId ||
                transformed.route != event.route
            ) {
                diagnostic("BEFORE_EVENT_REJECTED")
                return true
            }
            event = transformed
        }
        return enqueueRecovered(event, frozenContext, occurredAt)
    }

    internal fun addCleanup(cleanup: () -> Unit) = synchronized(lock) { cleanups += cleanup }
    internal fun recordDiagnostic(code: String, message: String? = null) = diagnostic(code, message)

    private fun capture(type: String, name: String, data: Map<String, Any?>, attributes: Map<String, Any?>? = null, at: Long = System.currentTimeMillis(), frozenView: FrozenView? = null, frozenContext: EventContext? = null, useCurrentView: Boolean = true): String? {
        if (synchronized(lock) { closed || optedOut }) return null
        if (!synchronized(lock) { rotatingSession }) ensureSession()
        val collection = effectiveCollection(at)
        if ((type == "view" || type == "performance") && !collection.basePerformanceEnabled) return null
        if (type == "network" && !collection.networkEnabled) return null
        if (type == "error" && !collection.errorEnabled) return null
        if (type == "custom" && !collection.behaviorCustomEnabled) return null
        val enrichedData = data.toMutableMap()
        if (type == "error") {
            val errName = (data["errorName"] as? String) ?: name
            val errMsg = (data["message"] as? String) ?: ""
            if (collection.ignoredErrorPatterns.isNotEmpty() && matchesIgnoredErrorPattern(errName, errMsg, collection.ignoredErrorPatterns)) {
                diagnostic("ERROR_IGNORED_BY_POLICY")
                return null
            }
            if (name !in NATIVE_FAILURES) {
                val rateKey = "$name:$errName:${errMsg.take(120)}"
                if (!allowErrorByRateLimit(rateKey, at)) {
                    diagnostic("ERROR_RATE_LIMITED")
                    return null
                }
            }
            if (!enrichedData.containsKey("breadcrumbs")) {
                val crumbs = synchronized(lock) { breadcrumbs.toList() }
                if (crumbs.isNotEmpty()) {
                    enrichedData["breadcrumbs"] = crumbs.map(Breadcrumb::toMap)
                }
            }
        }
        val snapshot = synchronized(lock) {
            if (closed || optedOut) return null
            (frozenContext ?: context(collection.state)) to (frozenView ?: if (useCurrentView) view?.let { FrozenView(it.id, it.name, it.pageIdentity) } else null)
        }
        val activeRoute = snapshot.second?.route
        val activePageKey = snapshot.second?.pageIdentity?.key
        if (collection.ignoredPageUrlPrefixes.isNotEmpty() && (
                (activeRoute != null && collection.ignoredPageUrlPrefixes.any { activeRoute.startsWith(it) }) ||
                    (activePageKey != null && collection.ignoredPageUrlPrefixes.any { activePageKey.startsWith(it) })
                )
        ) {
            return null
        }
        var event = TelemetryEvent(timestamp = at, type = type, name = name, viewId = snapshot.second?.id, route = snapshot.second?.route, pageIdentity = snapshot.second?.pageIdentity, data = enrichedData, attributes = attributes)
        options.beforeEvent?.let { hook ->
            val transformed = runCatching { hook(event) }.getOrNull()
            if (transformed == null) {
                diagnostic("BEFORE_EVENT_REJECTED")
                return null
            }
            if (transformed.eventId != event.eventId || transformed.timestamp != event.timestamp || transformed.type != event.type || transformed.name != event.name || transformed.viewId != event.viewId || transformed.route != event.route || transformed.pageIdentity != event.pageIdentity) {
                diagnostic("BEFORE_EVENT_REJECTED")
                return null
            }
            event = transformed
        }
        return runCatching {
            val critical = type == "error" && name in NATIVE_FAILURES
            if (critical) event = fitNativeFailure(event)
            val envelope = JSONObject().put("schemaVersion", 2).put("meta", meta(snapshot.first, at)).put("events", JSONArray().put(event.toJson()))
            ProtocolValidator.validateCollect(envelope.toString())
            val capturedContext = snapshot.first
            val capturedEvent = event
            // Zero main-thread disk I/O: persist asynchronously onto dedicated serial SQLite WAL executor.
            submitStorageTask {
                if (optedOut) return@submitStorageTask
                runCatching {
                    val kept = outbox.enqueue(capturedEvent, capturedContext, critical, at)
                    if (!kept) diagnostic("OUTBOX_DROPPED")
                }.onFailure { err ->
                    diagnostic("CAPTURE_REJECTED", err.message)
                }
            }
            capturedEvent.eventId
        }.getOrElse { diagnostic("CAPTURE_REJECTED", it.message); null }
    }

    private fun submitStorageTask(task: () -> Unit) {
        runCatching {
            if (!storageExecutor.isShutdown) {
                storageExecutor.execute(task)
            }
        }
    }

    private fun awaitStorageBarrier() {
        runCatching {
            if (!storageExecutor.isShutdown) {
                storageExecutor.submit {}.get(5, TimeUnit.SECONDS)
            }
        }
    }

    private fun flushBlocking() {
        if (optedOut || SystemClock.elapsedRealtime() < retryNotBefore) return
        awaitStorageBarrier()
        val deadline = System.currentTimeMillis() + 15_000
        var sentBatches = 0
        while (sentBatches < 200 && System.currentTimeMillis() <= deadline) {
            awaitStorageBarrier()
            if (optedOut) return
            val due = outbox.due(options.batchMaxEvents)
            val first = due.firstOrNull() ?: return
            val batchId = "batch-${UUID.randomUUID().toString().lowercase()}"
            val deliveryMeta = meta(first.context, System.currentTimeMillis())
            val candidates = due.takeWhile { it.context == first.context }
            var lowerBound = 1
            var upperBound = candidates.size
            var validCount = 0
            while (lowerBound <= upperBound) {
                val count = lowerBound + (upperBound - lowerBound) / 2
                val candidate = candidates.take(count)
                val candidateEnvelope = CollectEnvelope(deliveryMeta, candidate.map(OutboxItem::event), batchId, requestExtensions)
                if (runCatching { ProtocolValidator.validateCollect(candidateEnvelope.toJson().toString()) }.isSuccess) {
                    validCount = count
                    lowerBound = count + 1
                } else {
                    upperBound = count - 1
                }
            }
            val batch = candidates.take(validCount)
            if (batch.isEmpty()) {
                outbox.markFailed(setOf(first.event.eventId))
                diagnostic("DELIVERY_BATCH_REJECTED")
                sentBatches += 1
                continue
            }
            val eventIds = batch.map { it.event.eventId }.toSet()
            val envelope = CollectEnvelope(deliveryMeta, batch.map(OutboxItem::event), batchId, requestExtensions)
            // Last check before leaving the device: optOut() may have run since the batch was read.
            if (optedOut) return
            val response = runCatching { transport.send(envelope) }.getOrElse { error ->
                if (optedOut) return
                val http = error as? TransportHttpException
                if (http?.isTerminalSchemaRejection == true) {
                    outbox.markFailed(eventIds)
                } else {
                    val retryAfterMs = http?.retryAfterMs ?: 0
                    outbox.deferRetry(eventIds, retryAfterMs = retryAfterMs)
                    // The collector asked this client to wait, not just this batch.
                    if (retryAfterMs > 0) retryNotBefore = SystemClock.elapsedRealtime() + retryAfterMs
                }
                diagnostic("DELIVERY_FAILED", error.message)
                return
            }
            val terminal = response.receipt.terminalEventIds
            outbox.acknowledge(terminal)
            response.collectionPolicy?.let(::applyRemoteCollectionPolicy)
            response.diagnostics.forEach { diagnostic(it) }
            val remaining = eventIds - terminal
            if (remaining.isNotEmpty()) outbox.deferRetry(remaining)
            sentBatches += 1
        }
    }

    private fun startFlushTimer() {
        executor.scheduleWithFixedDelay(
            {
                val (future, ownsAttempt) = claimFlush()
                if (ownsAttempt) performFlush(future)
            },
            options.flushIntervalMs,
            options.flushIntervalMs,
            TimeUnit.MILLISECONDS,
        )
    }

    private fun claimFlush(): Pair<CompletableFuture<Void>, Boolean> = synchronized(lock) {
        if (closed) {
            val completed = CompletableFuture<Void>()
            completed.complete(null)
            return@synchronized completed to false
        }
        activeFlush?.takeIf { !it.isDone }?.let { return@synchronized it to false }
        val future = CompletableFuture<Void>()
        activeFlush = future
        future to true
    }

    private fun performFlush(future: CompletableFuture<Void>) {
        val failure = runCatching(::flushBlocking).exceptionOrNull()
        if (failure != null) diagnostic("DELIVERY_FAILED", failure.message)
        finishFlush(future, failure)
    }

    private fun finishFlush(future: CompletableFuture<Void>, failure: Throwable?) {
        synchronized(lock) {
            if (activeFlush === future) activeFlush = null
        }
        if (failure == null) future.complete(null) else future.completeExceptionally(failure)
    }

    private fun validateInitialConfiguration() {
        val context = context(effectiveCollection().state)
        val envelope = CollectEnvelope(
            meta(context, System.currentTimeMillis()),
            listOf(TelemetryEvent(type = "custom", name = "configuration_check", data = emptyMap())),
            "batch-${UUID.randomUUID().toString().lowercase()}",
            requestExtensions,
        )
        ProtocolValidator.validateCollect(envelope.toJson().toString())
    }

    private fun resolvedAppVersion(build: BuildIdentity? = resolvedBuild()): String? =
        options.appVersion?.trim()?.takeIf { it.isNotEmpty() } ?: build?.applicationVersion

    private fun context(policy: CollectionPolicyState = effectiveCollection().state): EventContext {
        val build = resolvedBuild()
        return EventContext(
            clientId = clientId,
            sessionId = sessionId,
            userId = userId,
            userName = userName,
            environment = options.environment,
            networkType = networkType,
            tags = tags.toMap(),
            collectionPolicy = policy,
            build = build,
            appVersion = resolvedAppVersion(build),
        )
    }

    private fun meta(context: EventContext, sentAt: Long): JSONObject {
        val metrics = application.resources.displayMetrics
        val deviceType = when (application.resources.configuration.uiMode and Configuration.UI_MODE_TYPE_MASK) {
            Configuration.UI_MODE_TYPE_CAR -> "car"
            Configuration.UI_MODE_TYPE_TELEVISION -> "tv"
            Configuration.UI_MODE_TYPE_WATCH -> "watch"
            else -> "mobile"
        }
        val deviceModel = listOf(Build.MANUFACTURER, Build.MODEL)
            .filterNotNull()
            .joinToString(" ")
            .trim()
            .take(120)
            .ifEmpty { "unknown" }
        val resolvedAppVersion = context.appVersion ?: context.build?.applicationVersion
        return JSONObject()
            .put("sentAt", sentAt).put("sdkName", "tracera-android").put("sdkVersion", VERSION).put("runtimePlatform", "android").put("framework", options.framework)
            .put("sessionId", context.sessionId).put("clientId", context.clientId)
            .putOptional("userId", context.userId).putOptional("userName", context.userName).putOptional("environment", context.environment).putOptional("appVersion", resolvedAppVersion)
            .put("deviceType", deviceType).put("deviceModel", deviceModel).put("os", "Android ${Build.VERSION.RELEASE}".take(120))
            .putOptional("networkType", context.networkType)
            .put("screenWidth", metrics.widthPixels.coerceAtLeast(0)).put("screenHeight", metrics.heightPixels.coerceAtLeast(0))
            .putOptional("tags", context.tags.takeIf { it.isNotEmpty() }?.let(::jsonObject))
            .putOptional("collectionPolicy", context.collectionPolicy?.let { policy -> JSONObject()
                .put("appliedRevision", policy.appliedRevision)
                .put("detailSessionSelected", policy.detailSessionSelected)
                .put("detailSessionSampleRate", policy.detailSessionSampleRate)
                .put("localLocks", policy.localLocks)
            })
            .putOptional("build", context.build?.toJson())
    }

    private fun effectiveCollection(at: Long = System.currentTimeMillis()): EffectiveCollection = synchronized(lock) {
        val remote = remoteCollectionPolicy?.takeIf { it.expiresAt > at }
        fun locked(bit: Int) = localLocks and bit == bit
        val basePerformance = if (locked(1 shl 0) || remote == null) options.collection.basePerformanceEnabled ?: true else remote.basePerformanceEnabled
        val network = if (locked(1 shl 1) || remote == null) options.collection.networkEnabled ?: true else remote.networkEnabled
        val error = if (locked(1 shl 2) || remote == null) options.collection.errorEnabled ?: true else remote.errorEnabled
        val custom = if (locked(1 shl 3) || remote == null) options.collection.behaviorCustomEnabled ?: true else remote.behaviorCustomEnabled
        val rate = if (locked(1 shl 4) || remote == null) options.collection.detailSessionSampleRate ?: 1.0 else remote.detailSessionSampleRate
        val pagePrefixes = if (locked(1 shl 5) || remote == null) localIgnoredPageUrlPrefixes else remote.ignoredPageUrlPrefixes
        val prefixes = if (locked(1 shl 6) || remote == null) localIgnoredHttpUrlPrefixes else remote.ignoredHttpUrlPrefixes
        val errorPatterns = if (locked(1 shl 10) || remote == null) localIgnoredErrorPatterns else remote.ignoredErrorPatterns
        EffectiveCollection(
            basePerformance,
            network,
            error,
            custom,
            pagePrefixes,
            prefixes,
            errorPatterns,
            rate,
            CollectionPolicyState(remote?.revision ?: 0, detailSessionSelected, detailSessionSampleRate, localLocks),
        )
    }

    private fun applyRemoteCollectionPolicy(policy: RemoteCollectionPolicy) = synchronized(lock) {
        val now = System.currentTimeMillis()
        if (policy.expiresAt <= now) return@synchronized
        val current = remoteCollectionPolicy
        if (current != null && current.expiresAt > now && current.revision > policy.revision) return@synchronized
        remoteCollectionPolicy = policy
    }

    private fun selectDetailSession(value: String, sampleRate: Double): Boolean {
        if (sampleRate <= 0) return false
        if (sampleRate >= 1) return true
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
        val bucket = digest.take(6).fold(0L) { current, byte -> (current shl 8) or (byte.toLong() and 0xff) }
        return bucket.toDouble() / 281_474_976_710_656.0 < sampleRate
    }

    private fun resolvedMappingId(): String? = options.build?.mappingId ?: options.mappingId ?: manifestMappingId

    private fun defaultBuild(): BuildIdentity {
        val info = application.packageManager.getPackageInfo(application.packageName, 0)
        val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode.toString() else @Suppress("DEPRECATION") info.versionCode.toString()
        val version = info.versionName ?: "0"
        val images = NativeCrashIntegration.binaryImages()
        return BuildIdentity(
            applicationId = application.packageName,
            applicationVersion = version,
            buildNumber = code,
            debugArtifactId = options.debugArtifactId ?: debugArtifactId(application.packageName, version, code),
            nativeArchitecture = Build.SUPPORTED_ABIS.firstOrNull(),
            imageIds = NativeCrashIntegration.imageIds().takeIf { it.isNotEmpty() },
            mappingId = resolvedMappingId(),
            binaryImages = images.take(1).takeIf { it.isNotEmpty() },
        )
    }

    /** Package facts and loaded images only change when [refreshImages] says so. */
    internal fun resolvedBuild(): BuildIdentity = cachedBuild ?: resolveBuild().also { cachedBuild = it }

    /** Libraries loaded after startup join the image table at foreground/background transitions. */
    private fun refreshImages() {
        if (!options.enableCrashIntegration) return
        submitStorageTask {
            if (NativeCrashIntegration.refreshImages()) {
                cachedBuild = null
                schedulePersistCrashSidecar()
            }
        }
    }

    private fun resolveBuild(): BuildIdentity = options.build?.let { build ->
        build.copy(
            debugArtifactId = build.debugArtifactId ?: options.debugArtifactId ?: debugArtifactId(
                build.applicationId,
                build.applicationVersion,
                build.buildNumber,
            ),
            mappingId = build.mappingId ?: options.mappingId ?: manifestMappingId,
            nativeArchitecture = build.nativeArchitecture ?: Build.SUPPORTED_ABIS.firstOrNull(),
            imageIds = build.imageIds ?: NativeCrashIntegration.imageIds().takeIf { it.isNotEmpty() },
            binaryImages = build.binaryImages ?: NativeCrashIntegration.binaryImages().take(1).takeIf { it.isNotEmpty() },
        )
    } ?: defaultBuild()

    private fun buildCrashSidecarSnapshot(): CrashSidecar {
        val collection = effectiveCollection()
        return synchronized(lock) {
            val build = resolvedBuild()
            val images = NativeCrashIntegration.binaryImages().takeIf { it.isNotEmpty() } ?: build.binaryImages
            CrashSidecar(
                crashReportId = crashReportId,
                clientId = clientId,
                sessionId = sessionId,
                userId = userId,
                userName = userName,
                appVersion = resolvedAppVersion(build),
                environment = options.environment,
                networkType = networkType,
                tags = tags.toMap(),
                collectionPolicy = collection.state,
                build = build,
                binaryImages = images,
            )
        }
    }

    private fun schedulePersistCrashSidecar() {
        if (synchronized(lock) { closed || optedOut }) return
        val snapshot = buildCrashSidecarSnapshot()
        submitStorageTask {
            if (!synchronized(lock) { closed || optedOut }) {
                writeCrashSidecar(snapshot)
            }
        }
    }

    private fun writeCrashSidecar(sidecar: CrashSidecar) {
        runCatching {
            val bytes = sidecar.toJson().toString().toByteArray(Charsets.UTF_8)
            val atomicFile = AtomicFile(crashSidecarFile)
            val output = atomicFile.startWrite()
            try {
                output.write(bytes)
                output.fd.sync()
                atomicFile.finishWrite(output)
            } catch (error: Throwable) {
                atomicFile.failWrite(output)
                throw error
            }
            crashSidecarFile.setReadable(false, false); crashSidecarFile.setReadable(true, true)
            crashSidecarFile.setWritable(false, false); crashSidecarFile.setWritable(true, true)
        }
    }

    private fun loadCrashSidecar(file: File): CrashSidecar? = runCatching {
        if (!file.isFile || file.length() !in 1..(512 * 1024L)) return null
        crashSidecarFromJson(JSONObject(file.readText(Charsets.UTF_8)))
    }.getOrNull()

    /**
     * Sets the previous run's evidence aside before anything in this run can overwrite it. If an
     * earlier recovery did not finish, the evidence already set aside belongs to the pending crash.
     */
    private fun setAsidePreviousRun() {
        val unfinished = previousCrashSidecarFile.isFile && (pendingJavaCrashFile.isFile || pendingNativeCrashFile.length() > 0)
        if (unfinished) return
        listOf(crashSidecarFile to previousCrashSidecarFile, breadcrumbsFile to previousBreadcrumbsFile).forEach { (current, previous) ->
            runCatching {
                previous.delete()
                // Completes a write that the previous process did not finish.
                runCatching { AtomicFile(current).openRead().close() }
                current.renameTo(previous)
            }
        }
    }

    private fun scheduleCrashRecovery() {
        val pending = synchronized(lock) { crashRecoveryPending.also { crashRecoveryPending = false } }
        if (!pending) return
        submitStorageTask {
            if (synchronized(lock) { closed || optedOut }) return@submitStorageTask
            val sidecar = loadCrashSidecar(previousCrashSidecarFile)
            val recoveredAt = listOfNotNull(
                UncaughtExceptionIntegration.consume(this, pendingJavaCrashFile, sidecar),
                NativeCrashIntegration.consume(this, pendingNativeCrashFile, sidecar),
            )
            ApplicationExitInfoIntegration.inspectAndReport(application, storageRoot, this, sidecar, recoveredAt)
            if (!pendingJavaCrashFile.isFile && pendingNativeCrashFile.length() == 0L) {
                previousCrashSidecarFile.delete()
                previousBreadcrumbsFile.delete()
            }
        }
    }

    private fun installIntegrations() {
        if (options.enableCrashIntegration) setAsidePreviousRun()
        fun install(code: String, integration: () -> (() -> Unit)?) {
            runCatching(integration)
                .onFailure { diagnostic(code, it.message) }
                .getOrNull()
                ?.let(::addCleanup)
        }
        if (options.enableLifecycleIntegration) {
            install("LIFECYCLE_INTEGRATION_FAILED") {
                LifecycleIntegration.install(application, this, options.enableActivityScreenIntegration)
            }
        }
        if (options.enableNetworkStatusIntegration) {
            install("NETWORK_STATUS_INTEGRATION_FAILED") { NetworkStatusIntegration.install(application, this) }
        }
        if (options.enableCrashIntegration) {
            install("UNCAUGHT_EXCEPTION_INTEGRATION_FAILED") {
                UncaughtExceptionIntegration.installHandlerOnly(storageRoot) { crashReportId.takeUnless { optedOut } }
            }
            // Without consent nothing is recorded; optIn() installs the native handler.
            if (!options.initialOptOut) {
                install("NATIVE_CRASH_INTEGRATION_FAILED") {
                    NativeCrashIntegration.installHandlerOnly(storageRoot, crashReportId)
                    null
                }
                scheduleCrashRecovery()
            }
            addCleanup(NativeCrashIntegration::uninstall)
        }
        if (!options.initialOptOut) {
            schedulePersistBreadcrumbs(synchronized(lock) { breadcrumbs.toList() })
            schedulePersistCrashSidecar()
        }
        if (options.enableAnrIntegration) {
            install("ANR_INTEGRATION_FAILED") {
                val integration = AnrIntegration(this)
                anrIntegration = integration
                integration.start()
                val stopAnr: () -> Unit = {
                    anrIntegration = null
                    integration.stop()
                }
                stopAnr
            }
        }
    }

    private fun diagnostic(code: String, message: String? = null) = synchronized(lock) {
        if (code !in diagnostics && diagnostics.size >= 64) return@synchronized
        val current = diagnostics[code]
        diagnostics[code] = ((current?.first ?: 0) + 1) to (message?.take(300) ?: current?.second)
    }

    private fun loadSession(now: Long): StoredSession? = runCatching {
        if (!sessionFile.isFile || sessionFile.length() !in 1..4_096) return null
        val value = JSONObject(sessionFile.readText(Charsets.UTF_8))
        val id = value.optString("id")
        val startedAt = value.optLong("startedAt", -1)
        val lastActivityAt = value.optLong("lastActivityAt", -1)
        val selected = value.opt("detailSessionSelected") as? Boolean ?: return null
        val sampleRate = value.optDouble("detailSessionSampleRate", Double.NaN)
        if (!id.matches(Regex("^session-[A-Za-z0-9_-]{8,120}$")) || startedAt <= 0 || lastActivityAt < startedAt || now < lastActivityAt || now - lastActivityAt >= options.sessionIdleTimeoutMs || now - startedAt >= SESSION_ABSOLUTE_TIMEOUT_MS || !sampleRate.isFinite() || sampleRate !in 0.0..1.0) return null
        StoredSession(id, startedAt, lastActivityAt, selected, sampleRate)
    }.getOrNull()

    private fun schedulePersistSession(force: Boolean = true) {
        val now = System.currentTimeMillis()
        val snapshot = synchronized(lock) {
            if (closed || optedOut) return@synchronized null
            if (!force && lastSessionPersistAt > 0L && now >= lastSessionPersistAt && now - lastSessionPersistAt < SESSION_PERSIST_THROTTLE_MS) {
                return@synchronized null
            }
            lastSessionPersistAt = now
            StoredSession(sessionId, sessionStartedAt, lastActivityAt, detailSessionSelected, detailSessionSampleRate)
        }
        snapshot?.let { value -> submitStorageTask { persistSessionSnapshot(value) } }
    }

    private fun persistSessionSnapshot(value: StoredSession) {
        runCatching {
            val bytes = JSONObject()
                .put("id", value.id)
                .put("startedAt", value.startedAt)
                .put("lastActivityAt", value.lastActivityAt)
                .put("detailSessionSelected", value.detailSessionSelected)
                .put("detailSessionSampleRate", value.detailSessionSampleRate)
                .toString()
                .toByteArray(Charsets.UTF_8)
            val atomicFile = AtomicFile(sessionFile)
            val output = atomicFile.startWrite()
            try {
                output.write(bytes)
                output.fd.sync()
                atomicFile.finishWrite(output)
            } catch (error: Throwable) {
                atomicFile.failWrite(output)
                throw error
            }
            sessionFile.setReadable(false, false)
            sessionFile.setWritable(false, false)
            check(sessionFile.setReadable(true, true)) { "session storage must be owner-readable" }
            check(sessionFile.setWritable(true, true)) { "session storage must be owner-writable" }
        }
    }

    private fun ensureSession() {
        var updatedSnapshot: StoredSession? = null
        var at = 0L
        val expired = synchronized(lock) {
            // Read inside the lock: a thread that waited must not look like a clock rollback.
            at = System.currentTimeMillis()
            if (closed || rotatingSession || optedOut) return
            val value = at < lastActivityAt || at - lastActivityAt >= options.sessionIdleTimeoutMs || at - sessionStartedAt >= SESSION_ABSOLUTE_TIMEOUT_MS
            if (!value) {
                lastActivityAt = at
                if (lastSessionPersistAt == 0L || at < lastSessionPersistAt || at - lastSessionPersistAt >= SESSION_PERSIST_THROTTLE_MS) {
                    lastSessionPersistAt = at
                    updatedSnapshot = StoredSession(sessionId, sessionStartedAt, lastActivityAt, detailSessionSelected, detailSessionSampleRate)
                }
            }
            value
        }
        updatedSnapshot?.let { snapshot -> submitStorageTask { persistSessionSnapshot(snapshot) } }
        if (expired) rotateSession(at)
    }

    private fun schedulePersistBreadcrumbs(items: List<Breadcrumb>) {
        runCatching {
            if (!breadcrumbExecutor.isShutdown) {
                breadcrumbExecutor.execute {
                    runCatching {
                        val arr = JSONArray(items.map { jsonObject(it.toMap()) })
                        val atomicFile = AtomicFile(breadcrumbsFile)
                        val output = atomicFile.startWrite()
                        try {
                            output.write(arr.toString().toByteArray(Charsets.UTF_8))
                            output.fd.sync()
                            atomicFile.finishWrite(output)
                        } catch (error: Throwable) {
                            atomicFile.failWrite(output)
                            throw error
                        }
                    }
                }
            }
        }
    }

    private fun loadBreadcrumbs(file: File): List<Breadcrumb> = runCatching {
        if (!file.isFile || file.length() !in 1..(64 * 1024L)) return emptyList()
        val arr = JSONArray(file.readText(Charsets.UTF_8))
        (0 until arr.length()).mapNotNull { idx ->
            val obj = arr.optJSONObject(idx) ?: return@mapNotNull null
            Breadcrumb(
                timestamp = obj.optLong("timestamp", System.currentTimeMillis()),
                category = obj.optString("category", "custom"),
                message = obj.optString("message", ""),
                level = obj.optString("level").takeIf(String::isNotEmpty),
                data = breadcrumbData(obj.optJSONObject("data")?.let(::jsonMap)),
            )
        }.takeLast(30)
    }.getOrDefault(emptyList())

    private fun allowErrorByRateLimit(key: String, now: Long): Boolean = synchronized(lock) {
        val cutoff = now - 60_000L
        errorRateGlobalWindow.removeAll { it < cutoff }
        if (errorRateGlobalWindow.size >= 30) return@synchronized false
        val bucket = errorRateWindowByKey.getOrPut(key) { mutableListOf() }
        bucket.removeAll { it < cutoff }
        if (bucket.size >= 5) return@synchronized false
        bucket.add(now)
        errorRateGlobalWindow.add(now)
        if (errorRateWindowByKey.size > 128) {
            errorRateWindowByKey.entries.removeAll { (_, times) ->
                times.removeAll { it < cutoff }
                times.isEmpty()
            }
        }
        true
    }

    private fun matchesIgnoredErrorPattern(errorName: String, message: String, patterns: List<String>): Boolean {
        val haystack = "$errorName: $message".lowercase()
        return patterns.any { raw ->
            val pat = raw.trim().lowercase()
            pat.isNotEmpty() && haystack.contains(pat)
        }
    }

    private fun rotateSession(at: Long, onBeforeNewSession: (() -> Unit)? = null): Boolean {
        data class Closing(val view: ViewState?, val endedAt: Long)
        val rotation = synchronized(lock) {
            if (closed || rotatingSession) return false
            rotatingSession = true
            val logicalEndAt = minOf(at, lastActivityAt + options.sessionIdleTimeoutMs, sessionStartedAt + SESSION_ABSOLUTE_TIMEOUT_MS)
            Closing(view, logicalEndAt)
        }
        try {
            if (rotation.view != null) screenEnd("session_reset", rotation.endedAt)
            val nextRate = effectiveCollection(at).nextDetailSessionSampleRate
            val (snapshot, nextCrashId, isOptedOut) = synchronized(lock) {
                onBeforeNewSession?.invoke()
                sessionId = "session-${UUID.randomUUID().toString().lowercase()}"
                sessionStartedAt = at
                lastActivityAt = at
                detailSessionSampleRate = nextRate
                detailSessionSelected = selectDetailSession(sessionId, nextRate)
                crashReportId = "crash-${UUID.randomUUID().toString().lowercase()}"
                if (!optedOut) lastSessionPersistAt = at
                Triple(StoredSession(sessionId, sessionStartedAt, lastActivityAt, detailSessionSelected, detailSessionSampleRate), crashReportId, optedOut)
            }
            NativeCrashIntegration.setCrashReportId(nextCrashId)
            if (!isOptedOut) {
                submitStorageTask { persistSessionSnapshot(snapshot) }
                schedulePersistCrashSidecar()
            }
            rotation.view?.let { openScreen(it.name, it.pageIdentity?.name, at, it.screenId) }
        } finally {
            val queued = synchronized(lock) {
                rotatingSession = false
                pendingUser.also { pendingUser = null }
            }
            queued?.let { (id, name) -> setUser(id, name) }
        }
        return true
    }

    /** Falls back to an ID for this run when storage is unavailable. */
    private fun loadClientId(file: File): String = runCatching { readOrCreateClientId(file) }.getOrElse {
        diagnostic("CLIENT_ID_UNAVAILABLE", it.message)
        "client-${UUID.randomUUID().toString().lowercase()}"
    }

    private fun readOrCreateClientId(file: File): String {
        file.parentFile?.mkdirs()
        file.takeIf { it.isFile && it.length() in 1..128 }
            ?.readText()
            ?.takeIf { it.matches(Regex("client-[A-Za-z0-9_-]{8,120}")) }
            ?.let { return it }
        return "client-${UUID.randomUUID().toString().lowercase()}".also { value ->
            val temporary = File(file.parentFile, ".${file.name}.tmp")
            FileOutputStream(temporary).use { stream ->
                stream.write(value.toByteArray(Charsets.UTF_8))
                stream.fd.sync()
            }
            temporary.setReadable(false, false)
            temporary.setReadable(true, true)
            temporary.setWritable(false, false)
            temporary.setWritable(true, true)
            check(temporary.renameTo(file)) { "CLIENT_STATE_ATOMIC_RENAME_FAILED" }
        }
    }

    private fun sanitizeUrl(value: String): String? = HttpUrls.parse(value)?.toString()

    private fun validClassificationText(value: String?, maximum: Int): Boolean = value == null ||
        value.isNotEmpty() && value.length <= maximum && value == value.trim() && value.none { it.code < 0x20 || it.code == 0x7f }

    private fun traceId(traceparent: String?): String? {
        val value = traceparent?.trim()?.let { Regex("^00-([0-9a-fA-F]{32})-[0-9a-fA-F]{16}-[0-9a-fA-F]{2}(?:-.*)?$").matchEntire(it)?.groupValues?.get(1) }?.lowercase()
        return value?.takeUnless { it.all { character -> character == '0' } }
    }

    private fun validIdentityText(value: String, maximum: Int): Boolean = value.isNotEmpty() && value == value.trim() && value.length <= maximum && value.none { it.code < 0x20 || it.code == 0x7f }

    private fun validTags(values: Map<String, Any?>): Boolean = runCatching {
        val meta = JSONObject()
            .put("sentAt", System.currentTimeMillis())
            .put("sdkName", "tracera-android")
            .put("sdkVersion", VERSION)
            .put("runtimePlatform", "android")
            .put("sessionId", "session-validation")
            .put("clientId", "client-validation")
            .putOptional("tags", values.takeIf { it.isNotEmpty() }?.let(::jsonObject))
        ProtocolValidator.validateCollect(
            CollectEnvelope(
                meta,
                listOf(TelemetryEvent(type = "custom", name = "configuration_check", data = emptyMap())),
                "batch-${UUID.randomUUID().toString().lowercase()}",
            ).toJson().toString(),
        )
    }.isSuccess

}

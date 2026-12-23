package io.tracera.protocol

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.floor

data class DeliveryReceipt @JvmOverloads constructor(
    val schemaVersion: Int,
    val batchId: String,
    val acceptedEventIds: List<String>,
    val duplicateEventIds: List<String> = emptyList(),
    val skippedUnsupportedEventIds: List<String> = emptyList(),
    val rejectedInvalidEventIds: List<String> = emptyList(),
) {
    val terminalEventIds: Set<String>
        get() = buildSet {
            addAll(acceptedEventIds)
            addAll(duplicateEventIds)
            addAll(skippedUnsupportedEventIds)
            addAll(rejectedInvalidEventIds)
        }
}

data class RemoteCollectionPolicy(
    val revision: Long,
    val expiresAt: Long,
    val basePerformanceEnabled: Boolean,
    val networkEnabled: Boolean,
    val errorEnabled: Boolean,
    val behaviorCustomEnabled: Boolean,
    val detailSessionSampleRate: Double,
    val ignoredPageUrlPrefixes: List<String>,
    val ignoredHttpUrlPrefixes: List<String>,
    val ignoredErrorPatterns: List<String> = emptyList(),
)

data class DurableCollectSuccess(
    val receipt: DeliveryReceipt,
    /** `null` when the response carried no valid policy; keep the previous one. */
    val collectionPolicy: RemoteCollectionPolicy?,
    val diagnostics: List<String> = emptyList(),
)

class ProtocolValidationException(field: String) : IllegalArgumentException("TRACERA_PROTOCOL_VALIDATION_FAILED:$field")

object ProtocolValidator {
    private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991.0
    private val identifier = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]*$")
    private val sdkName = Regex("^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$")
    private val eventNames = mapOf(
        "lifecycle" to setOf("app_start", "app_foreground", "app_background"),
        "view" to setOf("page_view", "page_end", "screen_view", "screen_end"),
        "interaction" to setOf("click", "exposure"),
        "network" to setOf("http"),
        "performance" to setOf("navigation", "resource", "web_vital", "custom_metric", "app_start", "screen_render"),
        "error" to setOf("handled", "javascript", "unhandled_rejection", "console", "resource", "blank_screen", "native_crash", "anr", "app_hang"),
    )

    @JvmStatic
    fun validateCollect(json: String) {
        if (json.toByteArray().size > 240 * 1024) fail("body")
        val root = JSONObject(json)
        exact(root, setOf("schemaVersion", "meta", "events", "pluginSignals", "extensions", "delivery"), "body")
        if (root.optInt("schemaVersion", -1) != 2) fail("schemaVersion")
        val meta = root.optJSONObject("meta") ?: fail("meta")
        val events = root.optJSONArray("events") ?: fail("events")
        if (events.length() > 200) fail("events")
        var pluginCount = 0
        if (root.has("pluginSignals")) {
            val plugins = root.optJSONObject("pluginSignals") ?: fail("pluginSignals")
            pluginCount = plugins.length()
            if (pluginCount > 8) fail("pluginSignals")
            var totalBytes = 0
            for (name in plugins.keys()) {
                if (!text(name, 80, Regex("^[a-z][a-z0-9-]*$"))) fail("pluginSignals")
                val payload = plugins.optJSONObject(name) ?: fail("pluginSignals.$name")
                validateJson(payload, "pluginSignals.$name")
                val bytes = encodedBytes(payload)
                if (bytes > 8 * 1024) fail("pluginSignals.$name")
                totalBytes += bytes
            }
            if (totalBytes > 32 * 1024) fail("pluginSignals")
        }
        if (events.length() == 0 && pluginCount == 0) fail("events")
        if (root.has("extensions")) {
            val extensions = root.optJSONObject("extensions") ?: fail("extensions")
            validateJson(extensions, "extensions")
            if (encodedBytes(extensions) > 16 * 1024) fail("extensions")
        }
        validateMeta(meta)
        val eventIds = mutableListOf<String>()
        for (index in 0 until events.length()) {
            val event = events.optJSONObject(index) ?: fail("events[$index]")
            validateEvent(event)
            eventIds += event.getString("eventId")
        }
        if (eventIds.distinct().size != eventIds.size) fail("events.eventId")
        if (root.has("delivery")) {
            val delivery = root.optJSONObject("delivery") ?: fail("delivery")
            exact(delivery, setOf("schemaVersion", "batchId", "eventIds"), "delivery")
            val ids = delivery.optJSONArray("eventIds") ?: fail("delivery.eventIds")
            if (delivery.optInt("schemaVersion", -1) != 1 || !text(delivery.opt("batchId"), 120, identifier) || ids.length() !in 1..200 || ids.length() != eventIds.size) fail("delivery")
            for (index in 0 until ids.length()) {
                val id = ids.optString(index)
                if (!text(id, 120, identifier) || id != eventIds[index]) fail("delivery.eventIds")
            }
            if (meta.optString("runtimePlatform") !in setOf("ios", "android")) fail("delivery.runtimePlatform")
        }
        val nativeFailure = (0 until events.length()).any { index ->
            val event = events.getJSONObject(index)
            event.optString("type") == "error" && event.optString("name") in setOf("native_crash", "anr", "app_hang")
        }
        if (nativeFailure && !meta.has("build")) fail("meta.build")
    }

    @JvmStatic
    fun validateReceipt(json: String, expectedBatchId: String, requestedEventIds: List<String>): DeliveryReceipt {
        val root = JSONObject(json)
        // Tolerant Reader: accept additive optional fields in server deliveryReceipt.
        if (root.optInt("schemaVersion", -1) != 1 || root.optString("batchId") != expectedBatchId) fail("receipt")
        val requestedSet = requestedEventIds.toSet()
        val seenAcrossSets = mutableSetOf<String>()
        fun parseIdList(key: String, required: Boolean): List<String> {
            if (!root.has(key)) {
                if (required) fail("receipt.$key")
                return emptyList()
            }
            val array = root.optJSONArray(key) ?: fail("receipt.$key")
            if (array.length() > 200) fail("receipt.$key")
            val result = mutableListOf<String>()
            for (index in 0 until array.length()) {
                val id = array.opt(index) as? String ?: fail("receipt.$key")
                if (!text(id, 120, identifier) || id !in requestedSet || !seenAcrossSets.add(id)) {
                    fail("receipt.$key")
                }
                result += id
            }
            return result
        }
        val accepted = parseIdList("acceptedEventIds", required = true)
        val duplicates = parseIdList("duplicateEventIds", required = false)
        val skipped = parseIdList("skippedUnsupportedEventIds", required = false)
        val rejected = parseIdList("rejectedInvalidEventIds", required = false)
        if (seenAcrossSets.size > 200) fail("receipt")
        return DeliveryReceipt(1, expectedBatchId, accepted, duplicates, skipped, rejected)
    }

    @JvmStatic
    @JvmOverloads
    fun validateDurableCollectSuccessEnvelope(json: String, expectedBatchId: String, requestedEventIds: List<String>, responseRequestId: String? = null): DurableCollectSuccess {
        if (json.toByteArray().size > 64 * 1024) fail("response")
        val root = JSONObject(json)
        // Tolerant Reader: accept additive optional fields on response, result, and collectionPolicy.
        // Delivery, policy and plugin control are independent facts: only the receipt decides what
        // leaves the queue, so an unusable policy or control is reported and never voids it.
        if (root.opt("success") != true || root.optString("message") != "" || root.optString("code") != "SUCCESS" || !safeInteger(root.opt("timestamp"), 1) || !text(root.opt("requestId"), 160)) fail("response")
        val result = root.optJSONObject("result") ?: fail("response.result")
        if (result.optInt("schemaVersion", -1) != 2) fail("response.result.schemaVersion")
        val receipt = result.optJSONObject("deliveryReceipt") ?: fail("response.result.deliveryReceipt")
        val delivery = validateReceipt(receipt.toString(), expectedBatchId, requestedEventIds)
        if (responseRequestId != null && root.optString("requestId") != responseRequestId) {
            return DurableCollectSuccess(delivery, null, listOf("RESPONSE_REQUEST_ID_MISMATCH"))
        }
        val diagnostics = mutableListOf<String>()
        val policy = runCatching { parseRemotePolicy(result) }.getOrElse {
            diagnostics += "COLLECTION_POLICY_REJECTED"
            null
        }
        runCatching { validatePluginControls(result) }.onFailure { diagnostics += "PLUGIN_CONTROLS_REJECTED" }
        return DurableCollectSuccess(delivery, policy, diagnostics)
    }

    private fun parseRemotePolicy(result: JSONObject): RemoteCollectionPolicy {
        val policy = result.optJSONObject("collectionPolicy") ?: fail("response.result.collectionPolicy")
        if (policy.optInt("schemaVersion", -1) != 2 || !safeInteger(policy.opt("revision"), 1) || !safeInteger(policy.opt("expiresAt"), 1) || policy.opt("basePerformanceEnabled") !is Boolean || policy.opt("networkEnabled") !is Boolean || policy.opt("errorEnabled") !is Boolean || policy.opt("behaviorCustomEnabled") !is Boolean || !finite(policy.opt("detailSessionSampleRate"), 0.0, 1.0)) fail("response.result.collectionPolicy")
        val pagePrefixes = policy.optJSONArray("ignoredPageUrlPrefixes") ?: fail("response.result.collectionPolicy.ignoredPageUrlPrefixes")
        if (pagePrefixes.length() > 64) fail("response.result.collectionPolicy.ignoredPageUrlPrefixes")
        val httpPrefixes = policy.optJSONArray("ignoredHttpUrlPrefixes") ?: fail("response.result.collectionPolicy.ignoredHttpUrlPrefixes")
        if (httpPrefixes.length() > 64) fail("response.result.collectionPolicy.ignoredHttpUrlPrefixes")
        // One unusable prefix only loses itself, not the rest of the policy.
        fun strings(values: JSONArray, accepts: (Any?) -> Boolean): List<String> =
            (0 until values.length()).map(values::opt).filter(accepts).map { it as String }
        val ignoredErrorPatterns = if (policy.has("ignoredErrorPatterns")) {
            val arr = policy.optJSONArray("ignoredErrorPatterns") ?: fail("response.result.collectionPolicy.ignoredErrorPatterns")
            if (arr.length() > 64) fail("response.result.collectionPolicy.ignoredErrorPatterns")
            (0 until arr.length()).map { idx ->
                val pat = arr.opt(idx)
                if (!text(pat, 200)) fail("response.result.collectionPolicy.ignoredErrorPatterns")
                pat as String
            }
        } else emptyList()
        return RemoteCollectionPolicy(
            revision = policy.getLong("revision"),
            expiresAt = policy.getLong("expiresAt"),
            basePerformanceEnabled = policy.getBoolean("basePerformanceEnabled"),
            networkEnabled = policy.getBoolean("networkEnabled"),
            errorEnabled = policy.getBoolean("errorEnabled"),
            behaviorCustomEnabled = policy.getBoolean("behaviorCustomEnabled"),
            detailSessionSampleRate = policy.getDouble("detailSessionSampleRate"),
            ignoredPageUrlPrefixes = strings(pagePrefixes) { text(it, 2_000) },
            ignoredHttpUrlPrefixes = strings(httpPrefixes, ::httpUrl),
            ignoredErrorPatterns = ignoredErrorPatterns,
        )
    }

    private fun validatePluginControls(result: JSONObject) {
        val plugins = result.optJSONObject("pluginControls") ?: fail("response.result.pluginControls")
        if (plugins.length() > 8 || encodedBytes(plugins) > 32 * 1024) fail("response.result.pluginControls")
        for (name in plugins.keys()) {
            if (!text(name, 80, Regex("^[a-z][a-z0-9-]*$"))) fail("response.result.pluginControls")
            validateJson(plugins.optJSONObject(name) ?: fail("response.result.pluginControls.$name"), "response.result.pluginControls.$name")
        }
    }

    /** Whether a breadcrumb may carry this `data`; one that may not would reject its whole error. */
    @JvmStatic
    fun acceptsBreadcrumbData(value: JSONObject): Boolean = runCatching {
        validateJson(value, "event.data.breadcrumbs.data")
        encodedBytes(value) <= 1_024
    }.getOrDefault(false)

    private fun validateMeta(value: JSONObject) {
        exact(value, setOf("sentAt", "sdkName", "sdkVersion", "runtimePlatform", "framework", "sessionId", "clientId", "userId", "userName", "environment", "appVersion", "deviceType", "deviceModel", "os", "browserType", "networkType", "screenWidth", "screenHeight", "tags", "attribution", "collectionPolicy", "build"), "meta")
        if (!safeInteger(value.opt("sentAt"), 1) || !text(value.opt("sdkName"), 120, sdkName) || !text(value.opt("sdkVersion"), 80) || value.optString("runtimePlatform") !in setOf("web", "ios", "android", "wechat_miniapp", "wechat_minigame") || !text(value.opt("sessionId"), 120, identifier) || !text(value.opt("clientId"), 120, identifier)) fail("meta")
        mapOf("framework" to 80, "userId" to 200, "userName" to 200, "environment" to 80, "appVersion" to 128, "deviceType" to 120, "deviceModel" to 120, "os" to 120, "browserType" to 120, "networkType" to 80).forEach { (key, maximum) ->
            if (value.has(key) && !text(value.opt(key), maximum)) fail("meta.$key")
        }
        listOf("screenWidth", "screenHeight").forEach { key -> if (value.has(key) && !safeInteger(value.opt(key), 0, 100_000.0)) fail("meta.$key") }
        value.optJSONObject("tags")?.let { validateJson(it, "meta.tags") }
        if (value.has("tags") && value.optJSONObject("tags") == null) fail("meta.tags")
        if (value.has("attribution")) {
            val attribution = value.optJSONObject("attribution") ?: fail("meta.attribution")
            exact(attribution, setOf("source", "medium", "campaign", "content", "term"), "meta.attribution")
            if (!text(attribution.opt("source"), 120)) fail("meta.attribution.source")
            listOf("medium", "campaign", "content", "term").forEach { key ->
                if (attribution.has(key) && !text(attribution.opt(key), 120)) fail("meta.attribution.$key")
            }
            if (encodedBytes(attribution) > 1_024) fail("meta.attribution")
        }
        if (value.has("collectionPolicy")) {
            val policy = value.optJSONObject("collectionPolicy") ?: fail("meta.collectionPolicy")
            exact(policy, setOf("appliedRevision", "detailSessionSelected", "detailSessionSampleRate", "localLocks"), "meta.collectionPolicy")
            if (!safeInteger(policy.opt("appliedRevision")) || policy.opt("detailSessionSelected") !is Boolean || !finite(policy.opt("detailSessionSampleRate"), 0.0, 1.0) || !safeInteger(policy.opt("localLocks"))) fail("meta.collectionPolicy")
        }
        if (value.has("build")) {
            val build = value.optJSONObject("build") ?: fail("meta.build")
            exact(build, setOf("applicationId", "applicationVersion", "buildNumber", "debugArtifactId", "mappingId", "nativeArchitecture", "imageIds", "binaryImages"), "meta.build")
            if (!text(build.opt("applicationId"), 200) || !text(build.opt("applicationVersion"), 80) || !text(build.opt("buildNumber"), 80)) fail("meta.build")
            if (build.has("debugArtifactId") && !text(build.opt("debugArtifactId"), 120, identifier)) fail("meta.build.debugArtifactId")
            if (build.has("mappingId") && !text(build.opt("mappingId"), 120, identifier)) fail("meta.build.mappingId")
            if (build.has("nativeArchitecture") && !text(build.opt("nativeArchitecture"), 80)) fail("meta.build.nativeArchitecture")
            build.optJSONArray("imageIds")?.let { ids ->
                val parsed = (0 until ids.length()).map { ids.optString(it) }
                if (ids.length() > 64 || parsed.distinct().size != parsed.size || parsed.any { !text(it, 160) }) fail("meta.build.imageIds")
            }
            if (build.has("imageIds") && build.optJSONArray("imageIds") == null) fail("meta.build.imageIds")
            if (build.has("binaryImages")) {
                validateBinaryImages(build.opt("binaryImages"), "meta.build.binaryImages")
            }
        }
    }

    private fun validateEvent(value: JSONObject) {
        exact(value, setOf("eventId", "timestamp", "type", "name", "pageUrl", "pageIdentity", "viewId", "route", "data", "attributes", "attachments"), "event")
        val type = value.optString("type")
        val name = value.optString("name")
        val data = value.optJSONObject("data") ?: fail("event.data")
        if (!text(value.opt("eventId"), 120, identifier) || !safeInteger(value.opt("timestamp"), 1) || type !in setOf("lifecycle", "view", "interaction", "network", "performance", "error", "custom") || !text(name, 120, identifier)) fail("event")
        if (type != "custom" && eventNames[type]?.contains(name) != true) fail("event.name")
        if (type == "view" && name in setOf("page_view", "page_end", "screen_view", "screen_end") && !text(value.opt("viewId"), 120, identifier)) fail("event.viewId")
        if (type == "view" && name in setOf("page_view", "page_end") && !value.has("route") && !value.has("pageUrl")) fail("event.route")
        if (value.has("pageUrl") && !httpUrl(value.opt("pageUrl"))) fail("event.pageUrl")
        if (value.has("viewId") && !text(value.opt("viewId"), 120, identifier)) fail("event.viewId")
        if (value.has("route") && !text(value.opt("route"), 2_000)) fail("event.route")
        if (value.has("pageIdentity")) {
            if (!value.has("viewId") || (!value.has("pageUrl") && !value.has("route"))) fail("event.pageIdentity")
            val identity = value.optJSONObject("pageIdentity") ?: fail("event.pageIdentity")
            exact(identity, setOf("key", "name"), "event.pageIdentity")
            if (!text(identity.opt("key"), 240) || identity.has("name") && !text(identity.opt("name"), 120)) fail("event.pageIdentity")
        }
        if (type == "custom") {
            validateJson(data, "event.data")
        } else {
            validateStructuredJson(data, "event.data")
        }
        if (value.has("attributes")) {
            val attributes = value.optJSONObject("attributes") ?: fail("event.attributes")
            validateJson(attributes, "event.attributes")
            if (encodedBytes(attributes) > 8 * 1024) fail("event.attributes")
        }
        if (value.has("attachments")) {
            val attachments = value.optJSONArray("attachments") ?: fail("event.attachments")
            if (type != "error" || attachments.length() > 8) fail("event.attachments")
            for (index in 0 until attachments.length()) {
                val attachment = attachments.optJSONObject(index) ?: fail("event.attachments")
                exact(attachment, setOf("type", "artifactId"), "event.attachments")
                if (attachment.optString("type") != "record_screen" || !text(attachment.opt("artifactId"), 120, identifier)) fail("event.attachments")
            }
        }
        validateEventData(type, name, data)
        if (encodedBytes(value) > 64 * 1024) fail("event.bytes")
    }

    private fun validateEventData(type: String, name: String, data: JSONObject) {
        val field = "event.data"
        fun allowed(vararg keys: String) = exact(data, keys.toSet(), field)
        when (type to name) {
            "lifecycle" to "app_start" -> {
                allowed("startKind", "reason")
                if (data.optString("startKind") !in setOf("cold", "warm", "unknown") || data.has("reason") && !text(data.opt("reason"), 120)) fail(field)
            }
            "lifecycle" to "app_foreground", "lifecycle" to "app_background" -> {
                allowed("startKind", "reason")
                if (data.has("startKind") || data.has("reason") && !text(data.opt("reason"), 120)) fail(field)
            }
            "view" to "page_view" -> {
                allowed("navigationType", "referrer")
                if (!text(data.opt("navigationType"), 80) || data.has("referrer") && !httpUrl(data.opt("referrer"))) fail(field)
            }
            "view" to "page_end" -> {
                allowed("durationMs", "reason")
                if (!finite(data.opt("durationMs"), 0.0) || data.optString("reason") !in setOf("navigation", "pagehide", "bfcache", "session_reset", "destroy")) fail(field)
            }
            "view" to "screen_view" -> {
                allowed("screenName")
                if (!text(data.opt("screenName"), 200)) fail(field)
            }
            "view" to "screen_end" -> {
                allowed("screenName", "durationMs", "reason")
                if (!text(data.opt("screenName"), 200) || !finite(data.opt("durationMs"), 0.0) || data.optString("reason") !in setOf("navigation", "background", "unload", "session_reset", "destroy")) fail(field)
            }
            "interaction" to "click" -> {
                allowed("trackingId", "trackingName", "trackingIdSource", "targetTag", "targetId", "targetPath")
                if (!text(data.opt("trackingId"), 220) || !text(data.opt("trackingName"), 255) || data.optString("trackingIdSource") !in setOf("explicit", "registered")) fail(field)
                mapOf("targetTag" to 40, "targetId" to 220, "targetPath" to 1_000).forEach { (key, max) -> if (data.has(key) && !text(data.opt(key), max)) fail(field) }
            }
            "interaction" to "exposure" -> {
                allowed("trackingId", "trackingName", "threshold", "durationMs")
                if (!text(data.opt("trackingId"), 220) || !text(data.opt("trackingName"), 255) || !finite(data.opt("threshold"), 0.0, 1.0) || !finite(data.opt("durationMs"), 0.0)) fail(field)
            }
            "network" to "http" -> {
                allowed("url", "method", "status", "durationMs", "transportState", "outcome", "outcomeSource", "outcomeMessage", "requestId", "traceId", "responseSize")
                val status = data.opt("status")
                if (!httpUrl(data.opt("url")) || !text(data.opt("method"), 16, Regex("^[A-Z]+$")) || status !== JSONObject.NULL && !safeInteger(status, 0, 599.0) || !finite(data.opt("durationMs"), 0.0) || data.optString("transportState") !in setOf("completed", "network_error", "timeout", "aborted") || data.optString("outcome") !in setOf("success", "failure") || data.optString("outcomeSource") !in setOf("sdk_default", "sdk_default_after_hook_failure", "check_request")) fail(field)
                listOf("outcomeMessage", "requestId", "traceId").forEach { if (data.has(it) && !text(data.opt(it), 300)) fail(field) }
                if (data.has("responseSize") && !safeInteger(data.opt("responseSize"))) fail(field)
            }
            "performance" to "navigation" -> {
                allowed("durationMs", "domParseMs")
                if (!positive(data.opt("durationMs")) || !finite(data.opt("domParseMs"), 0.0)) fail(field)
            }
            "performance" to "resource" -> {
                allowed("url", "durationMs", "initiatorType", "transferSize")
                if (!httpUrl(data.opt("url")) || !finite(data.opt("durationMs"), 0.0) || !text(data.opt("initiatorType"), 80) || !safeInteger(data.opt("transferSize"))) fail(field)
            }
            "performance" to "web_vital" -> {
                allowed("metricId", "metricName", "value", "unit")
                if (!text(data.opt("metricId"), 120, identifier) || data.optString("metricName") !in setOf("FCP", "LCP", "CLS", "INP", "TTFB") || !finite(data.opt("value"), 0.0) || data.optString("unit") !in setOf("ms", "score")) fail(field)
            }
            "performance" to "custom_metric" -> {
                allowed("metricName", "value", "unit")
                if (!text(data.opt("metricName"), 120, identifier) || !finite(data.opt("value")) || data.has("unit") && !text(data.opt("unit"), 40)) fail(field)
            }
            "performance" to "app_start" -> {
                allowed("startKind", "durationMs")
                if (data.optString("startKind") !in setOf("cold", "warm", "unknown") || !positive(data.opt("durationMs"))) fail(field)
            }
            "performance" to "screen_render" -> {
                allowed("screenName", "durationMs", "milestone")
                if (!text(data.opt("screenName"), 200) || !finite(data.opt("durationMs"), 0.0) || data.optString("milestone") !in setOf("first_frame", "interactive")) fail(field)
            }
            "error" to "handled", "error" to "javascript", "error" to "unhandled_rejection" -> {
                allowed("severity", "errorName", "message", "stack", "sourceUrl", "line", "column", "bundlePath", "debugId", "frames", "causes", "breadcrumbs", "fingerprint")
                validateError(data, field)
                validateErrorBreadcrumbsAndFingerprint(data, field)
            }
            "error" to "console" -> {
                allowed("severity", "message", "errorName", "stack", "sourceUrl", "line", "column", "bundlePath", "debugId", "frames", "causes", "breadcrumbs", "fingerprint")
                if (data.has("errorName") && !text(data.opt("errorName"), 160)) fail(field)
                validateErrorDetails(data, field)
                validateErrorBreadcrumbsAndFingerprint(data, field)
            }
            "error" to "resource" -> {
                allowed("severity", "tagName", "sourceUrl", "breadcrumbs", "fingerprint")
                if (!severity(data.opt("severity")) || !text(data.opt("tagName"), 40) || data.has("sourceUrl") && !httpUrl(data.opt("sourceUrl"))) fail(field)
                validateErrorBreadcrumbsAndFingerprint(data, field)
            }
            "error" to "blank_screen" -> {
                allowed("severity", "emptyRatio", "hits", "skeleton", "breadcrumbs", "fingerprint")
                if (!severity(data.opt("severity")) || !finite(data.opt("emptyRatio"), 0.0, 1.0)) fail(field)
                validateErrorBreadcrumbsAndFingerprint(data, field)
            }
            "error" to "native_crash", "error" to "anr", "error" to "app_hang" -> validateNativeFailure(data, field)
            else -> if (type != "custom") fail(field)
        }
    }

    private fun validateError(data: JSONObject, field: String) {
        if (!text(data.opt("errorName"), 160)) fail(field)
        validateErrorDetails(data, field)
    }

    private fun validateErrorDetails(data: JSONObject, field: String) {
        if (!severity(data.opt("severity")) || !boundedString(data.opt("message"), 2_000) || data.has("stack") && !boundedString(data.opt("stack"), 16_000)) fail(field)
        val location = listOf("sourceUrl", "line", "column").filter(data::has)
        if (location.isNotEmpty() && (location.size != 3 || !httpUrl(data.opt("sourceUrl")) || !safeInteger(data.opt("line"), 1) || !safeInteger(data.opt("column")))) fail(field)
        if (data.has("bundlePath") && !text(data.opt("bundlePath"), 1_000)) fail("$field.bundlePath")
        if (data.has("debugId") && !text(data.opt("debugId"), 120)) fail("$field.debugId")
        if (data.has("frames")) {
            val frames = data.optJSONArray("frames") ?: fail("$field.frames")
            if (frames.length() > 64) fail("$field.frames")
            for (index in 0 until frames.length()) {
                val frame = frames.optJSONObject(index) ?: fail("$field.frames")
                exact(frame, setOf("file", "bundlePath", "functionName", "line", "column", "debugId"), "$field.frames")
                if (frame.has("file") && !text(frame.opt("file"), 1_000) ||
                    frame.has("bundlePath") && !text(frame.opt("bundlePath"), 1_000) ||
                    frame.has("functionName") && !text(frame.opt("functionName"), 300) ||
                    frame.has("line") && !safeInteger(frame.opt("line"), 1) ||
                    frame.has("column") && !safeInteger(frame.opt("column"), 0) ||
                    frame.has("debugId") && !text(frame.opt("debugId"), 120)
                ) fail("$field.frames")
            }
        }
        if (data.has("causes")) {
            val causes = data.optJSONArray("causes") ?: fail(field)
            if (causes.length() > 3) fail(field)
            for (index in 0 until causes.length()) {
                val cause = causes.optJSONObject(index) ?: fail(field)
                exact(cause, setOf("errorName", "message", "stack"), field)
                if (!text(cause.opt("errorName"), 160) || !boundedString(cause.opt("message"), 2_000) || cause.has("stack") && !boundedString(cause.opt("stack"), 16_000)) fail(field)
            }
        }
    }

    private fun validateErrorBreadcrumbsAndFingerprint(data: JSONObject, field: String) {
        if (data.has("breadcrumbs")) {
            val list = data.optJSONArray("breadcrumbs") ?: fail("$field.breadcrumbs")
            if (list.length() > 30) fail("$field.breadcrumbs")
            for (index in 0 until list.length()) {
                val crumb = list.optJSONObject(index) ?: fail("$field.breadcrumbs")
                exact(crumb, setOf("timestamp", "category", "message", "level", "data"), "$field.breadcrumbs")
                if (!safeInteger(crumb.opt("timestamp"), 1) ||
                    crumb.optString("category") !in setOf("navigation", "click", "http", "console", "lifecycle", "custom") ||
                    !boundedString(crumb.opt("message"), 300) ||
                    crumb.has("level") && crumb.optString("level") !in setOf("info", "warning", "error")
                ) fail("$field.breadcrumbs")
                if (crumb.has("data")) {
                    val extra = crumb.optJSONObject("data") ?: fail("$field.breadcrumbs.data")
                    validateJson(extra, "$field.breadcrumbs.data")
                    if (encodedBytes(extra) > 1_024) fail("$field.breadcrumbs.data")
                }
            }
        }
        if (data.has("fingerprint")) {
            val fp = data.optJSONArray("fingerprint") ?: fail("$field.fingerprint")
            if (fp.length() !in 1..8) fail("$field.fingerprint")
            for (index in 0 until fp.length()) {
                if (!text(fp.opt(index), 160)) fail("$field.fingerprint")
            }
        }
    }

    private fun validateBinaryImages(value: Any?, field: String) {
        val list = value as? JSONArray ?: fail(field)
        if (list.length() > 256) fail(field)
        val hexPattern = Regex("^(?:0x)?[a-fA-F0-9]+$")
        for (index in 0 until list.length()) {
            val image = list.optJSONObject(index) ?: fail(field)
            exact(image, setOf("imageId", "arch", "abi", "name", "loadAddress", "sizeBytes", "uuid", "buildId"), field)
            if (!text(image.opt("imageId"), 160) ||
                image.has("arch") && !text(image.opt("arch"), 80) ||
                image.has("abi") && !text(image.opt("abi"), 80) ||
                image.has("name") && !text(image.opt("name"), 240) ||
                image.has("loadAddress") && !text(image.opt("loadAddress"), 40, hexPattern) ||
                image.has("sizeBytes") && !safeInteger(image.opt("sizeBytes"), 0) ||
                image.has("uuid") && !text(image.opt("uuid"), 80) ||
                image.has("buildId") && !text(image.opt("buildId"), 120)
            ) fail(field)
        }
    }

    private fun validateNativeFailure(data: JSONObject, field: String) {
        exact(data, setOf("severity", "errorName", "message", "mechanism", "durationMs", "crashedThreadId", "crashReportId", "mappingId", "binaryImages", "threads", "breadcrumbs", "fingerprint", "exitReason", "exitStatus", "importance", "pssKb", "rssKb"), field)
        validateErrorBreadcrumbsAndFingerprint(data, field)
        if (data.has("exitReason") && !text(data.opt("exitReason"), 80)) fail("$field.exitReason")
        if (data.has("exitStatus") && !safeInteger(data.opt("exitStatus"), -1_000_000, 1_000_000.0)) fail("$field.exitStatus")
        if (data.has("importance") && !safeInteger(data.opt("importance"), 0, 100_000.0)) fail("$field.importance")
        if (data.has("pssKb") && !safeInteger(data.opt("pssKb"), 0)) fail("$field.pssKb")
        if (data.has("rssKb") && !safeInteger(data.opt("rssKb"), 0)) fail("$field.rssKb")
        val threads = data.optJSONArray("threads") ?: fail("$field.threads")
        if (data.optString("severity") !in setOf("error", "fatal") ||
            !text(data.opt("errorName"), 160) ||
            !boundedString(data.opt("message"), 2_000) ||
            !text(data.opt("mechanism"), 80, identifier) ||
            data.has("durationMs") && !finite(data.opt("durationMs"), 0.0) ||
            data.has("crashedThreadId") && !text(data.opt("crashedThreadId"), 120) ||
            data.has("crashReportId") && !text(data.opt("crashReportId"), 120, identifier) ||
            data.has("mappingId") && !text(data.opt("mappingId"), 120, identifier) ||
            threads.length() !in 1..32
        ) fail(field)
        if (data.has("binaryImages")) {
            validateBinaryImages(data.opt("binaryImages"), "$field.binaryImages")
        }
        val hexPattern = Regex("^(?:0x)?[a-fA-F0-9]+$")
        val threadIds = mutableSetOf<String>()
        for (index in 0 until threads.length()) {
            val thread = threads.optJSONObject(index) ?: fail(field)
            exact(thread, setOf("id", "name", "crashed", "stack", "frames"), field)
            val id = thread.optString("id")
            if (!text(id, 120, identifier) || !threadIds.add(id) || thread.has("name") && !text(thread.opt("name"), 160) || thread.has("crashed") && thread.opt("crashed") !is Boolean || thread.has("stack") && !boundedString(thread.opt("stack"), 32_000)) fail(field)
            if (thread.has("frames")) {
                val frames = thread.optJSONArray("frames") ?: fail(field)
                if (frames.length() > 128) fail(field)
                for (frameIndex in 0 until frames.length()) {
                    val frame = frames.optJSONObject(frameIndex) ?: fail(field)
                    exact(frame, setOf("instructionAddress", "imageId", "symbol", "file", "line", "column", "inApp", "imageAddress", "symbolAddress"), field)
                    if (!text(frame.opt("instructionAddress"), 40, hexPattern) ||
                        frame.has("imageId") && !text(frame.opt("imageId"), 160) ||
                        frame.has("symbol") && !text(frame.opt("symbol"), 500) ||
                        frame.has("file") && !text(frame.opt("file"), 1_000) ||
                        frame.has("line") && !safeInteger(frame.opt("line"), 1) ||
                        frame.has("column") && !safeInteger(frame.opt("column"), 0) ||
                        frame.has("inApp") && frame.opt("inApp") !is Boolean ||
                        frame.has("imageAddress") && !text(frame.opt("imageAddress"), 40, hexPattern) ||
                        frame.has("symbolAddress") && !text(frame.opt("symbolAddress"), 40, hexPattern)
                    ) fail(field)
                }
            }
            if (!thread.has("stack") && !thread.has("frames")) fail(field)
        }
        if (data.has("crashedThreadId") && data.optString("crashedThreadId") !in threadIds) fail(field)
    }

    private fun validateJson(
        value: Any?,
        field: String,
        depth: Int = 0,
        counter: IntArray = intArrayOf(0),
        maxDepth: Int = 6,
        maxKeys: Int = 64,
        maxArrayLength: Int = 100,
        maxStringCharacters: Int = 4_000,
    ) {
        if (depth > maxDepth) fail(field)
        when (value) {
            null, JSONObject.NULL, is Boolean -> Unit
            is Number -> if (!value.toDouble().isFinite()) fail(field)
            is String -> if (value.codePointCount(0, value.length) > maxStringCharacters) fail(field)
            is JSONArray -> {
                if (value.length() > maxArrayLength) fail(field)
                for (index in 0 until value.length()) {
                    validateJson(value.opt(index), field, depth + 1, counter, maxDepth, maxKeys, maxArrayLength, maxStringCharacters)
                }
            }
            is JSONObject -> for (key in value.keys()) {
                counter[0] += 1
                if (counter[0] > maxKeys || !text(key, 120)) fail(field)
                validateJson(value.opt(key), field, depth + 1, counter, maxDepth, maxKeys, maxArrayLength, maxStringCharacters)
            }
            else -> fail(field)
        }
    }

    private fun validateStructuredJson(value: Any?, field: String) {
        validateJson(
            value = value,
            field = field,
            maxDepth = 8,
            maxKeys = 4_096,
            maxArrayLength = 256,
            maxStringCharacters = 32_000,
        )
    }

    private fun exact(value: JSONObject, allowed: Set<String>, field: String) {
        if (value.keys().asSequence().any { it !in allowed }) fail(field)
    }

    private fun text(value: Any?, maximum: Int, pattern: Regex? = null): Boolean {
        val candidate = value as? String ?: return false
        return candidate.isNotEmpty() && candidate == candidate.trim { it.isWhitespace() || it == '\uFEFF' } && candidate.codePointCount(0, candidate.length) <= maximum && candidate.none { it.code < 32 || it.code == 127 } && (pattern == null || pattern.matches(candidate))
    }

    private fun boundedString(value: Any?, maximum: Int): Boolean = value is String && value.codePointCount(0, value.length) <= maximum
    private fun positive(value: Any?): Boolean = finite(value) && (value as Number).toDouble() > 0

    private fun finite(value: Any?, minimum: Double? = null, maximum: Double? = null): Boolean {
        val number = (value as? Number)?.toDouble() ?: return false
        return number.isFinite() && (minimum == null || number >= minimum) && (maximum == null || number <= maximum)
    }

    private fun safeInteger(value: Any?, minimum: Int = 0, maximum: Double = MAX_SAFE_INTEGER): Boolean {
        val number = (value as? Number)?.toDouble() ?: return false
        return number.isFinite() && floor(number) == number && number >= minimum && number <= maximum
    }

    private fun httpUrl(value: Any?): Boolean {
        val candidate = value as? String ?: return false
        if (!text(candidate, 2_000)) return false
        val url = HttpUrls.parse(candidate) ?: return false
        return !url.hasUserInfo && !url.hasQuery && !url.hasFragment
    }

    private fun severity(value: Any?): Boolean = value in setOf("warning", "error", "fatal")
    private fun encodedBytes(value: Any): Int = value.toString().toByteArray(Charsets.UTF_8).size
    private fun fail(field: String): Nothing = throw ProtocolValidationException(field)
}

package io.tracera.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class NativeBinaryImage @JvmOverloads constructor(
    val imageId: String,
    val arch: String? = null,
    val abi: String? = null,
    val name: String? = null,
    val loadAddress: String? = null,
    val sizeBytes: Long? = null,
    val uuid: String? = null,
    val buildId: String? = null,
) {
    fun toMap(): Map<String, Any?> = linkedMapOf<String, Any?>("imageId" to imageId).apply {
        arch?.takeIf(String::isNotEmpty)?.let { put("arch", it) }
        abi?.takeIf(String::isNotEmpty)?.let { put("abi", it) }
        name?.takeIf(String::isNotEmpty)?.let { put("name", it) }
        loadAddress?.takeIf(String::isNotEmpty)?.let { put("loadAddress", it) }
        sizeBytes?.takeIf { it >= 0 }?.let { put("sizeBytes", it) }
        uuid?.takeIf(String::isNotEmpty)?.let { put("uuid", it) }
        buildId?.takeIf(String::isNotEmpty)?.let { put("buildId", it) }
    }
}

data class BuildIdentity @JvmOverloads constructor(
    val applicationId: String,
    val applicationVersion: String,
    val buildNumber: String,
    val debugArtifactId: String? = null,
    val nativeArchitecture: String? = null,
    val imageIds: List<String>? = null,
    val mappingId: String? = null,
    val binaryImages: List<NativeBinaryImage>? = null,
)

internal data class CollectionPolicyState(
    val appliedRevision: Long,
    val detailSessionSelected: Boolean,
    val detailSessionSampleRate: Double,
    val localLocks: Int,
)

internal data class EventContext(
    val clientId: String,
    val sessionId: String,
    val userId: String?,
    val userName: String? = null,
    val environment: String?,
    val networkType: String?,
    val tags: Map<String, Any?>,
    val collectionPolicy: CollectionPolicyState?,
    val build: BuildIdentity?,
    val appVersion: String? = null,
)

internal data class CrashSidecar(
    val crashReportId: String,
    val clientId: String,
    val sessionId: String,
    val userId: String?,
    val userName: String?,
    val appVersion: String?,
    val environment: String?,
    val networkType: String?,
    val tags: Map<String, Any?>,
    val collectionPolicy: CollectionPolicyState?,
    val build: BuildIdentity?,
    val binaryImages: List<NativeBinaryImage>?,
)

data class PageIdentity @JvmOverloads constructor(
    val key: String,
    val name: String? = null,
)

data class TelemetryEvent(
    val eventId: String = "event-${UUID.randomUUID().toString().lowercase()}",
    val timestamp: Long = System.currentTimeMillis(),
    val type: String,
    val name: String,
    val viewId: String? = null,
    val route: String? = null,
    val pageIdentity: PageIdentity? = null,
    val data: Map<String, Any?>,
    val attributes: Map<String, Any?>? = null,
)

internal fun JSONObject.putOptional(name: String, value: Any?): JSONObject {
    if (value != null) put(name, value)
    return this
}

internal fun jsonObject(values: Map<String, Any?>): JSONObject = JSONObject().also { target ->
    values.toSortedMap().forEach { (key, value) -> target.put(key, jsonValue(value)) }
}

internal fun jsonValue(value: Any?): Any = when (value) {
    null -> JSONObject.NULL
    is Map<*, *> -> jsonObject(mutableMapOf<String, Any?>().apply {
        value.forEach { (key, nestedValue) ->
            require(key is String) { "JSON_OBJECT_KEY_INVALID" }
            put(key, nestedValue)
        }
    })
    is Iterable<*> -> JSONArray(value.map(::jsonValue))
    is Array<*> -> JSONArray(value.map(::jsonValue))
    else -> value
}

internal fun jsonMap(value: JSONObject): Map<String, Any?> = value.keys().asSequence().associateWith { key ->
    when (val entry = value.get(key)) {
        JSONObject.NULL -> null
        is JSONObject -> jsonMap(entry)
        is JSONArray -> (0 until entry.length()).map { index ->
            when (val item = entry.get(index)) {
                JSONObject.NULL -> null
                is JSONObject -> jsonMap(item)
                else -> item
            }
        }
        else -> entry
    }
}

internal fun NativeBinaryImage.toJson(): JSONObject = JSONObject()
    .put("imageId", imageId)
    .putOptional("arch", arch)
    .putOptional("abi", abi)
    .putOptional("name", name)
    .putOptional("loadAddress", loadAddress)
    .putOptional("sizeBytes", sizeBytes)
    .putOptional("uuid", uuid)
    .putOptional("buildId", buildId)

internal fun nativeBinaryImageFromJson(value: JSONObject): NativeBinaryImage = NativeBinaryImage(
    imageId = value.getString("imageId"),
    arch = value.optString("arch").takeIf(String::isNotEmpty),
    abi = value.optString("abi").takeIf(String::isNotEmpty),
    name = value.optString("name").takeIf(String::isNotEmpty),
    loadAddress = value.optString("loadAddress").takeIf(String::isNotEmpty),
    sizeBytes = if (value.has("sizeBytes") && !value.isNull("sizeBytes")) value.getLong("sizeBytes") else null,
    uuid = value.optString("uuid").takeIf(String::isNotEmpty),
    buildId = value.optString("buildId").takeIf(String::isNotEmpty),
)

internal fun BuildIdentity.toJson(): JSONObject = JSONObject()
    .put("applicationId", applicationId)
    .put("applicationVersion", applicationVersion)
    .put("buildNumber", buildNumber)
    .putOptional("debugArtifactId", debugArtifactId)
    .putOptional("mappingId", mappingId)
    .putOptional("nativeArchitecture", nativeArchitecture)
    .putOptional("imageIds", imageIds?.let(::JSONArray))
    .putOptional("binaryImages", binaryImages?.takeIf { it.isNotEmpty() }?.let { list -> JSONArray(list.map(NativeBinaryImage::toJson)) })

internal fun buildIdentityFromJson(value: JSONObject): BuildIdentity = BuildIdentity(
    applicationId = value.getString("applicationId"),
    applicationVersion = value.getString("applicationVersion"),
    buildNumber = value.getString("buildNumber"),
    debugArtifactId = value.optString("debugArtifactId").takeIf(String::isNotEmpty),
    nativeArchitecture = value.optString("nativeArchitecture").takeIf(String::isNotEmpty),
    imageIds = value.optJSONArray("imageIds")?.let { ids -> (0 until ids.length()).map(ids::getString) },
    mappingId = value.optString("mappingId").takeIf(String::isNotEmpty),
    binaryImages = value.optJSONArray("binaryImages")?.let { list -> (0 until list.length()).map { nativeBinaryImageFromJson(list.getJSONObject(it)) } },
)

internal fun PageIdentity.toJson(): JSONObject = JSONObject()
    .put("key", key)
    .putOptional("name", name)

internal fun pageIdentityFromJson(value: JSONObject): PageIdentity = PageIdentity(
    key = value.getString("key"),
    name = value.optString("name").takeIf(String::isNotEmpty),
)

internal fun TelemetryEvent.toJson(): JSONObject = JSONObject()
    .put("eventId", eventId)
    .put("timestamp", timestamp)
    .put("type", type)
    .put("name", name)
    .putOptional("viewId", viewId)
    .putOptional("route", route)
    .putOptional("pageIdentity", pageIdentity?.toJson())
    .put("data", jsonObject(data))
    .putOptional("attributes", attributes?.let(::jsonObject))

internal fun eventFromJson(value: JSONObject): TelemetryEvent = TelemetryEvent(
    eventId = value.getString("eventId"),
    timestamp = value.getLong("timestamp"),
    type = value.getString("type"),
    name = value.getString("name"),
    viewId = value.optString("viewId").takeIf(String::isNotEmpty),
    route = value.optString("route").takeIf(String::isNotEmpty),
    pageIdentity = value.optJSONObject("pageIdentity")?.let(::pageIdentityFromJson),
    data = jsonMap(value.getJSONObject("data")),
    attributes = value.optJSONObject("attributes")?.let(::jsonMap),
)

internal fun contextToJson(value: EventContext): JSONObject = JSONObject()
    .put("clientId", value.clientId)
    .put("sessionId", value.sessionId)
    .putOptional("userId", value.userId)
    .putOptional("userName", value.userName)
    .putOptional("environment", value.environment)
    .putOptional("appVersion", value.appVersion)
    .putOptional("networkType", value.networkType)
    .put("tags", jsonObject(value.tags))
    .putOptional("collectionPolicy", value.collectionPolicy?.let { policy ->
        JSONObject()
            .put("appliedRevision", policy.appliedRevision)
            .put("detailSessionSelected", policy.detailSessionSelected)
            .put("detailSessionSampleRate", policy.detailSessionSampleRate)
            .put("localLocks", policy.localLocks)
    })
    .putOptional("build", value.build?.toJson())

internal fun contextFromJson(value: JSONObject): EventContext {
    val build = value.optJSONObject("build")?.let(::buildIdentityFromJson)
    val policy = value.optJSONObject("collectionPolicy")?.let {
        CollectionPolicyState(
            it.getLong("appliedRevision"),
            it.getBoolean("detailSessionSelected"),
            it.getDouble("detailSessionSampleRate"),
            it.getInt("localLocks"),
        )
    }
    return EventContext(
        clientId = value.getString("clientId"),
        sessionId = value.getString("sessionId"),
        userId = value.optString("userId").takeIf(String::isNotEmpty),
        userName = value.optString("userName").takeIf(String::isNotEmpty),
        environment = value.optString("environment").takeIf(String::isNotEmpty),
        networkType = value.optString("networkType").takeIf(String::isNotEmpty),
        tags = value.optJSONObject("tags")?.let(::jsonMap) ?: emptyMap(),
        collectionPolicy = policy,
        build = build,
        appVersion = value.optString("appVersion").takeIf(String::isNotEmpty),
    )
}

internal fun CrashSidecar.toJson(): JSONObject = JSONObject()
    .put("crashReportId", crashReportId)
    .put("clientId", clientId)
    .put("sessionId", sessionId)
    .putOptional("userId", userId)
    .putOptional("userName", userName)
    .putOptional("appVersion", appVersion)
    .putOptional("environment", environment)
    .putOptional("networkType", networkType)
    .put("tags", jsonObject(tags))
    .putOptional("collectionPolicy", collectionPolicy?.let { policy ->
        JSONObject()
            .put("appliedRevision", policy.appliedRevision)
            .put("detailSessionSelected", policy.detailSessionSelected)
            .put("detailSessionSampleRate", policy.detailSessionSampleRate)
            .put("localLocks", policy.localLocks)
    })
    .putOptional("build", build?.toJson())
    .putOptional("binaryImages", binaryImages?.takeIf { it.isNotEmpty() }?.let { list -> JSONArray(list.map(NativeBinaryImage::toJson)) })

internal fun crashSidecarFromJson(value: JSONObject): CrashSidecar = CrashSidecar(
    crashReportId = value.getString("crashReportId"),
    clientId = value.getString("clientId"),
    sessionId = value.getString("sessionId"),
    userId = value.optString("userId").takeIf(String::isNotEmpty),
    userName = value.optString("userName").takeIf(String::isNotEmpty),
    appVersion = value.optString("appVersion").takeIf(String::isNotEmpty),
    environment = value.optString("environment").takeIf(String::isNotEmpty),
    networkType = value.optString("networkType").takeIf(String::isNotEmpty),
    tags = value.optJSONObject("tags")?.let(::jsonMap) ?: emptyMap(),
    collectionPolicy = value.optJSONObject("collectionPolicy")?.let {
        CollectionPolicyState(
            it.getLong("appliedRevision"),
            it.getBoolean("detailSessionSelected"),
            it.getDouble("detailSessionSampleRate"),
            it.getInt("localLocks"),
        )
    },
    build = value.optJSONObject("build")?.let(::buildIdentityFromJson),
    binaryImages = value.optJSONArray("binaryImages")?.let { list -> (0 until list.length()).map { nativeBinaryImageFromJson(list.getJSONObject(it)) } },
)

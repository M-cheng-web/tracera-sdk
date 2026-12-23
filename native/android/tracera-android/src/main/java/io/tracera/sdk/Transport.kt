package io.tracera.sdk

import io.tracera.protocol.DurableCollectSuccess
import io.tracera.protocol.ProtocolValidator
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.zip.GZIPOutputStream

private const val ANDROID_GZIP_MIN_PAYLOAD_BYTES = 2 * 1024

internal fun tryGzipCompress(raw: ByteArray): ByteArray? {
    if (raw.size < ANDROID_GZIP_MIN_PAYLOAD_BYTES) return null
    val out = ByteArrayOutputStream(raw.size)
    GZIPOutputStream(out).use { it.write(raw) }
    val compressed = out.toByteArray()
    return if (compressed.isNotEmpty() && compressed.size < raw.size) compressed else null
}

internal data class CollectEnvelope(
    val meta: JSONObject,
    val events: List<TelemetryEvent>,
    val batchId: String,
    val extensions: JSONObject? = null,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("schemaVersion", 2)
        .put("meta", meta)
        .put("events", JSONArray(events.map(TelemetryEvent::toJson)))
        .putOptional("extensions", extensions)
        .put("delivery", JSONObject().put("schemaVersion", 1).put("batchId", batchId).put("eventIds", JSONArray(events.map(TelemetryEvent::eventId))))
}

internal class TransportHttpException(val statusCode: Int, val retryAfterMs: Long = 0) : IllegalStateException("HTTP_STATUS_$statusCode") {
    /**
     * Only HTTP 400 and 422 are terminal schema rejections. Network failures,
     * 408/429 rate limits, 502/503/504 maintenance, and 403 SUSPENDED MUST NOT
     * increment the local outbox deletion counter.
     */
    val isTerminalSchemaRejection: Boolean
        get() = statusCode == 400 || statusCode == 422
}

private const val MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000L

/** Delta seconds or an HTTP date; anything else, and the past, is 0. */
internal fun parseRetryAfterMs(value: String?, now: Long = System.currentTimeMillis()): Long {
    val text = value?.trim()?.takeIf(String::isNotEmpty) ?: return 0
    val delay = if (text.all { it in '0'..'9' }) {
        text.toLongOrNull()?.coerceAtMost(MAX_RETRY_AFTER_MS / 1_000)?.times(1_000) ?: MAX_RETRY_AFTER_MS
    } else {
        runCatching {
            SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US)
                .apply { timeZone = TimeZone.getTimeZone("GMT") }
                .parse(text)!!.time - now
        }.getOrDefault(0L)
    }
    return delay.coerceIn(0, MAX_RETRY_AFTER_MS)
}

internal fun interface Transport {
    fun send(envelope: CollectEnvelope): DurableCollectSuccess

    /** Aborts a request that is still in flight, if the transport can. */
    fun cancel() = Unit
}

internal class HttpTransport(
    serverUrl: String,
    private val accessKey: String?,
    private val resolveHeaders: (Map<String, String>) -> Map<String, String>,
) : Transport {
    private val collectUrl = URL(serverUrl.trimEnd('/') + "/collect")
    @Volatile private var active: HttpURLConnection? = null

    override fun cancel() {
        active?.disconnect()
    }

    override fun send(envelope: CollectEnvelope): DurableCollectSuccess {
        val connection = collectUrl.openConnection() as HttpURLConnection
        active = connection
        try {
            connection.requestMethod = "POST"
            // A redirect would forward credential headers to another origin.
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5_000
            connection.readTimeout = 5_000
            connection.doOutput = true
            val rawBody = envelope.toJson().toString().toByteArray(Charsets.UTF_8)
            val gzipBody = tryGzipCompress(rawBody)
            val defaults = buildMap {
                put("content-type", "application/json")
                if (gzipBody != null) put("content-encoding", "gzip")
                accessKey?.let { put("x-tracera-access-key", it) }
            }
            val headers = resolveHeaders(defaults)
            check(headers.size <= 64) { "REQUEST_HEADERS_INVALID" }
            val normalizedNames = mutableSetOf<String>()
            // The hook owns the final headers: only send gzip bytes that are still declared as such.
            val compressed = gzipBody != null && headers.any { (name, value) ->
                name.equals("content-encoding", ignoreCase = true) && value.trim().equals("gzip", ignoreCase = true)
            }
            headers.forEach { (name, value) ->
                check(name.length in 1..120 && name.all { it.isLetterOrDigit() || it in "!#$%&'*+-.^_`|~" }) { "REQUEST_HEADERS_INVALID" }
                check(value.length <= 2_000 && '\r' !in value && '\n' !in value && normalizedNames.add(name.lowercase())) { "REQUEST_HEADERS_INVALID" }
                connection.setRequestProperty(name, value)
            }
            val body = if (compressed) gzipBody!! else rawBody
            connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            if (status !in 200..299) throw TransportHttpException(status, parseRetryAfterMs(connection.getHeaderField("retry-after")))
            val response = connection.inputStream.use(::readBoundedResponse)
            return ProtocolValidator.validateDurableCollectSuccessEnvelope(
                response,
                envelope.batchId,
                envelope.events.map(TelemetryEvent::eventId),
                connection.getHeaderField("x-request-id"),
            )
        } finally {
            active = null
            connection.disconnect()
        }
    }

    private fun readBoundedResponse(input: InputStream): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(4_096)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            output.write(buffer, 0, read)
            if (output.size() > 64 * 1024) throw IllegalStateException("RECEIPT_TOO_LARGE")
        }
        return output.toString(Charsets.UTF_8.name())
    }
}

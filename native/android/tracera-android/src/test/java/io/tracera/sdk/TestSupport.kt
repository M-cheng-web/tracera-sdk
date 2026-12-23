package io.tracera.sdk

import android.app.Application
import io.tracera.protocol.DeliveryReceipt
import io.tracera.protocol.DurableCollectSuccess
import org.robolectric.RuntimeEnvironment
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

internal val testApplication: Application get() = RuntimeEnvironment.getApplication() as Application
internal val storageRoot: File get() = File(testApplication.noBackupFilesDir, "tracera-sdk").also { it.mkdirs() }

internal fun options(change: (TraceraOptions) -> TraceraOptions = { it }) = change(
    TraceraOptions(
        serverUrl = "https://collector.test/api",
        accessKey = "public-key",
        build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
        enableLifecycleIntegration = false,
        enableNetworkStatusIntegration = false,
        enableCrashIntegration = false,
        enableAnrIntegration = false,
    ),
)

internal class RecordingTransport : Transport {
    val envelopes = CopyOnWriteArrayList<CollectEnvelope>()
    val events: List<TelemetryEvent> get() = envelopes.flatMap { it.events }

    override fun send(envelope: CollectEnvelope): DurableCollectSuccess {
        envelopes += envelope
        return DurableCollectSuccess(DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }), null)
    }

    fun envelopeOf(name: String): CollectEnvelope = envelopes.first { batch -> batch.events.any { it.name == name } }
}

internal fun TraceraClient.flushNow() = flush().get(10, TimeUnit.SECONDS)

internal fun sidecar(crashReportId: String, userId: String? = null, build: BuildIdentity? = null, images: List<NativeBinaryImage>? = null) = CrashSidecar(
    crashReportId = crashReportId,
    clientId = "client-previous-12345678",
    sessionId = "session-previous-12345678",
    userId = userId,
    userName = null,
    appVersion = "0.9",
    environment = null,
    networkType = null,
    tags = emptyMap(),
    collectionPolicy = null,
    build = build ?: BuildIdentity("io.tracera.previous", "0.9", "9", "debug-previous"),
    binaryImages = images,
)

/** A version 5 record as the native handler writes it. */
internal fun nativeCrashRecord(crashReportId: String, frames: List<Pair<Long, String>>, occurredAt: Long = System.currentTimeMillis() - 1_000): ByteArray {
    val bytes = ByteBuffer.allocate(5824).order(ByteOrder.nativeOrder())
    fun text(value: String, capacity: Int) {
        val raw = value.toByteArray(Charsets.US_ASCII)
        bytes.put(raw)
        repeat(capacity - raw.size) { bytes.put(0) }
    }
    bytes.putInt(5).putInt(11).putInt(1).putInt(frames.size)
    bytes.putLong(0x10).putLong(frames.firstOrNull()?.first ?: 0x20).putLong(frames.firstOrNull()?.first ?: 0x20).putLong(42).putLong(occurredAt)
    text(frames.firstOrNull()?.second.orEmpty(), 72)
    text(crashReportId, 64)
    repeat(2) { repeat(64) { bytes.putLong(frames.getOrNull(it)?.first ?: 0) } }
    repeat(64) { text(frames.getOrNull(it)?.second.orEmpty(), 72) }
    return bytes.array()
}

package io.tracera.sdk

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID

internal object NativeCrashIntegration {
    private const val RECORD_V5_SIZE = 5824L
    private const val MAX_FRAMES = 64
    private const val IMAGE_ID_BYTES = 72
    private const val REPORT_ID_BYTES = 64
    private var loaded = false
    private var installed = false
    @Volatile private var cachedImages: List<NativeBinaryImage>? = null

    @Synchronized
    fun installHandlerOnly(directory: File, initialCrashReportId: String) {
        val record = File(directory, "pending-native-crash.bin")
        if (!loaded) {
            loaded = runCatching { System.loadLibrary("tracera_crash"); true }.getOrDefault(false)
        }
        if (!loaded || installed) return
        cachedImages = null
        runCatching { nativeSetCrashReportId(initialCrashReportId) }
        installed = nativeInstall(record.absolutePath) == 0
    }

    @Synchronized
    fun uninstall() {
        if (!installed) return
        installed = false
        nativeUninstall()
    }

    fun setCrashReportId(reportId: String) {
        if (!loaded) return
        runCatching { nativeSetCrashReportId(reportId) }
    }

    /** Empties the record in place while the handler holds it open, otherwise deletes it. */
    @Synchronized
    fun discard(file: File) {
        if (installed) {
            runCatching { nativeAcknowledge() }
        } else {
            file.delete()
        }
    }

    /** Returns when the crash occurred once it is stored. */
    internal fun consume(client: TraceraClient, file: File, sidecar: CrashSidecar? = null): Long? {
        if (!file.exists()) return null
        val length = file.length()
        if (length == 0L) return null
        if (length != RECORD_V5_SIZE) {
            discard(file)
            return null
        }
        val parsed = runCatching { parseRecord(file.readBytes()) }.getOrNull()
        if (parsed == null) {
            discard(file)
            return null
        }
        // Evidence written for another crash would attribute this one to the wrong user and session.
        val evidence = sidecar?.takeIf { parsed.crashReportId == null || it.crashReportId == parsed.crashReportId }
        val knownImages = evidence?.binaryImages.orEmpty()
        val loadAddressById = knownImages.mapNotNull { img -> img.loadAddress?.let { img.imageId to it } }.toMap()
        val frames = parsed.frames.mapNotNull { frame ->
            val loadAddress = frame.imageId?.let { loadAddressById[it] }
            // Single-coordinate rule:
            // - When runtime loadAddress is known for this image, emit runtime PC paired with imageAddress.
            // - When sidecar or lazy-loaded .so loadAddress is absent, preserve the ELF-relative canonicalAddress
            //   computed by tracera_crash.cpp from /proc/self/maps so server symbolication still resolves accurately.
            val address = if (loadAddress != null) {
                if (frame.rawAddress != 0L) frame.rawAddress else frame.canonicalAddress
            } else {
                if (frame.canonicalAddress != 0L) frame.canonicalAddress else frame.rawAddress
            }
            if (address == 0L) return@mapNotNull null
            buildMap<String, Any?> {
                put("instructionAddress", "0x${address.toULong().toString(16)}")
                frame.imageId?.let { id ->
                    put("imageId", id)
                    if (loadAddress != null) put("imageAddress", loadAddress)
                }
            }
        }
        val reportId = parsed.crashReportId
            ?: evidence?.crashReportId
            ?: "crash-${UUID.randomUUID().toString().lowercase()}"
        val occurredAt = parsed.occurredAt.takeIf { it > 0 } ?: System.currentTimeMillis()
        val committed = client.commitCrashRecoverySynchronously(
            errorName = "Signal${parsed.signal}",
            message = "Previous process terminated by native signal",
            mechanism = "native_signal",
            stack = "signal=${parsed.signal} code=${parsed.code} fault=0x${parsed.faultAddress.toULong().toString(16)} pc=0x${parsed.programCounter.toULong().toString(16)} frames=${frames.size}",
            frames = frames,
            crashReportId = reportId,
            occurredAt = occurredAt,
            sidecar = evidence,
        )
        // Crash-safe recovery: ONLY truncate/delete the pending crash artifact AFTER SQLite WAL COMMIT succeeds.
        if (!committed) return null
        discard(file)
        return occurredAt
    }

    private data class ParsedFrame(
        val rawAddress: Long,
        val canonicalAddress: Long,
        val imageId: String?,
    )
    private data class ParsedRecord(
        val signal: Int,
        val code: Int,
        val faultAddress: Long,
        val programCounter: Long,
        val occurredAt: Long,
        val crashReportId: String?,
        val frames: List<ParsedFrame>,
    )

    private fun readCString(buffer: ByteBuffer, capacity: Int): String? {
        val raw = ByteArray(capacity)
        buffer.get(raw)
        val end = raw.indexOf(0).takeIf { it >= 0 } ?: raw.size
        return raw.copyOf(end).toString(Charsets.US_ASCII).takeIf(String::isNotEmpty)
    }

    private fun parseRecord(raw: ByteArray): ParsedRecord? {
        val bytes = ByteBuffer.wrap(raw).order(ByteOrder.nativeOrder())
        val version = bytes.int
        val signal = bytes.int
        val code = bytes.int
        val frameCount = bytes.int
        val faultAddress = bytes.long
        val programCounter = bytes.long
        val canonicalProgramCounter = bytes.long
        bytes.long // process_id
        val occurredAt = bytes.long

        if (version == 5 && raw.size.toLong() == RECORD_V5_SIZE) {
            val mainImageId = readCString(bytes, IMAGE_ID_BYTES)
            val reportId = readCString(bytes, REPORT_ID_BYTES)
            val rawAddrs = LongArray(MAX_FRAMES) { bytes.long }
            val canonicalAddrs = LongArray(MAX_FRAMES) { bytes.long }
            val frameImageIds = Array(MAX_FRAMES) { readCString(bytes, IMAGE_ID_BYTES) }
            val count = frameCount.coerceIn(0, MAX_FRAMES)
            val frames = mutableListOf<ParsedFrame>()
            for (index in 0 until count) {
                if (rawAddrs[index] != 0L || canonicalAddrs[index] != 0L) {
                    frames += ParsedFrame(rawAddrs[index], canonicalAddrs[index], frameImageIds[index])
                }
            }
            if (frames.isEmpty() && (programCounter != 0L || canonicalProgramCounter != 0L)) {
                frames += ParsedFrame(programCounter, canonicalProgramCounter, mainImageId)
            }
            return ParsedRecord(signal, code, faultAddress, programCounter, occurredAt, reportId, frames)
        }
        return null
    }

    @JvmStatic private external fun nativeInstall(path: String): Int
    @JvmStatic private external fun nativeSetCrashReportId(reportId: String)
    @JvmStatic private external fun nativeAcknowledge()
    @JvmStatic private external fun nativeUninstall()
    @JvmStatic private external fun nativeRefreshImages(): Boolean
    @JvmStatic private external fun nativeImageIds(): Array<String>
    @JvmStatic private external fun nativeBinaryImages(): Array<String>

    /** Collects libraries loaded since the last call; `true` if there are any. */
    fun refreshImages(): Boolean {
        if (!loaded || !runCatching { nativeRefreshImages() }.getOrDefault(false)) return false
        cachedImages = null
        return true
    }

    fun imageIds(): List<String> = if (loaded) {
        runCatching { nativeImageIds().filter(String::isNotEmpty).distinct().take(64) }.getOrDefault(emptyList())
    } else {
        emptyList()
    }

    fun binaryImages(): List<NativeBinaryImage> = cachedImages ?: readBinaryImages().also { if (loaded) cachedImages = it }

    private fun readBinaryImages(): List<NativeBinaryImage> = if (loaded) {
        runCatching {
            nativeBinaryImages().mapNotNull { entry ->
                val parts = entry.split('|')
                if (parts.size < 5 || parts[0].isEmpty()) return@mapNotNull null
                val buildId = parts[0]
                val abi = parts[1].takeIf(String::isNotEmpty)
                val name = parts[2].takeIf(String::isNotEmpty)
                val loadAddress = parts[3].takeIf { it.isNotEmpty() && it != "0x0" }
                val sizeBytes = parts[4].toLongOrNull()?.takeIf { it > 0L }
                NativeBinaryImage(
                    imageId = buildId,
                    abi = abi,
                    name = name,
                    loadAddress = loadAddress,
                    sizeBytes = sizeBytes,
                    buildId = buildId,
                )
            }.take(256)
        }.getOrDefault(emptyList())
    } else {
        emptyList()
    }
}

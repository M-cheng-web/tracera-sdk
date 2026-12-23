package io.tracera.sdk

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import org.json.JSONObject
import java.io.Closeable
import java.io.File
import java.security.MessageDigest
import kotlin.math.max
import kotlin.math.min
import kotlin.random.Random

internal data class OutboxItem(
    val event: TelemetryEvent,
    val context: EventContext,
    val capturedAt: Long,
    val critical: Boolean,
    var attempts: Int,
    var nextAttemptAt: Long,
    val expiresAt: Long,
)

internal class Outbox(private val directory: File) : Closeable {
    companion object {
        const val MAX_ENTRIES = 1_000
        const val MAX_NORMAL_BYTES = 20 * 1024 * 1024
        const val MAX_CRITICAL_BYTES = 64 * 1024 * 1024
        const val MAX_ATTEMPTS = 10
        const val NORMAL_RETENTION_MS = 24 * 60 * 60 * 1_000L
        const val CRITICAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000L
        const val MAX_STORED_ITEM_BYTES = 512 * 1024L
        private const val TABLE_ITEMS = "outbox_items"
    }

    private val lock = Any()
    private val databaseFile = File(directory, "tracera-outbox.sqlite3")
    private val diagnosticCounts = linkedMapOf<String, Int>()
    private var db: SQLiteDatabase? = null

    init {
        // Storage that cannot be opened must not take the host down: a damaged database is set
        // aside once, and if a fresh one cannot be opened either, nothing is queued.
        synchronized(lock) {
            runCatching(::openLocked).recoverCatching { error ->
                if (!isCorruption(error)) throw error
                runCatching { db?.close() }
                db = null
                quarantineLocked()
                openLocked()
            }.onFailure {
                runCatching { db?.close() }
                db = null
                diagnostic("OUTBOX_UNAVAILABLE")
            }
        }
    }

    private fun openLocked() {
        directory.mkdirs()
        hardenDirectory(directory)
        directory.listFiles { file -> file.name.startsWith(".") && file.name.endsWith(".tmp") }.orEmpty().forEach(File::delete)
        openDatabaseLocked()
    }

    private fun isCorruption(error: Throwable): Boolean = error is SQLiteDatabaseCorruptException ||
        error.message.orEmpty().lowercase().let { "not a database" in it || "malformed" in it }

    private fun quarantineLocked() {
        if (!databaseFile.isFile) return
        listOf("", "-wal", "-shm").forEach { suffix ->
            val source = File(databaseFile.path + suffix)
            val target = File(directory, "quarantine.sqlite3$suffix")
            target.delete()
            if (source.exists() && !source.renameTo(target)) source.delete()
        }
        diagnostic("OUTBOX_QUARANTINED")
    }

    /** Deletes every queued event, including a quarantined database. */
    fun clear() = synchronized(lock) {
        listOf("", "-wal", "-shm").forEach { File(directory, "quarantine.sqlite3$it").delete() }
        if (db == null) return@synchronized
        withTransactionLocked { it.delete(TABLE_ITEMS, null, null) }
        // Deleted rows stay readable in the write-ahead log until it is truncated.
        runCatching { requireDatabaseLocked().rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).use { it.moveToFirst() } }
    }

    override fun close() = synchronized(lock) {
        db?.let { handle ->
            if (handle.isOpen) handle.close()
        }
        db = null
    }

    fun journalMode(): String = synchronized(lock) {
        val handle = db ?: return@synchronized ""
        handle.rawQuery("PRAGMA journal_mode", null).use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0).lowercase() else ""
        }
    }

    fun enqueue(event: TelemetryEvent, context: EventContext, critical: Boolean, now: Long = System.currentTimeMillis()): Boolean = synchronized(lock) {
        if (db == null) return@synchronized false
        val item = OutboxItem(
            event = event,
            context = context,
            capturedAt = now,
            critical = critical,
            attempts = 0,
            nextAttemptAt = now,
            expiresAt = now + if (critical) CRITICAL_RETENTION_MS else NORMAL_RETENTION_MS,
        )
        val payload = encode(item)
        val byteSize = payload.toByteArray(Charsets.UTF_8).size
        check(byteSize <= MAX_STORED_ITEM_BYTES) { "OUTBOX_ITEM_TOO_LARGE" }
        val checksum = sha256(payload)
        withTransactionLocked { handle ->
            upsertRowLocked(handle, item, payload, byteSize, checksum, backoffStep = 0)
            enforceLimitsLocked(handle, now)
        }
        rowExistsLocked(event.eventId)
    }

    fun due(limit: Int = 200, now: Long = System.currentTimeMillis()): List<OutboxItem> = synchronized(lock) {
        if (db == null) return@synchronized emptyList()
        val capped = limit.coerceIn(1, 200)
        val handle = requireDatabaseLocked()
        withTransactionLocked { enforceLimitsLocked(it, now) }
        val results = mutableListOf<OutboxItem>()
        val corruptIds = mutableListOf<String>()
        handle.rawQuery(
            """
            SELECT event_id, checksum, payload
            FROM $TABLE_ITEMS
            WHERE next_attempt_at <= ?
            ORDER BY critical DESC, captured_at ASC, event_id ASC
            LIMIT ?
            """.trimIndent(),
            arrayOf(now.toString(), capped.toString()),
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val eventId = cursor.getString(0)
                val checksum = cursor.getString(1)
                val payload = cursor.getString(2)
                val decoded = runCatching { decodePayload(payload, checksum) }.getOrNull()
                if (decoded != null) {
                    results += decoded
                } else {
                    corruptIds += eventId
                }
            }
        }
        if (corruptIds.isNotEmpty()) {
            withTransactionLocked { tx ->
                corruptIds.forEach { id ->
                    diagnostic("OUTBOX_CORRUPT")
                    tx.delete(TABLE_ITEMS, "event_id = ?", arrayOf(id))
                }
            }
        }
        results
    }

    fun acknowledge(eventIds: Set<String>) = synchronized(lock) {
        if (eventIds.isEmpty() || db == null) return@synchronized
        withTransactionLocked { handle ->
            eventIds.forEach { id ->
                handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(id))
            }
        }
    }

    /**
     * Defers delivery with exponential backoff on transient failures (network/DNS/timeout,
     * 429, 502/503/504, maintenance, 403 SUSPENDED) WITHOUT incrementing the deletion
     * attempt counter. Items stay in SQLite WAL until acknowledged or naturally expired.
     * Events that failed together become due together, and never before [retryAfterMs].
     */
    fun deferRetry(eventIds: Set<String>, now: Long = System.currentTimeMillis(), jitter: Double? = null, retryAfterMs: Long = 0) = synchronized(lock) {
        if (eventIds.isEmpty() || db == null) return@synchronized
        val boundedJitter = (jitter ?: Random.Default.nextDouble(-0.2, 0.2)).coerceIn(-0.2, 0.2)
        withTransactionLocked { handle ->
            val rows = eventIds.mapNotNull { id -> fetchRowLocked(handle, id)?.let { id to it } }
            val backoffStep = rows.maxOfOrNull { it.second.second } ?: 0
            rows.forEach { (eventId, row) ->
                val item = row.first
                if (item.expiresAt <= now) {
                    diagnostic("OUTBOX_TERMINAL_EXPIRED")
                    handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(eventId))
                    return@forEach
                }
                val nextStep = min(backoffStep + 1, 10)
                val exponent = min(max(0, nextStep - 1), 9)
                val base = min(6 * 60 * 60 * 1_000L, 60_000L shl exponent)
                item.nextAttemptAt = now + max(retryAfterMs, max(1_000L, (base * (1 + boundedJitter)).toLong()))
                val payload = encode(item)
                val byteSize = payload.toByteArray(Charsets.UTF_8).size
                upsertRowLocked(handle, item, payload, byteSize, sha256(payload), backoffStep = nextStep)
            }
        }
    }

    /**
     * Increments the terminal failure attempt counter (ONLY for terminal schema rejection
     * HTTP 400/422 or unvalidatable local batches). Deletes at MAX_ATTEMPTS or expiresAt.
     */
    fun markFailed(eventIds: Set<String>, now: Long = System.currentTimeMillis(), jitter: Double? = null) = synchronized(lock) {
        if (eventIds.isEmpty() || db == null) return@synchronized
        val boundedJitter = (jitter ?: Random.Default.nextDouble(-0.2, 0.2)).coerceIn(-0.2, 0.2)
        withTransactionLocked { handle ->
            eventIds.forEach { eventId ->
                val row = fetchRowLocked(handle, eventId) ?: return@forEach
                val item = row.first
                val backoffStep = row.second
                item.attempts += 1
                if (item.attempts >= MAX_ATTEMPTS || item.expiresAt <= now) {
                    diagnostic(if (item.expiresAt <= now) "OUTBOX_TERMINAL_EXPIRED" else "OUTBOX_TERMINAL_ATTEMPTS")
                    handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(eventId))
                } else {
                    val base = min(6 * 60 * 60 * 1_000L, 60_000L shl min(item.attempts - 1, 9))
                    item.nextAttemptAt = now + max(1_000L, (base * (1 + boundedJitter)).toLong())
                    val payload = encode(item)
                    val byteSize = payload.toByteArray(Charsets.UTF_8).size
                    upsertRowLocked(handle, item, payload, byteSize, sha256(payload), backoffStep = backoffStep)
                }
            }
        }
    }

    fun count(now: Long = System.currentTimeMillis()): Int = synchronized(lock) {
        if (db == null) return@synchronized 0
        val handle = requireDatabaseLocked()
        withTransactionLocked { enforceLimitsLocked(it, now) }
        handle.rawQuery("SELECT COUNT(*) FROM $TABLE_ITEMS", null).use { cursor ->
            if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
    }

    fun diagnostics(): Map<String, Int> = synchronized(lock) { diagnosticCounts.toMap() }

    private fun openDatabaseLocked() {
        // The platform's default handler silently deletes a corrupt file; report it instead.
        val handle = SQLiteDatabase.openOrCreateDatabase(databaseFile.path, null) { throw SQLiteDatabaseCorruptException() }
        db = handle
        runCatching { handle.enableWriteAheadLogging() }
        handle.rawQuery("PRAGMA journal_mode = WAL", null).use { it.moveToFirst() }
        handle.execSQL("PRAGMA synchronous = NORMAL")
        handle.rawQuery("PRAGMA busy_timeout = 5000", null).use { it.moveToFirst() }
        handle.execSQL(
            """
            CREATE TABLE IF NOT EXISTS $TABLE_ITEMS (
                event_id TEXT PRIMARY KEY NOT NULL,
                captured_at INTEGER NOT NULL,
                critical INTEGER NOT NULL,
                attempts INTEGER NOT NULL,
                backoff_step INTEGER NOT NULL DEFAULT 0,
                next_attempt_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                byte_size INTEGER NOT NULL,
                checksum TEXT NOT NULL,
                payload TEXT NOT NULL
            )
            """.trimIndent(),
        )
        handle.execSQL(
            """
            CREATE INDEX IF NOT EXISTS idx_outbox_due
            ON $TABLE_ITEMS (next_attempt_at, critical DESC, captured_at ASC, event_id ASC)
            """.trimIndent(),
        )
        hardenDatabaseFiles()
    }

    private fun hardenDatabaseFiles() {
        listOf("", "-wal", "-shm").forEach { suffix ->
            val file = File(databaseFile.path + suffix)
            if (file.isFile) {
                file.setReadable(false, false); file.setReadable(true, true)
                file.setWritable(false, false); file.setWritable(true, true)
            }
        }
    }

    private fun requireDatabaseLocked(): SQLiteDatabase {
        return db?.takeIf { it.isOpen } ?: throw IllegalStateException("OUTBOX_SQLITE_CLOSED")
    }

    private fun <T> withTransactionLocked(block: (SQLiteDatabase) -> T): T {
        val handle = requireDatabaseLocked()
        handle.beginTransactionNonExclusive()
        try {
            val result = block(handle)
            handle.setTransactionSuccessful()
            return result
        } finally {
            handle.endTransaction()
        }
    }

    private fun upsertRowLocked(
        handle: SQLiteDatabase,
        item: OutboxItem,
        payload: String,
        byteSize: Int,
        checksum: String,
        backoffStep: Int,
    ) {
        val values = ContentValues().apply {
            put("event_id", item.event.eventId)
            put("captured_at", item.capturedAt)
            put("critical", if (item.critical) 1 else 0)
            put("attempts", item.attempts)
            put("backoff_step", backoffStep)
            put("next_attempt_at", item.nextAttemptAt)
            put("expires_at", item.expiresAt)
            put("byte_size", byteSize)
            put("checksum", checksum)
            put("payload", payload)
        }
        handle.insertWithOnConflict(TABLE_ITEMS, null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    private fun rowExistsLocked(eventId: String): Boolean {
        val handle = requireDatabaseLocked()
        handle.rawQuery("SELECT 1 FROM $TABLE_ITEMS WHERE event_id = ? LIMIT 1", arrayOf(eventId)).use { cursor ->
            return cursor.moveToFirst()
        }
    }

    private fun fetchRowLocked(handle: SQLiteDatabase, eventId: String): Pair<OutboxItem, Int>? {
        handle.rawQuery(
            "SELECT checksum, payload, backoff_step FROM $TABLE_ITEMS WHERE event_id = ? LIMIT 1",
            arrayOf(eventId),
        ).use { cursor ->
            if (!cursor.moveToFirst()) return null
            val checksum = cursor.getString(0)
            val payload = cursor.getString(1)
            val backoffStep = cursor.getInt(2)
            val item = runCatching { decodePayload(payload, checksum) }.getOrNull()
            if (item == null) {
                diagnostic("OUTBOX_CORRUPT")
                handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(eventId))
                return null
            }
            return item to backoffStep
        }
    }

    private fun enforceLimitsLocked(handle: SQLiteDatabase, now: Long) {
        val expiredIds = mutableListOf<String>()
        handle.rawQuery("SELECT event_id FROM $TABLE_ITEMS WHERE expires_at <= ?", arrayOf(now.toString())).use { cursor ->
            while (cursor.moveToNext()) expiredIds += cursor.getString(0)
        }
        expiredIds.forEach { id ->
            diagnostic("OUTBOX_TERMINAL_EXPIRED")
            handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(id))
        }

        val exhaustedIds = mutableListOf<String>()
        handle.rawQuery("SELECT event_id FROM $TABLE_ITEMS WHERE attempts >= ?", arrayOf(MAX_ATTEMPTS.toString())).use { cursor ->
            while (cursor.moveToNext()) exhaustedIds += cursor.getString(0)
        }
        exhaustedIds.forEach { id ->
            diagnostic("OUTBOX_TERMINAL_ATTEMPTS")
            handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(id))
        }

        data class MetaRow(val eventId: String, val critical: Boolean, val byteSize: Int)
        val rows = mutableListOf<MetaRow>()
        var normalBytes = 0L
        var criticalBytes = 0L
        handle.rawQuery(
            "SELECT event_id, critical, byte_size FROM $TABLE_ITEMS ORDER BY critical ASC, captured_at ASC, event_id ASC",
            null,
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                val critical = cursor.getInt(1) != 0
                val size = cursor.getInt(2)
                rows += MetaRow(id, critical, size)
                if (critical) criticalBytes += size else normalBytes += size
            }
        }
        var cursor = 0
        while ((rows.size - cursor) > MAX_ENTRIES || normalBytes > MAX_NORMAL_BYTES || criticalBytes > MAX_CRITICAL_BYTES) {
            if (cursor >= rows.size) break
            val victim = rows[cursor++]
            if (victim.critical) criticalBytes -= victim.byteSize else normalBytes -= victim.byteSize
            diagnostic("OUTBOX_EVICTED")
            handle.delete(TABLE_ITEMS, "event_id = ?", arrayOf(victim.eventId))
        }
    }

    private fun encode(item: OutboxItem): String = JSONObject()
        .put("event", item.event.toJson())
        .put("context", contextToJson(item.context))
        .put("capturedAt", item.capturedAt)
        .put("critical", item.critical)
        .put("attempts", item.attempts)
        .put("nextAttemptAt", item.nextAttemptAt)
        .put("expiresAt", item.expiresAt)
        .toString()

    private fun decodePayload(payload: String, checksum: String): OutboxItem {
        check(sha256(payload) == checksum) { "OUTBOX_CHECKSUM_MISMATCH" }
        val item = JSONObject(payload)
        return OutboxItem(
            event = eventFromJson(item.getJSONObject("event")),
            context = contextFromJson(item.getJSONObject("context")),
            capturedAt = item.getLong("capturedAt"),
            critical = item.getBoolean("critical"),
            attempts = item.getInt("attempts"),
            nextAttemptAt = item.getLong("nextAttemptAt"),
            expiresAt = item.getLong("expiresAt"),
        )
    }

    private fun hardenDirectory(value: File) {
        value.setReadable(false, false); value.setReadable(true, true)
        value.setWritable(false, false); value.setWritable(true, true)
        value.setExecutable(false, false); value.setExecutable(true, true)
    }

    private fun sha256(value: String): String = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun diagnostic(code: String) {
        diagnosticCounts[code] = (diagnosticCounts[code] ?: 0).let { if (it == Int.MAX_VALUE) it else it + 1 }
    }
}

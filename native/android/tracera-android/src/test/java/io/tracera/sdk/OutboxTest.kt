package io.tracera.sdk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.nio.file.Files

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [23], manifest = Config.NONE)
class OutboxTest {
    private fun context() = EventContext(
        clientId = "client-test",
        sessionId = "session-test",
        userId = null,
        environment = null,
        networkType = null,
        tags = emptyMap(),
        collectionPolicy = null,
        build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
    )

    @Test
    fun stableOrderPartialReceiptAndRetryBackoff() {
        val directory = Files.createTempDirectory("tracera-outbox").toFile()
        val outbox = Outbox(directory)
        val first = TelemetryEvent("event-first", 1_000, "custom", "first", data = emptyMap())
        val second = TelemetryEvent("event-second", 2_000, "custom", "second", data = emptyMap())
        assertTrue(outbox.enqueue(first, context(), false, 1_000))
        assertTrue(outbox.enqueue(second, context(), false, 2_000))
        assertEquals(listOf("event-first", "event-second"), outbox.due(now = 2_000).map { it.event.eventId })
        outbox.acknowledge(setOf("event-first"))
        outbox.markFailed(setOf("event-second"), 2_000, 0.0)
        assertTrue(outbox.due(now = 61_999).isEmpty())
        assertEquals("event-second", outbox.due(now = 62_000).single().event.eventId)
        outbox.close()
    }

    @Test
    fun boundsPriorityDuplicateIdentityAttemptsAndExpiryHaveTerminalStates() {
        val directory = Files.createTempDirectory("tracera-outbox-bounds").toFile()
        val outbox = Outbox(directory)
        val normal = TelemetryEvent("event-normal", 1_000, "custom", "normal", data = emptyMap())
        val critical = TelemetryEvent("event-critical", 2_000, "error", "native_crash", data = emptyMap())
        assertTrue(outbox.enqueue(normal, context(), false, 1_000))
        assertTrue(outbox.enqueue(critical, context(), true, 2_000))
        assertEquals(listOf("event-critical", "event-normal"), outbox.due(now = 2_000).map { it.event.eventId })
        assertTrue(outbox.enqueue(normal, context(), false, 1_000))
        assertEquals(2, outbox.count(now = 2_000))
        repeat(Outbox.MAX_ATTEMPTS) { attempt -> outbox.markFailed(setOf("event-normal"), now = attempt * 10_000L) }
        assertEquals(1, outbox.count(now = 100_000))
        assertTrue(outbox.due(now = 2_000 + Outbox.CRITICAL_RETENTION_MS + 1).isEmpty())
        assertEquals(0, outbox.count(now = 2_000 + Outbox.CRITICAL_RETENTION_MS + 1))
        assertEquals(1, outbox.diagnostics()["OUTBOX_TERMINAL_ATTEMPTS"])
        assertEquals(1, outbox.diagnostics()["OUTBOX_TERMINAL_EXPIRED"])
        outbox.close()
    }

    @Test
    fun sqliteWalAndDeferRetryNeverDropEventsOnTransientErrors() {
        val directory = Files.createTempDirectory("tracera-outbox-wal").toFile()
        val outbox = Outbox(directory)
        assertEquals("wal", outbox.journalMode())
        val event = TelemetryEvent("event-transient", 1_000, "custom", "keep_alive", data = emptyMap())
        assertTrue(outbox.enqueue(event, context(), false, 1_000))

        var clock = 1_000L
        repeat(25) {
            outbox.deferRetry(setOf("event-transient"), now = clock, jitter = 0.0)
            clock += 1_000L
        }
        assertEquals(1, outbox.count(now = clock))
        assertEquals(null, outbox.diagnostics()["OUTBOX_TERMINAL_ATTEMPTS"])
        val due = outbox.due(now = clock + 6 * 60 * 60 * 1_000L)
        assertEquals(listOf("event-transient"), due.map { it.event.eventId })
        assertEquals(0, due.single().attempts)
        outbox.close()
    }
}

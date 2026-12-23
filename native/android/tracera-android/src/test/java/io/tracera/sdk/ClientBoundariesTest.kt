package io.tracera.sdk

import io.tracera.protocol.HttpUrls
import io.tracera.protocol.ProtocolValidator
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.GZIPInputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [23], manifest = Config.NONE)
class ClientBoundariesTest {
    private var client: TraceraClient? = null
    private val transport = RecordingTransport()

    @After
    fun close() { client?.close() }

    private fun start(target: Transport = transport, change: (TraceraOptions) -> TraceraOptions = { it }): TraceraClient =
        TraceraClient.start(testApplication, options(change), target).also { client = it }

    private fun queued(): Int = Outbox(File(storageRoot, "outbox")).run { count().also { close() } }

    @Test
    fun optOutStopsDeliveryAndDeletesEverythingNotYetDelivered() {
        start { it.copy(enableCrashIntegration = true) }
        client!!.captureEvent("queued")
        UncaughtExceptionIntegration.persist(File(storageRoot, "pending-java-crash.bin"), IllegalStateException("pending"), "crash-pending")
        client!!.optOut()
        client!!.flushNow()
        assertNull(client!!.captureEvent("after_opt_out"))
        client!!.close()
        assertTrue(transport.envelopes.isEmpty())
        assertEquals(0, queued())
        listOf("pending-java-crash.bin", "crash-sidecar.json", "breadcrumbs.json").forEach { assertFalse(it, File(storageRoot, it).exists()) }
    }

    @Test
    fun optOutDuringARequestSendsNothingMore() {
        val sending = CountDownLatch(1)
        val release = CountDownLatch(1)
        start(Transport { envelope ->
            sending.countDown()
            release.await(5, TimeUnit.SECONDS)
            transport.send(envelope)
        }) { it.copy(batchMaxEvents = 1) }
        repeat(3) { client!!.captureEvent("event_$it") }
        val flush = client!!.flush()
        assertTrue(sending.await(5, TimeUnit.SECONDS))
        client!!.optOut()
        release.countDown()
        flush.get(10, TimeUnit.SECONDS)
        client!!.close()
        assertEquals(1, transport.envelopes.size)
        assertEquals(0, queued())
    }

    @Test
    fun consentGivenLaterKeepsTheQueueAndRecoversThePreviousCrash() {
        start(Transport { throw TransportHttpException(503) }).captureEvent("from_previous_run")
        client!!.close()
        UncaughtExceptionIntegration.persist(File(storageRoot, "pending-java-crash.bin"), IllegalStateException("previous"), "crash-previous")
        start { it.copy(initialOptOut = true, enableCrashIntegration = true) }.flushNow()
        assertTrue(transport.envelopes.isEmpty())
        client!!.optIn()
        client!!.flushNow()
        assertEquals(listOf("native_crash", "from_previous_run"), transport.events.filter { it.type != "lifecycle" }.map { it.name })
    }

    @Test
    fun unusableStorageNeverThrowsIntoTheHost() {
        File(testApplication.noBackupFilesDir, "tracera-sdk").run { deleteRecursively(); parentFile!!.mkdirs(); writeText("not a directory") }
        start { it.copy(initialOptOut = true, enableCrashIntegration = true) }
        client!!.optIn()
        assertNotNull(client!!.captureEvent("not_stored"))
        client!!.flushNow()
        val codes = client!!.diagnostics().map { it.code }
        assertTrue(codes.toString(), codes.containsAll(listOf("OUTBOX_UNAVAILABLE", "CLIENT_ID_UNAVAILABLE", "OUTBOX_DROPPED")))
    }

    @Test
    fun policyFailureDoesNotKeepDeliveredEventsQueued() {
        val policy = JSONObject().put("schemaVersion", 2).put("revision", 1_784_611_448_644L).put("expiresAt", System.currentTimeMillis() + 60_000)
            .put("basePerformanceEnabled", true).put("networkEnabled", true).put("errorEnabled", true).put("behaviorCustomEnabled", true)
            .put("detailSessionSampleRate", 1.0).put("ignoredPageUrlPrefixes", JSONArray())
            .put("ignoredHttpUrlPrefixes", JSONArray(listOf("https://api_internal.test/a|b", "https://ok.test/x%2Fy", "ftp://invalid")))
        fun parse(policy: JSONObject?, controls: Any?, requestId: String) = ProtocolValidator.validateDurableCollectSuccessEnvelope(
            JSONObject().put("success", true).put("message", "").put("code", "SUCCESS").put("timestamp", 1).put("requestId", "request-1")
                .put("result", JSONObject().put("schemaVersion", 2).putOptional("collectionPolicy", policy).putOptional("pluginControls", controls)
                    .put("deliveryReceipt", JSONObject().put("schemaVersion", 1).put("batchId", "batch-1").put("acceptedEventIds", JSONArray(listOf("event-1")))))
                .toString(),
            "batch-1", listOf("event-1"), requestId,
        )
        val valid = parse(policy, JSONObject(), "request-1")
        assertEquals(1_784_611_448_644L, valid.collectionPolicy!!.revision)
        assertEquals(listOf("https://api_internal.test/a|b", "https://ok.test/x%2Fy"), valid.collectionPolicy!!.ignoredHttpUrlPrefixes)
        assertTrue(valid.diagnostics.isEmpty())
        val broken = parse(JSONObject().put("schemaVersion", 2), "bad", "request-1")
        val rewritten = parse(policy, JSONObject(), "rewritten-by-gateway")
        listOf(broken, rewritten).forEach {
            assertEquals(setOf("event-1"), it.receipt.terminalEventIds)
            assertNull(it.collectionPolicy)
        }
        assertEquals(listOf("COLLECTION_POLICY_REJECTED", "PLUGIN_CONTROLS_REJECTED"), broken.diagnostics)
        assertEquals(listOf("RESPONSE_REQUEST_ID_MISMATCH"), rewritten.diagnostics)

        start(Transport { envelope ->
            io.tracera.protocol.DurableCollectSuccess(io.tracera.protocol.DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }), valid.collectionPolicy)
        })
        client!!.captureEvent("first")
        client!!.flushNow()
        assertNotNull(client!!.captureEvent("after_large_revision"))
        client!!.flushNow()
        client!!.close()
        assertEquals(0, queued())
    }

    @Test
    fun businessRequestsKeepUrlsThatBrowsersAccept() {
        start()
        listOf(
            "https://api_internal.test/orders?x=1" to "https://api_internal.test/orders",
            "https://business.test/a|b/[1]?q=1#f" to "https://business.test/a|b/[1]",
            "https://business.test/files/a%2Fb" to "https://business.test/files/a%2Fb",
            "https://user:secret@business.test:8443" to "https://business.test:8443/",
        ).forEach { (url, expected) ->
            client!!.finishRequest(client!!.beginRequest(url)!!, 200)
            client!!.flushNow()
            assertEquals(expected, transport.events.last { it.name == "http" }.data["url"])
        }
        assertNull(client!!.beginRequest("https://collector.test/api/collect"))
        listOf("ftp://a.test/", "https://", "https://a b.test/", "https://a.test:99999/", "https://a.test:x/", "/relative").forEach { assertNull(it, HttpUrls.parse(it)) }
    }

    @Test
    fun aLeavingComposeScreenDoesNotEndTheNextOne() {
        start()
        val a = TraceraComposeScreenOwner(client!!, "A")
        val b = TraceraComposeScreenOwner(client!!, "B")
        a.close()
        client!!.captureEvent("on_b")
        client!!.resetSession()
        b.close()
        client!!.flushNow()
        assertEquals("B", transport.events.single { it.name == "on_b" }.route)
        assertEquals(2, transport.events.count { it.name == "screen_end" && it.route == "B" })
    }

    @Test
    fun userChangesDuringRotationAreAppliedAfterwards() {
        var changed = false
        start { base ->
            base.copy(initialUserId = "user-a", beforeEvent = { event ->
                if (event.name == "screen_end" && !changed) {
                    changed = true
                    client!!.setUser("user-c")
                }
                event
            })
        }
        client!!.screenView("Home")
        client!!.setUser("user-b")
        client!!.captureEvent("after_switch")
        client!!.flushNow()
        assertEquals("user-c", transport.envelopeOf("after_switch").meta.getString("userId"))
    }

    @Test
    fun concurrentCaptureDoesNotRotateTheSession() {
        start()
        val threads = (0 until 8).map { Thread { repeat(200) { client!!.addBreadcrumb("custom", "x"); client!!.beginRequest("https://business.test/") } }.apply { start() } }
        threads.forEach { it.join() }
        client!!.captureEvent("after")
        client!!.flushNow()
        assertEquals(1, transport.envelopes.map { it.meta.getString("sessionId") }.toSet().size)
    }

    @Test
    fun aFailedBatchBecomesDueTogetherAndNotBeforeRetryAfter() {
        val outbox = Outbox(File(testApplication.filesDir, "retry"))
        val context = EventContext("client-test", "session-test", null, null, null, null, emptyMap(), null, null)
        val ids = (0 until 20).map { "event-$it" }.toSet()
        ids.forEach { outbox.enqueue(TelemetryEvent(it, 1_000, "custom", "x", data = emptyMap()), context, false, 1_000) }
        outbox.deferRetry(ids, now = 1_000, retryAfterMs = 600_000)
        assertTrue(outbox.due(now = 600_999).isEmpty())
        assertEquals(20, outbox.due(now = 601_000).size)
        outbox.deferRetry(ids, now = 601_000)
        assertEquals(1, outbox.due(now = 50_000_000).map { it.nextAttemptAt }.toSet().size)
        outbox.close()
        assertEquals(120_000, parseRetryAfterMs("120"))
        assertEquals(60_000, parseRetryAfterMs("Thu, 01 Jan 1970 00:02:00 GMT", now = 60_000))
        listOf(null, "", "-5", "soon", "Thu, 01 Jan 1970 00:00:00 GMT").forEach { assertEquals(0, parseRetryAfterMs(it)) }
    }

    @Test
    fun retryAfterPausesTheWholeClient() {
        var attempts = 0
        start(Transport { attempts += 1; throw TransportHttpException(429, 60_000) })
        client!!.captureEvent("first")
        client!!.flushNow()
        client!!.captureEvent("second")
        client!!.flushNow()
        assertEquals(1, attempts)
    }

    @Test
    fun aDamagedDatabaseIsSetAsideOnce() {
        val directory = File(testApplication.filesDir, "damaged").also { it.mkdirs() }
        File(directory, "tracera-outbox.sqlite3").writeBytes(ByteArray(8_192) { (it * 31 + 7).toByte() })
        val outbox = Outbox(directory)
        val context = EventContext("client-test", "session-test", null, null, null, null, emptyMap(), null, null)
        assertTrue(outbox.enqueue(TelemetryEvent("event-1", 1_000, "custom", "x", data = emptyMap()), context, false, 1_000))
        assertEquals(1, outbox.diagnostics()["OUTBOX_QUARANTINED"])
        assertTrue(File(directory, "quarantine.sqlite3").isFile)
        outbox.clear()
        assertEquals(0, outbox.count(now = 1_000))
        assertFalse(File(directory, "quarantine.sqlite3").exists())
        outbox.close()
    }

    @Test
    fun secondaryProcessesOwnTheirStorage() {
        val application = testApplication
        val main = TraceraClient.storageDirectory(application)
        val name = TraceraClient.secondaryProcessName(application, "${application.packageName}:push")
        val push = TraceraClient.storageDirectory(application, name)
        assertEquals(File(application.noBackupFilesDir, "tracera-sdk"), main)
        assertEquals(main, push.parentFile)
        assertNotEquals(push, TraceraClient.storageDirectory(application, "${application.packageName}:web"))
        assertNull(TraceraClient.secondaryProcessName(application, application.packageName))
        assertNull(TraceraClient.secondaryProcessName(application, null))
    }

    @Test
    fun aSuspendedProcessIsNotReportedAsAnAnr() {
        start()
        val clock = AtomicLong(1_000_000)
        val monitor = AnrIntegration(client!!, probeIntervalMs = 5, minimumReportIntervalMs = 0, now = { clock.addAndGet(30_000) }, postToMain = {})
        monitor.start()
        Thread.sleep(100)
        monitor.stop()
        client!!.flushNow()
        assertTrue(transport.events.none { it.name == "anr" })
    }

    @Test
    fun repeatedNetworkCallbacksAndEventsDoNotRepeatWork() {
        start()
        client!!.updateNetworkType("wifi")
        client!!.flushNow()
        val file = File(storageRoot, "crash-sidecar.json")
        assertTrue(file.delete())
        val build = client!!.resolvedBuild()
        repeat(50) { client!!.updateNetworkType(" WiFi ") }
        client!!.flushNow()
        assertFalse(file.exists())
        assertSame(build, client!!.resolvedBuild())
        client!!.updateNetworkType("cellular")
        client!!.flushNow()
        assertTrue(file.exists())
    }

    @Test
    fun hooksThatDropDefaultsAndRedirectsStayWithinTheTransportContract() {
        MockWebServer().use { target ->
            MockWebServer().use { collector ->
                target.start()
                collector.enqueue(MockResponse().setResponseCode(500))
                collector.enqueue(MockResponse().setResponseCode(500))
                collector.enqueue(MockResponse().setResponseCode(307).setHeader("location", target.url("/stolen").toString()))
                collector.start()
                val event = TelemetryEvent("event-1", 1_000, "custom", "x", data = mapOf("value" to "z".repeat(3_000)))
                val envelope = CollectEnvelope(JSONObject().put("sdkName", "test"), listOf(event), "batch-1")
                val url = collector.url("/api").toString()
                assertEquals(500, runCatching { HttpTransport(url, null) { mapOf("authorization" to "Bearer x") }.send(envelope) }.status())
                assertEquals(500, runCatching { HttpTransport(url, "key") { it }.send(envelope) }.status())
                assertEquals(307, runCatching { HttpTransport(url, "key") { it }.send(envelope) }.status())
                val plain = collector.takeRequest(5, TimeUnit.SECONDS)!!
                assertNull(plain.getHeader("content-encoding"))
                assertEquals("batch-1", JSONObject(plain.body.readUtf8()).getJSONObject("delivery").getString("batchId"))
                val compressed = collector.takeRequest(5, TimeUnit.SECONDS)!!
                assertEquals("gzip", compressed.getHeader("content-encoding"))
                assertEquals("batch-1", JSONObject(GZIPInputStream(compressed.body.inputStream()).reader().readText()).getJSONObject("delivery").getString("batchId"))
                assertEquals(0, target.requestCount)
            }
        }
    }

    private fun Result<*>.status(): Int = (exceptionOrNull() as TransportHttpException).statusCode
}

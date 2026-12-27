package io.tracera.sdk

import android.app.Application
import android.app.Activity
import androidx.fragment.app.Fragment
import androidx.fragment.app.FragmentActivity
import io.tracera.protocol.DeliveryReceipt
import io.tracera.protocol.DurableCollectSuccess
import io.tracera.protocol.ProtocolValidator
import io.tracera.protocol.RemoteCollectionPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Robolectric
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit
import java.util.concurrent.CountDownLatch
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [23], manifest = Config.NONE)
class TraceraClientTest {
    private var client: TraceraClient? = null

    @After
    fun close() { client?.close() }

    @Test
    fun debugArtifactIdentityMatchesTheCrossLanguageContract() {
        assertEquals(
            "debug-20ce1e59a5558784d3a19f9306eff82713b3913e",
            TraceraClient.debugArtifactId("io.tracera.test", "1.0.0", "42"),
        )
    }

    @Test
    fun activityLifecycleCallbacksCaptureForegroundBackgroundAndScreenFacts() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        val activity = Robolectric.buildActivity(Activity::class.java).get()
        val callbacks = TraceraActivityLifecycleCallbacks(client!!, true)
        callbacks.onActivityStarted(activity)
        callbacks.onActivityResumed(activity)
        callbacks.onActivityPaused(activity)
        callbacks.onActivityStopped(activity)
        client!!.flush().get(5, TimeUnit.SECONDS)
        val names = envelopes.flatMap { it.events }.map { it.name }
        assertEquals(true, names.contains("app_foreground"))
        assertEquals(true, names.contains("app_background"))
        assertEquals(true, names.contains("screen_view"))
        assertEquals(true, names.contains("screen_end"))
    }

    @Test
    fun okhttpInterceptorPreservesResponseAndCapturesSanitizedFact() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        MockWebServer().use { business ->
            business.enqueue(MockResponse().setResponseCode(204).setHeader("x-request-id", "android-request"))
            business.start()
            val http = OkHttpClient.Builder()
                .addInterceptor(TraceraOkHttpInterceptor(client!!))
                .build()
            http.newCall(
                Request.Builder().url(business.url("/orders?token=hidden")).build(),
            ).execute().use { response -> assertEquals(204, response.code) }
        }
        client!!.flush().get(5, TimeUnit.SECONDS)
        val event = envelopes.flatMap { it.events }.first { it.name == "http" }
        assertEquals(false, (event.data["url"] as String).contains("token"))
        assertEquals("android-request", event.data["requestId"])
    }

    @Test
    fun networkTypeAndRequestContextAreFrozenAtCaptureTime() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        client!!.updateNetworkType("WiFi")
        val span = client!!.beginRequest("https://business.test/orders")!!
        client!!.updateNetworkType("Cellular")
        client!!.finishRequest(span, 200)
        client!!.flush().get(5, TimeUnit.SECONDS)
        val envelope = envelopes.first { batch -> batch.events.any { it.name == "http" } }
        assertEquals("wifi", envelope.meta.getString("networkType"))
    }

    @Test
    fun anrWatchdogIsBoundedAndStopsCleanly() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        val monitor = AnrIntegration(
            client = client!!,
            probeIntervalMs = 10,
            minimumReportIntervalMs = 0,
            postToMain = { _ -> Unit },
        )
        monitor.start()
        Thread.sleep(40)
        monitor.stop()
        monitor.stop()
        client!!.flush().get(5, TimeUnit.SECONDS)
        assertEquals(true, envelopes.flatMap { it.events }.any { it.name == "anr" })
    }

    @Test
    fun fragmentIntegrationAndComposeOwnerHaveOneBoundedLifecycle() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        val activity = Robolectric.buildActivity(FragmentActivity::class.java)
            .create().start().resume()
        val integration = TraceraFragmentIntegration.install(activity.get(), client!!)
        activity.get().supportFragmentManager.beginTransaction()
            .add(Fragment(), "screen")
            .commitNow()
        activity.pause()
        integration.close()
        integration.close()
        val compose = TraceraComposeScreenOwner(client!!, "ComposeOrders")
        compose.close()
        compose.close()
        client!!.flush().get(5, TimeUnit.SECONDS)
        val events = envelopes.flatMap { it.events }
        assertEquals(true, events.any { it.name == "screen_view" && it.data["screenName"] == Fragment::class.java.name })
        assertEquals(1, events.count { it.name == "screen_view" && it.data["screenName"] == "ComposeOrders" })
        assertEquals(true, events.any { it.name == "screen_end" })
        activity.stop().destroy()
    }

    private fun acceptingTransport(envelopes: MutableList<CollectEnvelope>) = Transport { envelope ->
        envelopes += envelope
        DurableCollectSuccess(
            DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
            RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
        )
    }

    @Test
    fun invalidIdentityConfigurationFailsBeforeOwningTheProcessClient() {
        val application = RuntimeEnvironment.getApplication() as Application
        org.junit.Assert.assertThrows(IllegalArgumentException::class.java) {
            TraceraClient.start(
                application,
                TraceraOptions(
                    serverUrl = "https://collector.test/api",
                    accessKey = "public-key",
                    environment = " invalid",
                    enableLifecycleIntegration = false,
                    enableCrashIntegration = false,
                    enableAnrIntegration = false,
                ),
                Transport { error("transport must not be called") },
            )
        }
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { error("transport must not be called") },
        )
    }

    @Test
    fun invalidIdentityUpdatesDoNotPoisonLaterFacts() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { envelope ->
                envelopes += envelope
                DurableCollectSuccess(
                    DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                    RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
                )
            },
        )
        client!!.setUser(" invalid")
        client!!.setTags(mapOf(" invalid" to "value"))
        assertNotNull(client!!.captureEvent("after_invalid_identity"))
        client!!.flush().get(5, TimeUnit.SECONDS)

        assertEquals(true, envelopes.flatMap { it.events }.any { it.name == "after_invalid_identity" })
        assertEquals(1, client!!.diagnostics().first { it.code == "USER_ID_REJECTED" }.count)
        assertEquals(1, client!!.diagnostics().first { it.code == "TAGS_REJECTED" }.count)
    }

    @Test
    fun requestUsesCaptureTimeViewAndPartialReceiptDoesNotDeleteEverything() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val transport = Transport { envelope ->
            envelopes += envelope
            DurableCollectSuccess(
                DeliveryReceipt(1, envelope.batchId, listOf(envelope.events.first().eventId)),
                RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
            )
        }
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
                checkRequest = RequestClassifier { context -> RequestClassification("success", "accepted", context.requestId, context.traceId) },
            ),
            transport,
        )
        val base = System.currentTimeMillis() - 2_000
        assertNotNull(client!!.beginRequest("https://collector.test/apiary/orders", at = base))
        client!!.screenView("Start", base)
        val span = client!!.beginRequest("https://business.test/orders?token=hidden", at = base + 100)
        client!!.screenView("Complete", base + 1_000)
        client!!.captureNativeFailure("anr", "ApplicationNotResponding", "blocked", "test", "frame")
        client!!.captureNativeFailure("native_crash", "Signal11", "previous process", "test", "frame", useCurrentView = false)
        client!!.finishRequest(
            span!!,
            200,
            responseRequestId = "request-business",
            responseTraceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
            at = base + 1_100,
        )
        client!!.flush().get(5, TimeUnit.SECONDS)
        assertEquals("mobile", envelopes.single().meta.getString("deviceType"))
        assertEquals(true, envelopes.single().meta.getString("deviceModel").isNotEmpty())
        assertEquals(true, envelopes.single().meta.getString("os").isNotEmpty())
        assertEquals(true, envelopes.single().meta.getInt("screenWidth") >= 0)
        assertEquals(true, envelopes.single().meta.getInt("screenHeight") >= 0)
        val http = envelopes.single().events.firstOrNull { it.name == "http" }
        assertNotNull(http)
        assertEquals("Start", http!!.route)
        assertEquals("https://business.test/orders", http.data["url"])
        assertEquals("check_request", http.data["outcomeSource"])
        assertEquals("accepted", http.data["outcomeMessage"])
        assertEquals("request-business", http.data["requestId"])
        assertEquals("0123456789abcdef0123456789abcdef", http.data["traceId"])
        assertEquals("Complete", envelopes.single().events.first { it.name == "anr" }.route)
        assertEquals(null, envelopes.single().events.first { it.name == "native_crash" }.route)
    }

    @Test
    fun validatedRemoteCollectionPolicyAppliesToUnlockedCategories() {
        val application = RuntimeEnvironment.getApplication() as Application
        val transport = Transport { envelope ->
            DurableCollectSuccess(
                DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                RemoteCollectionPolicy(2, System.currentTimeMillis() + 60_000, true, true, true, false, 1.0, emptyList(), emptyList()),
            )
        }
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            transport,
        )
        client!!.flush().get(5, TimeUnit.SECONDS)
        assertEquals(null, client!!.captureEvent("remote_disabled"))
    }

    @Test
    fun flushDrainsAllCaptureTimeContextsWithinTheBatchLimit() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val transport = Transport { envelope ->
            envelopes += envelope
            DurableCollectSuccess(
                DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
            )
        }
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                batchMaxEvents = 2,
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            transport,
        )
        assertNotNull(client!!.captureEvent("first"))
        client!!.resetSession()
        assertNotNull(client!!.captureEvent("second"))
        client!!.flush().get(5, TimeUnit.SECONDS)

        assertEquals(true, envelopes.all { it.events.size <= 2 })
        assertEquals(true, envelopes.flatMap { it.events }.any { it.name == "first" })
        assertEquals(true, envelopes.flatMap { it.events }.any { it.name == "second" })
        assertNotEquals(envelopes.first { batch -> batch.events.any { it.name == "first" } }.meta.getString("sessionId"), envelopes.first { batch -> batch.events.any { it.name == "second" } }.meta.getString("sessionId"))
    }

    @Test
    fun flushSplitsAValidEventSetAtTheCollectByteBoundary() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                requestExtensions = (0 until 4).associate { "deployment$it" to "d".repeat(3_500) },
                batchMaxEvents = 100,
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { envelope ->
                envelopes += envelope
                DurableCollectSuccess(
                    DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                    RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
                )
            },
        )
        val data = (0 until 16).associate { "field$it" to "x".repeat(3_500) }
        repeat(5) { assertNotNull(client!!.captureEvent("large_$it", data)) }

        client!!.flush().get(5, TimeUnit.SECONDS)

        assertEquals(true, envelopes.size > 1)
        assertEquals(5, envelopes.flatMap { it.events }.count { it.name.startsWith("large_") })
        envelopes.forEach {
            ProtocolValidator.validateCollect(it.toJson().toString())
            assertEquals(4, it.extensions?.length())
        }
    }

    @Test
    fun oversizedRequestExtensionsFailBeforeOwningTheProcessClient() {
        val application = RuntimeEnvironment.getApplication() as Application
        assertThrows(IllegalArgumentException::class.java) {
            TraceraClient.start(
                application,
                TraceraOptions(
                    serverUrl = "https://collector.test/api",
                    accessKey = "public-key",
                    requestExtensions = (0 until 5).associate { "part$it" to "x".repeat(3_900) },
                    enableLifecycleIntegration = false,
                    enableCrashIntegration = false,
                    enableAnrIntegration = false,
                ),
            )
        }
    }

    @Test
    fun periodicFlushAndCloseReleaseTheDeliveryExecutor() {
        val delivered = CountDownLatch(1)
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                flushIntervalMs = 1_000,
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { envelope ->
                delivered.countDown()
                DurableCollectSuccess(
                    DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                    RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
                )
            },
        )

        assertEquals(true, delivered.await(2, TimeUnit.SECONDS))
        client!!.close()
        client = null
    }

    @Test
    fun nestedJsonObjectsRejectNonStringKeys() {
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { error("transport must not be called") },
        )

        assertEquals(
            null,
            client!!.captureEvent("invalid_nested", mapOf("nested" to mapOf(1 to "value"))),
        )
        assertEquals(1, client!!.diagnostics().single { it.code == "CAPTURE_REJECTED" }.count)
    }

    @Test
    fun uncaughtExceptionUsesABoundedNextLaunchRecordWithoutFabricatingAView() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val transport = Transport { envelope ->
            envelopes += envelope
            DurableCollectSuccess(
                DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
            )
        }
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            transport,
        )
        client!!.screenView("Checkout")
        val record = File(application.filesDir, "java-crash-test.bin")
        UncaughtExceptionIntegration.persist(record, IllegalStateException("known crash"))
        assertEquals(true, record.length() in 1..34_364)
        UncaughtExceptionIntegration.consume(client!!, record)
        client!!.flush().get(5, TimeUnit.SECONDS)
        val crash = envelopes.flatMap { it.events }.first { it.name == "native_crash" }
        assertEquals("java.lang.IllegalStateException", crash.data["errorName"])
        assertEquals("known crash", crash.data["message"])
        assertEquals(null, crash.route)
        assertEquals(false, record.exists())
    }

    @Test
    fun nativeCrashFixedRecordRestoresBuildEvidenceWithoutFabricatingAView() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val transport = Transport { envelope ->
            envelopes += envelope
            DurableCollectSuccess(
                DeliveryReceipt(1, envelope.batchId, envelope.events.map { it.eventId }),
                RemoteCollectionPolicy(1, System.currentTimeMillis() + 60_000, true, true, true, true, 1.0, emptyList(), emptyList()),
            )
        }
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            transport,
        )
        client!!.screenView("MustNotLeak")
        val record = File(application.filesDir, "native-crash-test.bin")
        val bytes = ByteBuffer.allocate(5824).order(ByteOrder.nativeOrder())
        bytes.putInt(5).putInt(11).putInt(1).putInt(0)
        bytes.putLong(0x1234).putLong(0x5678).putLong(0x90ab)
        bytes.putLong(42).putLong(System.currentTimeMillis())
        fun putFixed(value: String, capacity: Int) {
            val raw = value.toByteArray(Charsets.US_ASCII)
            bytes.put(raw, 0, minOf(raw.size, capacity - 1))
            repeat(capacity - minOf(raw.size, capacity - 1)) { bytes.put(0.toByte()) }
        }
        putFixed("build-id-test", 72)
        putFixed("crash-fixed-001", 64)
        while (bytes.hasRemaining()) bytes.put(0.toByte())
        record.writeBytes(bytes.array())

        NativeCrashIntegration.consume(client!!, record)
        client!!.flush().get(5, TimeUnit.SECONDS)

        val crash = envelopes.flatMap { it.events }.first { it.name == "native_crash" }
        assertEquals(null, crash.route)
        assertEquals("native_signal", crash.data["mechanism"])
        val threads = crash.data["threads"] as List<*>
        val thread = threads.single() as Map<*, *>
        val frames = thread["frames"] as List<*>
        val frame = frames.single() as Map<*, *>
        // Without a matching sidecar loadAddress, canonicalProgramCounter (0x90ab) is preserved
        // so early cold-start or lazy-loaded .so crashes still symbolize accurately.
        assertEquals("0x90ab", frame["instructionAddress"])
        assertEquals("build-id-test", frame["imageId"])
        assertEquals(null, frame["imageAddress"])
        assertEquals(false, record.exists())

        // With a matching sidecar carrying runtime loadAddress, raw runtime PC (programCounter=0x5678)
        // is paired with imageAddress in one consistent runtime coordinate system.
        record.writeBytes(bytes.array())
        val matchingSidecar = CrashSidecar(
            crashReportId = "crash-fixed-001",
            clientId = "client-1",
            sessionId = "session-1",
            userId = null,
            userName = null,
            appVersion = "1",
            environment = "production",
            networkType = "wifi",
            tags = emptyMap(),
            collectionPolicy = null,
            build = BuildIdentity("io.tracera.test", "1", "1", "debug-test"),
            binaryImages = listOf(
                NativeBinaryImage(
                    imageId = "build-id-test",
                    abi = "arm64-v8a",
                    name = "libapp.so",
                    loadAddress = "0x7b00000000",
                    sizeBytes = 0x20000,
                    buildId = "build-id-test",
                ),
            ),
        )
        NativeCrashIntegration.consume(client!!, record, matchingSidecar)
        client!!.flush().get(5, TimeUnit.SECONDS)
        val runtimeCrash = envelopes.flatMap { it.events }.last { it.name == "native_crash" }
        val runtimeFrame = ((runtimeCrash.data["threads"] as List<*>).single() as Map<*, *>)
            .let { (it["frames"] as List<*>).single() as Map<*, *> }
        assertEquals("0x5678", runtimeFrame["instructionAddress"])
        assertEquals("0x7b00000000", runtimeFrame["imageAddress"])
        assertEquals("build-id-test", runtimeFrame["imageId"])
    }

    @Test
    fun closeRestoresThePreviouslyInstalledUncaughtExceptionHandler() {
        val original = Thread.getDefaultUncaughtExceptionHandler()
        val sentinel = Thread.UncaughtExceptionHandler { _, _ -> Unit }
        Thread.setDefaultUncaughtExceptionHandler(sentinel)
        try {
            val application = RuntimeEnvironment.getApplication() as Application
            client = TraceraClient.start(
                application,
                TraceraOptions(
                    serverUrl = "https://collector.test/api",
                    accessKey = "public-key",
                    enableLifecycleIntegration = false,
                    enableCrashIntegration = true,
                    enableAnrIntegration = false,
                ),
                Transport { error("transport must not be called") },
            )
            assertNotSame(sentinel, Thread.getDefaultUncaughtExceptionHandler())
            client!!.close()
            client = null
            assertSame(sentinel, Thread.getDefaultUncaughtExceptionHandler())
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(original)
        }
    }

    @Test
    fun customAuthenticationNeverSendsTheTraceraAccessKey() {
        val server = MockWebServer()
        server.start()
        try {
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val collect = JSONObject(request.body.readUtf8())
                    val delivery = collect.getJSONObject("delivery")
                    val eventIds = delivery.getJSONArray("eventIds")
                    val now = System.currentTimeMillis()
                    val result = JSONObject()
                        .put("schemaVersion", 2)
                        .put("collectionPolicy", JSONObject()
                            .put("schemaVersion", 2)
                            .put("revision", 1)
                            .put("expiresAt", now + 60_000)
                            .put("basePerformanceEnabled", true)
                            .put("networkEnabled", true)
                            .put("errorEnabled", true)
                            .put("behaviorCustomEnabled", true)
                            .put("detailSessionSampleRate", 1.0)
                            .put("ignoredPageUrlPrefixes", JSONArray())
                            .put("ignoredHttpUrlPrefixes", JSONArray()))
                        .put("pluginControls", JSONObject())
                        .put("deliveryReceipt", JSONObject()
                            .put("schemaVersion", 1)
                            .put("batchId", delivery.getString("batchId"))
                            .put("acceptedEventIds", eventIds))
                    val response = JSONObject()
                        .put("success", true)
                        .put("message", "")
                        .put("code", "SUCCESS")
                        .put("result", result)
                        .put("timestamp", now)
                        .put("requestId", "request-custom-auth")
                    return MockResponse()
                        .setResponseCode(202)
                        .setHeader("x-request-id", "request-custom-auth")
                        .setBody(response.toString())
                }
            }
            val application = RuntimeEnvironment.getApplication() as Application
            client = TraceraClient.start(
                application,
                TraceraOptions(
                    serverUrl = server.url("/api").toString().trimEnd('/'),
                    accessKey = "must-not-be-sent",
                    authentication = AuthenticationMode.CUSTOM,
                    enableLifecycleIntegration = false,
                    enableCrashIntegration = false,
                    enableAnrIntegration = false,
                    resolveRequestHeaders = { defaults -> defaults + ("authorization" to "Bearer custom-server-token") },
                ),
            )
            client!!.flush().get(5, TimeUnit.SECONDS)
            val request = server.takeRequest(5, TimeUnit.SECONDS)
            assertNotNull(request)
            assertEquals(null, request!!.getHeader("x-tracera-access-key"))
            assertEquals("Bearer custom-server-token", request.getHeader("authorization"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun fourStateReceiptAndTolerantReaderResponseValidation() {
        val now = System.currentTimeMillis()
        val response = JSONObject()
            .put("success", true)
            .put("message", "")
            .put("code", "SUCCESS")
            .put("timestamp", now)
            .put("requestId", "req-4state-android")
            .put("futureEnvelopeField", "ignored")
            .put("result", JSONObject()
                .put("schemaVersion", 2)
                .put("futureResultField", 42)
                .put("collectionPolicy", JSONObject()
                    .put("schemaVersion", 2)
                    .put("revision", 2)
                    .put("expiresAt", now + 60_000)
                    .put("basePerformanceEnabled", true)
                    .put("networkEnabled", true)
                    .put("errorEnabled", true)
                    .put("behaviorCustomEnabled", true)
                    .put("detailSessionSampleRate", 1.0)
                    .put("ignoredPageUrlPrefixes", JSONArray())
                    .put("ignoredHttpUrlPrefixes", JSONArray())
                    .put("futurePolicyFlag", true))
                .put("pluginControls", JSONObject())
                .put("deliveryReceipt", JSONObject()
                    .put("schemaVersion", 1)
                    .put("batchId", "batch-4state")
                    .put("acceptedEventIds", JSONArray(listOf("event-1")))
                    .put("duplicateEventIds", JSONArray(listOf("event-2")))
                    .put("skippedUnsupportedEventIds", JSONArray(listOf("event-3")))
                    .put("rejectedInvalidEventIds", JSONArray(listOf("event-4")))
                    .put("futureReceiptField", "ok")))
        val parsed = ProtocolValidator.validateDurableCollectSuccessEnvelope(
            response.toString(),
            "batch-4state",
            listOf("event-1", "event-2", "event-3", "event-4", "event-5"),
        )
        assertEquals(setOf("event-1", "event-2", "event-3", "event-4"), parsed.receipt.terminalEventIds)
    }

    @Test
    fun transient503PreservesOutboxWhile400And422AreTerminal() {
        assertEquals(true, TransportHttpException(400).isTerminalSchemaRejection)
        assertEquals(true, TransportHttpException(422).isTerminalSchemaRejection)
        assertEquals(false, TransportHttpException(429).isTerminalSchemaRejection)
        assertEquals(false, TransportHttpException(502).isTerminalSchemaRejection)
        assertEquals(false, TransportHttpException(503).isTerminalSchemaRejection)
        assertEquals(false, TransportHttpException(504).isTerminalSchemaRejection)
        assertEquals(false, TransportHttpException(403).isTerminalSchemaRejection)

        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { throw TransportHttpException(503) },
        )
        val eventId = client!!.captureEvent("survives_maintenance")!!
        client!!.flush().get(5, TimeUnit.SECONDS)
        client!!.close()
        client = null

        val outbox = Outbox(File(File(application.noBackupFilesDir, "tracera-sdk"), "outbox"))
        try {
            val recovered = outbox.due(now = System.currentTimeMillis() + 7 * 60 * 60 * 1_000L)
                .first { it.event.eventId == eventId }
            assertEquals(0, recovered.attempts)
        } finally {
            outbox.close()
        }
    }

    @Test
    fun v5MultiFrameCrashRecordRestoresSidecarMetadataAndDeletesAfterCommit() {
        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                build = BuildIdentity("io.tracera.restarted", "2.1.0", "210", "debug-210"),
                mappingId = "map-210",
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        val image = NativeBinaryImage(
            imageId = "abcdef0123456789",
            abi = "arm64-v8a",
            name = "libtracera_crash.so",
            loadAddress = "0x7000000000",
            sizeBytes = 65536L,
            buildId = "abcdef0123456789",
        )
        val sidecar = CrashSidecar(
            crashReportId = "crash-android-v5-001",
            clientId = "client-crashed-12345678",
            sessionId = "session-crashed-12345678",
            userId = "user-crashed-7",
            userName = "Crashed Android User",
            appVersion = "2.0.0",
            environment = "production",
            networkType = "wifi",
            tags = mapOf("channel" to "beta"),
            collectionPolicy = null,
            build = BuildIdentity(
                applicationId = "io.tracera.crashed",
                applicationVersion = "2.0.0",
                buildNumber = "200",
                debugArtifactId = "debug-200",
                nativeArchitecture = "arm64-v8a",
                imageIds = listOf("abcdef0123456789"),
                mappingId = "map-r8-200",
                binaryImages = listOf(image),
            ),
            binaryImages = listOf(image),
        )

        val record = File(application.filesDir, "native-crash-v5-test.bin")
        val bytes = ByteBuffer.allocate(5824).order(ByteOrder.nativeOrder())
        bytes.putInt(5).putInt(11).putInt(1).putInt(2)
        bytes.putLong(0xdeadbeef).putLong(0x7000001234).putLong(0x1234)
        bytes.putLong(42).putLong(System.currentTimeMillis() - 1_000)
        fun putFixed(value: String, capacity: Int) {
            val raw = value.toByteArray(Charsets.US_ASCII)
            bytes.put(raw, 0, minOf(raw.size, capacity - 1))
            repeat(capacity - minOf(raw.size, capacity - 1)) { bytes.put(0.toByte()) }
        }
        putFixed("abcdef0123456789", 72)
        putFixed("crash-android-v5-001", 64)
        // 64 raw frame addresses
        bytes.putLong(0x7000001234).putLong(0x7000002468)
        repeat(62) { bytes.putLong(0L) }
        // 64 canonical frame addresses
        bytes.putLong(0x1234).putLong(0x2468)
        repeat(62) { bytes.putLong(0L) }
        // 64 frame image IDs (72 bytes each)
        putFixed("abcdef0123456789", 72)
        putFixed("abcdef0123456789", 72)
        repeat(62) { putFixed("", 72) }
        record.writeBytes(bytes.array())

        NativeCrashIntegration.consume(client!!, record, sidecar)
        client!!.flush().get(5, TimeUnit.SECONDS)

        val crashEnvelope = envelopes.first { batch -> batch.events.any { it.name == "native_crash" } }
        assertEquals("session-crashed-12345678", crashEnvelope.meta.getString("sessionId"))
        assertEquals("user-crashed-7", crashEnvelope.meta.getString("userId"))
        val crash = crashEnvelope.events.first { it.name == "native_crash" }
        assertEquals("crash-android-v5-001", crash.data["crashReportId"])
        assertEquals("map-r8-200", crash.data["mappingId"])
        val binaryImages = crash.data["binaryImages"] as List<*>
        assertEquals(1, binaryImages.size)
        val threads = crash.data["threads"] as List<*>
        val thread = threads.single() as Map<*, *>
        val frames = thread["frames"] as List<*>
        assertEquals(2, frames.size)
        assertEquals(false, record.exists())
    }

    @Test
    fun structuredNativeCrashBypassesGenericJsonLimitsAndServerUrlNormalizes() {
        assertEquals("https://collector.test/api", TraceraClient.normalizeServerUrl("https://collector.test"))
        assertEquals("https://collector.test/tracera/api", TraceraClient.normalizeServerUrl("https://collector.test/tracera/"))
        assertEquals("https://collector.test/api", TraceraClient.normalizeServerUrl("https://collector.test/api/"))

        val envelopes = mutableListOf<CollectEnvelope>()
        val application = RuntimeEnvironment.getApplication() as Application
        client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test",
                accessKey = "public-key",
                build = BuildIdentity("io.tracera.test", "1.0.0", "1"),
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        client!!.screenView("OrderDetailActivity", name = "订单详情")
        client!!.captureEvent("cta_tap")
        client!!.screenView("HomeActivity")
        client!!.flush().get(5, TimeUnit.SECONDS)

        val events = envelopes.flatMap { it.events }
        val namedView = events.first { it.name == "screen_view" && it.route == "OrderDetailActivity" }
        assertEquals(PageIdentity("OrderDetailActivity", "订单详情"), namedView.pageIdentity)
        val childEvent = events.first { it.name == "cta_tap" }
        assertEquals(PageIdentity("OrderDetailActivity", "订单详情"), childEvent.pageIdentity)
        val unnamedView = events.first { it.name == "screen_view" && it.route == "HomeActivity" }
        assertEquals(null, unnamedView.pageIdentity)

        val frames = JSONArray().apply {
            repeat(20) { idx ->
                put(JSONObject()
                    .put("instructionAddress", "0x1000${idx.toString(16)}")
                    .put("imageId", "img-$idx")
                    .put("symbol", "frame_$idx")
                    .put("file", "File$idx.kt")
                    .put("line", idx + 1)
                    .put("inApp", true))
            }
        }
        val images = JSONArray().apply {
            repeat(10) { idx ->
                put(JSONObject()
                    .put("imageId", "img-$idx")
                    .put("abi", "arm64-v8a")
                    .put("name", "lib$idx.so")
                    .put("loadAddress", "0x7000000000")
                    .put("sizeBytes", 4096)
                    .put("buildId", "build-$idx"))
            }
        }
        val richEnvelope = JSONObject()
            .put("schemaVersion", 2)
            .put("meta", JSONObject()
                .put("sentAt", 1_800_000_000_000L)
                .put("sdkName", "tracera-android")
                .put("sdkVersion", "1.0.0")
                .put("runtimePlatform", "android")
                .put("sessionId", "session-rich")
                .put("clientId", "client-rich")
                .put("build", JSONObject()
                    .put("applicationId", "io.tracera.test")
                    .put("applicationVersion", "1.0.0")
                    .put("buildNumber", "1")))
            .put("events", JSONArray().put(JSONObject()
                .put("eventId", "event-rich-crash")
                .put("timestamp", 1_800_000_000_000L)
                .put("type", "error")
                .put("name", "native_crash")
                .put("data", JSONObject()
                    .put("severity", "fatal")
                    .put("errorName", "Signal11")
                    .put("message", "SIGSEGV")
                    .put("mechanism", "native_signal")
                    .put("crashedThreadId", "main")
                    .put("binaryImages", images)
                    .put("fingerprint", JSONArray(listOf("f".repeat(160))))
                    .put("breadcrumbs", JSONArray().put(JSONObject()
                        .put("timestamp", 1_800_000_000_000L)
                        .put("category", "navigation")
                        .put("message", "opened checkout")
                        .put("level", "info")))
                    .put("threads", JSONArray().put(JSONObject()
                        .put("id", "main")
                        .put("name", "main")
                        .put("crashed", true)
                        .put("stack", "a".repeat(8_000))
                        .put("frames", frames))))))
        ProtocolValidator.validateCollect(richEnvelope.toString())

        val now = System.currentTimeMillis()
        val policyResponse = JSONObject()
            .put("success", true)
            .put("message", "")
            .put("code", "SUCCESS")
            .put("timestamp", now)
            .put("requestId", "req-policy-64")
            .put("result", JSONObject()
                .put("schemaVersion", 2)
                .put("collectionPolicy", JSONObject()
                    .put("schemaVersion", 2)
                    .put("revision", 1)
                    .put("expiresAt", now + 60_000)
                    .put("basePerformanceEnabled", true)
                    .put("networkEnabled", true)
                    .put("errorEnabled", true)
                    .put("behaviorCustomEnabled", true)
                    .put("detailSessionSampleRate", 1.0)
                    .put("ignoredPageUrlPrefixes", JSONArray(listOf("/pages/debug", "DebugActivity")))
                    .put("ignoredHttpUrlPrefixes", JSONArray(listOf("https://health.test/ping")))
                    .put("ignoredErrorPatterns", JSONArray((0 until 64).map { "pattern-$it" })))
                .put("pluginControls", JSONObject())
                .put("deliveryReceipt", JSONObject()
                    .put("schemaVersion", 1)
                    .put("batchId", "batch-64")
                    .put("acceptedEventIds", JSONArray(listOf("event-1")))))
        val parsed = ProtocolValidator.validateDurableCollectSuccessEnvelope(
            policyResponse.toString(),
            "batch-64",
            listOf("event-1"),
        )
        assertEquals(64, parsed.collectionPolicy!!.ignoredErrorPatterns.size)
        assertEquals(listOf("/pages/debug", "DebugActivity"), parsed.collectionPolicy!!.ignoredPageUrlPrefixes)
    }

    @Test
    fun freezesAppVersionAcrossUpgradeClearsStaleBreadcrumbsAndFiltersExitInfo() {
        val application = RuntimeEnvironment.getApplication() as Application
        val client1 = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                appVersion = "1.0.0-custom",
                build = BuildIdentity("io.tracera.test", "1.0.0", "10"),
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            Transport { throw TransportHttpException(503) },
        )
        client1.addBreadcrumb("custom", "stale_from_v1")
        assertNotNull(client1.captureEvent("offline_v1_event"))
        client1.close()

        val envelopes = mutableListOf<CollectEnvelope>()
        val client2 = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.test/api",
                accessKey = "public-key",
                appVersion = "2.0.0-custom",
                build = BuildIdentity("io.tracera.test", "2.0.0", "20"),
                collection = CollectionOptions(ignoredErrorPatterns = listOf("IgnoreThisExit")),
                enableLifecycleIntegration = false,
                enableNetworkStatusIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
            acceptingTransport(envelopes),
        )
        client2.commitApplicationExitInfo(
            eventName = "native_crash",
            errorName = "IgnoreThisExit",
            message = "should be ignored by policy",
            mechanism = "application_exit_info",
            stack = "stack",
            occurredAt = System.currentTimeMillis(),
            exitReason = "REASON_CRASH",
            exitStatus = -11,
            importance = 100,
            pssKb = null,
            rssKb = null,
            sidecar = null,
        )
        client2.flush().get(5, TimeUnit.SECONDS)
        client2.close()

        val v1Envelope = envelopes.firstOrNull { env ->
            env.events.any { it.name == "offline_v1_event" }
        }
        assertNotNull(v1Envelope)
        assertEquals("1.0.0-custom", v1Envelope!!.meta.getString("appVersion"))
        val allErrorNames = envelopes.flatMap { env ->
            env.events.mapNotNull { it.data["errorName"] as? String }
        }
        assertEquals(false, allErrorNames.contains("IgnoreThisExit"))
        val crumbsFile = File(File(application.noBackupFilesDir, "tracera-sdk"), "breadcrumbs.json")
        assertEquals("[]", crumbsFile.readText(Charsets.UTF_8).trim())
    }
}

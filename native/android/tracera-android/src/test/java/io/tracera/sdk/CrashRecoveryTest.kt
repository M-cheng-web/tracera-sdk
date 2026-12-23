package io.tracera.sdk

import android.app.ApplicationExitInfo
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [23], manifest = Config.NONE)
class CrashRecoveryTest {
    private var client: TraceraClient? = null
    private val transport = RecordingTransport()

    @After
    fun close() { client?.close() }

    private fun start(change: (TraceraOptions) -> TraceraOptions = { it }): TraceraClient =
        TraceraClient.start(testApplication, options(change), transport).also { client = it }

    private fun writeSidecar(value: CrashSidecar) = File(storageRoot, "crash-sidecar.json").writeText(value.toJson().toString())
    private fun javaCrash(error: Throwable, id: String) = UncaughtExceptionIntegration.persist(File(storageRoot, "pending-java-crash.bin"), error, id)

    @Test
    fun defaultIntegrationsDoNotOverwriteThePreviousRunBeforeRecovery() {
        writeSidecar(sidecar("crash-previous-1", userId = "user-previous", images = listOf(NativeBinaryImage("image-a", loadAddress = "0x7000000000"))))
        File(storageRoot, "breadcrumbs.json").writeText("""[{"timestamp":1800000000000,"category":"custom","message":"before the crash"}]""")
        File(storageRoot, "pending-native-crash.bin").writeBytes(nativeCrashRecord("crash-previous-1", listOf(0x1234L to "image-a")))

        start { it.copy(initialUserId = "user-current", enableNetworkStatusIntegration = true, enableCrashIntegration = true) }.flushNow()

        val envelope = transport.envelopeOf("native_crash")
        assertEquals("session-previous-12345678", envelope.meta.getString("sessionId"))
        assertEquals("user-previous", envelope.meta.getString("userId"))
        val crash = envelope.events.single { it.name == "native_crash" }.toJson().getJSONObject("data")
        assertEquals("0x7000000000", crash.getJSONArray("threads").getJSONObject(0).getJSONArray("frames").getJSONObject(0).getString("imageAddress"))
        assertEquals("before the crash", crash.getJSONArray("breadcrumbs").getJSONObject(0).getString("message"))
        client!!.close()
        val current = JSONObject(File(storageRoot, "crash-sidecar.json").readText())
        assertEquals("user-current", current.getString("userId"))
        assertFalse(File(storageRoot, "previous-crash-sidecar.json").exists())
    }

    @Test
    fun aRunWithoutAUserIsNotAttributedToTheCurrentUser() {
        writeSidecar(sidecar("crash-previous-2"))
        javaCrash(IllegalStateException("anonymous"), "crash-previous-2")
        start { it.copy(initialUserId = "user-b", initialTags = mapOf("team" to "b"), enableCrashIntegration = true) }.flushNow()
        val meta = transport.envelopeOf("native_crash").meta
        assertEquals("session-previous-12345678", meta.getString("sessionId"))
        assertFalse(meta.has("userId"))
        assertFalse(meta.has("tags"))
    }

    @Test
    fun evidenceOfAnotherCrashIsNotUsed() {
        writeSidecar(sidecar("crash-other", userId = "user-other"))
        javaCrash(IllegalStateException("unrelated"), "crash-actual")
        start { it.copy(initialUserId = "user-b", enableCrashIntegration = true) }.flushNow()
        val envelope = transport.envelopeOf("native_crash")
        assertNotEquals("session-previous-12345678", envelope.meta.getString("sessionId"))
        assertFalse(envelope.meta.has("userId"))
        assertEquals("crash-actual", envelope.events.single { it.name == "native_crash" }.data["crashReportId"])
    }

    @Test
    fun crashesWithTooMuchEvidenceAreReducedInsteadOfRejectedForever() {
        val images = (0 until 256).map { index ->
            NativeBinaryImage("%064x".format(index), abi = "arm64-v8a", name = "libapplication_module_$index.so", loadAddress = "0x7000000000", sizeBytes = 65_536, buildId = "%064x".format(index))
        }
        val crumbs = (0 until 30).joinToString(",", "[", "]") { """{"timestamp":1800000000000,"category":"custom","message":"${"\u4e2d".repeat(300)}","data":{"note":"${"\u6587".repeat(300)}"}}""" }
        val deep = IllegalStateException("m".repeat(1_900))
        deep.stackTrace = Array(96) { StackTraceElement("io.tracera.${"nested.".repeat(12)}Screen$it", "handle", "Screen.kt", it + 1) }
        val evidence = sidecar("crash-large", images = images)
        val native = File(testApplication.filesDir, "large-native.bin")
        val java = File(testApplication.filesDir, "large-java.bin")
        start()
        listOf(true, false).forEach { useNative ->
            File(storageRoot, "previous-breadcrumbs.json").writeText(crumbs)
            if (useNative) {
                native.writeBytes(nativeCrashRecord("crash-large", (0 until 64).map { 0x1000L + it to "%064x".format(it) }))
                NativeCrashIntegration.consume(client!!, native, evidence)
            } else {
                UncaughtExceptionIntegration.persist(java, deep, "crash-large")
                UncaughtExceptionIntegration.consume(client!!, java, evidence)
            }
        }
        client!!.flushNow()
        val crashes = transport.events.filter { it.name == "native_crash" }
        assertEquals(2, crashes.size)
        crashes.forEach { assertTrue(it.toJson().toString().toByteArray().size <= 64 * 1024) }
        assertEquals(64, (crashes.first { it.data["mechanism"] == "native_signal" }.data["binaryImages"] as List<*>).size)
        assertFalse(native.exists())
        assertFalse(java.exists())
    }

    @Test
    fun exitHistoryIsReportedOnceAndOnlyForThisProcess() {
        start()
        val root = File(testApplication.filesDir, "exit-info").also { it.mkdirs() }
        val now = System.currentTimeMillis()
        fun exit(offset: Long, reason: Int, process: String = "app") = HistoricalExit(process, now + offset, reason, 0, 100, "exit $offset", null, null) { "trace $offset" }
        fun report(exits: List<HistoricalExit>, recovered: List<Long> = emptyList()) =
            ApplicationExitInfoIntegration.report(exits, "app", root, client!!, null, recovered)

        val beforeInstall = exit(-60_000, ApplicationExitInfo.REASON_CRASH)
        report(listOf(beforeInstall))
        val exits = listOf(
            exit(5_000, ApplicationExitInfo.REASON_CRASH_NATIVE),
            exit(4_000, ApplicationExitInfo.REASON_LOW_MEMORY),
            exit(3_000, ApplicationExitInfo.REASON_CRASH, process = "app:push"),
            exit(-20_000, ApplicationExitInfo.REASON_ANR),
            exit(-30_000, ApplicationExitInfo.REASON_CRASH_NATIVE),
            beforeInstall,
        )
        report(exits, recovered = listOf(now + 4_900))
        report(exits)
        client!!.flushNow()

        val reported = transport.events.filter { it.type == "error" }
        assertEquals(listOf("native_crash", "anr"), reported.map { it.name })
        fun stack(event: TelemetryEvent) = ((event.data["threads"] as List<*>).single() as Map<*, *>)["stack"]
        assertEquals("exit -30000", stack(reported[0]))
        assertEquals("trace -20000", stack(reported[1]))
        assertEquals((now + 5_000).toString(), File(root, "last-exit-info-ts").readText())
    }

    @Test
    fun exitHistoryIsRetriedWhenItCouldNotBeStored() {
        val root = File(testApplication.filesDir, "exit-retry").also { it.mkdirs() }
        File(root, "last-exit-info-ts").writeText("1")
        start().close()
        val exit = HistoricalExit("app", 1_800_000_000_000, ApplicationExitInfo.REASON_CRASH, 0, 100, "exit", null, null) { null }
        ApplicationExitInfoIntegration.report(listOf(exit), "app", root, client!!, null, emptyList())
        assertEquals("1", File(root, "last-exit-info-ts").readText())
    }

    @Test
    fun oversizedMessagesAndBreadcrumbDataDoNotRejectTheError() {
        start()
        client!!.addBreadcrumb("custom", "large", data = mapOf("value" to "x".repeat(2_000)))
        client!!.captureError(IllegalStateException("y".repeat(5_000)))
        client!!.flushNow()
        val error = transport.events.single { it.name == "handled" }
        assertEquals(2_000, (error.data["message"] as String).length)
        assertEquals(1, client!!.diagnostics().single { it.code == "BREADCRUMB_DATA_DROPPED" }.count)
        assertTrue(client!!.diagnostics().none { it.code == "CAPTURE_REJECTED" })
    }
}

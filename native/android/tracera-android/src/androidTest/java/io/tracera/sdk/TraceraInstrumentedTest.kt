package io.tracera.sdk

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TraceraInstrumentedTest {
    @Test
    fun lifecycleViewNetworkHooksAndCleanupRunOnAndroidRuntime() {
        val application = ApplicationProvider.getApplicationContext<Application>()
        val client = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.invalid/api",
                accessKey = "test-access-key",
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
                checkRequest = RequestClassifier { context ->
                    RequestClassification(context.defaultOutcome, "instrumented")
                },
            ),
        )
        try {
            assertNotNull(client.screenView("InstrumentedScreen"))
            val span = client.beginRequest("https://business.test/orders?secret=removed", "GET")
            assertNotNull(span)
            assertNotNull(client.finishRequest(span!!, 204))
            assertNotNull(client.captureMetric("instrumented_metric", 1.0, "count"))
            assertTrue(client.diagnostics().none { it.code == "CAPTURE_REJECTED" })
        } finally {
            client.close()
        }
        val second = TraceraClient.start(
            application,
            TraceraOptions(
                serverUrl = "https://collector.invalid/api",
                accessKey = "test-access-key",
                enableLifecycleIntegration = false,
                enableCrashIntegration = false,
                enableAnrIntegration = false,
            ),
        )
        second.close()
    }
}

package io.tracera.consumer.core

import android.app.Application
import io.tracera.sdk.TraceraClient
import io.tracera.sdk.TraceraOptions

class CoreConsumerApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        TraceraClient.start(
            this,
            TraceraOptions("https://collector.invalid/api", "compile-only-key"),
        ).captureEvent("core_consumer_compiles")
    }
}

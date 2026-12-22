package io.tracera.consumer

import android.app.Application
import io.tracera.sdk.TraceraClient

class ConsumerApplication : Application() {
    lateinit var tracera: TraceraClient
    override fun onCreate() {
        super.onCreate()
        tracera = JavaUsage.start(this)
        tracera.captureEvent("kotlin_consumer_compiles")
        JavaUsage.capture(tracera)
        if (System.currentTimeMillis() == Long.MIN_VALUE) CrashFixture.knownCrash()
    }
}

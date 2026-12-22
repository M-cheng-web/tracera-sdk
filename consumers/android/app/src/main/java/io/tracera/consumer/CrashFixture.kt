package io.tracera.consumer

object CrashFixture {
    @JvmStatic
    fun knownCrash(): Nothing {
        throw IllegalStateException("TRACERA_KNOWN_ANDROID_CRASH_FIXTURE")
    }
}

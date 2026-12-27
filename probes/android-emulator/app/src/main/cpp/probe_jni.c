#include <jni.h>
#include <stdint.h>

static volatile int tracera_probe_sink = 0;

__attribute__((used, noinline))
int tracera_android_probe_native_segv_site(int marker_code) {
    volatile int *bad_ptr = (volatile int *)(uintptr_t)0x10;
    tracera_probe_sink = marker_code + 7;
    *bad_ptr = tracera_probe_sink;
    return tracera_probe_sink;
}

__attribute__((used, noinline))
int tracera_android_probe_enter_crash(int marker_code) {
    return tracera_android_probe_native_segv_site(marker_code + 19);
}

JNIEXPORT jint JNICALL
Java_io_tracera_probe_NativeCrashTrigger_triggerRealNativeSegv(
    JNIEnv *env,
    jobject thiz,
    jint marker_code
) {
    (void)env;
    (void)thiz;
    return (jint)tracera_android_probe_enter_crash((int)marker_code);
}

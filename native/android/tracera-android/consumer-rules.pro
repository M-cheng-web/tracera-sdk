-keepattributes SourceFile,LineNumberTable
-keep class io.tracera.sdk.TraceraClient { public *; }
-keepclasseswithmembernames class io.tracera.sdk.NativeCrashIntegration {
    native <methods>;
}

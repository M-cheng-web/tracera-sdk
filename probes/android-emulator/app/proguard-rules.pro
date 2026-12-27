# Keep Activity entry point and JNI native bridge symbol intact
-keep public class io.tracera.probe.MainActivity { *; }
-keep public class io.tracera.probe.NativeCrashTrigger { *; }

# Keep source file and line numbers so R8 mapping.txt restores exact original Kotlin method + line
-keepattributes SourceFile,LineNumberTable

# Allow R8 to genuinely obfuscate ProbeCheckoutEngine so ProGuard deobfuscation is tested for real
-repackageclasses 'o'
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**

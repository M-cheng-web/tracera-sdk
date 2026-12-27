import java.io.File
import org.gradle.api.GradleException
import org.gradle.api.tasks.Exec

val traceraArtifactsScriptDir: File? = buildscript.sourceFile?.parentFile
val traceraArtifactsCli = providers.environmentVariable("TRACERA_ARTIFACTS_CLI")
val traceraServerUrl = providers.environmentVariable("TRACERA_SERVER_URL")
val traceraSymbolKey = providers.environmentVariable("TRACERA_SYMBOL_KEY")
val traceraApplicationId = providers.environmentVariable("TRACERA_APPLICATION_ID")
val traceraApplicationVersion = providers.environmentVariable("TRACERA_APPLICATION_VERSION")
val traceraBuildNumber = providers.environmentVariable("TRACERA_BUILD_NUMBER")
val traceraMappingId = providers.environmentVariable("TRACERA_MAPPING_ID")

fun resolveTraceraArtifactsCli(): String {
    val explicit = traceraArtifactsCli.orNull?.trim()
    if (!explicit.isNullOrEmpty()) {
        return explicit
    }
    val dir = traceraArtifactsScriptDir
    if (dir != null) {
        val osName = System.getProperty("os.name", "").lowercase()
        val osArch = System.getProperty("os.arch", "").lowercase()
        val hostOs = when {
            osName.contains("mac") || osName.contains("darwin") -> "darwin"
            osName.contains("win") -> "windows"
            osName.contains("linux") -> "linux"
            else -> null
        }
        val hostArch = when (osArch) {
            "aarch64", "arm64" -> "arm64"
            "x86_64", "amd64" -> "amd64"
            else -> null
        }
        val suffix = if (hostOs == "windows") ".exe" else ""
        val candidates = buildList {
            if (hostOs != null && hostArch != null) {
                add(File(dir, "tracera-artifacts-$hostOs-$hostArch$suffix"))
            }
            add(File(dir, "tracera-artifacts$suffix"))
        }
        val found = candidates.firstOrNull { it.isFile }
        if (found != null) {
            return found.absolutePath
        }
    }
    throw GradleException(
        "TRACERA_ARTIFACTS_CLI is not set and no bundled tracera-artifacts binary was found next to tracera-artifacts.gradle.kts",
    )
}

fun runTraceraUpload(cli: String, manifestPath: String, archivePath: String, serverUrl: String, symbolKey: String) {
    val pb = ProcessBuilder(
        cli, "upload",
        "--manifest", manifestPath,
        "--archive", archivePath,
        "--server-url", serverUrl,
    )
    pb.environment()["TRACERA_SYMBOL_KEY"] = symbolKey
    pb.inheritIO()
    val exitCode = pb.start().waitFor()
    if (exitCode != 0) {
        throw GradleException("tracera-artifacts upload failed with exit code $exitCode")
    }
}

tasks.register<Exec>("uploadTraceraReleaseMapping") {
    dependsOn("minifyReleaseWithR8")
    val mapping = layout.buildDirectory.file("outputs/mapping/release/mapping.txt")
    val manifest = layout.buildDirectory.file("tracera/release-manifest.json")
    val archive = layout.buildDirectory.file("tracera/release-artifact.zip")
    doFirst {
        val cli = resolveTraceraArtifactsCli()
        val args = mutableListOf(
            cli, "manifest",
            "--type", "proguard",
            "--input", mapping.get().asFile.absolutePath,
            "--application-id", traceraApplicationId.get(),
            "--application-version", traceraApplicationVersion.get(),
            "--build-number", traceraBuildNumber.get(),
            "--output", manifest.get().asFile.absolutePath,
            "--archive", archive.get().asFile.absolutePath,
        )
        if (traceraMappingId.isPresent && traceraMappingId.get().isNotBlank()) {
            args.addAll(listOf("--mapping-id", traceraMappingId.get().trim()))
        }
        commandLine(args)
    }
    doLast {
        runTraceraUpload(
            resolveTraceraArtifactsCli(),
            manifest.get().asFile.absolutePath,
            archive.get().asFile.absolutePath,
            traceraServerUrl.get(),
            traceraSymbolKey.get(),
        )
    }
}

tasks.register<Exec>("uploadTraceraReleaseNativeSymbols") {
    val symbols = providers.environmentVariable("TRACERA_ANDROID_NATIVE_SYMBOLS_DIR")
    val manifest = layout.buildDirectory.file("tracera/release-native-manifest.json")
    val archive = layout.buildDirectory.file("tracera/release-native-artifact.zip")
    doFirst {
        val cli = resolveTraceraArtifactsCli()
        commandLine(
            cli, "manifest",
            "--type", "elf",
            "--input", symbols.get(),
            "--application-id", traceraApplicationId.get(),
            "--application-version", traceraApplicationVersion.get(),
            "--build-number", traceraBuildNumber.get(),
            "--output", manifest.get().asFile.absolutePath,
            "--archive", archive.get().asFile.absolutePath,
        )
    }
    doLast {
        runTraceraUpload(
            resolveTraceraArtifactsCli(),
            manifest.get().asFile.absolutePath,
            archive.get().asFile.absolutePath,
            traceraServerUrl.get(),
            traceraSymbolKey.get(),
        )
    }
}

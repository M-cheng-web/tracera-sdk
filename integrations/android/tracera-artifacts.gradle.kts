import org.gradle.api.tasks.Exec

val traceraArtifactsCli = providers.environmentVariable("TRACERA_ARTIFACTS_CLI")
val traceraServerUrl = providers.environmentVariable("TRACERA_SERVER_URL")
val traceraSymbolKey = providers.environmentVariable("TRACERA_SYMBOL_KEY")
val traceraApplicationId = providers.environmentVariable("TRACERA_APPLICATION_ID")
val traceraApplicationVersion = providers.environmentVariable("TRACERA_APPLICATION_VERSION")
val traceraBuildNumber = providers.environmentVariable("TRACERA_BUILD_NUMBER")
val traceraMappingId = providers.environmentVariable("TRACERA_MAPPING_ID")

tasks.register<Exec>("uploadTraceraReleaseMapping") {
    dependsOn("minifyReleaseWithR8")
    val mapping = layout.buildDirectory.file("outputs/mapping/release/mapping.txt")
    val manifest = layout.buildDirectory.file("tracera/release-manifest.json")
    val archive = layout.buildDirectory.file("tracera/release-artifact.zip")
    doFirst {
        val args = mutableListOf(
            traceraArtifactsCli.get(), "manifest",
            "--type", "android_mapping",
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
        project.exec {
            commandLine(
                traceraArtifactsCli.get(), "upload",
                "--manifest", manifest.get().asFile.absolutePath,
                "--archive", archive.get().asFile.absolutePath,
                "--server-url", traceraServerUrl.get(),
            )
            environment("TRACERA_SYMBOL_KEY", traceraSymbolKey.get())
        }
    }
}

tasks.register<Exec>("uploadTraceraReleaseNativeSymbols") {
    val symbols = providers.environmentVariable("TRACERA_ANDROID_NATIVE_SYMBOLS_DIR")
    val manifest = layout.buildDirectory.file("tracera/release-native-manifest.json")
    val archive = layout.buildDirectory.file("tracera/release-native-artifact.zip")
    doFirst {
        commandLine(
            traceraArtifactsCli.get(), "manifest",
            "--type", "android_native_symbols",
            "--input", symbols.get(),
            "--application-id", traceraApplicationId.get(),
            "--application-version", traceraApplicationVersion.get(),
            "--build-number", traceraBuildNumber.get(),
            "--output", manifest.get().asFile.absolutePath,
            "--archive", archive.get().asFile.absolutePath,
        )
    }
    doLast {
        project.exec {
            commandLine(
                traceraArtifactsCli.get(), "upload",
                "--manifest", manifest.get().asFile.absolutePath,
                "--archive", archive.get().asFile.absolutePath,
                "--server-url", traceraServerUrl.get(),
            )
            environment("TRACERA_SYMBOL_KEY", traceraSymbolKey.get())
        }
    }
}

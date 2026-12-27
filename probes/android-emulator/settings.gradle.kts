pluginManagement {
    repositories {
        if (System.getenv("TRACERA_USE_CHINA_MAVEN_MIRRORS") == "1") {
            maven("https://maven.aliyun.com/repository/gradle-plugin")
            maven("https://maven.aliyun.com/repository/google")
            maven("https://maven.aliyun.com/repository/public")
        }
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    val agpVersion = providers.gradleProperty("tracera.agp.version").orElse("8.9.1").get()
    val kotlinVersion = providers.gradleProperty("tracera.kotlin.version").orElse("2.1.20").get()
    resolutionStrategy.eachPlugin {
        when (requested.id.id) {
            "com.android.application" -> useVersion(agpVersion)
            "org.jetbrains.kotlin.android" -> useVersion(kotlinVersion)
        }
    }
}

val traceraSdkVersion = file("../../VERSION").readText().trim()

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        // Resolve io.tracera strictly from local candidate-repository / built artifacts without touching remote Maven
        exclusiveContent {
            forRepositories(
                maven { url = uri("../../native/android/tracera-android/build/candidate-repository") },
                maven { url = uri("../../.artifacts/native/$traceraSdkVersion/android/maven") },
            )
            filter {
                includeGroup("io.tracera")
            }
        }
        if (System.getenv("TRACERA_USE_CHINA_MAVEN_MIRRORS") == "1") {
            maven("https://maven.aliyun.com/repository/google")
            maven("https://maven.aliyun.com/repository/public")
        }
        google()
        mavenCentral()
    }
}

rootProject.name = "tracera-android-live-probe"
include(":app")

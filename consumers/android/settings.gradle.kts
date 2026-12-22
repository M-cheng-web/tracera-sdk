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
            "org.jetbrains.kotlin.plugin.compose" -> useVersion(kotlinVersion)
        }
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        if (System.getenv("TRACERA_USE_CHINA_MAVEN_MIRRORS") == "1") {
            maven("https://maven.aliyun.com/repository/google")
            maven("https://maven.aliyun.com/repository/public")
        }
        google()
        mavenCentral()
        maven { url = uri("../../native/android/tracera-android/build/candidate-repository") }
    }
}
rootProject.name = "tracera-android-consumer"
include(":app")
include(":core-app")

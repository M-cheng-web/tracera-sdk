plugins {
    id("com.android.library")
    kotlin("android")
    kotlin("plugin.compose")
    id("maven-publish")
}

group = "io.tracera"
version = "1.0.0"

android {
    namespace = "io.tracera.sdk"
    compileSdk = 35
    defaultConfig {
        minSdk = 23
        consumerProguardFiles("consumer-rules.pro")
        buildConfigField("String", "TRACERA_SDK_VERSION", "\"1.0.0\"")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        externalNativeBuild {
            cmake {
                cppFlags += listOf("-std=c++17", "-fvisibility=hidden")
                arguments += listOf("-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON")
            }
        }
    }
    packaging {
        // Store native libraries uncompressed & page-aligned for Android 15+ 16KB devices
        jniLibs {
            useLegacyPackaging = false
        }
    }
    buildFeatures { buildConfig = true; compose = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    publishing { singleVariant("release") { withSourcesJar() } }
    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            all { test ->
                if (System.getenv("TRACERA_USE_CHINA_MAVEN_MIRRORS") == "1") {
                    test.systemProperty(
                        "robolectric.dependency.repo.url",
                        "https://maven.aliyun.com/repository/public",
                    )
                }
            }
        }
    }
    sourceSets["main"].java.srcDir("../common/src/main/kotlin")
    externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt"); version = "3.22.1" } }
    ndkVersion = "28.0.13004108"
}

dependencies {
    compileOnly("com.squareup.okhttp3:okhttp:4.12.0")
    compileOnly("androidx.fragment:fragment-ktx:1.8.5")
    compileOnly("androidx.compose.runtime:runtime:1.7.8")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.14.1")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("androidx.fragment:fragment-ktx:1.8.5")
    testImplementation("androidx.compose.runtime:runtime:1.7.8")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:core-ktx:1.6.1")
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                groupId = "io.tracera"
                artifactId = "tracera-android"
                version = project.version.toString()
                pom {
                    name.set("Tracera Android SDK")
                    description.set("Native Android telemetry SDK with durable delivery")
                    licenses { license { name.set("Apache-2.0") } }
                }
            }
        }
        repositories { maven { name = "localCandidate"; url = uri(layout.buildDirectory.dir("candidate-repository")) } }
    }
}

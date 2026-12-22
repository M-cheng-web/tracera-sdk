plugins { kotlin("jvm") }

dependencies { implementation("org.json:json:20240303") }

kotlin { jvmToolchain(17) }

sourceSets.main {
    kotlin.srcDir("../common/src/main/kotlin")
}

tasks.register<JavaExec>("runConformance") {
    classpath = sourceSets.main.get().runtimeClasspath
    mainClass.set("io.tracera.conformance.MainKt")
    args(rootProject.projectDir.resolve("../..").canonicalPath)
}

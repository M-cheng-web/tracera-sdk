package io.tracera.conformance

import io.tracera.protocol.ProtocolValidator
import org.json.JSONObject
import java.io.File

fun main(arguments: Array<String>) {
    val root = File(arguments.firstOrNull() ?: ".")
    val fixtures = File(root, "protocol/fixtures")
    val failures = mutableListOf<String>()
    var passed = 0
    File(fixtures, "valid").listFiles { file -> file.extension == "json" }.orEmpty().sortedBy { it.name }.forEach { file ->
        runCatching { ProtocolValidator.validateCollect(file.readText()) }
            .onSuccess { passed += 1 }
            .onFailure { failures += "valid/${file.name}: ${it.message}" }
    }
    File(fixtures, "invalid").listFiles { file -> file.extension == "json" }.orEmpty().sortedBy { it.name }.forEach { file ->
        if (runCatching { ProtocolValidator.validateCollect(file.readText()) }.isSuccess) failures += "invalid/${file.name}: accepted" else passed += 1
    }
    val requested = listOf("event-app-start", "event-screen-view")
    File(fixtures, "receipt/valid").listFiles { file -> file.extension == "json" }.orEmpty().forEach { file ->
        runCatching {
            ProtocolValidator.validateDurableCollectSuccessEnvelope(file.readText(), "batch-native-1", requested)
        }.onSuccess { passed += 1 }.onFailure { failures += "receipt/valid/${file.name}: ${it.message}" }
    }
    File(fixtures, "receipt/invalid").listFiles { file -> file.extension == "json" }.orEmpty().forEach { file ->
        val accepted = runCatching {
            ProtocolValidator.validateDurableCollectSuccessEnvelope(file.readText(), "batch-native-1", requested)
        }.isSuccess
        if (accepted) failures += "receipt/invalid/${file.name}: accepted" else passed += 1
    }
    println(JSONObject(mapOf("language" to "kotlin", "passed" to passed, "failed" to failures.size, "failures" to failures)).toString())
    check(failures.isEmpty())
}

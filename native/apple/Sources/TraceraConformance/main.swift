import Foundation
import Tracera

let root = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? FileManager.default.currentDirectoryPath)
let fixtures = root.appendingPathComponent("protocol/fixtures", isDirectory: true)
var failures: [String] = []
var passed = 0

func jsonFiles(_ directory: URL) -> [URL] {
    ((try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [])
        .filter { $0.pathExtension == "json" }
        .sorted { $0.lastPathComponent < $1.lastPathComponent }
}

for file in jsonFiles(fixtures.appendingPathComponent("valid")) {
    do {
        try TraceraProtocolValidator.validateCollect(data: Data(contentsOf: file))
        passed += 1
    } catch {
        failures.append("valid/\(file.lastPathComponent): \(error)")
    }
}

for file in jsonFiles(fixtures.appendingPathComponent("invalid")) {
    do {
        try TraceraProtocolValidator.validateCollect(data: Data(contentsOf: file))
        failures.append("invalid/\(file.lastPathComponent): accepted")
    } catch {
        passed += 1
    }
}

let requested = ["event-app-start", "event-screen-view"]
for file in jsonFiles(fixtures.appendingPathComponent("receipt/valid")) {
    do {
        _ = try TraceraProtocolValidator.validateDurableCollectSuccessEnvelope(data: Data(contentsOf: file), expectedBatchId: "batch-native-1", requestedEventIds: requested)
        passed += 1
    } catch {
        failures.append("receipt/valid/\(file.lastPathComponent): \(error)")
    }
}

for file in jsonFiles(fixtures.appendingPathComponent("receipt/invalid")) {
    do {
        _ = try TraceraProtocolValidator.validateDurableCollectSuccessEnvelope(data: Data(contentsOf: file), expectedBatchId: "batch-native-1", requestedEventIds: requested)
        failures.append("receipt/invalid/\(file.lastPathComponent): accepted")
    } catch {
        passed += 1
    }
}

let output: [String: Any] = ["language": "swift", "passed": passed, "failed": failures.count, "failures": failures]
let encoded = try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys])
print(String(decoding: encoded, as: UTF8.self))
if !failures.isEmpty { exit(1) }

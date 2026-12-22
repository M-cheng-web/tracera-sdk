// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TraceraObjectiveCConsumer",
    platforms: [.macOS(.v12)],
    dependencies: [.package(path: "../../native/apple")],
    targets: [
        .executableTarget(
            name: "TraceraObjectiveCConsumer",
            dependencies: [.product(name: "Tracera", package: "apple")],
            path: ".",
            exclude: ["Package.swift"]
        ),
    ]
)

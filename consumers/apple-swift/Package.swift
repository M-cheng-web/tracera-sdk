// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TraceraSwiftConsumer",
    platforms: [.macOS(.v12)],
    dependencies: [.package(path: "../../native/apple")],
    targets: [.executableTarget(name: "Consumer", dependencies: [.product(name: "Tracera", package: "apple")])]
)

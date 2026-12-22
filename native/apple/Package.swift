// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "Tracera",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "Tracera", targets: ["Tracera"]),
        .executable(name: "tracera-apple-conformance", targets: ["TraceraConformance"]),
    ],
    targets: [
        .target(
            name: "CTraceraCrash",
            publicHeadersPath: "include",
            cSettings: [
                .define("_DARWIN_C_SOURCE"),
                .define("KSCRASH_NAMESPACE", to: "_Tracera"),
                .headerSearchPath("KSCrash/include"),
            ],
            linkerSettings: [.linkedLibrary("z")]
        ),
        .target(
            name: "Tracera",
            dependencies: ["CTraceraCrash"],
            resources: [.copy("PrivacyInfo.xcprivacy")],
            linkerSettings: [.linkedLibrary("sqlite3")]
        ),
        .executableTarget(name: "TraceraConformance", dependencies: ["Tracera"]),
        .testTarget(name: "TraceraTests", dependencies: ["Tracera"]),
    ]
)

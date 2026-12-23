Pod::Spec.new do |spec|
  spec.name = "Tracera"
  spec.version = "1.0.0"
  spec.summary = "Tracera 原生 Apple 遥测 SDK"
  spec.homepage = "https://github.com/M-cheng-web/tracera-sdk"
  spec.license = { :type => "Apache-2.0", :file => "../../LICENSE" }
  spec.author = "Tracera"
  spec.source = { :git => "https://github.com/M-cheng-web/tracera-sdk.git", :tag => "v#{spec.version}" }
  spec.ios.deployment_target = "15.0"
  spec.osx.deployment_target = "12.0"
  spec.swift_version = "5.9"
  spec.source_files = "Sources/Tracera/**/*.swift", "Sources/CTraceraCrash/**/*.{c,h,m}"
  spec.public_header_files = "Sources/CTraceraCrash/include/*.h"
  spec.private_header_files = "Sources/CTraceraCrash/TraceraCrashInternal.h", "Sources/CTraceraCrash/KSCrash/include/**/*.h"
  spec.preserve_paths = ["NOTICE", "LICENSE-APSL-2.0"]
  spec.resource_bundles = { "TraceraPrivacy" => ["Sources/Tracera/PrivacyInfo.xcprivacy"] }
  spec.libraries = "sqlite3", "z"
  spec.pod_target_xcconfig = {
    "DEFINES_MODULE" => "YES",
    "GCC_PREPROCESSOR_DEFINITIONS" => "$(inherited) _DARWIN_C_SOURCE=1 KSCRASH_NAMESPACE=_Tracera",
    "HEADER_SEARCH_PATHS" => '"$(inherited)" "${PODS_TARGET_SRCROOT}/Sources/CTraceraCrash/include" "${PODS_TARGET_SRCROOT}/Sources/CTraceraCrash/KSCrash/include"'
  }
end

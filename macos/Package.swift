// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "NoPearMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(name: "NoPearCoreMac", targets: ["NoPearCoreMac"]),
        .executable(name: "NoPearMac", targets: ["NoPearMac"])
    ],
    targets: [
        .target(
            name: "NoPearCoreMac",
            resources: [
                .copy("Resources/nopear-core-jsc.js")
            ]
        ),
        .executableTarget(
            name: "NoPearMac",
            dependencies: ["NoPearCoreMac"]
        ),
        .testTarget(
            name: "NoPearMacTests",
            dependencies: ["NoPearCoreMac"]
        )
    ]
)

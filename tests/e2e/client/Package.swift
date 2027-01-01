// swift-tools-version: 6.0
import PackageDescription

// A headless client for the end to end tests: the Mac app's own connection code
// (linked from mac/Foo), with libghostty-vt as the terminal. Built in the Swift
// container by ../run.sh, which passes libghostty-vt's include and lib paths.
let v5: [SwiftSetting] = [.swiftLanguageMode(.v5)]
let package = Package(
    name: "e2eclient",
    dependencies: [
        .package(name: "FooCore", path: "../../../mac/FooCore"),
        .package(url: "https://github.com/apple/swift-protobuf.git", exact: "1.44.0"),
    ],
    targets: [
        .target(name: "CVt", linkerSettings: [.linkedLibrary("ghostty-vt")]),
        .executableTarget(
            name: "e2eclient",
            dependencies: ["CVt", "FooCore", .product(name: "SwiftProtobuf", package: "swift-protobuf")],
            swiftSettings: v5),
        .executableTarget(name: "askpass", swiftSettings: v5),
    ]
)

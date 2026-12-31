// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "FooCore",
    platforms: [.macOS(.v14)],
    products: [.library(name: "FooCore", targets: ["FooCore"])],
    dependencies: [
        .package(url: "https://github.com/apple/swift-protobuf.git", exact: "1.44.0"),
        .package(url: "https://github.com/facebook/zstd.git", exact: "1.5.7"),
    ],
    targets: [
        .target(
            name: "FooCore",
            dependencies: [
                .product(name: "SwiftProtobuf", package: "swift-protobuf"),
                .product(name: "libzstd", package: "zstd"),
            ],
            exclude: ["Generated/foo.proto.snapshot"]
        ),
        .executableTarget(
            name: "FooCoreBench",
            dependencies: ["FooCore", .product(name: "SwiftProtobuf", package: "swift-protobuf")]
        ),
        .testTarget(
            name: "FooCoreTests",
            dependencies: ["FooCore", .product(name: "SwiftProtobuf", package: "swift-protobuf")]
        ),
    ]
)

# Third-party code linked into FooCore

The app must ship these licence texts.

| Dependency | Version | Licence |
|---|---|---|
| [swift-protobuf](https://github.com/apple/swift-protobuf) | 1.44.0 | Apache-2.0 with Runtime Library Exception |
| [zstd](https://github.com/facebook/zstd) | 1.5.7 | BSD-3-Clause (dual-licensed with GPL-2.0; Foo uses it under BSD) |

`scripts/generate-proto.sh` also downloads protoc (BSD-3-Clause) to generate code.
It is not linked or shipped.

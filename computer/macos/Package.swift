// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "BitterComputer",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "Computer"),
        .executableTarget(name: "BitterComputer", dependencies: ["Computer"], path: "Sources/App"),
        .testTarget(name: "ComputerTests", dependencies: ["Computer"]),
    ]
)

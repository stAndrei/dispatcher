// Exercise the actual macOS launcher in separate processes without AppKit.
import Foundation

@main
struct Desktop {
    @MainActor static func main() async throws {
        let server = try DispatcherServer(
            data: URL(fileURLWithPath: CommandLine.arguments[1]),
            binary: URL(fileURLWithPath: CommandLine.arguments[2]),
            defaults: nil)
        let url = try await server.waitUntilReady()
        FileHandle.standardOutput.write(Data("\(url.absoluteString)\n".utf8))
        withExtendedLifetime(server) { _ = readLine() }
    }
}

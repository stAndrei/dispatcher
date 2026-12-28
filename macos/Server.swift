import Darwin
import Foundation

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}

// The window only talks to the process it started from this app bundle.
@MainActor
final class DispatcherServer {
    private let child = Process()
    private let lock: URL
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    private var instance: String?
    let home: URL

    private struct Health: Decodable {
        let app: String
        let pid: Int32
    }

    // Probe before starting the child. A busy port belongs to another process.
    // The PID check after launch also covers a race between probe and bind.
    private static func availablePort(_ port: UInt16) -> UInt16? {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var address = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        address.sin_len = UInt8(length)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = INADDR_LOOPBACK.bigEndian
        let ok = withUnsafeMutablePointer(to: &address) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketAddress in
                bind(fd, socketAddress, length) == 0 && getsockname(fd, socketAddress, &length) == 0
            }
        }
        return ok ? UInt16(bigEndian: address.sin_port) : nil
    }

    init() throws {
        let files = FileManager.default
        let data = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                 appropriateFor: nil, create: true)
            .appendingPathComponent("Dispatcher", isDirectory: true)
        try files.createDirectory(at: data, withIntermediateDirectories: true,
                                  attributes: [.posixPermissions: 0o700])
        lock = data.appendingPathComponent("dispatcher.lock")
        let preferred = UserDefaults.standard.integer(forKey: "ServerPort")
        let initial = (1024...65535).contains(preferred) ? UInt16(preferred) : 8877
        guard let port = Self.availablePort(initial) ?? Self.availablePort(0),
              let url = URL(string: "http://127.0.0.1:\(port)/") else {
            throw URLError(.cannotConnectToHost)
        }
        home = url
        guard let binary = Bundle.main.url(forAuxiliaryExecutable: "dispatcher") else {
            throw CocoaError(.fileNoSuchFile)
        }
        child.executableURL = binary
        child.currentDirectoryURL = data
        var env = ProcessInfo.processInfo.environment
        env["DISPATCHER_PORT"] = String(port)
        env["DISPATCHER_DATA"] = data.path
        child.environment = env
        try child.run()
    }

    func waitUntilReady() async throws {
        var request = URLRequest(url: home.appendingPathComponent("health"), timeoutInterval: 1)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("local", forHTTPHeaderField: "X-Dispatcher")
        for _ in 0..<80 {
            guard child.isRunning else { throw URLError(.cannotConnectToHost) }
            do {
                let (data, response) = try await session.data(for: request)
                let health = try JSONDecoder().decode(Health.self, from: data)
                guard (response as? HTTPURLResponse)?.statusCode == 200,
                      health.app == "dispatcher", health.pid == child.processIdentifier,
                      child.isRunning else { throw URLError(.badServerResponse) }
                let value = try String(contentsOf: lock, encoding: .utf8)
                guard value.count == 32, value.allSatisfy(\.isHexDigit) else {
                    throw URLError(.badServerResponse)
                }
                instance = value
                UserDefaults.standard.set(home.port, forKey: "ServerPort")
                return
            } catch let error as URLError where error.code == .cannotConnectToHost {
                try await Task.sleep(for: .milliseconds(100))
            }
        }
        throw URLError(.timedOut)
    }

    func cancelStartup() {
        if instance == nil && child.isRunning { child.terminate() }
    }

    func shutdown() async throws -> String? {
        guard child.isRunning, let instance else { return nil }
        guard try String(contentsOf: lock, encoding: .utf8) == instance else {
            throw URLError(.badServerResponse)
        }
        var request = URLRequest(url: home.appendingPathComponent("api/desktop/shutdown"), timeoutInterval: 4)
        request.httpMethod = "POST"
        request.setValue("local", forHTTPHeaderField: "X-Dispatcher")
        request.setValue(instance, forHTTPHeaderField: "X-Dispatcher-Instance")
        do {
            let (data, response) = try await session.data(for: request)
            switch (response as? HTTPURLResponse)?.statusCode {
            case 204:
                // Let the old process release its journal before Sparkle restarts the app.
                for _ in 0..<80 where child.isRunning {
                    try await Task.sleep(for: .milliseconds(50))
                }
                guard !child.isRunning else { throw URLError(.timedOut) }
                return nil
            case 409: return String(decoding: data, as: UTF8.self)
            default: throw URLError(.badServerResponse)
            }
        } catch where !child.isRunning {
            return nil
        }
    }
}

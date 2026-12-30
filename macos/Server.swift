import Darwin
import Foundation

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}

// The UI and the CLI have independent lifetimes. Only the window owns this
// descriptor. It is closed automatically on exit and never inherited by a child.
@MainActor
final class DispatcherServer {
    private let window: FileHandle
    private let data: URL
    private let binary: URL
    private let defaults: UserDefaults?
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    private var child: Process?
    private(set) var home: URL?

    private struct Identity: Decodable, Equatable {
        let app: String
        let pid: Int32
        let port: UInt16
        let instance: String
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

    convenience init() throws {
        let data = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: true)
            .appendingPathComponent("Dispatcher", isDirectory: true)
        guard let binary = Bundle.main.url(forAuxiliaryExecutable: "dispatcher") else {
            throw CocoaError(.fileNoSuchFile)
        }
        try self.init(data: data, binary: binary, defaults: .standard)
    }

    init(data: URL, binary: URL, defaults: UserDefaults?) throws {
        self.data = data
        self.binary = binary
        self.defaults = defaults
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true,
                                               attributes: [.posixPermissions: 0o700])
        let fd = open(data.appendingPathComponent("dispatcher.window").path,
                      O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
        window = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    private func launch() throws {
        let preferred = defaults?.integer(forKey: "ServerPort") ?? 0
        let initial = (1024...65535).contains(preferred) ? UInt16(preferred) : 8877
        guard let port = Self.availablePort(initial) ?? Self.availablePort(0) else {
            throw URLError(.cannotConnectToHost)
        }
        let process = Process()
        process.executableURL = binary
        process.arguments = ["--desktop"]
        process.currentDirectoryURL = data
        var env = ProcessInfo.processInfo.environment
        env["DISPATCHER_PORT"] = String(port)
        env["DISPATCHER_DATA"] = data.path
        process.environment = env
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        child = process
    }

    // Ignore a stale record left after a clean exit or crash. Read only from
    // the actual locked descriptor, never from a remembered port alone.
    private func owner() throws -> Identity? {
        let fd = open(data.appendingPathComponent("dispatcher.lock").path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw CocoaError(.fileReadUnknown) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        if flock(fd, LOCK_SH | LOCK_NB) == 0 { return nil }
        guard errno == EWOULDBLOCK, let bytes = try file.read(upToCount: 1024),
              let info = try? JSONDecoder().decode(Identity.self, from: bytes),
              info.app == "dispatcher", info.pid > 0, info.port >= 1024,
              info.instance.count == 32, info.instance.allSatisfy(\.isHexDigit) else {
            throw URLError(.cannotConnectToHost)
        }
        return info
    }

    func waitUntilReady() async throws -> URL {
        for _ in 0..<80 {
            // A draining server holds the shared lock through its final write.
            // Let it release the journal before starting a new one.
            if flock(window.fileDescriptor, LOCK_EX | LOCK_NB) == 0 {
                if let child, !child.isRunning { throw URLError(.cannotConnectToHost) }
                do {
                    if let info = try owner() {
                        if child == nil || child?.processIdentifier == info.pid {
                            return try await connect(to: info)
                        }
                    } else if child == nil {
                        try launch()
                    }
                } catch let error as URLError where error.code == .cannotConnectToHost {
                    // The server may still be loading the journal.
                }
            } else if errno != EWOULDBLOCK {
                throw CocoaError(.fileLocking)
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw URLError(.timedOut)
    }

    private func connect(to info: Identity) async throws -> URL {
        guard let url = URL(string: "http://127.0.0.1:\(info.port)/") else {
            throw URLError(.badURL)
        }
        var request = URLRequest(url: url.appendingPathComponent("api/desktop/identity"), timeoutInterval: 1)
        request.httpMethod = "POST"
        request.setValue("local", forHTTPHeaderField: "X-Dispatcher")
        let (bytes, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              try JSONDecoder().decode(Identity.self, from: bytes) == info,
              try owner() == info else {
            throw URLError(.badServerResponse)
        }
        home = url
        defaults?.set(url.port, forKey: "ServerPort")
        return url
    }
}

import Darwin
import Foundation
import Security

@MainActor
final class DesktopServices {
    static let origin = URL(string: "http://127.0.0.1:38596/")!

    private let resources: URL
    private let workingDirectory: URL
    private let privateDirectory: URL
    private let cacheDirectory: URL
    private let node: URL
    private let python: URL
    private let onFailure: (Error) -> Void
    private var music: Process?
    private var site: Process?
    private var musicInput: Pipe?
    private var listener: FileHandle?
    private var runID: UUID?

    init(resources: URL, onFailure: @escaping (Error) -> Void) throws {
        let manager = FileManager.default
        let applicationSupport = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                 appropriateFor: nil, create: true)
        let caches = try manager.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let support = applicationSupport.appendingPathComponent("UtaLoop", isDirectory: true)
        workingDirectory = support
        privateDirectory = support.appendingPathComponent("private", isDirectory: true)
        cacheDirectory = caches.appendingPathComponent("UtaLoop/audio", isDirectory: true)
        self.resources = resources
        let helpers = resources.deletingLastPathComponent().appendingPathComponent("Helpers", isDirectory: true)
        node = helpers.appendingPathComponent("node")
        python = helpers.appendingPathComponent("python3.12")
        self.onFailure = onFailure
    }

    func start() async throws {
        try FileManager.default.createDirectory(at: privateDirectory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try? FileManager.default.createDirectory(at: cacheDirectory, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        let generation = UUID()
        runID = generation
        let serverSocket = try makeListener()
        listener = serverSocket
        let token = try bridgeToken()
        let input = Pipe()
        musicInput = input
        let parent = String(ProcessInfo.processInfo.processIdentifier)
        let musicProcess = makeProcess(node, args: [
            "--no-global-search-paths", resources.appendingPathComponent("services/netease/server.cjs").path,
        ],
            input: input, environment: [
                "UTALOOP_DESKTOP_ROOT": resources.deletingLastPathComponent().deletingLastPathComponent().path,
                "UTALOOP_DESKTOP_PRIVATE": privateDirectory.path,
                "UTALOOP_DESKTOP_CACHE": cacheDirectory.path,
                "UTALOOP_DESKTOP_TOKEN": token,
            ])
        music = musicProcess
        let message = try await launch(musicProcess, name: "音乐服务", prefix: "UTALOOP_MUSIC_READY ", generation: generation)
        guard let port = UInt16(message), port > 0 else { throw DesktopError("音乐服务返回了无效的端口。") }
        guard runID == generation else { throw CancellationError() }

        let ca = resources.appendingPathComponent("runtime/python/lib/python3.12/site-packages/certifi/cacert.pem")
        let siteProcess = makeProcess(python, args: ["-B", "-s", resources.appendingPathComponent("serve_desktop.py").path],
            input: serverSocket, environment: [
                "PYTHONHOME": resources.appendingPathComponent("runtime/python").path,
                "SSL_CERT_FILE": ca.path,
                "UTALOOP_DESKTOP_TOKEN": token,
                "UTALOOP_DESKTOP_MUSIC_PORT": String(port),
                "UTALOOP_DESKTOP_PID": parent,
            ])
        site = siteProcess
        _ = try await launch(siteProcess, name: "本地页面服务", prefix: "UTALOOP_SITE_READY", generation: generation)
        guard runID == generation, musicProcess.isRunning, siteProcess.isRunning else {
            throw DesktopError("本机服务在启动时退出。")
        }
    }

    func stop() {
        runID = nil
        try? musicInput?.fileHandleForWriting.close()
        musicInput = nil
        for process in [site, music].compactMap({ $0 }) where process.isRunning {
            process.terminate()
        }
        site = nil
        music = nil
        try? listener?.close()
        listener = nil
    }

    private func makeProcess(_ executable: URL, args: [String], input: Any, environment: [String: String]) -> Process {
        let process = Process()
        process.executableURL = executable
        process.arguments = args
        process.currentDirectoryURL = workingDirectory
        // Keep proxy settings available. Drop interpreter injection settings inherited from the build shell.
        var variables = ProcessInfo.processInfo.environment.filter {
            !$0.key.hasPrefix("PYTHON") && !$0.key.hasPrefix("DYLD_") &&
            !["NODE_OPTIONS", "NODE_PATH", "SSL_CERT_FILE", "SSL_CERT_DIR"].contains($0.key)
        }
        variables.merge(environment) { _, given in given }
        process.environment = variables
        process.standardInput = input
        return process
    }

    private func launch(_ process: Process, name: String, prefix: String, generation: UUID) async throws -> String {
        let output = Pipe()
        let lines = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(8))
        process.standardOutput = output
        let reader = output.fileHandleForReading
        let decoder = OutputLines(prefix: prefix, continuation: lines.continuation)
        reader.readabilityHandler = { handle in decoder.receive(handle) }
        process.terminationHandler = { [weak self] _ in
            lines.continuation.finish()
            Task { @MainActor in
                guard let self, self.runID == generation else { return }
                self.onFailure(DesktopError(name + "已退出。"))
            }
        }
        do {
            try process.run()
        } catch {
            reader.readabilityHandler = nil
            throw DesktopError("无法启动" + name + "。" + error.localizedDescription)
        }
        return try await withThrowingTaskGroup(of: String.self) { group in
            group.addTask {
                for await line in lines.stream { return line }
                throw DesktopError(name + "未能启动。")
            }
            group.addTask {
                try await Task.sleep(for: .seconds(15))
                throw DesktopError(name + "启动超时。")
            }
            defer { group.cancelAll() }
            return try await group.next() ?? ""
        }
    }

    private func makeListener() throws -> FileHandle {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw DesktopError("无法创建本机监听端口。") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        guard fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 else { throw DesktopError("无法配置本机监听端口。") }
        var reuse: CInt = 1
        // Permit restart after TIME_WAIT. Without SO_REUSEPORT, this listener also
        // reserves the origin while the web view or service is shutting down.
        guard setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<CInt>.size)) == 0 else {
            throw DesktopError("无法配置本机监听端口。")
        }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = in_port_t(Self.origin.port!).bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let size = socklen_t(MemoryLayout<sockaddr_in>.size)
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, size) }
        }
        guard result == 0, Darwin.listen(fd, 32) == 0 else {
            throw DesktopError("本地端口 38596 无法使用。请关闭另一份 UtaLoop 后重试。")
        }
        return handle
    }

    private func bridgeToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = bytes.withUnsafeMutableBytes { buffer in
            SecRandomCopyBytes(kSecRandomDefault, buffer.count, buffer.baseAddress!)
        }
        guard status == errSecSuccess else { throw DesktopError("无法初始化本机音乐服务。") }
        return bytes.map { String(format: "%02x", Int($0)) }.joined()
    }
}

struct DesktopError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private final class OutputLines: @unchecked Sendable {
    private let prefix: String
    private let continuation: AsyncStream<String>.Continuation
    private let lock = NSLock()
    private var buffer = Data()

    init(prefix: String, continuation: AsyncStream<String>.Continuation) {
        self.prefix = prefix
        self.continuation = continuation
    }

    func receive(_ handle: FileHandle) {
        lock.lock()
        defer { lock.unlock() }
        let data = handle.availableData
        if data.isEmpty {
            handle.readabilityHandler = nil
            continuation.finish()
            return
        }
        buffer.append(data)
        while let newline = buffer.firstIndex(of: 10) {
            let line = String(decoding: buffer[..<newline], as: UTF8.self)
            buffer.removeSubrange(...newline)
            if line.hasPrefix(prefix) {
                continuation.yield(String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }
        if buffer.count > 8192 { buffer.removeAll(keepingCapacity: true) }
    }
}

import Foundation
#if os(Linux)
import Glibc
#else
import Darwin
#endif

public struct CommandSpec {
    public let executable: String
    public let arguments: [String]
    public let workingDirectory: URL?
    public let environment: [String: String]?
    public let timeout: TimeInterval
    public let maxOutputBytes: Int

    public init(executable: String, arguments: [String], workingDirectory: URL? = nil,
                environment: [String: String]? = nil, timeout: TimeInterval = 5,
                maxOutputBytes: Int = 8192) {
        self.executable = executable
        self.arguments = arguments
        self.workingDirectory = workingDirectory
        self.environment = environment
        self.timeout = timeout
        self.maxOutputBytes = max(1024, min(64000, maxOutputBytes))
    }
}

public struct CommandResult {
    public let exitCode: Int32?
    public let timedOut: Bool
    public let output: String
    public let startError: String?

    public init(exitCode: Int32?, timedOut: Bool, output: String = "", startError: String? = nil) {
        self.exitCode = exitCode
        self.timedOut = timedOut
        self.output = output
        self.startError = startError
    }

    public var succeeded: Bool { !timedOut && startError == nil && exitCode == 0 }
    public var outcomeLabel: String {
        if timedOut { return "UNKNOWN: timed out (do not replay an uncertain mutation)" }
        if let startError { return "Could not start: \(startError)" }
        if let exitCode { return exitCode == 0 ? "Command completed" : "Command exited \(exitCode)" }
        return "UNKNOWN: no process outcome"
    }
}

public protocol CommandRunning {
    func run(_ spec: CommandSpec) -> CommandResult
}

public struct SystemProcessRunner: CommandRunning {
    public init() {}

    public func run(_ spec: CommandSpec) -> CommandResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: spec.executable)
        process.arguments = spec.arguments
        process.currentDirectoryURL = spec.workingDirectory
        if let environment = spec.environment { process.environment = environment }

        let pipe = Pipe()
        let reader = pipe.fileHandleForReading
        let writer = pipe.fileHandleForWriting
        defer { try? reader.close(); try? writer.close() }
        let fd = reader.fileDescriptor
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) >= 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
              fcntl(writer.fileDescriptor, F_SETFD, FD_CLOEXEC) == 0 else {
            return CommandResult(exitCode: nil, timedOut: false, startError: "Cannot configure output capture")
        }
        process.standardOutput = writer
        process.standardError = writer
        let completed = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in completed.signal() }
        let timeout = spec.timeout.isFinite ? min(120, max(0.05, spec.timeout)) : 5
        let deadline = DispatchTime.now() + timeout
        do { try process.run() }
        catch { return CommandResult(exitCode: nil, timedOut: false, startError: "Process launch failed") }
        try? writer.close()

        var output = Data()
        var scratch = [UInt8](repeating: 0, count: 8192)
        func drainAvailable() {
            for _ in 0..<32 {
                let count = scratch.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { return }
                let keep = min(count, spec.maxOutputBytes - output.count)
                if keep > 0 { output.append(contentsOf: scratch.prefix(keep)) }
            }
        }

        while true {
            drainAvailable()
            if !process.isRunning { break }
            let now = DispatchTime.now()
            if now >= deadline {
                // Stop only the child observation, never the observed service.
                if process.isRunning { process.terminate() }
                return CommandResult(exitCode: nil, timedOut: true)
            }
            if completed.wait(timeout: min(deadline, now + .milliseconds(10))) == .success { break }
        }
        // A descendant can retain the pipe; use only bytes already available.
        drainAvailable()
        return CommandResult(exitCode: process.terminationStatus, timedOut: false,
                             output: String(decoding: output, as: UTF8.self))
    }
}

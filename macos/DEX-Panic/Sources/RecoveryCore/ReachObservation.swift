import Foundation
#if os(Linux)
import Glibc
#else
import Darwin
#endif

public enum ReachLink: Equatable {
    case registered, transportOnly, disconnected, unverified
    public var label: String {
        switch self {
        case .registered: return "CONNECTED (gateway acknowledged)"
        case .transportOnly: return "TRANSPORT OPEN (registration unverified)"
        case .disconnected: return "DISCONNECTED (node reported)"
        case .unverified: return "NOT VERIFIED (no fresh proof)"
        }
    }
}

/// Only allowlisted, share-safe evidence. Never export a gateway address or file contents.
public struct ReachObservation {
    public let connection: ReachLink
    public let heartbeatAt: Date?
    public let registeredAt: Date?
    public let ownerPolicy: String
    public let checkedAt: Date?
    public static let unknown = Self(connection: .unverified, heartbeatAt: nil,
                                     registeredAt: nil, ownerPolicy: "NOT VERIFIED", checkedAt: nil)

    private struct Runtime: Decodable {
        let pid: Int32
        let connected: Bool
        let updatedAt: String
        let registeredAt: String?
    }
    private struct Policy: Decodable {
        let version: Int
        let mode: String
        let until: String?
        let revertTo: String?
    }
    private static func date(_ s: String) -> Date? {
        let clock = ISO8601DateFormatter()
        clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let parsed = clock.date(from: s) { return parsed }
        clock.formatOptions = [.withInternetDateTime]
        return clock.date(from: s)
    }

    public static func evaluate(runtime: Data?, policy: Data?, now: Date = Date(),
                                isAlive: (Int32) -> Bool) -> Self {
        let decoder = JSONDecoder()
        let parsedPolicy = policy.flatMap { try? decoder.decode(Policy.self, from: $0) }
        let access: String
        if let parsedPolicy, parsedPolicy.version == 3 {
            let effective: String
            if let limit = parsedPolicy.until {
                if let end = date(limit) {
                    effective = end <= now ? (parsedPolicy.revertTo ?? "off") : parsedPolicy.mode
                } else {
                    effective = ""
                }
            } else {
                effective = parsedPolicy.mode
            }
            access = ["on": "ON", "read-only": "READ-ONLY", "off": "OFF VERIFIED"][effective] ?? "NOT VERIFIED"
        } else {
            access = "NOT VERIFIED"
        }
        guard let data = runtime, let info = try? decoder.decode(Runtime.self, from: data),
              let heartbeat = date(info.updatedAt), info.pid > 1, isAlive(info.pid),
              now.timeIntervalSince(heartbeat) >= -1, now.timeIntervalSince(heartbeat) <= 15 else {
            return Self(connection: .unverified, heartbeatAt: nil, registeredAt: nil,
                        ownerPolicy: access, checkedAt: now)
        }
        let acknowledged = info.registeredAt.flatMap(date).flatMap { $0 <= min(heartbeat, now) ? $0 : nil }
        let link: ReachLink = !info.connected ? .disconnected : acknowledged == nil ? .transportOnly : .registered
        return Self(connection: link, heartbeatAt: heartbeat, registeredAt: link == .registered ? acknowledged : nil,
                    ownerPolicy: access, checkedAt: now)
    }

    private static func privateFile(_ url: URL) -> Data? {
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { return nil }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG,
              info.st_uid == getuid(), (info.st_mode & 0o077) == 0, info.st_size > 0, info.st_size <= 64_000 else { return nil }
        guard let data = try? handle.read(upToCount: Int(info.st_size) + 1), data.count == Int(info.st_size) else { return nil }
        return data
    }

    public static func readLocalMacBook() -> Self {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let launchAgent = home.appendingPathComponent("Library/LaunchAgents/com.stinkyweasel.dex-reach.node.plist")
        guard let data = try? Data(contentsOf: launchAgent), data.count <= 64_000,
              let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any],
              let env = plist["EnvironmentVariables"] as? [String: String],
              let local = env["DEX_REACH_STATE_DIR"], let enrollment = env["DEX_REACH_ENV_FILE"] else { return .unknown }
        let state = URL(fileURLWithPath: local, isDirectory: true).standardizedFileURL
        let standard = home.appendingPathComponent(".dex-reach", isDirectory: true).standardizedFileURL
        let expectedEnrollment = state.appendingPathComponent("nodes/macbook-air.local.env")
        guard state.path == standard.path, URL(fileURLWithPath: enrollment).standardizedFileURL.path == expectedEnrollment.path else { return .unknown }
        let nodes = state.appendingPathComponent("nodes", isDirectory: true)
        guard nodes.resolvingSymlinksInPath().path == nodes.path else { return .unknown }
        return evaluate(runtime: privateFile(nodes.appendingPathComponent("macbook-air.local.runtime.json")),
                        policy: privateFile(nodes.appendingPathComponent("macbook-air.local.access.json")),
                        isAlive: { kill($0, 0) == 0 })
    }
}

/// Concurrent launchd observations are read-only; preserve service registration order.
public final class ParallelServiceProbes: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Int: ServiceProbe] = [:]
    public init() {}
    public func put(_ probe: ServiceProbe, at index: Int) {
        lock.lock(); defer { lock.unlock() }
        values[index] = probe
    }
    public var ordered: [ServiceProbe] {
        lock.lock(); defer { lock.unlock() }
        return values.sorted { $0.key < $1.key }.map(\.value)
    }
}

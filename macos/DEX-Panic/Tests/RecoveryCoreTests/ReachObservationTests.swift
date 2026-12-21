import Foundation
import XCTest
@testable import RecoveryCore

final class ReachObservationTests: XCTestCase {
    private let time = Date(timeIntervalSince1970: 1797000000)
    private func stamp(_ time: Date) -> String { ISO8601DateFormatter().string(from: time) }
    private func sample(_ data: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: data) }
    private func status(connected: Bool = true, ack: Date? = nil, clock: Date? = nil) -> Data {
        sample(["pid": 42, "connected": connected, "updatedAt": stamp(clock ?? time),
                "registeredAt": ack.map(stamp) as Any? ?? NSNull(),
                "gateway": "https://private.invalid"])
    }
    func testLiveAcknowledgementAndOwnerPolicyAreSeparate() {
        let link = ReachObservation.evaluate(runtime: status(ack: time.addingTimeInterval(-5)),
                                             policy: sample(["version":3,"mode":"off"]),
                                             now: time, isAlive: { $0 == 42 })
        XCTAssertEqual(link.connection, .registered)
        XCTAssertEqual(link.ownerPolicy, "OFF VERIFIED")
        XCTAssertNotNil(link.registeredAt)
    }
    func testOpenTransportDoesNotClaimReforged() {
        XCTAssertEqual(ReachObservation.evaluate(runtime: status(), policy: nil, now: time, isAlive: { _ in true }).connection, .transportOnly)
    }
    func testWrongFreshnessAndDeadProcessFailClosed() {
        for dt in [-16.0, 5.0] {
            XCTAssertEqual(ReachObservation.evaluate(runtime: status(ack: time, clock: time.addingTimeInterval(dt)),
                policy: nil, now: time, isAlive: { _ in true }).connection, .unverified)
        }
        XCTAssertEqual(ReachObservation.evaluate(runtime: status(ack: time), policy: nil, now: time, isAlive: { _ in false }).connection, .unverified)
    }
    func testKnownDisconnectDoesNotKeepReforgedTime() {
        let link = ReachObservation.evaluate(runtime: status(connected: false, ack: time), policy: nil, now: time, isAlive: { _ in true })
        XCTAssertEqual(link.connection, .disconnected)
        XCTAssertNil(link.registeredAt)
    }
    func testTimedAccessExpiresEvenWithoutHeartbeat() {
        let p = sample(["version":3,"mode":"on","until":stamp(time.addingTimeInterval(-1)),"revertTo":"read-only"])
        let link = ReachObservation.evaluate(runtime: nil, policy: p, now: time, isAlive: { _ in false })
        XCTAssertEqual(link.ownerPolicy, "READ-ONLY")
        XCTAssertEqual(link.connection, .unverified)
    }
    func testMalformedOwnerPolicyIsNotOn() {
        let p = sample(["version":3,"mode":"on","until":"invalid"])
        XCTAssertEqual(ReachObservation.evaluate(runtime: nil, policy: p, now: time,
                                                 isAlive: { _ in true }).ownerPolicy, "NOT VERIFIED")
    }
}

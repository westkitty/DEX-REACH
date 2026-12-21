import Foundation
import XCTest
@testable import RecoveryCore

final class ProcessRunnerTests: XCTestCase {
    func testReturnsFastExitAndMergedOutput() {
        let result = SystemProcessRunner().run(.init(executable: "/bin/sh", arguments: ["-c", "printf stdout; printf stderr >&2; exit 7"], timeout: 2))
        XCTAssertFalse(result.timedOut)
        XCTAssertEqual(result.exitCode, 7)
        XCTAssertEqual(result.output, "stdoutstderr")
    }
    func testDrainsBeyondRetentionCap() {
        let result = SystemProcessRunner().run(.init(executable: "/bin/sh", arguments: ["-c", "exec dd if=/dev/zero bs=4096 count=64 2>/dev/null"], timeout: 3, maxOutputBytes: 1024))
        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(result.output.utf8.count, 1024)
    }
    func testTimeoutDoesNotAddASecondOfGrace() {
        let started = ProcessInfo.processInfo.systemUptime
        let result = SystemProcessRunner().run(.init(executable: "/bin/sleep", arguments: ["3"], timeout: 0.15))
        XCTAssertTrue(result.timedOut)
        XCTAssertNil(result.exitCode)
        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - started, 1.1)
    }
    func testDoesNotWaitForDescendantToClosePipe() {
        let result = SystemProcessRunner().run(.init(executable: "/bin/sh", arguments: ["-c", "/bin/sleep 2 & printf done; exit 0"], timeout: 0.8))
        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(result.output, "done")
    }
}

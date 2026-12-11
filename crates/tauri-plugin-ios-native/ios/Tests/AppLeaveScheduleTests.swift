import Foundation
import XCTest
@testable import tauri_plugin_ios_native

final class AppLeaveScheduleTests: XCTestCase {
    func testExitsOnceInTheBackgroundAndTheDepartureSaveHasEnded() {
        var schedule = AppLeaveSchedule(requestedAt: 0)
        XCTAssertEqual(schedule.step(now: 0.1, inBackground: false, saving: false), .wait)
        XCTAssertEqual(schedule.step(now: 0.5, inBackground: true, saving: true), .wait)
        XCTAssertEqual(schedule.step(now: 0.9, inBackground: true, saving: true), .wait)
        XCTAssertEqual(schedule.step(now: 1.0, inBackground: true, saving: false), .exit)
    }

    func testDoesNotWaitLongerThanTheSaveLimitInTheBackground() {
        var schedule = AppLeaveSchedule(requestedAt: 0)
        XCTAssertEqual(schedule.step(now: 0.5, inBackground: true, saving: true), .wait)
        XCTAssertEqual(schedule.step(now: 0.5 + AppLeaveSchedule.saveLimit - 0.1, inBackground: true, saving: true), .wait)
        XCTAssertEqual(schedule.step(now: 0.5 + AppLeaveSchedule.saveLimit, inBackground: true, saving: true), .exit)
    }

    func testExitsInTheForegroundWhenTheAppNeverReachesTheBackground() {
        var schedule = AppLeaveSchedule(requestedAt: 10)
        XCTAssertEqual(schedule.step(now: 10 + AppLeaveSchedule.backgroundLimit - 0.1, inBackground: false, saving: false), .wait)
        XCTAssertEqual(schedule.step(now: 10 + AppLeaveSchedule.backgroundLimit, inBackground: false, saving: false), .exit)
    }

    func testStaysWhenTheUserReturnsBeforeTheDepartureEnds() {
        var schedule = AppLeaveSchedule(requestedAt: 0)
        XCTAssertEqual(schedule.step(now: 0.5, inBackground: true, saving: true), .wait)
        XCTAssertEqual(schedule.step(now: 0.8, inBackground: false, saving: true), .stay)
    }
}

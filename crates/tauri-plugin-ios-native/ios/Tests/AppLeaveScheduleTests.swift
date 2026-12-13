import Foundation
import XCTest
@testable import tauri_plugin_ios_native

final class AppLeaveScheduleTests: XCTestCase {
    func testExitsOnceInTheBackgroundAndTheDepartureSaveHasEnded() {
        var schedule = AppLeaveSchedule(requestedAt: 0)
        XCTAssertFalse(schedule.shouldExit(now: 0.1, inBackground: false, saving: false))
        XCTAssertFalse(schedule.shouldExit(now: 0.5, inBackground: true, saving: true))
        XCTAssertFalse(schedule.shouldExit(now: 0.9, inBackground: true, saving: true))
        XCTAssertTrue(schedule.shouldExit(now: 1.0, inBackground: true, saving: false))
    }

    func testDoesNotWaitLongerThanTheSaveLimitInTheBackground() {
        var schedule = AppLeaveSchedule(requestedAt: 0)
        XCTAssertFalse(schedule.shouldExit(now: 0.5, inBackground: true, saving: true))
        XCTAssertFalse(schedule.shouldExit(now: 0.5 + AppLeaveSchedule.saveLimit - 0.1, inBackground: true, saving: true))
        XCTAssertTrue(schedule.shouldExit(now: 0.5 + AppLeaveSchedule.saveLimit, inBackground: true, saving: true))
    }

    func testExitsInTheForegroundWhenTheAppNeverReachesTheBackground() {
        var schedule = AppLeaveSchedule(requestedAt: 10)
        XCTAssertFalse(schedule.shouldExit(now: 10 + AppLeaveSchedule.backgroundLimit - 0.1, inBackground: false, saving: false))
        XCTAssertTrue(schedule.shouldExit(now: 10 + AppLeaveSchedule.backgroundLimit, inBackground: false, saving: false))
    }

    func testFinishesTheDepartureAfterItsSaveWhenTheUserReturns() {
        var schedule = AppLeaveSchedule(requestedAt: 0)
        XCTAssertFalse(schedule.shouldExit(now: 0.5, inBackground: true, saving: true))
        XCTAssertFalse(schedule.shouldExit(now: AppLeaveSchedule.backgroundLimit + 0.2, inBackground: false, saving: true))
        XCTAssertTrue(schedule.shouldExit(now: AppLeaveSchedule.backgroundLimit + 0.3, inBackground: false, saving: false))
    }
}

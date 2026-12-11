import Foundation
import XCTest
@testable import tauri_plugin_ios_native

final class BackgroundWorkTextTests: XCTestCase {
    private let left = Date(timeIntervalSince1970: 1_000)

    private func work(_ kind: String, at offset: TimeInterval) -> BackgroundWork {
        BackgroundWork(kind: kind, startedAt: left.addingTimeInterval(offset))
    }

    func testKeepingTheAppRunningShowsOnlyThatWithTheTimeSinceLeavingEvenWhileWorkRuns() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [], keepRunning: true, leftAt: left, korean: false),
            LiveActivityText(title: "Running in background", since: left))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: -30), work("generation", at: -5)],
                                            keepRunning: true, leftAt: left, korean: true),
            LiveActivityText(title: "백그라운드 실행 중", since: left))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: -30)], keepRunning: true, leftAt: nil, korean: false),
            LiveActivityText(title: "Running in background", since: nil))
        XCTAssertNil(BackgroundWorkText.liveActivity(work: [], keepRunning: false, leftAt: left, korean: false))
    }

    func testOneKindOfWorkShowsItsLabelAndTheTimeSinceTheEarliestTaskBegan() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: 30), work("backup", at: 10)],
                                            keepRunning: false, leftAt: left, korean: false),
            LiveActivityText(title: "Backing up", since: left.addingTimeInterval(10)))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("restore", at: 0)], keepRunning: false, leftAt: nil, korean: true),
            LiveActivityText(title: "복원 중", since: left))
        XCTAssertNil(BackgroundWorkText.liveActivity(work: [work("unknown", at: 0)], keepRunning: false, leftAt: nil, korean: false))
    }

    func testSeveralKindsShowOneTitleAndTheTimeSinceTheEarliestTaskBegan() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("sync", at: 20), work("backup", at: 15), work("generation", at: 40)],
                                            keepRunning: false, leftAt: left, korean: false),
            LiveActivityText(title: "Background tasks", since: left.addingTimeInterval(15)))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("import", at: 0), work("generation", at: 0)],
                                            keepRunning: false, leftAt: nil, korean: true)?.title,
            "작업 진행 중")
    }

    func testAnActivityIsReplacedOnReturnOnlyOnceItIsAboutAnHourOld() {
        XCTAssertFalse(LiveActivityTiming.replacesOnReturn(requestedAt: left, now: left.addingTimeInterval(50 * 60)))
        XCTAssertTrue(LiveActivityTiming.replacesOnReturn(requestedAt: left, now: left.addingTimeInterval(70 * 60)))
    }
}

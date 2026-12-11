import Foundation
import XCTest
@testable import tauri_plugin_ios_native

final class BackgroundWorkTextTests: XCTestCase {
    private let left = Date(timeIntervalSince1970: 1_000)

    private func work(_ kind: String, at offset: TimeInterval, _ percent: Int? = nil) -> BackgroundWork {
        BackgroundWork(kind: kind, startedAt: left.addingTimeInterval(offset), percent: percent)
    }

    func testKeepingTheAppRunningShowsTheTimeSinceLeavingOnlyWhileNoWorkRuns() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [], keepRunning: true, leftAt: left, korean: false),
            LiveActivityText(title: "Running in background", detail: nil, percent: nil, since: left))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [], keepRunning: true, leftAt: left, korean: true)?.title,
            "백그라운드 실행 중")
        XCTAssertNil(BackgroundWorkText.liveActivity(work: [], keepRunning: false, leftAt: left, korean: false))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: 5, 20)], keepRunning: true, leftAt: left, korean: false)?.title,
            "Backing up")
    }

    func testOneKindOfWorkShowsItsLabelAndTheMeanPercentWhenEveryTaskReportsOne() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: 30, 40), work("backup", at: 10, 61)],
                                            keepRunning: false, leftAt: nil, korean: false),
            LiveActivityText(title: "Backing up", detail: nil, percent: 50, since: left.addingTimeInterval(10)))
        XCTAssertNil(
            BackgroundWorkText.liveActivity(work: [work("sync", at: 0, 40), work("sync", at: 0)],
                                            keepRunning: false, leftAt: nil, korean: false)?.percent)
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("restore", at: 0, 10)], keepRunning: false, leftAt: nil, korean: true)?.title,
            "복원 중")
    }

    func testGenerationNeverShowsAPercent() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("generation", at: 0, 67)], keepRunning: false, leftAt: nil, korean: false),
            LiveActivityText(title: "Generating a response", detail: nil, percent: nil, since: left))
    }

    func testSeveralKindsListEachWithGenerationFirstAndAverageTheOtherWork() {
        let text = BackgroundWorkText.liveActivity(
            work: [work("sync", at: 20, 70), work("backup", at: 15, 30), work("generation", at: 40)],
            keepRunning: true, leftAt: left, korean: false)
        XCTAssertEqual(text, LiveActivityText(
            title: "Background tasks",
            detail: "Generating a response · Backing up 30% · Syncing 70%",
            percent: 50,
            since: left.addingTimeInterval(15)))
        let korean = BackgroundWorkText.liveActivity(
            work: [work("import", at: 0), work("generation", at: 0)], keepRunning: false, leftAt: nil, korean: true)
        XCTAssertEqual(korean?.title, "작업 진행 중")
        XCTAssertEqual(korean?.detail, "응답 생성 중 · 가져오는 중")
        XCTAssertNil(korean?.percent)
    }

    func testTheActivityShowsStoppedOnlyAfterMissingARefreshAndIsReplacedAfterAnHour() {
        let sent = left
        XCTAssertGreaterThan(LiveActivityTiming.staleDate(sentAt: sent), sent.addingTimeInterval(LiveActivityTiming.refreshInterval))
        XCTAssertLessThanOrEqual(LiveActivityTiming.staleDate(sentAt: sent), sent.addingTimeInterval(5 * 60))
        XCTAssertFalse(LiveActivityTiming.replacesOnReturn(requestedAt: sent, now: sent.addingTimeInterval(50 * 60)))
        XCTAssertTrue(LiveActivityTiming.replacesOnReturn(requestedAt: sent, now: sent.addingTimeInterval(70 * 60)))
    }
}

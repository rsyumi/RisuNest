import Foundation
import XCTest
@testable import tauri_plugin_ios_native

final class BackgroundWorkTextTests: XCTestCase {
    private let left = Date(timeIntervalSince1970: 1_000)

    private var resources: URL {
        ProcessInfo.processInfo.environment["RISUNEST_IOS_RESOURCES"].map { URL(fileURLWithPath: $0) }
            ?? URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .appendingPathComponent("../../../../src-tauri/gen/apple/risunest_iOS")
    }

    private func strings(_ language: String) -> Bundle {
        Bundle(url: resources.appendingPathComponent("\(language).lproj"))!
    }

    private func work(_ kind: String, at offset: TimeInterval) -> BackgroundWork {
        BackgroundWork(kind: kind, startedAt: left.addingTimeInterval(offset))
    }

    func testKeepingTheAppRunningShowsOnlyThatWithTheTimeSinceLeavingEvenWhileWorkRuns() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [], keepRunning: true, leftAt: left, bundle: strings("en")),
            LiveActivityText(title: "Running in background", since: left))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: -30), work("generation", at: -5)],
                                            keepRunning: true, leftAt: left, bundle: strings("ko")),
            LiveActivityText(title: "백그라운드 실행 중", since: left))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: -30)], keepRunning: true, leftAt: nil, bundle: strings("en")),
            LiveActivityText(title: "Running in background", since: nil))
        XCTAssertNil(BackgroundWorkText.liveActivity(work: [], keepRunning: false, leftAt: left, bundle: strings("en")))
    }

    func testOneKindOfWorkShowsItsLabelAndTheTimeSinceTheEarliestTaskBegan() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("backup", at: 30), work("backup", at: 10)],
                                            keepRunning: false, leftAt: left, bundle: strings("en")),
            LiveActivityText(title: "Backing up", since: left.addingTimeInterval(10)))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("restore", at: 0)], keepRunning: false, leftAt: nil, bundle: strings("ko")),
            LiveActivityText(title: "복원 중", since: left))
        XCTAssertNil(BackgroundWorkText.liveActivity(work: [work("unknown", at: 0)], keepRunning: false, leftAt: nil, bundle: strings("en")))
    }

    func testTaskAndFileMessagesFollowTheCurrentAppLanguage() {
        defer { AppLocalization.select("") }
        let generation = work("generation", at: 0)
        for (language, title) in [
            ("ko", "응답 생성 중"), ("en", "Generating a response"),
            ("de", "Antwort wird generiert"), ("es", "Generando una respuesta"), ("vi", "Đang tạo phản hồi"),
            ("ja", "応答を生成中"), ("zh-Hans", "正在生成回复"), ("zh-Hant", "正在生成回覆"),
        ] {
            AppLocalization.select(language, resources: resources)
            XCTAssertEqual(BackgroundWorkText.label(generation.kind), title)
            XCTAssertEqual(BackgroundWorkText.liveActivity(work: [generation], keepRunning: false, leftAt: nil)?.title, title)
            XCTAssertEqual(NativeFileStateError.publicationPending.errorDescription,
                           strings(language).localizedString(forKey: "Publication has not completed", value: nil, table: nil))
        }
    }

    func testSeveralKindsShowOneTitleAndTheTimeSinceTheEarliestTaskBegan() {
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("sync", at: 20), work("backup", at: 15), work("generation", at: 40)],
                                            keepRunning: false, leftAt: left, bundle: strings("en")),
            LiveActivityText(title: "Background tasks", since: left.addingTimeInterval(15)))
        XCTAssertEqual(
            BackgroundWorkText.liveActivity(work: [work("import", at: 0), work("generation", at: 0)],
                                            keepRunning: false, leftAt: nil, bundle: strings("ko"))?.title,
            "작업 진행 중")
    }

    func testAnActivityIsReplacedOnReturnOnlyOnceItIsAboutAnHourOld() {
        XCTAssertFalse(LiveActivityTiming.replacesOnReturn(requestedAt: left, now: left.addingTimeInterval(50 * 60)))
        XCTAssertTrue(LiveActivityTiming.replacesOnReturn(requestedAt: left, now: left.addingTimeInterval(70 * 60)))
    }
}

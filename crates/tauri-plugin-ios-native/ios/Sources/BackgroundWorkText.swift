import Foundation

/// Work that keeps the app running, as the Live Activity describes it.
struct BackgroundWork: Equatable {
    let kind: String
    let startedAt: Date
    /// 0 to 100, or nil when the work reports no progress.
    let percent: Int?
}

/// What the Live Activity says; the widget extension draws it as given.
struct LiveActivityText: Equatable {
    let title: String
    let detail: String?
    let percent: Int?
    /// The start of the elapsed time shown; nil shows no time.
    let since: Date?
}

/// When the Live Activity is refreshed, shown as stopped and replaced.
enum LiveActivityTiming {
    static let refreshInterval: TimeInterval = 60
    // A running app refreshes the activity well before this, so the stopped state shows only once it stops.
    static let staleAfter: TimeInterval = 120
    // iOS ends an activity after 8 hours; replacing an older one on return leaves most of that for the next stay away.
    static let replaceAfter: TimeInterval = 3_600

    static func staleDate(sentAt: Date) -> Date { sentAt.addingTimeInterval(staleAfter) }

    /// Whether an activity requested then is replaced when the app returns to the screen now.
    static func replacesOnReturn(requestedAt: Date, now: Date) -> Bool { now.timeIntervalSince(requestedAt) > replaceAfter }
}

/// The words iOS shows for background work, in the language the user reads.
enum BackgroundWorkText {
    static let kinds = ["generation", "backup", "restore", "sync", "import", "export", "maintenance"]

    static func label(_ kind: String, korean: Bool) -> String? {
        switch kind {
        case "generation": return korean ? "응답 생성 중" : "Generating a response"
        case "backup": return korean ? "백업 중" : "Backing up"
        case "restore": return korean ? "복원 중" : "Restoring"
        case "sync": return korean ? "동기화 중" : "Syncing"
        case "import": return korean ? "가져오는 중" : "Importing"
        case "export": return korean ? "내보내는 중" : "Exporting"
        case "maintenance": return korean ? "정리 중" : "Cleaning up"
        default: return nil
        }
    }

    static func stoppedTitle(korean: Bool) -> String { korean ? "실행이 중지되었습니다" : "Stopped running" }

    static func stoppedDetail(korean: Bool) -> String { korean ? "앱을 열어 확인하세요." : "Open the app to check." }

    /// Follows the Android notification: one kind of work shows its own label, several show a line with each
    /// kind (generation first), and the always-keep-running hold shows only while no work runs.
    static func liveActivity(work: [BackgroundWork], keepRunning: Bool, leftAt: Date?, korean: Bool) -> LiveActivityText? {
        let groups = kinds.compactMap { kind -> (label: String, percent: Int?)? in
            let tasks = work.filter { $0.kind == kind }
            guard !tasks.isEmpty, let label = label(kind, korean: korean) else { return nil }
            return (label, kind == "generation" ? nil : meanPercent(tasks))
        }
        guard !groups.isEmpty else {
            guard keepRunning else { return nil }
            return LiveActivityText(title: korean ? "백그라운드 실행 중" : "Running in background", detail: nil, percent: nil, since: leftAt)
        }
        let since = work.map(\.startedAt).min()
        if groups.count == 1 {
            return LiveActivityText(title: groups[0].label, detail: nil, percent: groups[0].percent, since: since)
        }
        let detail = groups.map { group in group.percent.map { "\(group.label) \($0)%" } ?? group.label }.joined(separator: " · ")
        let progress = work.filter { $0.kind != "generation" && label($0.kind, korean: korean) != nil }
        return LiveActivityText(title: korean ? "작업 진행 중" : "Background tasks", detail: detail, percent: meanPercent(progress), since: since)
    }

    /// The mean of the reported percents, or nil when any of the work reports none.
    static func meanPercent(_ work: [BackgroundWork]) -> Int? {
        guard !work.isEmpty else { return nil }
        var total = 0
        for item in work {
            guard let percent = item.percent else { return nil }
            total += percent
        }
        return total / work.count
    }
}

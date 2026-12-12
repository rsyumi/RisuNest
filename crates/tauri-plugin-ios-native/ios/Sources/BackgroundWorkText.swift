import Foundation

/// Work that keeps the app running, as the Live Activity describes it.
struct BackgroundWork: Equatable {
    let kind: String
    let startedAt: Date
}

/// What the Live Activity says; the widget extension draws it as given.
struct LiveActivityText: Equatable {
    let title: String
    /// The start of the elapsed time shown; nil shows no time.
    let since: Date?
}

/// When the Live Activity is replaced.
enum LiveActivityTiming {
    // iOS ends an activity after 8 hours; replacing an older one on return leaves most of that for the next stay away.
    static let replaceAfter: TimeInterval = 3_600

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

    /// iOS refuses updates while only the audio keeps the app running, so what shows away from the screen is what
    /// was sent before leaving and has to stay true until the activity ends. Always keeping the app running outlasts
    /// any work, so it shows only that; otherwise the activity ends with the work and names it.
    static func liveActivity(work: [BackgroundWork], keepRunning: Bool, leftAt: Date?, korean: Bool) -> LiveActivityText? {
        if keepRunning { return LiveActivityText(title: korean ? "백그라운드 실행 중" : "Running in background", since: leftAt) }
        let held = work.filter { label($0.kind, korean: korean) != nil }
        let labels = kinds.filter { kind in held.contains { $0.kind == kind } }.compactMap { label($0, korean: korean) }
        guard let first = labels.first else { return nil }
        let title = labels.count == 1 ? first : (korean ? "작업 진행 중" : "Background tasks")
        return LiveActivityText(title: title, since: held.map(\.startedAt).min())
    }
}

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

    static func label(_ kind: String, bundle: Bundle = AppLocalization.bundle) -> String? {
        switch kind {
        case "generation": return NSLocalizedString("Generating a response", bundle: bundle, comment: "")
        case "backup": return NSLocalizedString("Backing up", bundle: bundle, comment: "")
        case "restore": return NSLocalizedString("Restoring", bundle: bundle, comment: "")
        case "sync": return NSLocalizedString("Syncing", bundle: bundle, comment: "")
        case "import": return NSLocalizedString("Importing", bundle: bundle, comment: "")
        case "export": return NSLocalizedString("Exporting", bundle: bundle, comment: "")
        case "maintenance": return NSLocalizedString("Cleaning up", bundle: bundle, comment: "")
        default: return nil
        }
    }

    /// iOS refuses updates while only the audio keeps the app running, so what shows away from the screen is what
    /// was sent before leaving and has to stay true until the activity ends. Always keeping the app running outlasts
    /// any work, so it shows only that; otherwise the activity ends with the work and names it.
    static func liveActivity(work: [BackgroundWork], keepRunning: Bool, leftAt: Date?, bundle: Bundle = AppLocalization.bundle) -> LiveActivityText? {
        if keepRunning { return LiveActivityText(title: NSLocalizedString("Running in background", bundle: bundle, comment: ""), since: leftAt) }
        let held = work.filter { label($0.kind, bundle: bundle) != nil }
        let labels = kinds.filter { kind in held.contains { $0.kind == kind } }.compactMap { label($0, bundle: bundle) }
        guard let first = labels.first else { return nil }
        let title = labels.count == 1 ? first : NSLocalizedString("Background tasks", bundle: bundle, comment: "")
        return LiveActivityText(title: title, since: held.map(\.startedAt).min())
    }
}

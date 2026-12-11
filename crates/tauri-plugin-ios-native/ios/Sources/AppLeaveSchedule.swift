import Foundation

/// Decides when a departure the user asked for ends the process.
///
/// iOS has no public way to quit, so the app returns to the Home Screen first and exits once it
/// is in the background, after the local save that leaving the screen starts. If the app never
/// reaches the background, it exits where it is: the user asked to exit and the data is saved.
struct AppLeaveSchedule {
    enum Step: Equatable {
        case wait
        case exit
        /// The user came back before the departure ended, so the app stays.
        case stay
    }

    static let backgroundLimit: TimeInterval = 2
    static let saveLimit: TimeInterval = 2

    let requestedAt: TimeInterval
    private(set) var backgroundAt: TimeInterval?

    init(requestedAt: TimeInterval) {
        self.requestedAt = requestedAt
    }

    /// `saving`: the local save that leaving the screen began is still open.
    mutating func step(now: TimeInterval, inBackground: Bool, saving: Bool) -> Step {
        if inBackground {
            let since = backgroundAt ?? now
            backgroundAt = since
            return !saving || now - since >= Self.saveLimit ? .exit : .wait
        }
        if backgroundAt != nil { return .stay }
        return now - requestedAt >= Self.backgroundLimit ? .exit : .wait
    }
}

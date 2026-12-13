import Foundation

/// Decides when a departure the user asked for ends the process.
///
/// iOS has no public way to quit, so the app returns to the Home Screen first and exits once it
/// is in the background, after the local save that leaving the screen starts. If the app never
/// reaches the background, it exits where it is: the user asked to exit and the data is saved.
struct AppLeaveSchedule {
    static let backgroundLimit: TimeInterval = 2
    static let saveLimit: TimeInterval = 2

    let requestedAt: TimeInterval
    private(set) var backgroundAt: TimeInterval?

    init(requestedAt: TimeInterval) {
        self.requestedAt = requestedAt
    }

    /// `saving`: the local save that leaving the screen began is still open.
    mutating func shouldExit(now: TimeInterval, inBackground: Bool, saving: Bool) -> Bool {
        if inBackground && backgroundAt == nil { backgroundAt = now }
        // Once the app has reached the background, the departure ends even if the user returns.
        guard let since = backgroundAt else { return now - requestedAt >= Self.backgroundLimit }
        return !saving || now - since >= Self.saveLimit
    }
}

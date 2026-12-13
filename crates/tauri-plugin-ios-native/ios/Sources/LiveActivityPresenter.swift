import ActivityKit
import Foundation
import UIKit

/// Shows on the Lock Screen and in the Dynamic Island what keeps RisuNest running in the background.
/// iOS starts an activity only while the app is on screen and refuses updates while only the audio keeps the app
/// running, so the app requests and updates the activity on screen, sends what stays true just before leaving, and
/// may only end it while away.
/// Every method runs on the main queue.
@available(iOS 16.2, *)
final class LiveActivityPresenter {
    /// The widget extension ships inside the app unless the installer removed it. iPad shows Live Activities from
    /// iPadOS 17, so an older iPad never requests one.
    static let available: Bool = {
        let idiom = UIDevice.current.userInterfaceIdiom
        let shown: Bool
        if #available(iOS 17.0, *) { shown = idiom == .phone || idiom == .pad } else { shown = idiom == .phone }
        guard shown, let plugIns = Bundle.main.builtInPlugInsURL else { return false }
        return FileManager.default.fileExists(atPath: plugIns.appendingPathComponent("RisuNestLiveActivity.appex/Info.plist").path)
    }()
    private static let updateInterval: TimeInterval = 1
    // UIKit gives a terminating app about five seconds.
    private static let terminationWait: TimeInterval = 2

    /// The device setting, as the page last reported it.
    var enabled = false
    private var activity: Activity<RisuNestActivityAttributes>?
    private var requestedAt = Date.distantPast
    // What the activity should say, and what it was last sent.
    private var shown: LiveActivityText?
    private var sent: LiveActivityText?
    private var sentAt = Date.distantPast
    private var pending: DispatchWorkItem?
    // The user removed the activity; none starts again until the app returns to the screen.
    private var dismissed = false

    var systemEnabled: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    init() {
        // An activity left by an earlier process describes work that no longer runs.
        for leftover in Activity<RisuNestActivityAttributes>.activities {
            Task { await leftover.end(nil, dismissalPolicy: .immediate) }
        }
    }

    /// The app is back on screen.
    func returned() {
        dismissed = false
        if activity != nil, LiveActivityTiming.replacesOnReturn(requestedAt: requestedAt, now: Date()) { end() }
    }

    /// Shows this text, or ends the activity when there is none. Away from the screen only ending reaches iOS.
    func show(_ text: LiveActivityText?, onScreen: Bool) {
        guard let text = text, enabled, Self.available else { return end() }
        shown = text
        guard onScreen else { return }
        if activity != nil {
            if sent != text { scheduleUpdate() }
            return
        }
        guard !dismissed, systemEnabled else { return }
        do {
            activity = try Activity.request(attributes: RisuNestActivityAttributes(), content: content(text), pushType: nil)
            requestedAt = Date()
            sent = text
            sentAt = requestedAt
            if let created = activity { watch(created) }
        } catch {
            NSLog("RisuNest Live Activity unavailable: %@", "\(error)")
        }
    }

    /// The app is about to leave the screen: sends at once what it should say while away, while iOS still takes it.
    func depart(_ text: LiveActivityText?) {
        guard let text = text, enabled, Self.available else { return end() }
        shown = text
        guard activity != nil, sent != text else { return }
        pending?.cancel()
        pending = nil
        send()
    }

    func end() {
        pending?.cancel()
        pending = nil
        shown = nil
        sent = nil
        guard let current = activity else { return }
        activity = nil
        Task { await current.end(nil, dismissalPolicy: .immediate) }
    }

    /// Ends every activity of the app, also one an earlier end has not finished, and calls `ended` on the main
    /// queue once iOS has taken them all.
    func endAll(then ended: @escaping () -> Void) {
        end()
        let all = Activity<RisuNestActivityAttributes>.activities
        Task {
            for activity in all { await activity.end(nil, dismissalPolicy: .immediate) }
            DispatchQueue.main.async(execute: ended)
        }
    }

    /// Ends every activity of the app as iOS terminates it, and blocks the calling thread until iOS has taken them all
    /// or `terminationWait` has passed. Nothing runs after termination, and the main thread waits here, so neither the
    /// ends nor the signal may need the main queue.
    func endAllBeforeTermination() {
        end()
        let all = Activity<RisuNestActivityAttributes>.activities
        guard !all.isEmpty else { return }
        let ended = DispatchSemaphore(value: 0)
        Task.detached {
            for activity in all { await activity.end(nil, dismissalPolicy: .immediate) }
            ended.signal()
        }
        _ = ended.wait(timeout: .now() + Self.terminationWait)
    }

    private func watch(_ created: Activity<RisuNestActivityAttributes>) {
        Task { [weak self] in
            for await state in created.activityStateUpdates where state == .dismissed || state == .ended {
                DispatchQueue.main.async {
                    guard let self = self, self.activity?.id == created.id else { return }
                    self.activity = nil
                    self.sent = nil
                    self.pending?.cancel()
                    self.pending = nil
                    if state == .dismissed { self.dismissed = true }
                }
                return
            }
        }
    }

    private func scheduleUpdate() {
        guard pending == nil else { return }
        let item = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.pending = nil
            // iOS would refuse it once the app has left the screen; the departure already sent what stays true.
            if UIApplication.shared.applicationState == .active { self.send() }
        }
        pending = item
        let wait = max(0, Self.updateInterval - Date().timeIntervalSince(sentAt))
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: item)
    }

    private func send() {
        guard let current = activity, let text = shown else { return }
        sent = text
        sentAt = Date()
        let next = content(text)
        Task { await current.update(next) }
    }

    private func content(_ text: LiveActivityText) -> ActivityContent<RisuNestActivityAttributes.ContentState> {
        ActivityContent(state: RisuNestActivityAttributes.ContentState(title: text.title, since: text.since), staleDate: nil)
    }
}

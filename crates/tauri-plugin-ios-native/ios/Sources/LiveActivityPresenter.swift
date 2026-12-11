import ActivityKit
import Foundation
import UIKit

/// Shows on the Lock Screen and in the Dynamic Island what keeps RisuNest running in the background.
/// iOS starts an activity only while the app is on screen, so one starts there and later changes update it.
/// Every method runs on the main queue.
@available(iOS 16.2, *)
final class LiveActivityPresenter {
    /// The widget extension ships inside the app unless the installer removed it.
    static let extensionInstalled: Bool = {
        guard let plugIns = Bundle.main.builtInPlugInsURL else { return false }
        return FileManager.default.fileExists(atPath: plugIns.appendingPathComponent("RisuNestLiveActivity.appex/Info.plist").path)
    }()
    // A running app refreshes the activity well before this, so the stopped state shows only once it stops.
    private static let staleAfter: TimeInterval = 120
    private static let refreshInterval: TimeInterval = 60
    private static let updateInterval: TimeInterval = 1
    // iOS ends an activity after 8 hours; replacing an older one on return leaves most of that for the next stay away.
    private static let replaceAfter: TimeInterval = 3_600

    /// The device setting, as the page last reported it.
    var enabled = false
    private var activity: Activity<RisuNestActivityAttributes>?
    private var requestedAt = Date.distantPast
    private var shown: LiveActivityText?
    private var korean = false
    private var sentAt = Date.distantPast
    private var pending: DispatchWorkItem?
    private var refresh: Timer?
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
        if activity != nil, Date().timeIntervalSince(requestedAt) > Self.replaceAfter { end() }
    }

    /// Shows this text, or ends the activity when there is none.
    func show(_ text: LiveActivityText?, korean: Bool) {
        guard let text = text, enabled, Self.extensionInstalled else { return end() }
        let changed = self.korean != korean || shown != text
        self.korean = korean
        shown = text
        if activity != nil {
            if changed { scheduleUpdate() }
            return
        }
        guard UIApplication.shared.applicationState == .active, !dismissed, systemEnabled else { return }
        do {
            let created = try Activity.request(attributes: RisuNestActivityAttributes(), content: content(text), pushType: nil)
            activity = created
            requestedAt = Date()
            sentAt = requestedAt
            refresh = Timer.scheduledTimer(withTimeInterval: Self.refreshInterval, repeats: true) { [weak self] _ in self?.send() }
            watch(created)
        } catch {
            NSLog("RisuNest Live Activity unavailable: %@", "\(error)")
        }
    }

    func end() {
        pending?.cancel()
        pending = nil
        refresh?.invalidate()
        refresh = nil
        shown = nil
        guard let current = activity else { return }
        activity = nil
        Task { await current.end(nil, dismissalPolicy: .immediate) }
    }

    private func watch(_ created: Activity<RisuNestActivityAttributes>) {
        Task { [weak self] in
            for await state in created.activityStateUpdates where state == .dismissed || state == .ended {
                DispatchQueue.main.async {
                    guard let self = self, self.activity?.id == created.id else { return }
                    self.activity = nil
                    self.pending?.cancel()
                    self.pending = nil
                    self.refresh?.invalidate()
                    self.refresh = nil
                    if state == .dismissed { self.dismissed = true }
                }
                return
            }
        }
    }

    private func scheduleUpdate() {
        guard pending == nil else { return }
        let item = DispatchWorkItem { [weak self] in
            self?.pending = nil
            self?.send()
        }
        pending = item
        let wait = max(0, Self.updateInterval - Date().timeIntervalSince(sentAt))
        DispatchQueue.main.asyncAfter(deadline: .now() + wait, execute: item)
    }

    private func send() {
        guard let current = activity, let text = shown else { return }
        sentAt = Date()
        let next = content(text)
        Task { await current.update(next) }
    }

    private func content(_ text: LiveActivityText) -> ActivityContent<RisuNestActivityAttributes.ContentState> {
        let state = RisuNestActivityAttributes.ContentState(
            title: text.title, detail: text.detail, percent: text.percent, since: text.since,
            stoppedTitle: BackgroundWorkText.stoppedTitle(korean: korean),
            stoppedDetail: BackgroundWorkText.stoppedDetail(korean: korean))
        return ActivityContent(state: state, staleDate: Date().addingTimeInterval(Self.staleAfter))
    }
}

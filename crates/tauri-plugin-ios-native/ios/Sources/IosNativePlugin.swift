import Tauri
import AuthenticationServices
import UIKit
import UserNotifications
import UniformTypeIdentifiers
import WebKit
import BackgroundTasks

private struct LocaleArgs: Decodable { let locale: String }
private struct EndArgs: Decodable { let id: String; let success: Bool? }
private struct BeginArgs: Decodable { let kind: String?; let continued: Bool?; let keepAlive: Bool? }
private struct KeepRunningArgs: Decodable { let enabled: Bool }
private struct LiveActivityArgs: Decodable { let enabled: Bool }
private struct ProgressArgs: Decodable { let id: String; let completed: Int64; let total: Int64? }
private struct TaskProgress { let completed: Int64; let total: Int64 }
private struct OpenedArgs: Decodable { let urls: [String] }
private struct PathArgs: Decodable { let path: String }
private struct PickFilesArgs: Decodable { let multiple: Bool; let partial: Bool? }
private struct PortableSourceArgs: Decodable { let token: String; let jobId: String? }
private struct BackupSourceCopyArgs: Decodable { let token: String; let onProgress: Channel? }
private struct PortableSourceFormatArgs: Decodable { let token: String; let format: String }
private struct PortableSourceProbeArgs: Decodable { let token: String; let probeId: String }
private struct DataRootArgs: Decodable { let dataRoot: String }
private struct ExportArgs: Decodable { let sourcePath: String; let suggestedName: String; let requestId: String; let retained: Bool }
private struct RewritableArgs: Decodable { let suggestedName: String }
private struct RewriteArgs: Decodable { let text: String }
private struct NotificationArgs: Decodable { let body: String }
private struct ScreenCaptureArgs: Decodable { let region: ScreenCaptureRegion? }
private struct WebAuthenticationArgs: Decodable {
    let authorizationUrl: String
    let callbackScheme: String
    let prefersEphemeral: Bool
}

final class IosNativePlugin: Plugin, UIDocumentPickerDelegate, ASWebAuthenticationPresentationContextProviding {
    private weak var webView: WKWebView?
    private let appLock = AppLockCoordinator()
    private var tasks: [String: UIBackgroundTaskIdentifier] = [:]
    // Work that keeps the app running after its UIKit assertion runs out.
    private let backgroundAudio = BackgroundAudioHold()
    // Holds the audio while the always-keep-running setting is on; it is not a task.
    private static let keepRunningOwner = "keep-running"
    private var expired = Set<String>()
    private var observers: [NSObjectProtocol] = []
    /// The local save the latest departure from the screen began.
    private var departureSave: String?
    private var leaving = false
    private var leaveTask: UIBackgroundTaskIdentifier = .invalid
    /// Ends the process once the exit may end it. Set while the app is leaving.
    private var leaveCheck: (() -> Void)?
    private let fileQueue = DispatchQueue(label: "io.github.rsyumi.risunest.files", qos: .userInitiated)
    private var stagingSweepStarted = false
    private var openedFiles: [[String: String]] = []
    private var openedFilesStaging = 0
    private var pickerCall: Invoke?
    private var portablePicker = false
    private var fileBatchPicker = false
    /// Reports each file that cannot be staged instead of failing the whole pick.
    private var filePartialPicker = false
    private let portableSources = PortableSourceCustody.shared
    private var sourceOwner = UUID().uuidString
    private var sourceOwnerLoaded = false
    private var exportCopy: URL?
    private var exporting = false
    private var publicationId: String?
    private var rewritablePicker = false
    // The destination of the last move-mode export, which stays writable through its security scope.
    private var rewritableFile: URL?
    private var continued: [String: BGTask] = [:]
    private var continuedPending: String?
    // User actions that asked for continued processing, oldest first.
    private var continuedCandidates: [String] = []
    private var progress: [String: TaskProgress] = [:]
    private var kinds: [String: String] = [:]
    private var startedAt: [String: Date] = [:]
    // When the app last left the screen, while it stays away.
    private var leftAt: Date?
    // A LiveActivityPresenter, which needs iOS 16.2.
    private var liveActivityPresenter: AnyObject?
    private var continuedRegistered = false
    private var continuedErrorCode: Int?
    private var authenticationSession: ASWebAuthenticationSession?
    private var taskIdentifier: String { Bundle.main.bundleIdentifier! + ".generation" }

    // Supplied by Rust, which owns the path manifest. File ownership is
    // enforced against this root, so deriving it here would check nothing.
    private var dataRoot: URL?
    private var staging: URL? { dataRoot?.appendingPathComponent("ios-file-staging", isDirectory: true) }

    override func load(webview: WKWebView) {
        if sourceOwnerLoaded && webView !== webview {
            portableSources.retireUnclaimed(owner: sourceOwner)
            sourceOwner = UUID().uuidString
        }
        sourceOwnerLoaded = true
        webView = webview
        appLock.hasOwnedFlow = { [weak self] in
            guard let self = self else { return false }
            return self.pickerCall != nil || self.authenticationSession != nil
        }
        appLock.load(webview)
        if #available(iOS 16.2, *), liveActivityPresenter == nil { liveActivityPresenter = LiveActivityPresenter() }
        backgroundAudio.onStopped = { [weak self] in self?.updateLiveActivity() }
        backgroundAudio.onPlayingChanged = { [weak self] in self?.updateLiveActivity() }
        backgroundAudio.onPageSilent = { [weak self] ids in
            guard let self = self else { return }
            for id in ids where id != Self.keepRunningOwner {
                self.kinds.removeValue(forKey: id)
                self.startedAt.removeValue(forKey: id)
                self.expired.insert(id)
                if let task = self.tasks.removeValue(forKey: id) { UIApplication.shared.endBackgroundTask(task) }
                self.emit("expired", id: id)
            }
        }
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            continuedRegistered = BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: .main) { [weak self] task in
                guard let self = self, let id = self.continuedPending,
                      let task = task as? BGContinuedProcessingTask else { task.setTaskCompleted(success: false); return }
                self.continuedPending = nil
                self.continued[id] = task
                self.showContinued(task, for: id)
                task.expirationHandler = { [weak self, weak task] in
                    DispatchQueue.main.async {
                        // The task may have passed to a later user action since it launched.
                        guard let self = self, let task = task,
                              let id = self.continued.first(where: { $0.value === task })?.key,
                              let current = self.continued.removeValue(forKey: id) else { return }
                        if !self.backgroundAudio.holds(id) {
                            self.expired.insert(id)
                            if let assertion = self.tasks.removeValue(forKey: id) { UIApplication.shared.endBackgroundTask(assertion) }
                            self.emit("expired", id: id)
                        }
                        current.setTaskCompleted(success: false)
                    }
                }
            }
            if !continuedRegistered {
                NSLog("RisuNest continued processing registration unavailable")
            }
        }
        #endif
        // iOS refuses Live Activity updates once only the audio keeps the app running, so what the activity says
        // while away is sent before the app leaves the screen.
        observers.append(NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            self.leftAt = Date()
            self.updateLiveActivity(departing: true)
        })
        for (name, event) in [
            (UIApplication.didEnterBackgroundNotification, "background"),
            (UIApplication.didBecomeActiveNotification, "active"),
            (UIApplication.didReceiveMemoryWarningNotification, "memory-warning")
        ] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self = self else { return }
                if event == "background" {
                    if self.leftAt == nil { self.leftAt = Date() }
                } else if event == "active" {
                    self.leftAt = nil
                    self.backgroundAudio.resume()
                    if #available(iOS 16.2, *) { (self.liveActivityPresenter as? LiveActivityPresenter)?.returned() }
                    self.updateLiveActivity()
                }
                if event == "background" {
                    let id = UUID().uuidString
                    let task = UIApplication.shared.beginBackgroundTask(withName: "RisuNest local save") { [weak self] in
                        guard let self = self, let task = self.tasks.removeValue(forKey: id) else { return }
                        // Work that waits on this assertion stops when it expires.
                        self.expired.insert(id)
                        self.emit("expired", id: id)
                        UIApplication.shared.endBackgroundTask(task)
                        self.leaveCheck?()
                    }
                    if task != .invalid { self.tasks[id] = task }
                    self.departureSave = task == .invalid ? nil : id
                    self.emit(event, id: task == .invalid ? "" : id)
                    // After every observer of the notification has run.
                    DispatchQueue.main.async { self.leaveCheck?() }
                } else { self.emit(event) }
            })
        }
        // An activity outlives the process. No queue: nothing runs after the notification returns, so the activities
        // end within it.
        observers.append(NotificationCenter.default.addObserver(
            forName: UIApplication.willTerminateNotification, object: nil, queue: nil
        ) { [weak self] _ in
            guard #available(iOS 16.2, *), let presenter = self?.liveActivityPresenter as? LiveActivityPresenter else { return }
            presenter.endAllBeforeTermination()
        })
    }

    private func emit(_ event: String, id: String = "") {
        guard let script = NativeFileState.lifecycleScript(event, id: id) else { return }
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    @objc func state(_ invoke: Invoke) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                self.backgroundAudio.pageContacted()
                invoke.resolve([
                    "notifications": settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional,
                    "notificationStatus": settings.authorizationStatus.rawValue,
                    "activeTasks": Array(Set(self.tasks.keys).union(self.continued.keys)
                        .union(self.backgroundAudio.ownerIds.subtracting([Self.keepRunningOwner]))),
                    "backgroundAudio": !self.backgroundAudio.ownerIds.isEmpty,
                    "expiredTasks": Array(self.expired),
                    "foreground": UIApplication.shared.applicationState == .active,
                    "backgroundMode": !self.continued.isEmpty || self.continuedPending != nil ? "continued" : "limited",
                    "continuedRegistered": self.continuedRegistered,
                    "continuedErrorCode": self.continuedErrorCode.map { $0 as Any } ?? NSNull(),
                    "backgroundRefreshStatus": UIApplication.shared.backgroundRefreshStatus.rawValue,
                    "liveActivitiesAvailable": self.liveActivitiesAvailable,
                    "liveActivitiesEnabled": self.liveActivitiesEnabled,
                ])
            }
        }
    }

    @objc func setLocale(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(LocaleArgs.self)
        DispatchQueue.main.async {
            AppLocalization.select(args.locale)
            for (id, task) in self.continued { self.showContinued(task, for: id) }
            self.updateLiveActivity()
            invoke.resolve()
        }
    }

    @objc func begin(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(BeginArgs.self)
        let kind = args.kind ?? "generation"
        DispatchQueue.main.async {
            guard let label = BackgroundWorkText.label(kind) else {
                invoke.reject(NSLocalizedString("Invalid background task kind", bundle: AppLocalization.bundle, comment: "")); return
            }
            let id = UUID().uuidString
            // Away from the screen only the audio can keep new work running.
            let away = UIApplication.shared.applicationState != .active
            guard !away || args.keepAlive == true else {
                invoke.resolve(["id": NSNull(), "mode": "unavailable"])
                return
            }
            let task = UIApplication.shared.beginBackgroundTask(withName: "RisuNest \(kind)") { [weak self] in
                guard let self = self, let task = self.tasks.removeValue(forKey: id) else { return }
                if self.continued[id] != nil || self.backgroundAudio.holds(id) {
                    UIApplication.shared.endBackgroundTask(task)
                    return
                }
                self.releaseContinued(id, success: false)
                self.expired.insert(id)
                self.emit("expired", id: id)
                UIApplication.shared.endBackgroundTask(task)
            }
            guard task != .invalid else {
                invoke.resolve(["id": NSNull(), "mode": "unavailable"])
                return
            }
            self.tasks[id] = task
            self.backgroundAudio.pageContacted()
            let audioHeld = args.keepAlive == true && self.backgroundAudio.acquire(id)
            if away && !audioHeld {
                self.tasks.removeValue(forKey: id)
                UIApplication.shared.endBackgroundTask(task)
                invoke.resolve(["id": NSNull(), "mode": "unavailable"])
                return
            }
            self.progress[id] = TaskProgress(completed: 0, total: kind == "generation" ? 3 : 0)
            self.kinds[id] = kind
            self.startedAt[id] = Date()
            if audioHeld { self.updateLiveActivity() }
            self.continuedErrorCode = nil
            var mode = "limited"
            #if compiler(>=6.2)
            // Work the audio keeps running needs no continued processing, whose progress stops while the page is suspended.
            if #available(iOS 26.0, *), args.continued == true, !audioHeld, self.continuedRegistered {
                self.continuedCandidates.append(id)
                if self.continued.isEmpty, self.continuedPending == nil {
                    let request = BGContinuedProcessingTaskRequest(identifier: self.taskIdentifier, title: "RisuNest", subtitle: label)
                    request.strategy = .fail
                    self.continuedPending = id
                    do {
                        try BGTaskScheduler.shared.submit(request)
                        mode = "continued"
                    } catch {
                        self.continuedPending = nil
                        self.continuedErrorCode = (error as NSError).code
                        NSLog("RisuNest continued processing rejected: code=%ld refresh=%ld", (error as NSError).code, UIApplication.shared.backgroundRefreshStatus.rawValue)
                    }
                }
            }
            #endif
            invoke.resolve(["id": id, "mode": mode, "keepAlive": audioHeld])
        }
    }

    @objc func end(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(EndArgs.self)
        DispatchQueue.main.async {
            if let task = self.tasks.removeValue(forKey: args.id) {
                UIApplication.shared.endBackgroundTask(task)
            }
            self.releaseContinued(args.id, success: args.success == true)
            self.backgroundAudio.release(args.id)
            self.progress.removeValue(forKey: args.id)
            self.kinds.removeValue(forKey: args.id)
            self.startedAt.removeValue(forKey: args.id)
            self.expired.remove(args.id)
            self.updateLiveActivity()
            invoke.resolve()
            self.leaveCheck?()
        }
    }

    /// Keeps the app running whenever it leaves the screen, until turned off. The page asks on screen only,
    /// because its own audio, which this needs, cannot start while hidden.
    @objc func keepRunning(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(KeepRunningArgs.self)
        DispatchQueue.main.async {
            self.backgroundAudio.pageContacted()
            if args.enabled {
                _ = self.backgroundAudio.acquire(Self.keepRunningOwner)
            } else {
                self.backgroundAudio.release(Self.keepRunningOwner)
            }
            self.updateLiveActivity()
            invoke.resolve(["keepRunning": self.backgroundAudio.holds(Self.keepRunningOwner)])
        }
    }

    /// Passes continued processing to the next running user action that asked for it, or ends it.
    private func releaseContinued(_ id: String, success: Bool) {
        continuedCandidates.removeAll { $0 == id }
        let next = continuedCandidates.first { tasks[$0] != nil && !expired.contains($0) }
        if let task = continued.removeValue(forKey: id) {
            if let next = next {
                continued[next] = task
                showContinued(task, for: next)
            } else {
                task.setTaskCompleted(success: success)
            }
        }
        if continuedPending == id {
            if let next = next {
                continuedPending = next
            } else {
                BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
                continuedPending = nil
            }
        }
    }

    /// Shows the owning action's subtitle and progress on the continued-processing task.
    private func showContinued(_ task: BGTask, for id: String) {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), let task = task as? BGContinuedProcessingTask {
            let progress = self.progress[id] ?? TaskProgress(completed: 0, total: 0)
            task.progress.totalUnitCount = progress.total
            task.progress.completedUnitCount = progress.completed
            if let kind = kinds[id], let label = BackgroundWorkText.label(kind) {
                task.updateTitle("RisuNest", subtitle: label)
            }
        }
        #endif
    }

    @objc func resetGeneration(_ invoke: Invoke) {
        DispatchQueue.main.async {
            for task in self.tasks.values { UIApplication.shared.endBackgroundTask(task) }
            for task in self.continued.values { task.setTaskCompleted(success: false) }
            if self.continuedPending != nil { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: self.taskIdentifier) }
            self.tasks.removeAll()
            self.continued.removeAll()
            self.continuedPending = nil
            self.continuedCandidates.removeAll()
            self.backgroundAudio.releaseAll()
            self.progress.removeAll()
            self.kinds.removeAll()
            self.startedAt.removeAll()
            self.expired.removeAll()
            self.updateLiveActivity()
            invoke.resolve()
        }
    }

    /// The device setting for the Live Activity, which the page reports at startup and on every change.
    @objc func liveActivity(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(LiveActivityArgs.self)
        DispatchQueue.main.async {
            if #available(iOS 16.2, *) { (self.liveActivityPresenter as? LiveActivityPresenter)?.enabled = args.enabled }
            self.updateLiveActivity()
            invoke.resolve()
        }
    }

    private var liveActivitiesAvailable: Bool {
        if #available(iOS 16.2, *) { return LiveActivityPresenter.available }
        return false
    }

    private var liveActivitiesEnabled: Bool {
        if #available(iOS 16.2, *), let presenter = liveActivityPresenter as? LiveActivityPresenter { return presenter.systemEnabled }
        return false
    }

    /// Describes the work the background audio keeps running, and ends the activity once the loop stops, pauses or
    /// cannot play again. While the loop plays on for work that just ended, the activity stays as it was until the
    /// loop stops.
    private func updateLiveActivity(departing: Bool = false) {
        guard #available(iOS 16.2, *), let presenter = liveActivityPresenter as? LiveActivityPresenter else { return }
        // An app that is ending runs nothing on.
        guard !leaving, backgroundAudio.isHolding, backgroundAudio.isPlaying else { return presenter.end() }
        let owners = backgroundAudio.ownerIds
        guard !owners.isEmpty else { return }
        let work = owners.subtracting([Self.keepRunningOwner]).compactMap { id in
            kinds[id].map { BackgroundWork(kind: $0, startedAt: startedAt[id] ?? Date()) }
        }
        let text = BackgroundWorkText.liveActivity(work: work, keepRunning: owners.contains(Self.keepRunningOwner), leftAt: leftAt)
        if departing {
            presenter.depart(text)
        } else {
            presenter.show(text, onScreen: UIApplication.shared.applicationState == .active)
        }
    }

    @objc func generationProgress(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(ProgressArgs.self)
        let total = args.total ?? 3
        guard (0...100).contains(total), (0...total).contains(args.completed) else {
            invoke.reject(NSLocalizedString("Invalid background progress", bundle: AppLocalization.bundle, comment: "")); return
        }
        DispatchQueue.main.async {
            self.backgroundAudio.pageContacted()
            if self.tasks[args.id] != nil || self.continued[args.id] != nil || self.backgroundAudio.holds(args.id) {
                let completed = args.total == nil ? max(self.progress[args.id]?.completed ?? 0, args.completed) : args.completed
                self.progress[args.id] = TaskProgress(completed: completed, total: total)
                #if compiler(>=6.2)
                if #available(iOS 26.0, *), let task = self.continued[args.id] as? BGContinuedProcessingTask {
                    task.progress.totalUnitCount = total
                    task.progress.completedUnitCount = completed
                }
                #endif
            }
            invoke.resolve()
        }
    }

    @objc func requestNotifications(_ invoke: Invoke) {
        DispatchQueue.main.async { [weak self] in
            self?.appLock.beginOwnedPrompt()
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, error in
                DispatchQueue.main.async {
                    self?.appLock.endOwnedPrompt()
                    if let error = error { invoke.reject(error.localizedDescription) }
                    else { invoke.resolve(["granted": granted]) }
                }
            }
        }
    }

    @objc func appLockCheck(_ invoke: Invoke) {
        DispatchQueue.main.async { self.appLock.check(invoke) }
    }

    @objc func appLockAuthenticate(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do { try self.appLock.authenticate(invoke) }
            catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func appLockSetPolicy(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do { try self.appLock.setPolicy(invoke) }
            catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func appLockReady(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do { try self.appLock.ready(invoke) }
            catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func screenCaptureSnapshot(_ invoke: Invoke) {
        DispatchQueue.main.async {
            do {
                let args = try invoke.parseArgs(ScreenCaptureArgs.self)
                guard let webView = self.webView else { invoke.reject("capture-failed"); return }
                ScreenCaptureSnapshot.take(webView, region: args.region) { result in
                    switch result {
                    case .success(let png): invoke.resolve(["png": png.base64EncodedString()])
                    case .failure(let failure): invoke.reject(failure.rawValue)
                    }
                }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func notify(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(NotificationArgs.self)
        guard args.body.utf8.count <= 1024 else { invoke.reject(NSLocalizedString("Notification is too long", bundle: AppLocalization.bundle, comment: "")); return }
        let content = UNMutableNotificationContent()
        content.title = "RisuNest"
        content.body = args.body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            if let error = error { invoke.reject(error.localizedDescription) } else { invoke.resolve() }
        }
    }

    private func finishExit() -> Never {
        let task = leaveTask
        leaveTask = .invalid
        if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
        Darwin.exit(0)
    }

    /// Returns to the Home Screen and ends the process once the app is in the background.
    @objc func leaveApp(_ invoke: Invoke) {
        invoke.resolve()
        DispatchQueue.main.async {
            guard !self.leaving else { return }
            self.leaving = true
            let application = UIApplication.shared
            // Keep the app running after the departure save until it is ready to exit.
            self.leaveTask = application.beginBackgroundTask(withName: "RisuNest app exit") { self.finishExit() }
            // An activity outlives the process, so the exit waits until iOS has ended them all.
            var activitiesEnded = true
            if #available(iOS 16.2, *), let presenter = self.liveActivityPresenter as? LiveActivityPresenter {
                activitiesEnded = false
                presenter.endAll {
                    activitiesEnded = true
                    self.leaveCheck?()
                }
            }
            // Private, undocumented: animates back to the Home Screen as the Home gesture does.
            let suspend = NSSelectorFromString("suspend")
            if application.responds(to: suspend) { application.perform(suspend) }
            var schedule = AppLeaveSchedule(requestedAt: ProcessInfo.processInfo.systemUptime)
            // Runs on every poll and as soon as the app reaches the background, the save ends or the activities end.
            self.leaveCheck = {
                // The save may come from a departure before this request, such as Home pressed while the exit waited for sync.
                let saving = self.departureSave.map { self.tasks[$0] != nil } ?? false
                if schedule.shouldExit(now: ProcessInfo.processInfo.systemUptime,
                                       inBackground: application.applicationState == .background,
                                       saving: saving || !activitiesEnded) {
                    self.finishExit()
                }
            }
            func poll() {
                self.leaveCheck?()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1, execute: poll)
            }
            poll()
        }
    }

    @objc func openSettings(_ invoke: Invoke) {
        DispatchQueue.main.async {
            UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!, options: [:]) { opened in
                invoke.resolve(["opened": opened])
            }
        }
    }

    @objc func authenticate(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(WebAuthenticationArgs.self)
        guard let authorizationUrl = URL(string: args.authorizationUrl),
              authorizationUrl.scheme == "https",
              URL(string: "\(args.callbackScheme):/")?.scheme == args.callbackScheme else {
            invoke.resolve(["status": "failed"])
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                invoke.resolve(["status": "failed"])
                return
            }
            guard self.authenticationSession == nil else {
                invoke.resolve(["status": "busy"])
                return
            }
            guard self.authenticationPresentationAnchor() != nil else {
                invoke.resolve(["status": "presentation-unavailable"])
                return
            }
            let session = ASWebAuthenticationSession(
                url: authorizationUrl,
                callbackURLScheme: args.callbackScheme
            ) { [weak self] callbackUrl, error in
                DispatchQueue.main.async {
                    self?.authenticationSession = nil
                    if let callbackUrl = callbackUrl {
                        invoke.resolve([
                            "status": "succeeded",
                            "callbackUrl": callbackUrl.absoluteString
                        ])
                    } else if let authenticationError = error as? ASWebAuthenticationSessionError,
                              authenticationError.code == .canceledLogin {
                        invoke.resolve(["status": "cancelled"])
                    } else {
                        invoke.resolve(["status": "failed"])
                    }
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = args.prefersEphemeral
            self.authenticationSession = session
            if !session.start() {
                self.authenticationSession = nil
                invoke.resolve(["status": "failed"])
            }
        }
    }

    @objc func cancelAuthentication(_ invoke: Invoke) {
        DispatchQueue.main.async { [weak self] in
            self?.authenticationSession?.cancel()
            invoke.resolve()
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        authenticationPresentationAnchor() ?? ASPresentationAnchor()
    }

    private func authenticationPresentationAnchor() -> ASPresentationAnchor? {
        if let window = webView?.window { return window }
        return UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }?
            .windows
            .first { $0.isKeyWindow }
    }

    private func sweepStaging() {
        guard !stagingSweepStarted, let staging = staging else { return }
        stagingSweepStarted = true
        portableSources.sweepCopies(staging: staging)
        NativeFileState(staging: staging).sweep(staleBefore: Date().addingTimeInterval(-60))
    }

    private func stageFile(_ url: URL) throws -> [String: Any] {
        sweepStaging()
        guard let staging = staging else { throw rootUnavailable() }
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let folder = staging.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let destination = folder.appendingPathComponent(url.lastPathComponent)
            var coordinationError: NSError?
            var copyError: Error?
            NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { source in
                do { try FileManager.default.copyItem(at: source, to: destination) }
                catch { copyError = error }
            }
            if let error = coordinationError { throw error }
            if let error = copyError { throw error }
            let values = try destination.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard values.isRegularFile == true else { throw CocoaError(.fileReadUnsupportedScheme) }
            let handle = try FileHandle(forWritingTo: destination)
            handle.synchronizeFile()
            handle.closeFile()
            return ["cancelled": false, "path": destination.path, "name": url.lastPathComponent,
                    "bytes": values.fileSize ?? 0, "mimeType": UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? ""]
        } catch {
            if FileManager.default.fileExists(atPath: folder.path) {
                do { try FileManager.default.removeItem(at: folder) }
                catch let cleanupError {
                    throw NSError(domain: "RisuNest.FileSelection", code: 1, userInfo: [
                        NSLocalizedDescriptionKey: error.localizedDescription + "\n" + cleanupError.localizedDescription,
                        NSUnderlyingErrorKey: error
                    ])
                }
            }
            throw error
        }
    }

    @objc func receiveOpenedFiles(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(OpenedArgs.self)
        // Enqueued before the staging below, so the main queue counts this delivery before it finishes.
        DispatchQueue.main.async { self.openedFilesStaging += 1 }
        fileQueue.async {
            var entries: [[String: String]] = []
            let inbox = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?
                .appendingPathComponent("Inbox", isDirectory: true)
            for text in args.urls {
                guard let url = URL(string: text), url.isFileURL else { continue }
                do {
                    guard let staged = try NativeFileState.stageOpenedFile(url, inbox: inbox, stage: self.stageFile) else { continue }
                    entries.append(["path": staged["path"] as! String])
                } catch { entries.append(["name": url.lastPathComponent, "code": "source-copy-failed"]) }
            }
            DispatchQueue.main.async {
                self.openedFiles.append(contentsOf: entries)
                self.openedFilesStaging -= 1
                // Files opened while others are still staged reach the web app together and import in one batch.
                if self.openedFilesStaging == 0 && !self.openedFiles.isEmpty {
                    self.webView?.evaluateJavaScript("window.dispatchEvent(new Event('risunest-ios-opened-files'))")
                }
            }
            invoke.resolve()
        }
    }

    @objc func takeOpenedFiles(_ invoke: Invoke) {
        DispatchQueue.main.async {
            // Files still being staged arrive with the event that follows them.
            guard self.openedFilesStaging == 0 else { return invoke.resolve(["files": [[String: String]]()]) }
            let files = self.openedFiles
            self.openedFiles.removeAll()
            invoke.resolve(["files": files])
        }
    }

    private func failPreparation(_ invoke: Invoke, folder: URL?, error: Error) {
        if let folder = folder { try? FileManager.default.removeItem(at: folder) }
        if let id = publicationId, let staging = staging {
            try? FileManager.default.removeItem(at: staging.appendingPathComponent("receipts/\(id).json"))
        }
        pickerCall = nil
        publicationId = nil
        exportCopy = nil
        exporting = false
        rewritablePicker = false
        invoke.reject(error.localizedDescription)
    }

    private func present(_ picker: UIDocumentPickerViewController, invoke: Invoke, multiple: Bool = false, batch: Bool = false, partial: Bool = false) {
        guard pickerCall == nil else { invoke.reject(NSLocalizedString("A file picker is already open", bundle: AppLocalization.bundle, comment: "")); return }
        guard let controller = webView?.window?.rootViewController else {
            failPreparation(invoke, folder: exportCopy?.deletingLastPathComponent(), error: CocoaError(.featureUnsupported)); return
        }
        var presenter = controller
        while let child = presenter.presentedViewController { presenter = child }
        pickerCall = invoke
        fileBatchPicker = batch
        filePartialPicker = partial
        picker.delegate = self
        picker.allowsMultipleSelection = multiple
        presenter.present(picker, animated: true)
    }

    @objc func pickFile(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard self.pickerCall == nil else { invoke.reject(NSLocalizedString("A file picker is already open", bundle: AppLocalization.bundle, comment: "")); return }
            self.exporting = false
            self.rewritablePicker = false
            self.portablePicker = false
            self.present(UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false), invoke: invoke)
        }
    }

    @objc func pickFiles(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PickFilesArgs.self)
        DispatchQueue.main.async {
            guard self.pickerCall == nil else { invoke.reject(NSLocalizedString("A file picker is already open", bundle: AppLocalization.bundle, comment: "")); return }
            self.exporting = false
            self.rewritablePicker = false
            self.portablePicker = false
            self.present(UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false),
                         invoke: invoke, multiple: args.multiple, batch: true, partial: args.partial ?? false)
        }
    }

    @objc func pickBackupSource(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard self.pickerCall == nil else { invoke.reject(NSLocalizedString("A file picker is already open", bundle: AppLocalization.bundle, comment: "")); return }
            self.exporting = false
            self.rewritablePicker = false
            self.portablePicker = true
            self.present(UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false), invoke: invoke)
        }
    }

    @objc func portableSourceDescriptor(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceArgs.self)
        do { invoke.resolve(try portableSources.descriptor(token: args.token, jobId: args.jobId)) }
        catch { invoke.reject(NSLocalizedString("Portable source is unavailable", bundle: AppLocalization.bundle, comment: "")) }
    }

    @objc func releasePortableSource(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceArgs.self)
        // Signal a running copy before queueing the descriptor and scope cleanup.
        _ = portableSources.cancelCopy(token: args.token, jobId: args.jobId)
        if args.jobId == nil { invoke.resolve(portableSources.release(token: args.token, jobId: nil)) }
        else { fileQueue.async { invoke.resolve(self.portableSources.release(token: args.token, jobId: args.jobId)) } }
    }

    @objc func portableSourceOrphans(_ invoke: Invoke) {
        fileQueue.async {
            do { invoke.resolve(try self.portableSources.orphanReceipts().map { $0.receipt }) }
            catch { invoke.reject(NSLocalizedString("Backup source cleanup failed", bundle: AppLocalization.bundle, comment: ""), code: "cleanup-failed") }
        }
    }
    @objc func acknowledgePortableSourceOrphan(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceArgs.self)
        invoke.resolve(portableSources.acknowledgeOrphan(token: args.token))
    }
    @objc func beginPortableSourceProbe(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceProbeArgs.self)
        do { try portableSources.beginProbe(token: args.token, probeId: args.probeId); invoke.resolve(true) }
        catch { invoke.resolve(false) }
    }
    @objc func endPortableSourceProbe(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceProbeArgs.self)
        invoke.resolve(portableSources.endProbe(token: args.token, probeId: args.probeId))
    }

    @objc func discardBackupSource(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceArgs.self)
        _ = portableSources.cancelCopy(token: args.token, jobId: nil)
        invoke.resolve(portableSources.release(token: args.token, jobId: nil))
    }

    @objc func confirmPortableSourceFormat(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PortableSourceFormatArgs.self)
        do { try portableSources.confirm(token: args.token, format: args.format); invoke.resolve() }
        catch { invoke.reject(NSLocalizedString("Portable source ownership changed", bundle: AppLocalization.bundle, comment: "")) }
    }

    @objc func materializeBackupSource(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(BackupSourceCopyArgs.self)
        guard let staging = staging else { invoke.reject(rootUnavailable().localizedDescription); return }
        fileQueue.async {
            do {
                invoke.resolve(try self.portableSources.materialize(token: args.token, staging: staging) { progress in
                    try? args.onProgress?.send(progress)
                })
            }
            catch {
                let code = (error as? PortableSourceError)?.copyFailureCode ?? "spool-write-failed"
                invoke.reject(NSLocalizedString("Backup source could not be copied", bundle: AppLocalization.bundle, comment: ""), code: code)
            }
        }
    }

    @objc func setDataRoot(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(DataRootArgs.self)
        let root = URL(fileURLWithPath: args.dataRoot, isDirectory: true).standardizedFileURL
        guard root.path.hasPrefix("/") else { invoke.reject(NSLocalizedString("Expected an absolute data root", bundle: AppLocalization.bundle, comment: "")); return }
        DispatchQueue.main.async {
            self.dataRoot = root
            self.fileQueue.async { self.sweepStaging() }
            invoke.resolve()
        }
    }

    private func rootUnavailable() -> NSError {
        NSError(
            domain: "RisuNest",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: NSLocalizedString("The application data root has not been received yet", bundle: AppLocalization.bundle, comment: "")]
        )
    }

    private func ownedFile(_ path: String, under root: URL) throws -> URL {
        let url = URL(fileURLWithPath: path).standardizedFileURL
        let resolved = url.resolvingSymlinksInPath()
        let base = root.resolvingSymlinksInPath().path + "/"
        guard resolved.path.hasPrefix(base),
              (try resolved.resourceValues(forKeys: [.isRegularFileKey])).isRegularFile == true else {
            throw NSError(domain: "RisuNest", code: 1, userInfo: [NSLocalizedDescriptionKey: NSLocalizedString("Expected an app-owned regular file", bundle: AppLocalization.bundle, comment: "")])
        }
        return resolved
    }

    @objc func exportFile(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(ExportArgs.self)
        DispatchQueue.main.async {
            guard self.pickerCall == nil else { invoke.reject(NSLocalizedString("A file picker is already open", bundle: AppLocalization.bundle, comment: "")); return }
            do {
                guard !args.suggestedName.isEmpty, args.suggestedName != ".", args.suggestedName != "..",
                      !args.suggestedName.contains("/"), !args.suggestedName.contains("\\"),
                      args.suggestedName.utf8.count <= 240 else {
                    invoke.reject(NSLocalizedString("Invalid export filename", bundle: AppLocalization.bundle, comment: "")); return
                }
                guard let root = self.dataRoot, let staging = self.staging else {
                    invoke.reject(self.rootUnavailable().localizedDescription); return
                }
                let source = try self.ownedFile(args.sourcePath, under: root)
                guard UUID(uuidString: args.requestId) != nil else { invoke.reject(NSLocalizedString("Invalid publication identifier", bundle: AppLocalization.bundle, comment: "")); return }
                let receipt = staging.appendingPathComponent("receipts/\(args.requestId).json")
                guard !FileManager.default.fileExists(atPath: receipt.path) else { invoke.reject(NSLocalizedString("Publication identifier already used", bundle: AppLocalization.bundle, comment: "")); return }
                try FileManager.default.createDirectory(at: receipt.deletingLastPathComponent(), withIntermediateDirectories: true)
                let folder = staging.appendingPathComponent(UUID().uuidString, isDirectory: true)
                try JSONSerialization.data(withJSONObject: NativeFileState.pendingReceipt(folder: folder.lastPathComponent, retained: args.retained)).write(to: receipt, options: .atomic)
                self.publicationId = args.requestId
                // Reserve the picker before copying so overlapping requests cannot race.
                self.pickerCall = invoke
                self.fileQueue.async {
                    self.sweepStaging()
                    do {
                        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                        let copy = folder.appendingPathComponent(args.suggestedName)
                        try FileManager.default.copyItem(at: source, to: copy)
                        DispatchQueue.main.async {
                            self.pickerCall = nil
                            self.exportCopy = copy
                            self.exporting = true
                            self.rewritablePicker = false
                            self.present(UIDocumentPickerViewController(forExporting: [copy], asCopy: true), invoke: invoke)
                        }
                    } catch {
                        DispatchQueue.main.async { self.failPreparation(invoke, folder: folder, error: error) }
                    }
                }
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc func pickRewritableFile(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(RewritableArgs.self)
        DispatchQueue.main.async {
            guard self.pickerCall == nil else { invoke.reject(NSLocalizedString("A file picker is already open", bundle: AppLocalization.bundle, comment: "")); return }
            guard !args.suggestedName.isEmpty, args.suggestedName != ".", args.suggestedName != "..",
                  !args.suggestedName.contains("/"), !args.suggestedName.contains("\\"),
                  args.suggestedName.utf8.count <= 240 else {
                invoke.reject(NSLocalizedString("Invalid export filename", bundle: AppLocalization.bundle, comment: "")); return
            }
            guard let staging = self.staging else { invoke.reject(self.rootUnavailable().localizedDescription); return }
            let folder = staging.appendingPathComponent(UUID().uuidString, isDirectory: true)
            do {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let placeholder = folder.appendingPathComponent(args.suggestedName)
                try Data().write(to: placeholder)
                self.exportCopy = placeholder
                self.exporting = false
                self.portablePicker = false
                self.rewritablePicker = true
                // Moving the placeholder, unlike exporting a copy, returns a security-scoped destination the app can write again.
                self.present(UIDocumentPickerViewController(forExporting: [placeholder], asCopy: false), invoke: invoke)
            } catch {
                try? FileManager.default.removeItem(at: folder)
                invoke.reject(error.localizedDescription)
            }
        }
    }

    @objc func rewriteFile(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(RewriteArgs.self)
        DispatchQueue.main.async {
            guard let url = self.rewritableFile else { invoke.reject(NSLocalizedString("No rewritable file was picked", bundle: AppLocalization.bundle, comment: "")); return }
            self.fileQueue.async {
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                var coordinationError: NSError?
                var writeError: Error?
                NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &coordinationError) { target in
                    do { try Data(args.text.utf8).write(to: target) }
                    catch { writeError = error }
                }
                if let error = coordinationError { invoke.reject(error.localizedDescription); return }
                if let error = writeError { invoke.reject(error.localizedDescription); return }
                invoke.resolve()
            }
        }
    }

    @objc func discardFile(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(PathArgs.self)
        do {
            guard let staging = staging else { invoke.reject(rootUnavailable().localizedDescription); return }
            let file = try ownedFile(args.path, under: staging)
            try NativeFileState.discardStagedFile(file, staging: staging)
            invoke.resolve()
        } catch { invoke.reject(error.localizedDescription) }
    }

    @objc func publication(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(EndArgs.self)
        guard UUID(uuidString: args.id) != nil else { invoke.reject(NSLocalizedString("Invalid publication identifier", bundle: AppLocalization.bundle, comment: "")); return }
        guard let staging = staging else { invoke.reject(rootUnavailable().localizedDescription); return }
        // After the start sweep, a receipt an earlier run left reads as interrupted.
        fileQueue.async {
            self.sweepStaging()
            let receipt = staging.appendingPathComponent("receipts/\(args.id).json")
            guard FileManager.default.fileExists(atPath: receipt.path) else { invoke.resolve(["state": "unknown"]); return }
            guard let data = try? Data(contentsOf: receipt),
                  let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                invoke.reject(NSLocalizedString("Invalid publication receipt", bundle: AppLocalization.bundle, comment: "")); return
            }
            invoke.resolve(result)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finishPicker(["cancelled": true])
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = pickerCall else { return }
        guard let url = urls.first else {
            pickerCall = nil
            call.reject(NSLocalizedString("The file picker returned no document", bundle: AppLocalization.bundle, comment: ""))
            return
        }
        if rewritablePicker {
            rewritableFile = url
            finishPicker(["cancelled": false])
            return
        }
        if exporting {
            let size = (try? exportCopy?.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            finishPicker(["cancelled": false, "bytes": size])
            return
        }
        if portablePicker {
            portableSources.select(url, owner: sourceOwner) { result in
                DispatchQueue.main.async {
                    switch result {
                    case .success(let value): self.finishPicker(value)
                    case .failure: self.pickerCall = nil; call.reject(NSLocalizedString("Portable source must be a seekable file", bundle: AppLocalization.bundle, comment: ""))
                    }
                }
            }
            return
        }
        let batch = fileBatchPicker
        let partial = filePartialPicker
        fileQueue.async {
            var staged: [[String: Any]] = []
            var failures: [[String: Any]] = []
            do {
                for source in batch ? urls : [url] {
                    do { staged.append(try self.stageFile(source)) }
                    catch let error where partial {
                        failures.append(["name": source.lastPathComponent, "message": error.localizedDescription])
                    }
                }
                let result: [String: Any] = batch ? ["cancelled": false, "files": staged, "failures": failures] : staged[0]
                DispatchQueue.main.async { self.finishPicker(result) }
            } catch {
                var message = error.localizedDescription
                for file in staged {
                    if let path = file["path"] as? String {
                        do { try FileManager.default.removeItem(at: URL(fileURLWithPath: path).deletingLastPathComponent()) }
                        catch { message += "\n" + error.localizedDescription }
                    }
                }
                let failure = message
                DispatchQueue.main.async { self.pickerCall = nil; call.reject(failure) }
            }
        }
    }

    @objc func acknowledgePublication(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(EndArgs.self)
        guard UUID(uuidString: args.id) != nil else { invoke.reject(NSLocalizedString("Invalid publication identifier", bundle: AppLocalization.bundle, comment: "")); return }
        guard let staging = staging else { invoke.reject(rootUnavailable().localizedDescription); return }
        fileQueue.async {
            self.sweepStaging()
            do {
                try NativeFileState(staging: staging).acknowledge(args.id)
                invoke.resolve()
            } catch { invoke.reject(error.localizedDescription) }
        }
    }

    private func finishPicker(_ result: [String: Any]) {
        let call = pickerCall
        pickerCall = nil
        if exporting, let id = publicationId, let staging = staging {
            do {
                try NativeFileState(staging: staging).complete(id, result: result)
            } catch {
                // Keep both the native handoff and pending receipt for explicit recovery.
                publicationId = nil
                exportCopy = nil
                exporting = false
                call?.reject(NSLocalizedString("File publication receipt could not be saved", bundle: AppLocalization.bundle, comment: ""))
                return
            }
        }
        publicationId = nil
        if let copy = exportCopy { try? FileManager.default.removeItem(at: copy.deletingLastPathComponent()) }
        exportCopy = nil
        exporting = false
        rewritablePicker = false
        call?.resolve(result)
    }

    deinit {
        portableSources.retireUnclaimed(owner: sourceOwner)
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }
}

@_cdecl("init_plugin_ios_native")
public func initPlugin() -> Plugin { IosNativePlugin() }

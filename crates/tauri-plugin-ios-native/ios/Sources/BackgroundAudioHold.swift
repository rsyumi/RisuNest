import AVFoundation
import UIKit

/// Keeps RisuNest scheduled after it leaves the screen while work that asked for it runs.
/// An inaudible loop plays through a playback session that mixes with other apps' audio,
/// which the app's `audio` background mode lets continue in the background.
/// Every method runs on the main queue.
final class BackgroundAudioHold {
    private var owners = Set<String>()
    private var player: AVAudioPlayer?
    private var observers: [NSObjectProtocol] = []
    private var lastPageContact = Date()
    private var watchdog: Timer?
    private var lingering: DispatchWorkItem?
    // A running page calls the plugin every few seconds while it holds work.
    private static let pageSilenceLimit: TimeInterval = 60
    // Work that the end of a task starts in the background has this long to take the loop over.
    private static let linger: TimeInterval = 5

    /// Receives the work the hold dropped because the page stopped running in the background.
    var onPageSilent: ((Set<String>) -> Void)?
    /// Called once the loop has stopped.
    var onStopped: (() -> Void)?
    /// Called after a call, an alarm, Siri, a route change or a media server reset may have paused the loop or
    /// let it play again.
    var onPlayingChanged: (() -> Void)?
    private var interrupted = false

    var ownerIds: Set<String> { owners }

    /// The loop plays, or plays on for work that ended moments ago in the background.
    var isHolding: Bool { !observers.isEmpty }

    /// The loop is playing now rather than paused by an interruption.
    var isPlaying: Bool { !interrupted && player?.isPlaying == true }

    func holds(_ id: String) -> Bool { owners.contains(id) }

    /// Returns whether the loop is playing for this work; work it cannot hold is left to the UIKit assertion.
    func acquire(_ id: String) -> Bool {
        lingering?.cancel()
        lingering = nil
        owners.insert(id)
        if observers.isEmpty { start() } else { play() }
        if player?.isPlaying == true { return true }
        release(id)
        return false
    }

    /// Records that the page is running.
    func pageContacted() { lastPageContact = Date() }

    /// Plays the loop again for the work it still holds, as after an interruption that never reported its end.
    func resume() { play() }

    func release(_ id: String) {
        guard owners.remove(id) != nil, owners.isEmpty else { return }
        guard UIApplication.shared.applicationState == .background else { return finish() }
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, self.owners.isEmpty else { return }
            self.finish()
        }
        lingering = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.linger, execute: item)
    }

    func releaseAll() {
        guard !owners.isEmpty || !observers.isEmpty else { return }
        owners.removeAll()
        finish()
    }

    private func start() {
        let center = NotificationCenter.default
        observers = [
            // A call, an alarm or Siri pauses the loop; once it is over the loop plays again.
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
                guard let self = self else { return }
                if type == .began {
                    NSLog("RisuNest background audio interrupted")
                    self.interrupted = true
                    self.onPlayingChanged?()
                } else if type == .ended {
                    NSLog("RisuNest background audio interruption ended")
                    self.play()
                    self.onPlayingChanged?()
                }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                self?.play()
                self?.onPlayingChanged?()
            },
            // The media server restarted, and every player it served is gone.
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
                self?.player = nil
                self?.play()
                self?.onPlayingChanged?()
            },
        ]
        lastPageContact = Date()
        // A suspended page cannot finish the work, so the app would play on until the user returns.
        watchdog = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in self?.checkPage() }
        play()
    }

    private func checkPage() {
        guard !owners.isEmpty, UIApplication.shared.applicationState == .background,
              Date().timeIntervalSince(lastPageContact) > Self.pageSilenceLimit else { return }
        let dropped = owners
        NSLog("RisuNest background audio stopped: the page stopped running")
        releaseAll()
        onPageSilent?(dropped)
    }

    private func play() {
        guard !owners.isEmpty else { return }
        if player?.isPlaying == true {
            interrupted = false
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, options: .mixWithOthers)
            try session.setActive(true)
            let current = try player ?? Self.loopPlayer()
            player = current
            if current.play() {
                interrupted = false
            } else {
                NSLog("RisuNest background audio did not start")
            }
        } catch {
            NSLog("RisuNest background audio unavailable: %@", "\(error)")
        }
    }

    private func finish() {
        lingering?.cancel()
        lingering = nil
        watchdog?.invalidate()
        watchdog = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        player?.stop()
        player = nil
        interrupted = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        onStopped?()
    }

    private static func loopPlayer() throws -> AVAudioPlayer {
        let loop = try AVAudioPlayer(data: inaudiblePCM())
        loop.numberOfLoops = -1
        loop.volume = 0.01
        loop.prepareToPlay()
        return loop
    }

    /// One second of 8 kHz, 16-bit mono WAV alternating between the two smallest nonzero samples.
    private static func inaudiblePCM() -> Data {
        let sampleRate: UInt32 = 8_000
        let dataBytes = sampleRate * 2
        var wav = Data(capacity: 44 + Int(dataBytes))
        func put(_ text: String) { wav.append(contentsOf: Array(text.utf8)) }
        func put<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        put("RIFF"); put(UInt32(36) + dataBytes); put("WAVE")
        put("fmt "); put(UInt32(16)); put(UInt16(1)); put(UInt16(1))
        put(sampleRate); put(sampleRate * 2); put(UInt16(2)); put(UInt16(16))
        put("data"); put(dataBytes)
        for index in 0..<Int(sampleRate) { put(Int16(index.isMultiple(of: 2) ? 1 : -1)) }
        return wav
    }
}

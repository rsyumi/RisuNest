import AVFoundation

/// Keeps RisuNest scheduled after it leaves the screen while work that asked for it runs.
/// An inaudible loop plays through a playback session that mixes with other apps' audio,
/// which the app's `audio` background mode lets continue in the background.
/// Every method runs on the main queue.
final class BackgroundAudioHold {
    private var owners = Set<String>()
    private var player: AVAudioPlayer?
    private var observers: [NSObjectProtocol] = []

    var ownerIds: Set<String> { owners }

    func holds(_ id: String) -> Bool { owners.contains(id) }

    /// Returns whether the loop is playing for this work; work it cannot hold is left to the UIKit assertion.
    func acquire(_ id: String) -> Bool {
        owners.insert(id)
        if owners.count == 1 { start() }
        if player?.isPlaying == true { return true }
        release(id)
        return false
    }

    func release(_ id: String) {
        guard owners.remove(id) != nil, owners.isEmpty else { return }
        finish()
    }

    func releaseAll() {
        guard !owners.isEmpty else { return }
        owners.removeAll()
        finish()
    }

    private func start() {
        let center = NotificationCenter.default
        observers = [
            // A call, an alarm or Siri pauses the loop; once it is over the loop plays again.
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap(AVAudioSession.InterruptionType.init)
                if type == .ended { self?.play() }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                self?.play()
            },
            // The media server restarted, and every player it served is gone.
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
                self?.player = nil
                self?.play()
            },
        ]
        play()
    }

    private func play() {
        guard !owners.isEmpty, player?.isPlaying != true else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, options: .mixWithOthers)
            try session.setActive(true)
            let current = try player ?? Self.loopPlayer()
            player = current
            if !current.play() { NSLog("RisuNest background audio did not start") }
        } catch {
            NSLog("RisuNest background audio unavailable: %@", "\(error)")
        }
    }

    private func finish() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        player?.stop()
        player = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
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

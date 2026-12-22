import Foundation

/// The page supplies its active language. Until then, use the system's choice for this app.
enum AppLocalization {
    // File errors can be read off the main queue while the user changes language.
    private static let lock = NSLock()
    private static var selected = Bundle.main

    static var bundle: Bundle {
        lock.lock()
        defer { lock.unlock() }
        return selected
    }

    static func select(_ locale: String, resources: URL? = Bundle.main.resourceURL) {
        let next: Bundle?
        switch locale {
        case "ko", "en", "ja", "zh-Hans", "zh-Hant", "de", "es", "vi":
            next = resources.flatMap { Bundle(url: $0.appendingPathComponent("\(locale).lproj")) }
        default:
            next = nil
        }
        lock.lock()
        selected = next ?? .main
        lock.unlock()
    }
}

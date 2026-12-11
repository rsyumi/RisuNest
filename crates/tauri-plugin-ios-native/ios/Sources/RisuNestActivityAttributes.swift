#if canImport(ActivityKit)
import ActivityKit
import Foundation

/// The Live Activity shown while RisuNest keeps itself running in the background.
/// The widget extension compiles this same file, so the app and the widget decode the same state.
@available(iOS 16.1, *)
public struct RisuNestActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        public var title: String
        /// The start of the elapsed time shown; nil shows no time.
        public var since: Date?

        public init(title: String, since: Date?) {
            self.title = title
            self.since = since
        }
    }

    public init() {}
}
#endif

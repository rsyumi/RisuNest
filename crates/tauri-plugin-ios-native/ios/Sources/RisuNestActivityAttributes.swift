#if canImport(ActivityKit)
import ActivityKit
import Foundation

/// The Live Activity shown while RisuNest keeps itself running in the background.
/// The widget extension compiles this same file, so the app and the widget decode the same state.
@available(iOS 16.1, *)
public struct RisuNestActivityAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        public var title: String
        public var detail: String?
        /// 0 to 100, or nil when the work reports no progress.
        public var percent: Int?
        /// The start of the elapsed time shown; nil shows no time.
        public var since: Date?
        /// Shown instead once the app stops updating the activity.
        public var stoppedTitle: String
        public var stoppedDetail: String

        public init(title: String, detail: String?, percent: Int?, since: Date?, stoppedTitle: String, stoppedDetail: String) {
            self.title = title
            self.detail = detail
            self.percent = percent
            self.since = since
            self.stoppedTitle = stoppedTitle
            self.stoppedDetail = stoppedDetail
        }
    }

    public init() {}
}
#endif

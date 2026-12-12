import ActivityKit
import SwiftUI
import WidgetKit

@main
struct RisuNestLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        RisuNestLiveActivity()
    }
}

private let accent = Color(red: 0.357, green: 0.549, blue: 0.969)

struct RisuNestLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RisuNestActivityAttributes.self) { context in
            LockScreenView(state: context.state)
                .activityBackgroundTint(Color(red: 0.110, green: 0.118, blue: 0.157))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AppMark(size: 36)
                        .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Elapsed(since: context.state.since)
                        .font(.title3.weight(.semibold).monospacedDigit())
                        .frame(maxWidth: 96, alignment: .trailing)
                        .padding(.trailing, 6)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    Text(context.state.title)
                        .font(.headline)
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 6)
                }
            } compactLeading: {
                AppMark(size: 22)
            } compactTrailing: {
                Elapsed(since: context.state.since)
                    .font(.footnote.weight(.semibold).monospacedDigit())
                    .frame(maxWidth: 52, alignment: .trailing)
            } minimal: {
                AppMark(size: 22)
            }
            .keylineTint(accent)
        }
    }
}

private struct LockScreenView: View {
    let state: RisuNestActivityAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                AppMark(size: 22)
                Text("RisuNest")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Color(red: 0.651, green: 0.671, blue: 0.733))
            }
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(state.title)
                    .font(.headline)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Elapsed(since: state.since)
                    .font(.headline.monospacedDigit())
                    .frame(maxWidth: 96, alignment: .trailing)
            }
        }
        .foregroundStyle(.white)
        .padding(16)
    }
}

/// Counts on the device: iOS refuses updates while the app runs in the background, so nothing else could move it.
private struct Elapsed: View {
    let since: Date?

    var body: some View {
        if let since = since {
            Text(timerInterval: since...Date.distantFuture, countsDown: false)
                .multilineTextAlignment(.trailing)
        }
    }
}

private struct AppMark: View {
    let size: CGFloat

    var body: some View {
        Image("AppMark")
            .resizable()
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.225, style: .continuous))
    }
}

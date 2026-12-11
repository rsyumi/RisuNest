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
private let compactAccent = Color(red: 0.561, green: 0.690, blue: 1.0)
private let secondary = Color(red: 0.788, green: 0.800, blue: 0.839)

struct RisuNestLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RisuNestActivityAttributes.self) { context in
            LockScreenView(context: context)
                .activityBackgroundTint(Color(red: 0.110, green: 0.118, blue: 0.157))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AppMark(stale: context.isStale, size: 36)
                        .padding(.leading, 6)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Elapsed(context: context)
                        .font(.title3.weight(.semibold).monospacedDigit())
                        .frame(maxWidth: 96, alignment: .trailing)
                        .padding(.trailing, 6)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    StatusLines(context: context, large: true)
                        .padding(.horizontal, 6)
                }
            } compactLeading: {
                AppMark(stale: context.isStale, size: 22)
            } compactTrailing: {
                CompactValue(context: context)
            } minimal: {
                MinimalMark(context: context)
            }
            .keylineTint(accent)
        }
    }
}

private struct LockScreenView: View {
    let context: ActivityViewContext<RisuNestActivityAttributes>

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                AppMark(stale: context.isStale, size: 22)
                Text("RisuNest")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Color(red: 0.651, green: 0.671, blue: 0.733))
            }
            StatusLines(context: context, large: false)
        }
        .foregroundStyle(.white)
        .padding(16)
    }
}

/// The title with the elapsed time, the second line and the progress, or the stopped state once stale.
private struct StatusLines: View {
    let context: ActivityViewContext<RisuNestActivityAttributes>
    let large: Bool

    var body: some View {
        let state = context.state
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(context.isStale ? state.stoppedTitle : state.title)
                    .font(.headline)
                    .foregroundStyle(context.isStale ? secondary : .white)
                    .lineLimit(1)
                if !large {
                    Spacer(minLength: 0)
                    Elapsed(context: context)
                        .font(.headline.monospacedDigit())
                        .frame(maxWidth: 96, alignment: .trailing)
                }
            }
            if let detail = context.isStale ? Optional(state.stoppedDetail) : state.detail {
                Text(detail)
                    .font(.subheadline)
                    .foregroundStyle(secondary)
                    .lineLimit(2)
            }
            if !context.isStale, let percent = state.percent {
                HStack(spacing: 10) {
                    ProgressView(value: Double(percent), total: 100)
                        .tint(accent)
                    Text("\(percent)%")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(secondary)
                }
                .padding(.top, 4)
            }
        }
    }
}

/// Counts on the device, so it keeps moving between updates.
private struct Elapsed: View {
    let context: ActivityViewContext<RisuNestActivityAttributes>

    var body: some View {
        if !context.isStale, let since = context.state.since {
            Text(timerInterval: since...Date.distantFuture, countsDown: false)
                .multilineTextAlignment(.trailing)
        }
    }
}

private struct CompactValue: View {
    let context: ActivityViewContext<RisuNestActivityAttributes>

    var body: some View {
        if context.isStale {
            Image(systemName: "pause.fill")
                .foregroundStyle(.gray)
        } else if let percent = context.state.percent {
            Text("\(percent)%")
                .font(.footnote.weight(.semibold).monospacedDigit())
                .foregroundStyle(compactAccent)
        } else if let since = context.state.since {
            Text(timerInterval: since...Date.distantFuture, countsDown: false)
                .font(.footnote.weight(.semibold).monospacedDigit())
                .multilineTextAlignment(.trailing)
                .frame(maxWidth: 52, alignment: .trailing)
        }
    }
}

private struct MinimalMark: View {
    let context: ActivityViewContext<RisuNestActivityAttributes>

    var body: some View {
        if !context.isStale, let percent = context.state.percent {
            ZStack {
                Circle()
                    .stroke(Color.white.opacity(0.18), lineWidth: 2.5)
                Circle()
                    .trim(from: 0, to: CGFloat(percent) / 100)
                    .stroke(accent, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                AppMark(stale: false, size: 14)
            }
        } else {
            AppMark(stale: context.isStale, size: 22)
        }
    }
}

private struct AppMark: View {
    let stale: Bool
    let size: CGFloat

    var body: some View {
        Image("AppMark")
            .resizable()
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.225, style: .continuous))
            .opacity(stale ? 0.45 : 1)
    }
}

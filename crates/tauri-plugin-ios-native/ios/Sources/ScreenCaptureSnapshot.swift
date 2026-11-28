import UIKit
import WebKit

/// A rectangle in fractions of the web view's visible area.
struct ScreenCaptureRegion: Decodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

enum ScreenCaptureSnapshot {
    /// Takes a PNG of `region` of the web view's visible area, or of all of it, at the screen's pixel
    /// density, and passes it to `completion`, or `nil` when the snapshot failed.
    static func take(_ webView: WKWebView, region: ScreenCaptureRegion?, completion: @escaping (Data?) -> Void) {
        let area = visibleArea(of: webView)
        guard !area.isEmpty else { completion(nil); return }
        var rect = area
        if let region = region {
            guard let mapped = Self.rect(region, in: area, scale: max(webView.traitCollection.displayScale, 1)) else {
                completion(nil)
                return
            }
            rect = mapped
        }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = rect
        configuration.afterScreenUpdates = true
        webView.takeSnapshot(with: configuration) { image, error in
            guard let image = image, error == nil else { completion(nil); return }
            DispatchQueue.global(qos: .userInitiated).async { completion(image.pngData()) }
        }
    }

    /// The part of the web view that shows the page. Unless the page asks for `viewport-fit=cover`,
    /// WebKit keeps the page inside the safe area through the scroll view's content insets.
    static func visibleArea(of webView: WKWebView) -> CGRect {
        webView.bounds.inset(by: webView.scrollView.adjustedContentInset)
    }

    /// Maps `region` onto `area` with each edge on the nearest device pixel, or `nil` when no pixel remains.
    static func rect(_ region: ScreenCaptureRegion, in area: CGRect, scale: CGFloat) -> CGRect? {
        func edge(_ fraction: Double, _ length: CGFloat) -> CGFloat { (CGFloat(fraction) * length * scale).rounded() / scale }
        let left = edge(region.x, area.width), right = edge(region.x + region.width, area.width)
        let top = edge(region.y, area.height), bottom = edge(region.y + region.height, area.height)
        guard right > left, bottom > top else { return nil }
        return CGRect(x: area.minX + left, y: area.minY + top, width: right - left, height: bottom - top)
    }
}

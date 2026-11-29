import UIKit
import WebKit

/// A rectangle in points of the web view's visible area, which are CSS pixels, from its top left corner.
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

    /// Maps `region` onto `area` with each edge on the nearest device pixel inside it. A region
    /// narrower than a device pixel keeps the pixel it rounds to; an empty area, or a region that
    /// starts outside it, has none.
    static func rect(_ region: ScreenCaptureRegion, in area: CGRect, scale: CGFloat) -> CGRect? {
        let pixel = 1 / scale
        func span(_ start: Double, _ length: Double, _ size: CGFloat) -> (CGFloat, CGFloat)? {
            guard size >= pixel, CGFloat(start) < size else { return nil }
            func edge(_ points: Double) -> CGFloat { min((CGFloat(points) * scale).rounded() / scale, size) }
            let low = edge(start), high = edge(start + length)
            return high > low ? (low, high - low) : (min(low, size - pixel), pixel)
        }
        guard let horizontal = span(region.x, region.width, area.width),
              let vertical = span(region.y, region.height, area.height) else { return nil }
        return CGRect(x: area.minX + horizontal.0, y: area.minY + vertical.0, width: horizontal.1, height: vertical.1)
    }
}

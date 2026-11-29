package io.github.rsyumi.risunest

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.view.View
import android.view.ViewTreeObserver
import android.webkit.WebView
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor

private const val SCREEN_CAPTURE_TIMEOUT_MS = 10_000L

/** The reply when the screen does not show the region: no pixels, where null is a failure. */
private val SCREEN_CAPTURE_OUTSIDE = ByteArray(0)

internal data class ScreenCaptureBounds(val left: Int, val top: Int, val right: Int, val bottom: Int) {
  val width get() = right - left
  val height get() = bottom - top
}

/**
 * Pixel bounds in a [width] by [height] pixel view of a region given in CSS pixels, at [pixelRatio]
 * view pixels per CSS pixel, with each edge on the nearest pixel inside the view as the page draws
 * a box's edges. A region narrower than a pixel keeps the pixel it rounds to; an empty view, or a
 * region that starts outside the view, has none. An infinite size reaches the far edge.
 */
internal fun screenCaptureBounds(
  width: Int, height: Int, x: Double, y: Double, regionWidth: Double, regionHeight: Double, pixelRatio: Double,
): ScreenCaptureBounds? {
  fun span(start: Double, length: Double, size: Int): Pair<Int, Int>? {
    if (size <= 0 || start * pixelRatio >= size) return null
    // One rounding of one product: dividing by a viewport size first moves edges by a pixel.
    fun edge(css: Double) = (css * pixelRatio).roundToInt().coerceIn(0, size)
    val low = edge(start)
    val high = edge(start + length)
    return if (high > low) low to high else low.coerceAtMost(size - 1).let { it to it + 1 }
  }
  val (left, right) = span(x, regionWidth, width) ?: return null
  val (top, bottom) = span(y, regionHeight, height) ?: return null
  return ScreenCaptureBounds(left, top, right, bottom)
}

/** PNG snapshots of a region of the WebView as the window shows it, answered once through [reply], null on failure. */
internal class AndroidScreenCapture(
  private val activity: Activity,
  private val reply: (Long, ByteArray?) -> Unit,
) {
  // Separate from the activity's handler, whose callbacks are cleared on destroy.
  private val handler = Handler(Looper.getMainLooper())
  private val encoder = Dispatchers.Default.asExecutor()

  fun command(id: Long, webView: WebView, x: Double, y: Double, width: Double, height: Double, pixelRatio: Double) {
    val request = Request(id, webView, x, y, width, height, pixelRatio)
    handler.post { request.guarded { request.start() } }
  }

  private inner class Request(
    private val id: Long,
    private val webView: WebView,
    private val x: Double,
    private val y: Double,
    private val width: Double,
    private val height: Double,
    private val pixelRatio: Double,
  ) {
    private val answered = AtomicBoolean(false)
    private val deadline = Runnable { answer(null) }
    private val open get() = !answered.get()

    fun answer(png: ByteArray?) {
      if (!answered.compareAndSet(false, true)) return
      handler.removeCallbacks(deadline)
      reply(id, png)
    }

    fun guarded(step: () -> Unit) {
      try {
        step()
      } catch (_: Throwable) {
        answer(null)
      }
    }

    fun start() {
      handler.postDelayed(deadline, SCREEN_CAPTURE_TIMEOUT_MS)
      if (!webView.isAttachedToWindow || webView.width <= 0 || webView.height <= 0) return answer(null)
      // A generation running in the background keeps the page visible, but the screen does not show it.
      if (webView.windowVisibility != View.VISIBLE) return answer(SCREEN_CAPTURE_OUTSIDE)
      // The page rounds its viewport's size, so it can ask for a region past the view's far edge.
      if (bounds() == null) return answer(SCREEN_CAPTURE_OUTSIDE)
      // Completes once the web content changed before this call is ready to be drawn.
      webView.postVisualStateCallback(id, object : WebView.VisualStateCallback() {
        override fun onComplete(requestId: Long) = guarded {
          if (!open) return@guarded
          if (Build.VERSION.SDK_INT >= 26) copyAfterNextDraw() else drawWebView()
        }
      })
    }

    private fun bounds(): ScreenCaptureBounds? =
      if (!webView.isAttachedToWindow) null else screenCaptureBounds(webView.width, webView.height, x, y, width, height, pixelRatio)

    @RequiresApi(26)
    private fun copyAfterNextDraw() {
      webView.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
        override fun onPreDraw(): Boolean {
          if (webView.viewTreeObserver.isAlive) webView.viewTreeObserver.removeOnPreDrawListener(this)
          // Posted, so the copy is queued behind the frame this pass hands to the renderer.
          handler.post { guarded { copyWindow() } }
          return true
        }
      })
      webView.invalidate()
    }

    @RequiresApi(26)
    private fun copyWindow() {
      if (!open) return
      val bounds = bounds() ?: return answer(null)
      val location = IntArray(2).also(webView::getLocationInWindow)
      val source = Rect(bounds.left, bounds.top, bounds.right, bounds.bottom).apply { offset(location[0], location[1]) }
      val bitmap = Bitmap.createBitmap(bounds.width, bounds.height, Bitmap.Config.ARGB_8888)
      try {
        PixelCopy.request(activity.window, source, bitmap, { result ->
          guarded {
            if (result == PixelCopy.SUCCESS && open) encode(bitmap)
            else {
              bitmap.recycle()
              answer(null)
            }
          }
        }, handler)
      } catch (error: Throwable) {
        bitmap.recycle()
        throw error
      }
    }

    private fun drawWebView() {
      val bounds = bounds() ?: return answer(null)
      val bitmap = Bitmap.createBitmap(bounds.width, bounds.height, Bitmap.Config.ARGB_8888)
      try {
        val canvas = Canvas(bitmap)
        // A direct draw skips the parent's scroll offset, and the WebView draws its page at that offset.
        canvas.translate(-(webView.scrollX + bounds.left).toFloat(), -(webView.scrollY + bounds.top).toFloat())
        webView.draw(canvas)
      } catch (error: Throwable) {
        bitmap.recycle()
        throw error
      }
      encode(bitmap)
    }

    private fun encode(bitmap: Bitmap) {
      encoder.execute {
        guarded {
          val out = ByteArrayOutputStream()
          val encoded = try {
            open && bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
          } finally {
            bitmap.recycle()
          }
          answer(if (encoded && out.size() > 0) out.toByteArray() else null)
        }
      }
    }
  }
}

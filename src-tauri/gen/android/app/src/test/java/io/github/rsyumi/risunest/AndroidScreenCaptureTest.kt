package io.github.rsyumi.risunest

import android.webkit.WebView
import java.lang.reflect.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidScreenCaptureTest {
  @Test fun cssRegionsMapToThePixelEdgesThePageDraws() {
    val whole = Double.POSITIVE_INFINITY
    assertEquals(ScreenCaptureBounds(0, 0, 1080, 2088), screenCaptureBounds(1080, 2088, 0.0, 0.0, whole, whole, 2.75))
    // A 1080 x 2088 pixel view at 2.75, which the page measures as 393 x 760 CSS pixels.
    assertEquals(ScreenCaptureBounds(322, 908, 762, 1183), screenCaptureBounds(1080, 2088, 322 / 2.75, 908 / 2.75, 160.0, 100.0, 2.75))
    assertEquals(ScreenCaptureBounds(880, 1925, 1080, 2088), screenCaptureBounds(1080, 2088, 320.0, 700.0, 73.0, 60.0, 2.75))
    assertEquals(ScreenCaptureBounds(2381, 0, 2561, 15), screenCaptureBounds(2561, 1370, 1587.0, 0.0, 120.0, 10.0, 1.5))
  }

  @Test fun regionsNarrowerThanAPixelKeepOneAndRegionsOutsideHaveNoBounds() {
    assertEquals(ScreenCaptureBounds(100, 100, 101, 600), screenCaptureBounds(1000, 1000, 100.0, 100.0, 0.4, 500.0, 1.0))
    assertEquals(ScreenCaptureBounds(100, 999, 600, 1000), screenCaptureBounds(1000, 1000, 100.0, 999.8, 500.0, 0.2, 1.0))
    assertNull(screenCaptureBounds(1000, 1000, 1000.0, 0.0, 10.0, 10.0, 1.0))
    assertNull(screenCaptureBounds(0, 2400, 0.0, 0.0, 1.0, 1.0, 1.0))
  }

  @Test fun rustCallsTheCaptureHooksByTheirJniSignatures() {
    val double = Double::class.javaPrimitiveType
    val command = MainActivity::class.java.getDeclaredMethod(
      "screenCaptureCommand", Long::class.javaPrimitiveType, WebView::class.java, double, double, double, double, double,
    )
    assertEquals(Void.TYPE, command.returnType)
    val reply = MainActivity::class.java.getDeclaredMethod("screenCaptureReply", Long::class.javaPrimitiveType, ByteArray::class.java)
    assertTrue(Modifier.isNative(reply.modifiers))
    assertEquals(Void.TYPE, reply.returnType)
  }
}

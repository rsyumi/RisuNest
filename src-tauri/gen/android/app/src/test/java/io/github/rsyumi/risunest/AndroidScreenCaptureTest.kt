package io.github.rsyumi.risunest

import android.webkit.WebView
import java.lang.reflect.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidScreenCaptureTest {
  @Test fun regionFractionsMapToPixelEdgesRoundedInsideTheView() {
    assertEquals(ScreenCaptureBounds(0, 0, 1080, 2400), screenCaptureBounds(1080, 2400, 0.0, 0.0, 1.0, 1.0))
    assertEquals(ScreenCaptureBounds(270, 1200, 810, 1800), screenCaptureBounds(1080, 2400, 0.25, 0.5, 0.5, 0.25))
    assertEquals(ScreenCaptureBounds(100, 201, 251, 300), screenCaptureBounds(1000, 1000, 0.1004, 0.2006, 0.1506, 0.0994))
    assertEquals(ScreenCaptureBounds(540, 0, 1080, 2400), screenCaptureBounds(1080, 2400, 0.5, 0.0, 0.501, 1.0))
  }

  @Test fun regionsWithoutAPixelAndEmptyViewsHaveNoBounds() {
    assertNull(screenCaptureBounds(1000, 1000, 0.1, 0.1, 0.0004, 0.5))
    assertNull(screenCaptureBounds(1000, 1000, 0.1, 0.1, 0.5, 0.0004))
    assertNull(screenCaptureBounds(0, 2400, 0.0, 0.0, 1.0, 1.0))
  }

  @Test fun rustCallsTheCaptureHooksByTheirJniSignatures() {
    val double = Double::class.javaPrimitiveType
    val command = MainActivity::class.java.getDeclaredMethod(
      "screenCaptureCommand", Long::class.javaPrimitiveType, WebView::class.java, double, double, double, double,
    )
    assertEquals(Void.TYPE, command.returnType)
    val reply = MainActivity::class.java.getDeclaredMethod("screenCaptureReply", Long::class.javaPrimitiveType, ByteArray::class.java)
    assertTrue(Modifier.isNative(reply.modifiers))
    assertEquals(Void.TYPE, reply.returnType)
  }
}

package com.fresnohernandez99.pasalo

import android.app.PictureInPictureParams
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.util.Rational
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat

class MainActivity : TauriActivity() {
  /** The page asked for the floating window when the app is left (a mission is being travelled to). */
  private var pipOffered = false
  private var started = false
  private var resumed = false
  /** The WebView was woken up by `syncFloating`, not by the activity being in front. */
  private var drawingWhilePaused = false

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    // Antes de Android 11 no hay insets de verdad del teclado (androidx los
    // estima) y la barra de navegación tapaba el chat y las pestañas (Redmi
    // 9A, Android 10). Ahí la ventana queda entre las barras, como siempre, y
    // el teclado la encoge (adjustResize): la página no tiene que restar nada.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      WindowCompat.setDecorFitsSystemWindows(window, true)
    }
    super.onCreate(savedInstanceState)
  }

  // ---------- the floating map (picture-in-picture) ----------
  //
  // While a mission is being travelled to, leaving the app shrinks it to a
  // small window that stays over whatever is opened next. Android treats the
  // app as paused while it floats, and the activity this one extends pauses
  // the WebView whenever the app is paused, so here the WebView is woken up
  // again for as long as the window is in view.

  private val canFloat
    get() = packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)

  private fun pipParams(): PictureInPictureParams {
    val params = PictureInPictureParams.Builder().setAspectRatio(Rational(3, 4))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      // Android 12+: the system does it by itself when the app is left.
      params.setAutoEnterEnabled(pipOffered)
      // A map, not a video: do not stretch the last frame while resizing.
      params.setSeamlessResizeEnabled(false)
    }
    return params.build()
  }

  fun offerPictureInPicture(on: Boolean) {
    if (!canFloat) return
    pipOffered = on
    try {
      setPictureInPictureParams(pipParams())
    } catch (_: Exception) {
      // Some devices declare the feature and still refuse: no floating map there.
    }
  }

  /** Before Android 12 the app has to ask for the window itself, as it is being left. */
  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (!pipOffered || !canFloat || Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return
    try {
      enterPictureInPictureMode(pipParams())
    } catch (_: Exception) {
    }
  }

  override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    syncFloating()
    PasaloPlugin.floating(isInPictureInPictureMode)
  }

  private fun syncFloating() {
    val draw = started && !resumed && isInPictureInPictureMode
    if (draw == drawingWhilePaused) return
    drawingWhilePaused = draw
    PasaloPlugin.drawWhilePaused(draw)
  }

  override fun onStart() {
    super.onStart()
    started = true
    PasaloService.appVisible(true)
    syncFloating()
  }

  override fun onResume() {
    super.onResume() // Wakes the WebView up.
    resumed = true
    drawingWhilePaused = false
  }

  override fun onPause() {
    super.onPause() // Pauses the WebView.
    resumed = false
    drawingWhilePaused = false
    syncFloating()
  }

  override fun onStop() {
    super.onStop()
    started = false
    PasaloService.appVisible(false)
    syncFloating()
  }
}

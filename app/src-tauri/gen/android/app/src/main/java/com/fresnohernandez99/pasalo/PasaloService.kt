package com.fresnohernandez99.pasalo

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Servicio en primer plano mientras Pasalo está en línea o en una llamada:
 * sin él Android mata el proceso en segundo plano y se pierden la conexión y
 * el código de iroh. La notificación trae «Cerrar», que cierra la app entera.
 *
 * It also runs while a mission is being travelled to, so guidance (and the
 * home-screen widget) go on with the app out of sight. The page gets no
 * positions of its own then, so the service asks the system for them and
 * passes them in (`PasaloPlugin.fix`).
 */
class PasaloService : Service() {
  companion object {
    private const val CHANNEL = "pasalo_online"
    private const val NOTIFICATION = 4645
    private const val ACTION_CLOSE = "com.fresnohernandez99.pasalo.CLOSE"

    /** Llamada en marcha: 0 ninguna, 1 de voz, 2 de vídeo. */
    const val MEDIA_NONE = 0
    const val MEDIA_VOICE = 1
    const val MEDIA_VIDEO = 2

    /** Why the service runs: online or in a call (`media`), or guiding to a mission. */
    private var online = false
    private var media = MEDIA_NONE
    @Volatile var guiding = false
      private set
    /** Whether the app is on screen (as a floating window too). */
    private var visible = true
    private var running: PasaloService? = null

    fun keepAlive(context: Context, on: Boolean, media: Int) {
      online = on
      this.media = if (on) media else MEDIA_NONE
      sync(context)
    }

    fun guidance(context: Context, on: Boolean) {
      if (guiding == on) return
      guiding = on
      sync(context)
    }

    fun appVisible(visible: Boolean) {
      this.visible = visible
      running?.syncLocation()
    }

    private fun sync(context: Context) {
      if (online || guiding) {
        try {
          ContextCompat.startForegroundService(context, Intent(context, PasaloService::class.java))
        } catch (_: Exception) {
          // Asked for with the app out of sight: Android refuses, and it stays as it was.
        }
      } else {
        context.stopService(Intent(context, PasaloService::class.java))
      }
      running?.syncLocation()
    }
  }

  private var locating = false
  private val locationListener = object : LocationListener {
    override fun onLocationChanged(location: Location) {
      PasaloPlugin.fix(location.latitude, location.longitude, if (location.hasAccuracy()) location.accuracy else 50f)
    }

    // Abstract before Android 11.
    @Deprecated("Deprecated in Java")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    override fun onProviderEnabled(provider: String) {}
    override fun onProviderDisabled(provider: String) {}
  }

  private fun canLocate() =
    ContextCompat.checkSelfPermission(this, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

  /** Positions are asked for only while guiding with the app out of sight: on screen the page has its own. */
  private fun syncLocation() {
    val want = guiding && !visible && canLocate()
    if (want == locating) return
    locating = want
    val manager = getSystemService(LocationManager::class.java) ?: return
    try {
      if (!want) {
        manager.removeUpdates(locationListener)
        return
      }
      if (Build.VERSION.SDK_INT >= 31 && manager.hasProvider(LocationManager.FUSED_PROVIDER)) {
        // As precise as the page's own positions: turns are announced by distance.
        val request = android.location.LocationRequest.Builder(1000L)
          .setQuality(android.location.LocationRequest.QUALITY_HIGH_ACCURACY)
          .build()
        manager.requestLocationUpdates(LocationManager.FUSED_PROVIDER, request, mainExecutor, locationListener)
      } else {
        manager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, locationListener, Looper.getMainLooper())
      }
    } catch (_: Exception) {
      locating = false
    }
  }

  override fun onCreate() {
    super.onCreate()
    running = this
  }

  override fun onDestroy() {
    locating = false
    try {
      getSystemService(LocationManager::class.java)?.removeUpdates(locationListener)
    } catch (_: Exception) {
    }
    if (running === this) running = null
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_CLOSE) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
      android.os.Process.killProcess(android.os.Process.myPid())
      return START_NOT_STICKY
    }
    val notification = notification(media)
    try {
      ServiceCompat.startForeground(this, NOTIFICATION, notification, types(media, guiding && canLocate()))
    } catch (e: Exception) {
      // Sin permiso de cámara o micrófono (o arrancado en segundo plano): al
      // menos se mantiene la conexión.
      try {
        ServiceCompat.startForeground(this, NOTIFICATION, notification, types(MEDIA_NONE, false))
      } catch (_: Exception) {
        stopSelf()
      }
    }
    syncLocation()
    return START_NOT_STICKY
  }

  // En una llamada también micrófono (y cámara): si no, Android los corta al
  // salir de la app o apagar la pantalla.
  private fun types(media: Int, location: Boolean): Int {
    if (Build.VERSION.SDK_INT < 34) return if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_MANIFEST else 0
    var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
    if (location) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
    if (media >= MEDIA_VOICE) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    if (media >= MEDIA_VIDEO) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
    return types
  }

  private fun notification(media: Int): Notification {
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
      val channel = NotificationChannel(CHANNEL, getString(R.string.service_channel), NotificationManager.IMPORTANCE_LOW)
      channel.setShowBadge(false)
      manager.createNotificationChannel(channel)
    }
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    val open = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), flags
    )
    val close = PendingIntent.getService(
      this, 1, Intent(this, PasaloService::class.java).setAction(ACTION_CLOSE), flags
    )
    val text = getString(
      when {
        media != MEDIA_NONE -> R.string.service_call
        guiding -> R.string.service_guiding
        else -> R.string.service_online
      }
    )
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_pasalo)
      .setContentTitle(getString(R.string.app_name))
      .setContentText(text)
      .setContentIntent(open)
      .setOngoing(true)
      .setSilent(true)
      .setCategory(if (media == MEDIA_NONE) NotificationCompat.CATEGORY_SERVICE else NotificationCompat.CATEGORY_CALL)
      .addAction(0, getString(R.string.service_close), close)
      .build()
  }
}

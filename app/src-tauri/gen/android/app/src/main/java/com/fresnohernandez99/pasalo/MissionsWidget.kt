package com.fresnohernandez99.pasalo

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.util.Base64
import android.view.View
import android.widget.RemoteViews
import java.io.File

/**
 * The home-screen widget of the missions. While a mission is being travelled
 * to it shows the next turn over a picture of the map; otherwise the next
 * mission. A tap opens the missions.
 *
 * The page decides what it shows (`PasaloPlugin.missionsWidget`): the texts
 * come already written in the user's language, and the map as a picture, as
 * a widget cannot hold a live map. What was shown last is kept, so the widget
 * can be drawn again when the launcher asks with the app closed.
 */
class MissionsWidget : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    draw(context)
  }

  companion object {
    const val ACTION_OPEN = "com.fresnohernandez99.pasalo.MISSIONS"
    private const val PREFS = "missions_widget"
    private const val MODE_GUIDE = "guide"

    private fun component(context: Context) = ComponentName(context, MissionsWidget::class.java)

    private fun mapFile(context: Context) = File(context.filesDir, "missions-widget-map.jpg")

    fun count(context: Context): Int =
      AppWidgetManager.getInstance(context)?.getAppWidgetIds(component(context))?.size ?: 0

    /** Asks the launcher to add a widget. False if it cannot be asked (old Android, or a launcher without it). */
    fun pin(context: Context): Boolean {
      if (android.os.Build.VERSION.SDK_INT < 26) return false
      val manager = AppWidgetManager.getInstance(context) ?: return false
      if (!manager.isRequestPinAppWidgetSupported) return false
      return try {
        manager.requestPinAppWidget(component(context), null, null)
      } catch (_: Exception) {
        false
      }
    }

    fun show(context: Context, mode: String, arrow: String, title: String, text: String, sub: String, image: String) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
        .putString("mode", mode).putString("arrow", arrow).putString("title", title)
        .putString("text", text).putString("sub", sub).apply()
      try {
        if (mode != MODE_GUIDE) mapFile(context).delete()
        else if (image.isNotEmpty()) mapFile(context).writeBytes(Base64.decode(image, Base64.DEFAULT))
      } catch (_: Exception) {
        // No picture this time: the texts are still shown.
      }
      draw(context)
    }

    private fun draw(context: Context) {
      val manager = AppWidgetManager.getInstance(context) ?: return
      val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      var mode = prefs.getString("mode", "") ?: ""
      // Guidance does not outlive the app: what was kept from it is old.
      val stale = mode == MODE_GUIDE && !PasaloService.guiding
      if (stale) mode = ""
      val title = if (mode.isEmpty()) context.getString(R.string.widget_name) else prefs.getString("title", "") ?: ""
      val text = if (mode.isEmpty()) context.getString(R.string.widget_open) else prefs.getString("text", "") ?: ""
      val arrow = if (mode == MODE_GUIDE) prefs.getString("arrow", "") ?: "" else ""
      val sub = if (mode.isEmpty()) "" else prefs.getString("sub", "") ?: ""

      val views = RemoteViews(context.packageName, R.layout.widget_missions)
      views.setTextViewText(R.id.widget_title, title)
      views.setTextViewText(R.id.widget_text, text)
      views.setViewVisibility(R.id.widget_text, if (text.isEmpty()) View.GONE else View.VISIBLE)
      views.setTextViewText(R.id.widget_arrow, arrow)
      views.setViewVisibility(R.id.widget_arrow, if (arrow.isEmpty()) View.GONE else View.VISIBLE)
      views.setTextViewText(R.id.widget_sub, sub)
      views.setViewVisibility(R.id.widget_sub, if (sub.isEmpty()) View.GONE else View.VISIBLE)

      val map = if (mode == MODE_GUIDE && mapFile(context).exists()) BitmapFactory.decodeFile(mapFile(context).path) else null
      if (map != null) views.setImageViewBitmap(R.id.widget_map, map)
      views.setViewVisibility(R.id.widget_map, if (map != null) View.VISIBLE else View.GONE)

      val open = Intent(context, MainActivity::class.java).setAction(ACTION_OPEN).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
      views.setOnClickPendingIntent(
        R.id.widget_root,
        PendingIntent.getActivity(context, 4650, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE),
      )
      try {
        manager.updateAppWidget(component(context), views)
      } catch (_: Exception) {
        // The launcher refused it (too large a picture, say): it keeps what it had.
      }
    }
  }
}

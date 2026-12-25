package xyz.tradingjournal.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import org.json.JSONObject
import java.io.BufferedReader
import java.net.HttpURLConnection
import java.net.URL

class ApiException(message: String, val status: Int) : Exception(message)

class Api(private val context: Context) {
    companion object { const val BASE = "https://trading.312522.xyz" }
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)
    var cookie: String?
        get() = prefs.getString("cookie", null)
        private set(v) { prefs.edit().putString("cookie", v).apply() }

    private fun conn(path: String, method: String): HttpURLConnection {
        val c = URL(BASE + path).openConnection() as HttpURLConnection
        c.requestMethod = method
        c.connectTimeout = 15000; c.readTimeout = 30000
        c.setRequestProperty("Accept", "application/json")
        cookie?.let { c.setRequestProperty("Cookie", it) }
        return c
    }

    fun request(path: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        val c = conn(path, method)
        if (body != null) {
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            c.outputStream.use { it.write(body.toString().toByteArray()) }
        }
        c.headerFields["Set-Cookie"]?.firstOrNull()?.let { cookie = it.substringBefore(";") }
        val stream = if (c.responseCode in 200..299) c.inputStream else c.errorStream
        val text = stream?.bufferedReader()?.use(BufferedReader::readText) ?: ""
        val json = when { text.trim().startsWith("{") -> JSONObject(text); text.trim().startsWith("[") -> JSONObject().put("items", org.json.JSONArray(text)); else -> JSONObject().put("raw", text) }
        if (c.responseCode !in 200..299) throw ApiException(json.optString("error", "请求失败 (${c.responseCode})"), c.responseCode)
        return json
    }

    fun login(password: String) {
        val r = request("/api/auth/login", "POST", JSONObject().put("password", password))
        if (!r.optBoolean("success")) throw ApiException(r.optString("error", "登录失败"), 401)
    }
    fun logout() { try { request("/api/auth/logout", "POST", JSONObject()) } catch (_: Exception) {}; cookie = null }
    fun bitmap(url: String): Bitmap? = try {
        val full = if (url.startsWith("http")) url else BASE + url
        val c = URL(full).openConnection() as HttpURLConnection
        cookie?.let { c.setRequestProperty("Cookie", it) }
        c.inputStream.use { BitmapFactory.decodeStream(it) }
    } catch (_: Exception) { null }
}

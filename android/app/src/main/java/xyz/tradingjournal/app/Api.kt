package xyz.tradingjournal.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.UUID

class ApiException(message: String, val status: Int) : Exception(message)

/**
 * 服务器地址由用户在登录页 / 设置页填写，保存在 SharedPreferences，
 * 不再硬编码任何固定域名。所有请求与图片地址都基于该地址拼接。
 */
class Api(private val context: Context) {
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    /**
     * 会话过期回调：任意接口返回 401（登录 / 退出接口除外）时清掉本地
     * Cookie 并触发，UI 层据此自动跳回登录页。回调可能在 IO 线程触发。
     */
    @Volatile
    var onSessionExpired: (() -> Unit)? = null

    private fun handleUnauthorized(path: String, code: Int) {
        if (code != 401) return
        if (path.contains("/api/auth/login") || path.contains("/api/auth/logout")) return
        if (cookie.isNullOrBlank()) return
        cookie = null
        onSessionExpired?.invoke()
    }

    /** 已保存的服务器地址（已规范化：带协议、无尾斜杠），未设置时为空字符串。 */
    var serverUrl: String
        get() = prefs.getString(KEY_SERVER, "") ?: ""
        set(value) {
            val normalized = normalizeServer(value)
            if (normalized != serverUrl) {
                // 换了服务器，旧站点的登录 Cookie 不再适用，一并清掉。
                prefs.edit().putString(KEY_SERVER, normalized).remove(KEY_COOKIE).apply()
            }
        }

    var cookie: String?
        get() = prefs.getString(KEY_COOKIE, null)
        private set(v) {
            if (v.isNullOrBlank()) prefs.edit().remove(KEY_COOKIE).apply()
            else prefs.edit().putString(KEY_COOKIE, v).apply()
        }

    val isLoggedIn: Boolean get() = serverUrl.isNotBlank() && !cookie.isNullOrBlank()

    /** 把相对路径（/api/...、/i/...）拼到当前服务器地址上；绝对地址原样返回。 */
    fun resolveUrl(pathOrUrl: String): String {
        val raw = pathOrUrl.trim()
        if (raw.isEmpty()) return raw
        if (raw.startsWith("http://") || raw.startsWith("https://")) return raw
        val base = serverUrl
        if (base.isBlank()) return raw
        return if (raw.startsWith("/")) base + raw else "$base/$raw"
    }

    private fun requireServer() {
        if (serverUrl.isBlank()) throw ApiException("请先填写服务器地址", 0)
    }

    private fun conn(path: String, method: String): HttpURLConnection {
        requireServer()
        val c = URL(resolveUrl(path)).openConnection() as HttpURLConnection
        c.requestMethod = method
        c.connectTimeout = 15_000
        c.readTimeout = 60_000
        c.instanceFollowRedirects = true
        c.setRequestProperty("Accept", "application/json")
        c.setRequestProperty("User-Agent", "TradingJournal-Android/1.2.1")
        c.setRequestProperty("Accept-Encoding", "identity")
        cookie?.let { c.setRequestProperty("Cookie", it) }
        return c
    }

    private fun captureCookie(c: HttpURLConnection) {
        val headers = c.headerFields.entries
            .firstOrNull { it.key?.equals("Set-Cookie", ignoreCase = true) == true }
            ?.value ?: return
        val pairs = headers.mapNotNull { header ->
            val pair = header.substringBefore(";").trim()
            val name = pair.substringBefore("=", "").trim()
            val value = pair.substringAfter("=", "").trim()
            val expired = header.contains("Max-Age=0", ignoreCase = true) || value.isEmpty()
            if (name.isEmpty() || expired) null else "$name=$value"
        }
        if (pairs.isNotEmpty()) cookie = pairs.joinToString("; ")
        else if (headers.isNotEmpty()) cookie = null
    }

    private fun readJson(c: HttpURLConnection, path: String): JSONObject {
        captureCookie(c)
        val code = c.responseCode
        handleUnauthorized(path, code)
        val stream = if (code in 200..299) c.inputStream else c.errorStream
        val text = stream?.bufferedReader()?.use(BufferedReader::readText) ?: ""
        val trimmed = text.trim()
        val json = when {
            trimmed.startsWith("{") -> runCatching { JSONObject(trimmed) }
                .getOrElse { JSONObject().put("raw", text) }
            trimmed.startsWith("[") -> JSONObject().put(
                "items",
                runCatching { JSONArray(trimmed) }.getOrElse { JSONArray() }
            )
            trimmed.isEmpty() -> JSONObject()
            else -> JSONObject().put("raw", text)
        }
        if (code !in 200..299) {
            val message = json.optString("error").ifBlank { json.optString("message") }
                .ifBlank { "请求失败 ($code)" }
            throw ApiException(message, code)
        }
        return json
    }

    /** 通用 JSON 请求，支持 GET / POST / PUT / DELETE。顶层数组响应会包进 items 键。 */
    fun request(path: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        return try {
            requestOnce(path, method, body)
        } catch (e: java.io.IOException) {
            if (method != "GET") throw e
            Thread.sleep(600)
            requestOnce(path, method, body)
        }
    }

    private fun requestOnce(path: String, method: String, body: JSONObject?): JSONObject {
        val c = conn(path, method)
        try {
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                c.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            return readJson(c, path)
        } finally {
            c.disconnect()
        }
    }

    /** multipart/form-data 上传：文本字段 + 一个文件字段。 */
    fun upload(
        path: String,
        fields: Map<String, String>,
        fileField: String,
        fileName: String,
        mimeType: String,
        bytes: ByteArray
    ): JSONObject {
        val boundary = "----TradingJournal" + UUID.randomUUID().toString().replace("-", "")
        val c = conn(path, "POST")
        try {
            c.doOutput = true
            c.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
            c.outputStream.use { out ->
                fun writeText(s: String) = out.write(s.toByteArray(Charsets.UTF_8))
                for ((name, value) in fields) {
                    writeText("--$boundary\r\n")
                    writeText("Content-Disposition: form-data; name=\"$name\"\r\n\r\n")
                    writeText(value)
                    writeText("\r\n")
                }
                val safeName = fileName.replace("\"", "").replace("\r", "").replace("\n", "")
                    .ifBlank { "image.jpg" }
                writeText("--$boundary\r\n")
                writeText(
                    "Content-Disposition: form-data; name=\"$fileField\"; filename=\"$safeName\"\r\n"
                )
                writeText("Content-Type: ${mimeType.ifBlank { "application/octet-stream" }}\r\n\r\n")
                out.write(bytes)
                writeText("\r\n--$boundary--\r\n")
            }
            return readJson(c, path)
        } finally {
            c.disconnect()
        }
    }

    /** 从相册 Uri 读取图片并上传到 /api/upload。 */
    fun uploadImage(uri: Uri, captionRaw: String, category: String): JSONObject {
        val caption = captionRaw.trim().take(200)
        val resolver = context.contentResolver
        val mime = resolver.getType(uri) ?: "image/jpeg"
        var name = "image.jpg"
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) cursor.getString(idx)?.takeIf { it.isNotBlank() }?.let { name = it }
            }
        }
        val bytes = resolver.openInputStream(uri)?.use { input ->
            val buffer = ByteArrayOutputStream()
            input.copyTo(buffer)
            buffer.toByteArray()
        } ?: throw ApiException("无法读取所选图片", 0)
        if (bytes.isEmpty()) throw ApiException("所选图片为空", 0)
        val fields = linkedMapOf<String, String>()
        if (caption.isNotBlank()) fields["caption"] = caption.trim()
        if (category.isNotBlank()) fields["category"] = category.trim()
        return upload("/api/upload", fields, "file", name, mime, bytes)
    }

    fun login(password: String) {
        requireServer()
        val r = request("/api/auth/login", "POST", JSONObject().put("password", password))
        if (r.has("success") && !r.optBoolean("success")) {
            throw ApiException(r.optString("error", "登录失败"), 401)
        }
        if (cookie.isNullOrBlank()) throw ApiException("登录失败：服务器未返回会话", 401)
    }

    fun logout() {
        try {
            if (serverUrl.isNotBlank()) request("/api/auth/logout", "POST", JSONObject())
        } catch (_: Exception) {
            // 网络失败也要清掉本地会话。
        } finally {
            cookie = null
        }
    }

    fun clearSession() {
        cookie = null
    }

    /** 下载图片并按最大边长采样解码，避免大图撑爆内存。失败返回 null。 */
    fun bitmap(url: String, maxSize: Int = 1280): Bitmap? {
        if (url.isBlank() || serverUrl.isBlank()) return null
        return try {
            val c = URL(resolveUrl(url)).openConnection() as HttpURLConnection
            c.connectTimeout = 15_000
            c.readTimeout = 60_000
            cookie?.let { c.setRequestProperty("Cookie", it) }
            try {
                val code = c.responseCode
                handleUnauthorized(url, code)
                if (code !in 200..299) return null
                val bytes = c.inputStream.use { it.readBytes() }
                if (bytes.isEmpty()) return null
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                var sample = 1
                while (bounds.outWidth / (sample * 2) >= maxSize ||
                    bounds.outHeight / (sample * 2) >= maxSize
                ) {
                    sample *= 2
                }
                val options = BitmapFactory.Options().apply { inSampleSize = sample }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
            } finally {
                c.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        private const val KEY_SERVER = "server_url"
        private const val KEY_COOKIE = "cookie"

        /** 规范化用户填写的服务器地址：去空白、自动补 https://、去尾斜杠。 */
        fun normalizeServer(rawInput: String): String {
            val raw = rawInput.trim().trimEnd('/')
            var value = raw.trim()
            if (value.isEmpty()) return ""
            if (!value.startsWith("http://", ignoreCase = true) &&
                !value.startsWith("https://", ignoreCase = true)
            ) {
                value = "https://$value"
            }
            return value.trimEnd('/')
        }

        fun encode(value: String): String = URLEncoder.encode(value, "UTF-8")
    }
}

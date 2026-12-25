package xyz.tradingjournal.app

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * AI 分析：用户自填 OpenAI 兼容接口（baseURL / API Key / 模型），仅保存在本机
 * 独立 SharedPreferences "ai_prefs"（不进偏好导出、不上传到交易服务器）。
 * 点「分析交易」时把统计摘要发给用户自己配置的模型，展示返回的分析结果。
 */
data class AiConfig(val baseUrl: String = "", val apiKey: String = "", val model: String = "") {
    val isReady: Boolean get() = baseUrl.isNotBlank() && apiKey.isNotBlank() && model.isNotBlank()

    /** 规范化后的 chat completions 地址：容忍填到 /v1 或完整路径。 */
    fun chatCompletionsUrl(): String {
        val base = baseUrl.trim().trimEnd('/')
        return if (base.endsWith("/chat/completions")) base else "$base/chat/completions"
    }
}

object AiStore {
    private const val PREFS_NAME = "ai_prefs"

    fun load(context: Context): AiConfig {
        val sp = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return AiConfig(
            baseUrl = sp.getString("base_url", "") ?: "",
            apiKey = sp.getString("api_key", "") ?: "",
            model = sp.getString("model", "") ?: ""
        )
    }

    fun save(context: Context, config: AiConfig) {
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString("base_url", config.baseUrl.trim().trimEnd('/'))
            .putString("api_key", config.apiKey.trim())
            .putString("model", config.model.trim())
            .apply()
    }

    fun clearKey(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().remove("api_key").apply()
    }
}

/** 设置页：AI 模型配置（自填、本地保存）+ 分析入口。 */
@Composable
fun AiSettingsSection(api: Api) {
    val context = LocalContext.current
    val initial = remember { AiStore.load(context) }
    var baseUrl by remember { mutableStateOf(initial.baseUrl) }
    var apiKey by remember { mutableStateOf(initial.apiKey) }
    var model by remember { mutableStateOf(initial.model) }
    var showKey by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
    var isError by remember { mutableStateOf(false) }

    AppCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.AutoAwesome, null, tint = MaterialTheme.colorScheme.primary)
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        "AI 分析",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        "OpenAI 兼容接口，配置只保存在本机",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall
                    )
                }
            }
            OutlinedTextField(
                value = baseUrl,
                onValueChange = { baseUrl = it },
                label = { Text("接口地址 baseURL") },
                placeholder = { Text("https://api.openai.com/v1") },
                supportingText = { Text("填到 /v1 即可，也可填完整 /chat/completions 地址；须为 https") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = apiKey,
                onValueChange = { apiKey = it },
                label = { Text("API Key") },
                placeholder = { Text("sk-…") },
                singleLine = true,
                visualTransformation = if (showKey) VisualTransformation.None
                else PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                trailingIcon = {
                    IconButton(onClick = { showKey = !showKey }) {
                        Icon(
                            if (showKey) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                            if (showKey) "隐藏 Key" else "显示 Key"
                        )
                    }
                },
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = model,
                onValueChange = { model = it },
                label = { Text("模型名称") },
                placeholder = { Text("如 gpt-4o-mini / deepseek-chat") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )
            MessageText(notice, isError = isError)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(
                    onClick = {
                        AiStore.clearKey(context)
                        apiKey = ""
                        notice = "已清除本机保存的 API Key"
                        isError = false
                    },
                    modifier = Modifier.weight(1f)
                ) { Text("清除 Key") }
                Button(
                    onClick = {
                        val config = AiConfig(baseUrl.trim(), apiKey.trim(), model.trim())
                        when {
                            config.baseUrl.isBlank() -> {
                                notice = "请填写接口地址 baseURL"; isError = true
                            }
                            !config.baseUrl.startsWith("https://", ignoreCase = true) -> {
                                notice = "接口地址须以 https:// 开头（明文 http 已被系统禁止）"
                                isError = true
                            }
                            config.model.isBlank() -> {
                                notice = "请填写模型名称"; isError = true
                            }
                            else -> {
                                AiStore.save(context, config)
                                notice = if (config.apiKey.isBlank()) {
                                    "已保存（尚未填写 API Key，分析前需补上）"
                                } else {
                                    "AI 配置已保存在本机"
                                }
                                isError = false
                            }
                        }
                    },
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.weight(1f)
                ) { Text("保存配置") }
            }
            Text(
                "分析时会把统计摘要（总盈亏、胜率、品种与月度表现、最近交易概况）" +
                    "发送到你配置的模型接口，不会发送密码与服务器地址。",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )
            AiAnalysisContent(api)
        }
    }
}

/** 「分析交易」按钮 + 结果展示（看板与设置页共用）。 */
@Composable
fun AiAnalysisContent(api: Api) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Button(
            onClick = {
                val config = AiStore.load(context)
                if (!config.isReady) {
                    error = "尚未配置 AI 模型：请到「设置 → AI 分析」填写 baseURL、API Key 与模型名称并保存"
                    result = null
                    return@Button
                }
                busy = true
                error = null
                scope.launch {
                    try {
                        result = withContext(Dispatchers.IO) { analyzeTrades(api, config) }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        error = e.message ?: "AI 分析失败，请检查接口配置与网络"
                    } finally {
                        busy = false
                    }
                }
            },
            enabled = !busy,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth().height(50.dp)
        ) {
            if (busy) {
                CircularProgressIndicator(
                    Modifier.size(18.dp),
                    color = MaterialTheme.colorScheme.onPrimary,
                    strokeWidth = 2.dp
                )
                Spacer(Modifier.width(8.dp))
                Text("AI 分析中…（可能需要几十秒）")
            } else {
                Icon(Icons.Default.AutoAwesome, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("分析交易")
            }
        }
        MessageText(error, isError = true)
        val text = result
        if (!text.isNullOrBlank()) {
            SelectionContainer {
                Text(text, style = MaterialTheme.typography.bodyMedium)
            }
            OutlinedButton(
                onClick = { clipboard.setText(AnnotatedString(text)) },
                modifier = Modifier.fillMaxWidth()
            ) {
                Icon(Icons.Default.ContentCopy, null, Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                Text("复制分析结果")
            }
            Text(
                "AI 生成内容仅供复盘参考，不构成投资建议。",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )
        }
    }
}

/** 拉统计数据 → 拼摘要 → 调模型。必须在 IO 线程调用。 */
private fun analyzeTrades(api: Api, config: AiConfig): String {
    val overview = api.request("/api/stats/overview")
    val symbols = runCatching {
        api.request("/api/stats/symbols").arrayOf("items", "symbols", "data")
    }.getOrDefault(emptyList())
    val monthly = runCatching {
        api.request("/api/stats/monthly").arrayOf("items", "monthly", "data")
    }.getOrDefault(emptyList())
    val trades = runCatching {
        api.request("/api/trades?page=1&limit=200").arrayOf("trades", "items", "data")
    }.getOrDefault(emptyList())

    val summary = buildString {
        appendLine("【总体】")
        appendLine(
            "总盈亏 ${fmtMoney(overview.numOrNull("total_return"))}，共 ${overview.int("total")} 笔，" +
                "胜 ${overview.int("wins")} / 败 ${overview.int("losses")} / 平 ${overview.int("breakevens")}，" +
                "平均盈亏比 ${fmtNum(overview.numOrNull("avg_rr"))}，" +
                "利润因子 ${fmtNum(overview.numOrNull("profit_factor"))}，" +
                "期望值 ${fmtMoney(overview.numOrNull("expectancy"))}，" +
                "最佳单笔 ${fmtMoney(overview.numOrNull("best_trade"))}，" +
                "最差单笔 ${fmtMoney(overview.numOrNull("worst_trade"))}，" +
                "平均盈利 ${fmtMoney(overview.numOrNull("avg_win"))}，" +
                "平均亏损 ${fmtMoney(overview.numOrNull("avg_loss"))}，" +
                "总手数 ${fmtNum(overview.numOrNull("total_lots"))}"
        )
        if (symbols.isNotEmpty()) {
            appendLine("【品种表现】")
            symbols.take(15).forEach { s ->
                appendLine(
                    "${s.textOr("symbol", "-")}：${s.int("trades")} 笔，胜 ${s.int("wins")}，" +
                        "总盈亏 ${fmtMoney(s.numOrNull("total_return"))}，" +
                        "平均盈亏比 ${fmtNum(s.numOrNull("avg_rr"))}"
                )
            }
        }
        if (monthly.isNotEmpty()) {
            appendLine("【月度表现】")
            monthly.take(12).forEach { m ->
                appendLine(
                    "${m.textOr("month", m.textOr("period", "-"))}：" +
                        "${m.int("total_trades", m.int("trades"))} 笔，" +
                        "总盈亏 ${fmtMoney(m.numOrNull("total_return"))}"
                )
            }
        }
        if (trades.isNotEmpty()) {
            appendLine("【最近交易（最多 40 笔：日期 品种 方向 结果 盈亏）】")
            trades.take(40).forEach { t ->
                val date = t.text("trade_date").ifBlank { t.text("date") }
                    .ifBlank { t.text("created_at").take(10) }
                val direction = t.text("direction").ifBlank { t.text("side") }
                val outcome = t.text("result")
                appendLine(
                    listOf(date, t.text("symbol"), direction, outcome, fmtMoney(t.numOrNull("return_amount")))
                        .filter { it.isNotBlank() }.joinToString(" ")
                )
            }
        }
    }

    val body = JSONObject()
        .put("model", config.model)
        .put("temperature", 0.3)
        .put(
            "messages",
            JSONArray()
                .put(
                    JSONObject().put("role", "system").put(
                        "content",
                        "你是交易复盘助手。只依据用户给出的统计数据分析，用中文回答，" +
                            "结构为：总体表现 / 优势 / 主要问题 / 风险提示 / 下一步改进建议。" +
                            "数据不足时明确说明，不要编造数字，不给具体买卖指令。"
                    )
                )
                .put(
                    JSONObject().put("role", "user").put(
                        "content",
                        "请分析我的交易统计数据：\n$summary"
                    )
                )
        )
    return callChatCompletions(config, body)
}

/** OpenAI 兼容 POST /chat/completions，解析 choices[0].message.content。 */
private fun callChatCompletions(config: AiConfig, body: JSONObject): String {
    val url = config.chatCompletionsUrl()
    if (!url.startsWith("https://", ignoreCase = true)) {
        throw ApiException("接口地址须以 https:// 开头", 0)
    }
    val conn = URL(url).openConnection() as HttpURLConnection
    try {
        conn.requestMethod = "POST"
        conn.connectTimeout = 20_000
        conn.readTimeout = 180_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("Authorization", "Bearer ${config.apiKey}")
        conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.use { it.readText() } ?: ""
        val json = runCatching { JSONObject(text) }.getOrNull()
        if (code !in 200..299) {
            val message = json?.optJSONObject("error")?.optString("message")
                ?.takeIf { it.isNotBlank() }
                ?: json?.optString("message")?.takeIf { it.isNotBlank() }
                ?: "模型接口请求失败 ($code)"
            throw ApiException(message, code)
        }
        val message = json?.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")
        val content = message?.optString("content")?.trim().orEmpty()
            .ifBlank { message?.optString("reasoning_content")?.trim().orEmpty() }
        if (content.isBlank()) throw ApiException("模型未返回分析内容，请换个模型重试", code)
        return content
    } finally {
        conn.disconnect()
    }
}

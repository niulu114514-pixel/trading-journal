package xyz.tradingjournal.app

import android.app.DatePickerDialog
import android.graphics.Bitmap
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.BrokenImage
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.Inbox
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

// ---------- JSON 容错解析 ----------

/** JSONArray 转 JSONObject 列表，非对象元素用空对象占位。 */
fun JSONArray?.objs(): List<JSONObject> {
    if (this == null) return emptyList()
    return (0 until length()).map { optJSONObject(it) ?: JSONObject() }
}

/**
 * 从响应对象里容错取出数组：依次尝试给定的键，
 * 再兜底 items / trades / images / data / categories / tokens / backups。
 */
fun JSONObject.arrayOf(vararg keys: String): List<JSONObject> {
    for (key in keys) {
        optJSONArray(key)?.let { return it.objs() }
    }
    for (key in listOf("items", "trades", "images", "data", "categories", "tokens", "backups")) {
        optJSONArray(key)?.let { return it.objs() }
    }
    return emptyList()
}

/** 取字符串字段，null / "null" / 缺失统一成空字符串。 */
fun JSONObject.text(key: String): String {
    if (!has(key) || isNull(key)) return ""
    val value = optString(key)
    return if (value == "null") "" else value
}

fun JSONObject.textOr(key: String, fallback: String): String = text(key).ifBlank { fallback }

/** 取数值字段，缺失或非数值返回 null。 */
fun JSONObject.numOrNull(key: String): Double? {
    if (!has(key) || isNull(key)) return null
    val value = optDouble(key, Double.NaN)
    return if (value.isNaN()) null else value
}

fun JSONObject.num(key: String, fallback: Double = 0.0): Double = numOrNull(key) ?: fallback

fun JSONObject.int(key: String, fallback: Int = 0): Int {
    if (!has(key) || isNull(key)) return fallback
    return optInt(key, fallback)
}

/** 设置项是否启用（is_active 可能是 1/0、true/false 或缺失）。 */
fun JSONObject.isActive(): Boolean {
    if (!has("is_active") || isNull("is_active")) return true
    val raw = opt("is_active")
    return when (raw) {
        is Boolean -> raw
        is Number -> raw.toInt() != 0
        else -> raw.toString() != "0" && !raw.toString().equals("false", ignoreCase = true)
    }
}

// ---------- 格式化 ----------

fun fmtNum(value: Double?, digits: Int = 2): String {
    if (value == null || value.isNaN() || value.isInfinite()) return "-"
    return String.format(Locale.US, "%.${digits}f", value)
}

/** 带正负号的金额。 */
fun fmtMoney(value: Double?): String {
    if (value == null || value.isNaN() || value.isInfinite()) return "-"
    val sign = if (value > 0) "+" else ""
    return sign + String.format(Locale.US, "%,.2f", value)
}

fun fmtBytes(bytes: Double?): String {
    if (bytes == null || bytes.isNaN() || bytes <= 0) return "-"
    val units = listOf("B", "KB", "MB", "GB")
    var value = bytes
    var index = 0
    while (value >= 1024 && index < units.lastIndex) {
        value /= 1024
        index++
    }
    return String.format(Locale.US, "%.1f %s", value, units[index])
}

fun profitColor(value: Double?): Color = when {
    value == null || value == 0.0 -> TradeColors.Flat
    value > 0 -> TradeColors.Profit
    else -> TradeColors.Loss
}

fun todayText(): String =
    SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Calendar.getInstance().time)

// ---------- 通用状态 UI ----------

@Composable
fun LoadingState(text: String = "加载中…") {
    Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            CircularProgressIndicator(modifier = Modifier.semantics { contentDescription = text })
            Spacer(Modifier.height(16.dp))
            Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
fun ErrorState(message: String, onRetry: () -> Unit) {
    Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Icon(
                Icons.Default.CloudOff, "加载失败",
                Modifier.size(56.dp), tint = MaterialTheme.colorScheme.error
            )
            Spacer(Modifier.height(16.dp))
            Text(
                message.ifBlank { "加载失败" },
                color = MaterialTheme.colorScheme.onSurface,
                textAlign = TextAlign.Center
            )
            Spacer(Modifier.height(20.dp))
            Button(onClick = onRetry) {
                Icon(Icons.Default.Refresh, null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("重试")
            }
        }
    }
}

@Composable
fun EmptyState(
    title: String,
    subtitle: String = "",
    icon: ImageVector = Icons.Default.Inbox,
    actionText: String? = null,
    onAction: (() -> Unit)? = null
) {
    Box(Modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 48.dp), Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Box(
                Modifier.size(72.dp).clip(CircleShape)
                    .background(MaterialTheme.colorScheme.surfaceVariant),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    icon, title, Modifier.size(34.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Spacer(Modifier.height(16.dp))
            Text(title, style = MaterialTheme.typography.titleMedium)
            if (subtitle.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    subtitle,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium,
                    textAlign = TextAlign.Center
                )
            }
            if (actionText != null && onAction != null) {
                Spacer(Modifier.height(20.dp))
                Button(onClick = onAction) { Text(actionText) }
            }
        }
    }
}

@Composable
fun SectionTitle(title: String, modifier: Modifier = Modifier, trailing: @Composable (() -> Unit)? = null) {
    Row(
        modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.width(4.dp).height(22.dp).clip(RoundedCornerShape(2.dp))
                    .background(MaterialTheme.colorScheme.primary)
            )
            Spacer(Modifier.width(10.dp))
            Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { contentDescription = title })
        }
        trailing?.invoke()
    }
}

@Composable
fun AppCard(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val glass = LocalUiStyle.current == UiStyle.GLASS
    val dark = LocalDarkTheme.current
    Card(
        modifier = modifier,
        // 玻璃风格：更大圆角 + 半透明表面（透出底色）+ 高光描边，营造毛玻璃感；
        // 莫奈风格：标准 Material 3 圆角与动态取色表面。
        shape = RoundedCornerShape(if (glass) 26.dp else 20.dp),
        border = BorderStroke(
            1.dp,
            if (glass) {
                if (dark) Color.White.copy(alpha = 0.22f) else Color.White.copy(alpha = 0.75f)
            } else {
                MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f)
            }
        ),
        elevation = CardDefaults.cardElevation(defaultElevation = if (glass) 2.dp else 0.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainer
        )
    ) {
        content()
    }
}

/**
 * 自适应字号文本：按可用宽度与文本长度自动缩小字号，允许换行，绝不截断。
 * 用于胜/败/平、金额等统计卡数值——数字再多也要完整显示。
 */
@Composable
fun AutoSizeText(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    fontWeight: FontWeight? = null,
    maxFontSize: TextUnit = 24.sp,
    minFontSize: TextUnit = 12.sp,
    textAlign: TextAlign? = null
) {
    BoxWithConstraints(modifier) {
        val widthDp = maxWidth.value
        // 粗略估算：每字符约占 0.62 倍字号宽度（数字/符号），留 4% 余量。
        val fitted = if (text.isEmpty() || widthDp <= 0f) {
            maxFontSize
        } else {
            val byWidth = widthDp * 0.96f / (text.length * 0.62f)
            byWidth.coerceIn(minFontSize.value, maxFontSize.value).sp
        }
        Text(
            text = text,
            color = color,
            fontWeight = fontWeight,
            fontSize = fitted,
            lineHeight = fitted * 1.15f,
            textAlign = textAlign,
            softWrap = true,
            maxLines = 2,
            overflow = TextOverflow.Visible
        )
    }
}

@Composable
fun ConfirmDialog(
    title: String,
    message: String,
    confirmText: String = "确定",
    onDismiss: () -> Unit,
    onConfirm: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = { Button(onClick = onConfirm, colors = ButtonDefaults.buttonColors(containerColor = if (confirmText.contains("删除")) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)) { Text(confirmText) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } }
    )
}

@Composable
fun MessageText(message: String?, isError: Boolean = false) {
    if (!message.isNullOrBlank()) {
        Text(
            message,
            modifier = Modifier.semantics { contentDescription = message },
            color = if (isError) MaterialTheme.colorScheme.error else TradeColors.Profit,
            style = MaterialTheme.typography.bodyMedium
        )
    }
}

// ---------- 表单控件 ----------

/** 单选筛选 chips 行。options 为 (值, 显示名)。 */
@Composable
fun ChipsRow(
    options: List<Pair<String, String>>,
    selected: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    LazyRow(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        items(options, key = { it.first }) { (value, label) ->
            FilterChip(
                selected = selected == value,
                onClick = { onSelect(value) },
                label = { Text(label) },
                leadingIcon = if (selected == value) {
                    { Icon(Icons.Default.Check, null, Modifier.size(16.dp)) }
                } else null
            )
        }
    }
}

/**
 * 选项字段：有候选选项时点开列表选择（也可手动输入），
 * 拉不到选项时退化为普通文本输入。
 */
@Composable
fun OptionField(
    label: String,
    value: String,
    options: List<String>,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = ""
) {
    var showPicker by remember { mutableStateOf(false) }
    if (options.isEmpty()) {
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            label = { Text(label) },
            placeholder = { if (placeholder.isNotBlank()) Text(placeholder) },
            singleLine = true,
            modifier = modifier.fillMaxWidth()
        )
        return
    }
    Column(modifier.fillMaxWidth()) {
        Text(
            label,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Spacer(Modifier.height(6.dp))
        Box(
            Modifier.fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(MaterialTheme.colorScheme.surfaceVariant)
                .clickable { showPicker = true }
                .padding(horizontal = 16.dp, vertical = 16.dp)
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    value.ifBlank { placeholder.ifBlank { "请选择" } },
                    Modifier.weight(1f),
                    color = if (value.isBlank()) MaterialTheme.colorScheme.onSurfaceVariant
                    else MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Icon(Icons.Default.ArrowDropDown, "选择$label")
            }
        }
    }
    if (showPicker) {
        var manual by remember { mutableStateOf(value) }
        AlertDialog(
            onDismissRequest = { showPicker = false },
            title = { Text(label) },
            text = {
                Column {
                    LazyColumn(Modifier.heightIn(max = 320.dp)) {
                        items(options, key = { it }) { option ->
                            Row(
                                Modifier.fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .clickable {
                                        onValueChange(option)
                                        showPicker = false
                                    }
                                    .padding(horizontal = 12.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Text(option, Modifier.weight(1f))
                                if (option == value) {
                                    Icon(
                                        Icons.Default.Check, null,
                                        tint = MaterialTheme.colorScheme.primary
                                    )
                                }
                            }
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = manual,
                        onValueChange = { manual = it },
                        label = { Text("或手动输入") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    onValueChange(manual.trim())
                    showPicker = false
                }) { Text("确定") }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = {
                        onValueChange("")
                        showPicker = false
                    }) { Text("清空") }
                    TextButton(onClick = { showPicker = false }) { Text("取消") }
                }
            }
        )
    }
}

/** 日期字段：可手动输入 yyyy-MM-dd，也可点日历图标选择。 */
@Composable
fun DateField(
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(label) },
        placeholder = { Text("yyyy-MM-dd") },
        isError = value.isNotBlank() && !Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(value.trim()),
        supportingText = { if (value.isNotBlank() && !Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(value.trim())) Text("日期格式应为 yyyy-MM-dd") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        trailingIcon = {
            IconButton(onClick = {
                val calendar = Calendar.getInstance()
                val parts = value.take(10).split("-")
                if (parts.size == 3) {
                    val y = parts[0].toIntOrNull()
                    val m = parts[1].toIntOrNull()
                    val d = parts[2].toIntOrNull()
                    if (y != null && m != null && d != null) calendar.set(y, m - 1, d)
                }
                DatePickerDialog(
                    context,
                    { _, year, month, day ->
                        onValueChange(
                            String.format(Locale.US, "%04d-%02d-%02d", year, month + 1, day)
                        )
                    },
                    calendar.get(Calendar.YEAR),
                    calendar.get(Calendar.MONTH),
                    calendar.get(Calendar.DAY_OF_MONTH)
                ).show()
            }) {
                Icon(Icons.Default.CalendarMonth, "选择日期")
            }
        },
        modifier = modifier.fillMaxWidth()
    )
}

@Composable
fun NumberField(
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    signed: Boolean = false
) {
    OutlinedTextField(
        value = value,
        onValueChange = { input -> onValueChange(input.filter { it.isDigit() || it == '.' || it == '-' || it == '+' }) },
        label = { Text(label) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(
            keyboardType = if (signed) KeyboardType.Text else KeyboardType.Decimal
        ),
        modifier = modifier.fillMaxWidth()
    )
}

// ---------- 远程图片 ----------

@Composable
fun RemoteImage(
    api: Api,
    url: String,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Crop
) {
    var bitmap by remember(url, api.serverUrl) { mutableStateOf<Bitmap?>(null) }
    var failed by remember(url, api.serverUrl) { mutableStateOf(false) }
    LaunchedEffect(url, api.serverUrl) {
        if (url.isBlank()) {
            failed = true
            return@LaunchedEffect
        }
        try {
            val loaded = withContext(Dispatchers.IO) { api.bitmap(url) }
            bitmap = loaded
            failed = loaded == null
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed = true
        }
    }
    Box(
        modifier.background(MaterialTheme.colorScheme.surfaceVariant),
        contentAlignment = Alignment.Center
    ) {
        val current = bitmap
        when {
            current != null -> Image(
                bitmap = current.asImageBitmap(),
                contentDescription = "交易图片",
                modifier = Modifier.fillMaxSize(),
                contentScale = contentScale
            )
            failed -> Icon(
                Icons.Default.BrokenImage, "图片加载失败",
                Modifier.size(36.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant
            )
            else -> CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 3.dp)
        }
    }
}

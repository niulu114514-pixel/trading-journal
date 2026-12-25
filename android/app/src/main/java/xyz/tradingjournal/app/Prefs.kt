package xyz.tradingjournal.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import kotlin.math.abs
import kotlin.math.pow
import kotlin.math.roundToLong
import kotlin.random.Random

/**
 * 本地偏好 / 格式化 / 稳定性工具集（共 50 项，编号见各段注释）。
 *
 * 设计约束：
 * - 只用现有依赖（Compose Material3、coroutines、org.json、Android SDK），不引新库。
 * - 偏好存在独立的 SharedPreferences "ui_prefs"，与 Api 的 "session" 互不干扰：
 *   退出登录 / 换服务器不会清掉界面偏好，重置偏好也不会动登录会话。
 * - 所有读取都做范围钳制与枚举兜底：旧版本写坏的值、手工改过的值都不会让 UI 崩。
 * - 格式化函数对 null / NaN / Infinity 一律返回 "-"（与 Common.kt 的 fmtNum 约定一致）。
 */

// =====================================================================
// 一、偏好定义（1-17）
// =====================================================================

/** 1. 主题模式：浅色 / 深色 / 跟随系统，已接入 Theme.kt 即时生效。 */
enum class ThemeMode(val label: String) {
    SYSTEM("跟随系统"), DARK("深色"), LIGHT("浅色");

    companion object {
        fun fromStored(name: String?): ThemeMode =
            entries.firstOrNull { it.name == name } ?: DARK
    }
}

/** 1b. 界面风格：iOS 玻璃（毛玻璃感）/ 莫奈取色（Material You 动态色），各含浅/深。 */
enum class UiStyle(val label: String) {
    GLASS("iOS 玻璃"), MONET("莫奈取色");

    companion object {
        fun fromStored(name: String?): UiStyle =
            entries.firstOrNull { it.name == name } ?: GLASS
    }
}

/** 2. 列表密度：影响卡片内边距与行间距，UI 侧取 [padding]/[spacing] 即可。 */
enum class UiDensity(val label: String, val padding: Dp, val spacing: Dp) {
    COMFORTABLE("舒适", 20.dp, 14.dp),
    COMPACT("紧凑", 12.dp, 8.dp);

    companion object {
        fun fromStored(name: String?): UiDensity =
            entries.firstOrNull { it.name == name } ?: COMFORTABLE
    }
}

/** 3. 显示货币：只影响金额符号与小数位建议，不做汇率换算（账本金额以原币为准）。 */
enum class DisplayCurrency(val code: String, val symbol: String, val label: String) {
    USD("USD", "$", "美元 $"),
    CNY("CNY", "¥", "人民币 ¥"),
    EUR("EUR", "€", "欧元 €"),
    GBP("GBP", "£", "英镑 £"),
    JPY("JPY", "¥", "日元 ¥"),
    HKD("HKD", "HK$", "港币 HK$");

    /** 日元习惯上不显示小数。 */
    val suggestedDecimals: Int get() = if (this == JPY) 0 else 2

    companion object {
        fun fromStored(name: String?): DisplayCurrency =
            entries.firstOrNull { it.name == name } ?: USD
    }
}

/** 4. 金额 / 价格小数位（0-8，默认 2），读写时钳制。见 [Prefs.decimalPlaces]。 */
const val MIN_DECIMAL_PLACES = 0
const val MAX_DECIMAL_PLACES = 8
const val DEFAULT_DECIMAL_PLACES = 2

/** 5. 日期显示格式。存储与接口仍用 yyyy-MM-dd，这里只管展示。 */
enum class DateFormatStyle(val label: String, val datePattern: String, val dateTimePattern: String) {
    ISO("2026-12-25", "yyyy-MM-dd", "yyyy-MM-dd HH:mm"),
    CN("2026年12月25日", "yyyy年M月d日", "yyyy年M月d日 HH:mm"),
    US("12/25/2026", "MM/dd/yyyy", "MM/dd/yyyy HH:mm"),
    EU("25/12/2026", "dd/MM/yyyy", "dd/MM/yyyy HH:mm");

    companion object {
        fun fromStored(name: String?): DateFormatStyle =
            entries.firstOrNull { it.name == name } ?: ISO
    }
}

/** 6/7. 新建交易时的默认品种与时间级别（空字符串 = 不预填）。见 [Prefs.defaultSymbol]。 */
const val MAX_DEFAULT_TEXT_LENGTH = 32

/** 8. 单笔风险百分比（账户净值的 %），范围 0.1-10，默认 1。见 [Prefs.riskPercent]。 */
const val MIN_RISK_PERCENT = 0.1
const val MAX_RISK_PERCENT = 10.0
const val DEFAULT_RISK_PERCENT = 1.0

/** 9. 默认目标盈亏比（R 倍数），范围 0.5-10，默认 2。见 [Prefs.rrTarget]。 */
const val MIN_RR_TARGET = 0.5
const val MAX_RR_TARGET = 10.0
const val DEFAULT_RR_TARGET = 2.0

// 10. 隐藏金额（隐私模式）：开启后金额显示为圆点，适合截图 / 公共场合。见 [maskAmount]。
// 11. 删除前二次确认。12. 操作触感反馈。见 [Prefs.confirmBeforeDelete] / [Prefs.hapticFeedback]。

/** 13. 自动刷新间隔（分钟）：0 = 关闭，其余只接受白名单值。 */
val AUTO_REFRESH_OPTIONS = listOf(0, 1, 5, 15, 30)
const val DEFAULT_AUTO_REFRESH_MINUTES = 0

/** 14. 列表每页条数：只接受白名单值，避免异常值把接口打爆。 */
val PAGE_SIZE_OPTIONS = listOf(20, 50, 100)
const val DEFAULT_PAGE_SIZE = 50

/** 15. 交易列表默认排序。 */
enum class TradeSortOrder(val label: String) {
    NEWEST("最新在前"), OLDEST("最早在前"), PNL_DESC("盈利在前"), PNL_ASC("亏损在前");

    companion object {
        fun fromStored(name: String?): TradeSortOrder =
            entries.firstOrNull { it.name == name } ?: NEWEST
    }
}

/** 16. 启动时打开的页签（与 MainActivity 的页签顺序对应时按 name 映射即可）。 */
enum class StartTab(val label: String) {
    HOME("首页"), DASHBOARD("看板"), TRADES("交易"), IMAGES("图片"), SETTINGS("设置");

    companion object {
        fun fromStored(name: String?): StartTab =
            entries.firstOrNull { it.name == name } ?: HOME
    }
}

// 17. 记住上次筛选 / 搜索词：开关 + 最近一次搜索词落盘，重开 App 可恢复。
//     见 [Prefs.rememberFilters] / [Prefs.lastSearchQuery]。

/** 全部偏好的一次性快照：UI 以快照为状态源，写回时整包 [Prefs.applySnapshot]。 */
data class AppPrefs(
    val themeMode: ThemeMode = ThemeMode.DARK,
    val uiStyle: UiStyle = UiStyle.GLASS,
    val density: UiDensity = UiDensity.COMFORTABLE,
    val currency: DisplayCurrency = DisplayCurrency.USD,
    val decimalPlaces: Int = DEFAULT_DECIMAL_PLACES,
    val dateFormat: DateFormatStyle = DateFormatStyle.ISO,
    val defaultSymbol: String = "",
    val defaultTimeframe: String = "",
    val riskPercent: Double = DEFAULT_RISK_PERCENT,
    val rrTarget: Double = DEFAULT_RR_TARGET,
    val hideAmounts: Boolean = false,
    val confirmBeforeDelete: Boolean = true,
    val hapticFeedback: Boolean = true,
    val autoRefreshMinutes: Int = DEFAULT_AUTO_REFRESH_MINUTES,
    val pageSize: Int = DEFAULT_PAGE_SIZE,
    val sortOrder: TradeSortOrder = TradeSortOrder.NEWEST,
    val startTab: StartTab = StartTab.HOME,
    val rememberFilters: Boolean = true,
    val lastSearchQuery: String = ""
) {
    /** 返回一份所有字段都已钳制 / 规范化的副本，落盘与展示都以它为准。 */
    fun sanitized(): AppPrefs = copy(
        decimalPlaces = decimalPlaces.coerceIn(MIN_DECIMAL_PLACES, MAX_DECIMAL_PLACES),
        defaultSymbol = normalizeSymbol(defaultSymbol),
        defaultTimeframe = defaultTimeframe.trim().take(MAX_DEFAULT_TEXT_LENGTH),
        riskPercent = clampDouble(riskPercent, MIN_RISK_PERCENT, MAX_RISK_PERCENT, DEFAULT_RISK_PERCENT),
        rrTarget = clampDouble(rrTarget, MIN_RR_TARGET, MAX_RR_TARGET, DEFAULT_RR_TARGET),
        autoRefreshMinutes = if (autoRefreshMinutes in AUTO_REFRESH_OPTIONS) {
            autoRefreshMinutes
        } else {
            DEFAULT_AUTO_REFRESH_MINUTES
        },
        pageSize = if (pageSize in PAGE_SIZE_OPTIONS) pageSize else DEFAULT_PAGE_SIZE,
        lastSearchQuery = lastSearchQuery.trim().take(100)
    )
}

/**
 * 18. 偏好存储：类型化读写 + 快照 + 变更监听。
 * 每个 setter 都先钳制再落盘；getter 同样钳制，双保险防脏数据。
 */
class Prefs(context: Context) {
    private val sp: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    // SharedPreferences 只弱引用监听器，这里强引用持有，避免被 GC 后回调失效。
    private val listeners = mutableSetOf<SharedPreferences.OnSharedPreferenceChangeListener>()

    var themeMode: ThemeMode
        get() = ThemeMode.fromStored(sp.getString(KEY_THEME, null))
        set(value) = putString(KEY_THEME, value.name)

    var uiStyle: UiStyle
        get() = UiStyle.fromStored(sp.getString(KEY_UI_STYLE, null))
        set(value) = putString(KEY_UI_STYLE, value.name)

    var density: UiDensity
        get() = UiDensity.fromStored(sp.getString(KEY_DENSITY, null))
        set(value) = putString(KEY_DENSITY, value.name)

    var currency: DisplayCurrency
        get() = DisplayCurrency.fromStored(sp.getString(KEY_CURRENCY, null))
        set(value) = putString(KEY_CURRENCY, value.name)

    var decimalPlaces: Int
        get() = sp.getInt(KEY_DECIMALS, DEFAULT_DECIMAL_PLACES)
            .coerceIn(MIN_DECIMAL_PLACES, MAX_DECIMAL_PLACES)
        set(value) = putInt(
            KEY_DECIMALS,
            value.coerceIn(MIN_DECIMAL_PLACES, MAX_DECIMAL_PLACES)
        )

    var dateFormat: DateFormatStyle
        get() = DateFormatStyle.fromStored(sp.getString(KEY_DATE_FORMAT, null))
        set(value) = putString(KEY_DATE_FORMAT, value.name)

    var defaultSymbol: String
        get() = normalizeSymbol(sp.getString(KEY_DEFAULT_SYMBOL, "") ?: "")
        set(value) = putString(KEY_DEFAULT_SYMBOL, normalizeSymbol(value))

    var defaultTimeframe: String
        get() = (sp.getString(KEY_DEFAULT_TIMEFRAME, "") ?: "")
            .trim().take(MAX_DEFAULT_TEXT_LENGTH)
        set(value) = putString(
            KEY_DEFAULT_TIMEFRAME,
            value.trim().take(MAX_DEFAULT_TEXT_LENGTH)
        )

    var riskPercent: Double
        get() = clampDouble(
            sp.getFloat(KEY_RISK_PERCENT, DEFAULT_RISK_PERCENT.toFloat()).toDouble(),
            MIN_RISK_PERCENT, MAX_RISK_PERCENT, DEFAULT_RISK_PERCENT
        )
        set(value) = putFloat(
            KEY_RISK_PERCENT,
            clampDouble(value, MIN_RISK_PERCENT, MAX_RISK_PERCENT, DEFAULT_RISK_PERCENT).toFloat()
        )

    var rrTarget: Double
        get() = clampDouble(
            sp.getFloat(KEY_RR_TARGET, DEFAULT_RR_TARGET.toFloat()).toDouble(),
            MIN_RR_TARGET, MAX_RR_TARGET, DEFAULT_RR_TARGET
        )
        set(value) = putFloat(
            KEY_RR_TARGET,
            clampDouble(value, MIN_RR_TARGET, MAX_RR_TARGET, DEFAULT_RR_TARGET).toFloat()
        )

    var hideAmounts: Boolean
        get() = sp.getBoolean(KEY_HIDE_AMOUNTS, false)
        set(value) = putBoolean(KEY_HIDE_AMOUNTS, value)

    var confirmBeforeDelete: Boolean
        get() = sp.getBoolean(KEY_CONFIRM_DELETE, true)
        set(value) = putBoolean(KEY_CONFIRM_DELETE, value)

    var hapticFeedback: Boolean
        get() = sp.getBoolean(KEY_HAPTIC, true)
        set(value) = putBoolean(KEY_HAPTIC, value)

    var autoRefreshMinutes: Int
        get() = sp.getInt(KEY_AUTO_REFRESH, DEFAULT_AUTO_REFRESH_MINUTES)
            .takeIf { it in AUTO_REFRESH_OPTIONS } ?: DEFAULT_AUTO_REFRESH_MINUTES
        set(value) = putInt(
            KEY_AUTO_REFRESH,
            if (value in AUTO_REFRESH_OPTIONS) value else DEFAULT_AUTO_REFRESH_MINUTES
        )

    var pageSize: Int
        get() = sp.getInt(KEY_PAGE_SIZE, DEFAULT_PAGE_SIZE)
            .takeIf { it in PAGE_SIZE_OPTIONS } ?: DEFAULT_PAGE_SIZE
        set(value) = putInt(
            KEY_PAGE_SIZE,
            if (value in PAGE_SIZE_OPTIONS) value else DEFAULT_PAGE_SIZE
        )

    var sortOrder: TradeSortOrder
        get() = TradeSortOrder.fromStored(sp.getString(KEY_SORT_ORDER, null))
        set(value) = putString(KEY_SORT_ORDER, value.name)

    var startTab: StartTab
        get() = StartTab.fromStored(sp.getString(KEY_START_TAB, null))
        set(value) = putString(KEY_START_TAB, value.name)

    var rememberFilters: Boolean
        get() = sp.getBoolean(KEY_REMEMBER_FILTERS, true)
        set(value) = putBoolean(KEY_REMEMBER_FILTERS, value)

    var lastSearchQuery: String
        get() = if (rememberFilters) (sp.getString(KEY_LAST_SEARCH, "") ?: "") else ""
        set(value) {
            // 关闭“记住筛选”时不落盘，并顺手清掉旧值。
            if (rememberFilters) putString(KEY_LAST_SEARCH, value.trim().take(100))
            else sp.edit().remove(KEY_LAST_SEARCH).apply()
        }

    /** 一次性读出全部偏好（已钳制）。 */
    fun snapshot(): AppPrefs = AppPrefs(
        themeMode = themeMode,
        uiStyle = uiStyle,
        density = density,
        currency = currency,
        decimalPlaces = decimalPlaces,
        dateFormat = dateFormat,
        defaultSymbol = defaultSymbol,
        defaultTimeframe = defaultTimeframe,
        riskPercent = riskPercent,
        rrTarget = rrTarget,
        hideAmounts = hideAmounts,
        confirmBeforeDelete = confirmBeforeDelete,
        hapticFeedback = hapticFeedback,
        autoRefreshMinutes = autoRefreshMinutes,
        pageSize = pageSize,
        sortOrder = sortOrder,
        startTab = startTab,
        rememberFilters = rememberFilters,
        lastSearchQuery = lastSearchQuery
    ).sanitized()

    /** 整包写回（先钳制，一次 edit 提交，避免逐项 apply 的多次磁盘写）。 */
    fun applySnapshot(prefs: AppPrefs) {
        val p = prefs.sanitized()
        sp.edit()
            .putString(KEY_THEME, p.themeMode.name)
            .putString(KEY_UI_STYLE, p.uiStyle.name)
            .putString(KEY_DENSITY, p.density.name)
            .putString(KEY_CURRENCY, p.currency.name)
            .putInt(KEY_DECIMALS, p.decimalPlaces)
            .putString(KEY_DATE_FORMAT, p.dateFormat.name)
            .putString(KEY_DEFAULT_SYMBOL, p.defaultSymbol)
            .putString(KEY_DEFAULT_TIMEFRAME, p.defaultTimeframe)
            .putFloat(KEY_RISK_PERCENT, p.riskPercent.toFloat())
            .putFloat(KEY_RR_TARGET, p.rrTarget.toFloat())
            .putBoolean(KEY_HIDE_AMOUNTS, p.hideAmounts)
            .putBoolean(KEY_CONFIRM_DELETE, p.confirmBeforeDelete)
            .putBoolean(KEY_HAPTIC, p.hapticFeedback)
            .putInt(KEY_AUTO_REFRESH, p.autoRefreshMinutes)
            .putInt(KEY_PAGE_SIZE, p.pageSize)
            .putString(KEY_SORT_ORDER, p.sortOrder.name)
            .putString(KEY_START_TAB, p.startTab.name)
            .putBoolean(KEY_REMEMBER_FILTERS, p.rememberFilters)
            .putString(KEY_LAST_SEARCH, if (p.rememberFilters) p.lastSearchQuery else "")
            .apply()
    }

    /** 便捷更新：`prefs.update { it.copy(currency = DisplayCurrency.CNY) }`。 */
    fun update(transform: (AppPrefs) -> AppPrefs): AppPrefs {
        val next = transform(snapshot()).sanitized()
        applySnapshot(next)
        return next
    }

    /**
     * 监听任意偏好变化，回调参数是变化的 key（整包写回时可能回调多次）。
     * 返回的 lambda 用于取消监听；页面销毁时记得调用，避免泄漏。
     */
    fun addChangeListener(onChanged: (String?) -> Unit): () -> Unit {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            runCatching { onChanged(key) }
        }
        synchronized(listeners) { listeners.add(listener) }
        sp.registerOnSharedPreferenceChangeListener(listener)
        return {
            sp.unregisterOnSharedPreferenceChangeListener(listener)
            synchronized(listeners) { listeners.remove(listener) }
        }
    }

    // ---------- 19. 重置 / 导出 / 导入 ----------

    /** 只清界面偏好，不动 Api 的登录会话。 */
    fun resetAll() {
        sp.edit().clear().apply()
    }

    /** 导出为 JSON 文本，可复制备份或随账本一起存档。 */
    fun exportJson(): String {
        val p = snapshot()
        return JSONObject()
            .put("themeMode", p.themeMode.name)
            .put("uiStyle", p.uiStyle.name)
            .put("density", p.density.name)
            .put("currency", p.currency.name)
            .put("decimalPlaces", p.decimalPlaces)
            .put("dateFormat", p.dateFormat.name)
            .put("defaultSymbol", p.defaultSymbol)
            .put("defaultTimeframe", p.defaultTimeframe)
            .put("riskPercent", p.riskPercent)
            .put("rrTarget", p.rrTarget)
            .put("hideAmounts", p.hideAmounts)
            .put("confirmBeforeDelete", p.confirmBeforeDelete)
            .put("hapticFeedback", p.hapticFeedback)
            .put("autoRefreshMinutes", p.autoRefreshMinutes)
            .put("pageSize", p.pageSize)
            .put("sortOrder", p.sortOrder.name)
            .put("startTab", p.startTab.name)
            .put("rememberFilters", p.rememberFilters)
            .toString()
    }

    /**
     * 从 [exportJson] 的文本恢复。缺字段用默认值，多字段忽略，数值自动钳制；
     * 解析失败返回 false 且不改动现有偏好。
     */
    fun importJson(text: String): Boolean {
        val json = runCatching { JSONObject(text.trim()) }.getOrNull() ?: return false
        val d = AppPrefs()
        val imported = AppPrefs(
            themeMode = ThemeMode.fromStored(json.optString("themeMode", d.themeMode.name)),
            uiStyle = UiStyle.fromStored(json.optString("uiStyle", d.uiStyle.name)),
            density = UiDensity.fromStored(json.optString("density", d.density.name)),
            currency = DisplayCurrency.fromStored(json.optString("currency", d.currency.name)),
            decimalPlaces = json.optInt("decimalPlaces", d.decimalPlaces),
            dateFormat = DateFormatStyle.fromStored(json.optString("dateFormat", d.dateFormat.name)),
            defaultSymbol = json.optString("defaultSymbol", d.defaultSymbol),
            defaultTimeframe = json.optString("defaultTimeframe", d.defaultTimeframe),
            riskPercent = json.optDouble("riskPercent", d.riskPercent),
            rrTarget = json.optDouble("rrTarget", d.rrTarget),
            hideAmounts = json.optBoolean("hideAmounts", d.hideAmounts),
            confirmBeforeDelete = json.optBoolean("confirmBeforeDelete", d.confirmBeforeDelete),
            hapticFeedback = json.optBoolean("hapticFeedback", d.hapticFeedback),
            autoRefreshMinutes = json.optInt("autoRefreshMinutes", d.autoRefreshMinutes),
            pageSize = json.optInt("pageSize", d.pageSize),
            sortOrder = TradeSortOrder.fromStored(json.optString("sortOrder", d.sortOrder.name)),
            startTab = StartTab.fromStored(json.optString("startTab", d.startTab.name)),
            rememberFilters = json.optBoolean("rememberFilters", d.rememberFilters),
            lastSearchQuery = snapshot().lastSearchQuery
        )
        applySnapshot(imported)
        return true
    }

    private fun putString(key: String, value: String) = sp.edit().putString(key, value).apply()
    private fun putInt(key: String, value: Int) = sp.edit().putInt(key, value).apply()
    private fun putFloat(key: String, value: Float) = sp.edit().putFloat(key, value).apply()
    private fun putBoolean(key: String, value: Boolean) = sp.edit().putBoolean(key, value).apply()

    companion object {
        private const val PREFS_NAME = "ui_prefs"
        private const val KEY_THEME = "theme_mode"
        private const val KEY_UI_STYLE = "ui_style"
        private const val KEY_DENSITY = "ui_density"
        private const val KEY_CURRENCY = "display_currency"
        private const val KEY_DECIMALS = "decimal_places"
        private const val KEY_DATE_FORMAT = "date_format"
        private const val KEY_DEFAULT_SYMBOL = "default_symbol"
        private const val KEY_DEFAULT_TIMEFRAME = "default_timeframe"
        private const val KEY_RISK_PERCENT = "risk_percent"
        private const val KEY_RR_TARGET = "rr_target"
        private const val KEY_HIDE_AMOUNTS = "hide_amounts"
        private const val KEY_CONFIRM_DELETE = "confirm_before_delete"
        private const val KEY_HAPTIC = "haptic_feedback"
        private const val KEY_AUTO_REFRESH = "auto_refresh_minutes"
        private const val KEY_PAGE_SIZE = "page_size"
        private const val KEY_SORT_ORDER = "sort_order"
        private const val KEY_START_TAB = "start_tab"
        private const val KEY_REMEMBER_FILTERS = "remember_filters"
        private const val KEY_LAST_SEARCH = "last_search_query"
    }
}

// =====================================================================
// 二、格式化（20-30）
// =====================================================================

private fun isBadNumber(value: Double?): Boolean =
    value == null || value.isNaN() || value.isInfinite()

/**
 * 20. 按偏好货币格式化金额：`$1,234.50` / `-$1,234.50`，[signed] 时正数带 `+`。
 * [hideAmounts] 开启时返回圆点（隐私模式）。
 */
fun fmtCurrency(
    value: Double?,
    currency: DisplayCurrency = DisplayCurrency.USD,
    decimals: Int = DEFAULT_DECIMAL_PLACES,
    signed: Boolean = false,
    hideAmounts: Boolean = false
): String {
    if (hideAmounts) return "••••"
    if (isBadNumber(value)) return "-"
    val v = value!!
    val digits = decimals.coerceIn(MIN_DECIMAL_PLACES, MAX_DECIMAL_PLACES)
    val body = String.format(Locale.US, "%,.${digits}f", abs(v))
    val sign = when {
        v < 0 -> "-"
        v > 0 && signed -> "+"
        else -> ""
    }
    return "$sign${currency.symbol}$body"
}

/** 20b. 直接吃偏好快照的便捷重载。 */
fun fmtCurrency(value: Double?, prefs: AppPrefs, signed: Boolean = false): String =
    fmtCurrency(value, prefs.currency, prefs.decimalPlaces, signed, prefs.hideAmounts)

/**
 * 21. 百分比格式化：入参是“百分点数值”（12.3 → `12.30%`），不是 0-1 的比率；
 * 比率请先乘 100 或用 [fmtWinRate]。[signed] 时正数带 `+`。
 */
fun fmtPercent(value: Double?, decimals: Int = 2, signed: Boolean = false): String {
    if (isBadNumber(value)) return "-"
    val v = value!!
    val digits = decimals.coerceIn(0, MAX_DECIMAL_PLACES)
    val sign = if (v > 0 && signed) "+" else ""
    return sign + String.format(Locale.US, "%.${digits}f%%", v)
}

/** 22. 紧凑大数：`1.23K` / `4.56M` / `7.89B`，适合看板小卡片；[chinese] 时用万 / 亿。 */
fun fmtCompact(value: Double?, decimals: Int = 2, chinese: Boolean = false): String {
    if (isBadNumber(value)) return "-"
    val v = value!!
    val digits = decimals.coerceIn(0, 4)
    val units: List<Pair<Double, String>> = if (chinese) {
        listOf(1e8 to "亿", 1e4 to "万")
    } else {
        listOf(1e12 to "T", 1e9 to "B", 1e6 to "M", 1e3 to "K")
    }
    for ((threshold, suffix) in units) {
        if (abs(v) >= threshold) {
            return String.format(Locale.US, "%.${digits}f%s", v / threshold, suffix)
        }
    }
    return String.format(Locale.US, "%.${digits}f", v)
}

/** 23. R 倍数：`+2.50R` / `-1.00R` / `0.00R`。 */
fun fmtRMultiple(value: Double?, decimals: Int = 2): String {
    if (isBadNumber(value)) return "-"
    val v = value!!
    val digits = decimals.coerceIn(0, 4)
    val sign = if (v > 0) "+" else ""
    return sign + String.format(Locale.US, "%.${digits}fR", v)
}

/** 24. 带千分位与正负号的普通数值（盈亏额等）：`+1,234.50`。 */
fun fmtSignedNum(value: Double?, decimals: Int = 2): String {
    if (isBadNumber(value)) return "-"
    val v = value!!
    val digits = decimals.coerceIn(MIN_DECIMAL_PLACES, MAX_DECIMAL_PLACES)
    val sign = if (v > 0) "+" else ""
    return sign + String.format(Locale.US, "%,.${digits}f", v)
}

/**
 * 25. 智能价格小数位：大价少位、小价多位，避免 `0.00` 把低价品种抹平。
 * ≥1000 → 2 位，≥1 → [baseDecimals] 位，≥0.01 → 4 位，更小 → 6 位（去尾零）。
 */
fun fmtPrice(value: Double?, baseDecimals: Int = DEFAULT_DECIMAL_PLACES): String {
    if (isBadNumber(value)) return "-"
    val v = value!!
    val magnitude = abs(v)
    val digits = when {
        magnitude >= 1000 -> 2
        magnitude >= 1 -> baseDecimals.coerceIn(0, MAX_DECIMAL_PLACES)
        magnitude >= 0.01 -> 4
        magnitude > 0 -> 6
        else -> baseDecimals.coerceIn(0, MAX_DECIMAL_PLACES)
    }
    var text = String.format(Locale.US, "%,.${digits}f", v)
    if (digits > 2 && text.contains('.')) {
        text = text.trimEnd('0').trimEnd('.')
        if (text.isEmpty() || text == "-") text = "0"
    }
    return text
}

/** 26a. 按偏好格式显示日期（毫秒时间戳）。 */
fun fmtDatePref(epochMillis: Long?, style: DateFormatStyle = DateFormatStyle.ISO): String {
    if (epochMillis == null || epochMillis <= 0) return "-"
    return SimpleDateFormat(style.datePattern, Locale.US).format(epochMillis)
}

/** 26b. 按偏好格式显示日期时间（毫秒时间戳）。 */
fun fmtDateTimePref(epochMillis: Long?, style: DateFormatStyle = DateFormatStyle.ISO): String {
    if (epochMillis == null || epochMillis <= 0) return "-"
    return SimpleDateFormat(style.dateTimePattern, Locale.US).format(epochMillis)
}

/** 26c. 把接口的 yyyy-MM-dd 文本转成偏好格式；解析不了就原样返回，不丢信息。 */
fun fmtDateTextPref(dateText: String?, style: DateFormatStyle = DateFormatStyle.ISO): String {
    val raw = dateText?.trim().orEmpty()
    if (raw.isEmpty()) return "-"
    if (style == DateFormatStyle.ISO) return raw.take(10)
    val millis = parseDateTextToMillis(raw) ?: return raw
    return fmtDatePref(millis, style)
}

/**
 * 27. 相对时间：刚刚 / x分钟前 / x小时前 / 昨天 / x天前，超过 30 天回落到日期。
 * [nowMillis] 可注入，便于测试与列表统一基准时间。
 */
fun fmtRelativeTime(
    epochMillis: Long?,
    nowMillis: Long = System.currentTimeMillis(),
    style: DateFormatStyle = DateFormatStyle.ISO
): String {
    if (epochMillis == null || epochMillis <= 0) return "-"
    val diff = nowMillis - epochMillis
    if (diff < 0) return fmtDatePref(epochMillis, style)
    val minutes = diff / 60_000
    val hours = diff / 3_600_000
    val days = diff / 86_400_000
    return when {
        minutes < 1 -> "刚刚"
        minutes < 60 -> "${minutes}分钟前"
        hours < 24 -> "${hours}小时前"
        days == 1L -> "昨天"
        days < 30 -> "${days}天前"
        else -> fmtDatePref(epochMillis, style)
    }
}

/** 28. 持仓 / 耗时时长：`45分钟` / `3小时20分钟` / `2天3小时`，不足 1 分钟显示 `不足1分钟`。 */
fun fmtDuration(durationMillis: Long?): String {
    if (durationMillis == null || durationMillis < 0) return "-"
    val totalMinutes = durationMillis / 60_000
    if (totalMinutes < 1) return "不足1分钟"
    val days = totalMinutes / (24 * 60)
    val hours = (totalMinutes % (24 * 60)) / 60
    val minutes = totalMinutes % 60
    return when {
        days > 0 -> if (hours > 0) "${days}天${hours}小时" else "${days}天"
        hours > 0 -> if (minutes > 0) "${hours}小时${minutes}分钟" else "${hours}小时"
        else -> "${minutes}分钟"
    }
}

/** 29. 胜率：wins/total → `62.5%`；没有样本时返回 `-`，不误导成 0%。 */
fun fmtWinRate(wins: Int, total: Int, decimals: Int = 1): String {
    if (total <= 0 || wins < 0) return "-"
    val rate = wins.coerceAtMost(total).toDouble() / total * 100.0
    return fmtPercent(rate, decimals)
}

/**
 * 30. 宽容数字解析：容忍千分位逗号、货币符号、百分号、空格、全角数字、
 * 括号负数 `(1,234)` 与尾随负号。解析不了返回 null，不抛异常。
 */
fun parseNumberInput(raw: String?): Double? {
    var text = raw?.trim().orEmpty()
    if (text.isEmpty()) return null
    // 全角转半角（数字、小数点、负号）
    text = buildString(text.length) {
        for (ch in text) {
            append(
                when (ch) {
                    in '０'..'９' -> '0' + (ch - '０')
                    '．' -> '.'
                    '－' -> '-'
                    '，' -> ','
                    else -> ch
                }
            )
        }
    }
    var negative = false
    if (text.startsWith("(") && text.endsWith(")")) {
        negative = true
        text = text.drop(1).dropLast(1)
    }
    if (text.endsWith("-")) {
        negative = true
        text = text.dropLast(1)
    }
    val cleaned = text
        .replace(",", "")
        .replace(" ", "")
        .replace(" ", "")
        .replace("$", "")
        .replace("¥", "")
        .replace("€", "")
        .replace("£", "")
        .replace("%", "")
        .trim()
    if (cleaned.isEmpty() || cleaned == "-" || cleaned == "+" || cleaned == ".") return null
    val value = cleaned.toDoubleOrNull() ?: return null
    if (value.isNaN() || value.isInfinite()) return null
    return if (negative) -abs(value) else value
}

// =====================================================================
// 三、校验与数值安全（31-35）
// =====================================================================

/** 31a. 品种名规范化：去空格、转大写、截断。` xauusd ` → `XAUUSD`。 */
fun normalizeSymbol(raw: String?): String =
    raw?.trim()?.uppercase(Locale.US)?.take(MAX_DEFAULT_TEXT_LENGTH).orEmpty()

/** 31b. 品种名是否可用：1-32 位字母 / 数字 / 常用分隔符（/ - _ .）。 */
fun isValidSymbol(raw: String?): Boolean {
    val symbol = normalizeSymbol(raw)
    if (symbol.isEmpty()) return false
    return symbol.all { it.isLetterOrDigit() || it in "/-._" }
}

/** 32a. Double 钳制：NaN / Infinity 回落到 [fallback]，再钳进 [min, max]。 */
fun clampDouble(value: Double, min: Double, max: Double, fallback: Double): Double {
    if (value.isNaN() || value.isInfinite()) return fallback.coerceIn(min, max)
    return value.coerceIn(min, max)
}

/** 32b. 风险百分比是否在允许范围内（表单校验用，不做钳制）。 */
fun isValidRiskPercent(value: Double?): Boolean =
    value != null && !value.isNaN() && value in MIN_RISK_PERCENT..MAX_RISK_PERCENT

/** 32c. 按风险百分比与止损距离估算仓位数量：净值×风险% ÷ |入场-止损|，算不了返回 null。 */
fun suggestedQuantity(
    equity: Double?,
    riskPercent: Double,
    entryPrice: Double?,
    stopPrice: Double?
): Double? {
    if (isBadNumber(equity) || isBadNumber(entryPrice) || isBadNumber(stopPrice)) return null
    if (!isValidRiskPercent(riskPercent)) return null
    val distance = abs(entryPrice!! - stopPrice!!)
    if (equity!! <= 0 || distance <= 0) return null
    return equity * riskPercent / 100.0 / distance
}

/** 33a. 是否是带协议的合法 URL（http/https，有主机名）。 */
fun isValidHttpUrl(raw: String?): Boolean {
    val text = raw?.trim().orEmpty()
    if (!text.startsWith("http://", ignoreCase = true) &&
        !text.startsWith("https://", ignoreCase = true)
    ) {
        return false
    }
    return runCatching {
        val url = java.net.URL(text)
        url.host.isNotBlank() && !url.host.contains(' ')
    }.getOrDefault(false)
}

/** 33b. 是否 https（明文 http 在清单里已被 usesCleartextTraffic=false 禁止，提前提示）。 */
fun isHttpsUrl(raw: String?): Boolean =
    raw?.trim()?.startsWith("https://", ignoreCase = true) == true

/**
 * 34. 交易表单校验：返回第一条错误提示，全部通过返回 null。
 * 只查能确定的硬错误（价格为正、止损不等于入场、数量为正），不替用户判断方向对错。
 */
fun validateTradeFormInput(
    symbol: String?,
    entryPrice: Double?,
    stopPrice: Double?,
    targetPrice: Double?,
    quantity: Double?
): String? {
    if (!isValidSymbol(symbol)) return "请填写有效的交易品种"
    if (isBadNumber(entryPrice) || entryPrice!! <= 0) return "入场价必须大于 0"
    if (stopPrice != null && (isBadNumber(stopPrice) || stopPrice <= 0)) return "止损价必须大于 0"
    if (targetPrice != null && (isBadNumber(targetPrice) || targetPrice <= 0)) return "目标价必须大于 0"
    if (stopPrice != null && stopPrice == entryPrice) return "止损价不能等于入场价"
    if (targetPrice != null && targetPrice == entryPrice) return "目标价不能等于入场价"
    if (quantity != null && (isBadNumber(quantity) || quantity <= 0)) return "数量必须大于 0"
    return null
}

/** 35a. 严格解析 yyyy-MM-dd（可带时间后缀，只取前 10 位）；非法日期如 2026-02-30 返回 null。 */
fun parseDateTextToMillis(raw: String?): Long? {
    val text = raw?.trim()?.take(10).orEmpty()
    if (text.length != 10) return null
    val format = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { isLenient = false }
    return runCatching { format.parse(text)?.time }.getOrNull()
}

/** 35b. 是否是合法的 yyyy-MM-dd 日期文本。 */
fun isValidDateText(raw: String?): Boolean = parseDateTextToMillis(raw) != null

/** 35c. 两个日期文本相差天数（b - a）；任一非法返回 null。 */
fun daysBetween(startText: String?, endText: String?): Long? {
    val start = parseDateTextToMillis(startText) ?: return null
    val end = parseDateTextToMillis(endText) ?: return null
    return (end - start) / 86_400_000
}

/** 35d. 日期区间是否合法（起止都合法且开始不晚于结束）。 */
fun isValidDateRange(startText: String?, endText: String?): Boolean {
    val days = daysBetween(startText, endText) ?: return false
    return days >= 0
}

// =====================================================================
// 四、稳定性：缓存 / 重试 / 网络 / 版本 / 错误处理（36-44）
// =====================================================================

/**
 * 36. 线程安全的内存 LRU 缓存（访问序淘汰），带命中 / 未命中统计。
 * 37. 可选 TTL：[ttlMillis] > 0 时条目过期后视为未命中并移除；
 *     [getOrPut] 的 loader 在锁外执行，不阻塞其他线程读缓存。
 * 适合缓存设置选项、图片元数据等可重取的数据；不要缓存登录 Cookie 等敏感信息。
 */
class MemoryLruCache<K, V>(
    private val maxEntries: Int = 128,
    private val ttlMillis: Long = 0
) {
    private data class Entry<V>(val value: V, val storedAt: Long)

    private val lock = Any()
    private val map = object : LinkedHashMap<K, Entry<V>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<K, Entry<V>>?): Boolean =
            size > maxEntries.coerceAtLeast(1)
    }

    @Volatile
    var hits: Long = 0
        private set

    @Volatile
    var misses: Long = 0
        private set

    val size: Int get() = synchronized(lock) { map.size }

    private fun isExpired(entry: Entry<V>, now: Long): Boolean =
        ttlMillis > 0 && now - entry.storedAt >= ttlMillis

    fun get(key: K): V? = synchronized(lock) {
        val entry = map[key]
        when {
            entry == null -> {
                misses++
                null
            }
            isExpired(entry, System.currentTimeMillis()) -> {
                map.remove(key)
                misses++
                null
            }
            else -> {
                hits++
                entry.value
            }
        }
    }

    fun put(key: K, value: V) {
        synchronized(lock) { map[key] = Entry(value, System.currentTimeMillis()) }
    }

    /** 命中直接返回；未命中在锁外加载后回填。loader 抛异常时不缓存失败结果。 */
    fun getOrPut(key: K, loader: () -> V): V {
        get(key)?.let { return it }
        val loaded = loader()
        put(key, loaded)
        return loaded
    }

    fun remove(key: K): V? = synchronized(lock) { map.remove(key)?.value }

    fun clear() {
        synchronized(lock) { map.clear() }
    }

    /** 清掉全部过期条目，返回清理数量（无 TTL 时恒为 0）。 */
    fun purgeExpired(): Int {
        if (ttlMillis <= 0) return 0
        val now = System.currentTimeMillis()
        return synchronized(lock) {
            val expiredKeys = map.entries.filter { isExpired(it.value, now) }.map { it.key }
            expiredKeys.forEach { map.remove(it) }
            expiredKeys.size
        }
    }

    fun resetStats() {
        hits = 0
        misses = 0
    }
}

/**
 * 38a. 是否值得重试：网络 IO 错误、429、5xx 可重试；
 * 其它 4xx（参数错 / 未登录）重试也没用；协程取消永不重试。
 */
fun isRetryableError(error: Throwable): Boolean = when (error) {
    is CancellationException -> false
    is ApiException -> error.status == 429 || error.status >= 500
    is IOException -> true
    else -> false
}

/**
 * 38b. 指数退避重试（带抖动，避免多请求同时重试打爆服务器）。
 * [block] 的参数是第几次尝试（从 0 起）；最后一次仍失败则原样抛出。
 * 只应对幂等请求（GET / 查询）使用，提交类请求不要盲目重试以免重复下单 / 重复建记录。
 */
suspend fun <T> retryWithBackoff(
    maxAttempts: Int = 3,
    initialDelayMillis: Long = 400,
    maxDelayMillis: Long = 8_000,
    factor: Double = 2.0,
    jitterRatio: Double = 0.2,
    shouldRetry: (Throwable) -> Boolean = ::isRetryableError,
    block: suspend (attempt: Int) -> T
): T {
    val attempts = maxAttempts.coerceAtLeast(1)
    var lastError: Throwable? = null
    for (attempt in 0 until attempts) {
        try {
            return block(attempt)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Throwable) {
            lastError = error
            if (attempt == attempts - 1 || !shouldRetry(error)) throw error
            val base = initialDelayMillis * factor.pow(attempt.toDouble())
            val capped = base.coerceAtMost(maxDelayMillis.toDouble())
            val jitter = capped * jitterRatio.coerceIn(0.0, 1.0) * Random.nextDouble(-1.0, 1.0)
            delay((capped + jitter).roundToLong().coerceAtLeast(0))
        }
    }
    // 理论上到不了这里（循环内要么 return 要么 throw），兜底抛出最后的错误。
    throw lastError ?: IllegalStateException("retryWithBackoff: no attempt executed")
}

/**
 * 39. 节流器：同一 key 在 [minIntervalMillis] 内只放行一次。
 * 适合搜索输入、刷新按钮、自动保存等高频触发点；不同 key 互不影响。
 */
class Throttler(private val minIntervalMillis: Long = 500) {
    private val lock = Any()
    private val lastRunAt = mutableMapOf<String, Long>()

    fun shouldRun(key: String = "default", nowMillis: Long = System.currentTimeMillis()): Boolean =
        synchronized(lock) {
            val last = lastRunAt[key]
            if (last == null || nowMillis - last >= minIntervalMillis) {
                lastRunAt[key] = nowMillis
                true
            } else {
                false
            }
        }

    fun reset(key: String? = null) {
        synchronized(lock) {
            if (key == null) lastRunAt.clear() else lastRunAt.remove(key)
        }
    }
}

/** 40a. 网络类型。UNKNOWN 表示拿不到状态（多半是缺权限），不等于离线。 */
enum class NetworkKind(val label: String) {
    WIFI("Wi-Fi"), CELLULAR("移动网络"), ETHERNET("有线网络"),
    VPN("VPN"), OFFLINE("离线"), UNKNOWN("未知")
}

data class NetworkInfo(
    val kind: NetworkKind,
    val isMetered: Boolean = false,
    val isValidated: Boolean = false
) {
    /** 明确离线才为 true；UNKNOWN 时为 false，避免误报“没网”拦住请求。 */
    val isDefinitelyOffline: Boolean get() = kind == NetworkKind.OFFLINE
}

/**
 * 40b. 读取当前网络状态。
 * 注意：清单目前只有 INTERNET 权限，没有 ACCESS_NETWORK_STATE，
 * 此时系统会抛 SecurityException，本函数降级返回 UNKNOWN（不崩、不误判离线）；
 * 补上该权限后即可拿到真实状态，代码无需改动。
 */
fun currentNetworkInfo(context: Context): NetworkInfo {
    return try {
        val manager = context.applicationContext
            .getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return NetworkInfo(NetworkKind.UNKNOWN)
        val network = manager.activeNetwork ?: return NetworkInfo(NetworkKind.OFFLINE)
        val caps = manager.getNetworkCapabilities(network)
            ?: return NetworkInfo(NetworkKind.UNKNOWN)
        val kind = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> NetworkKind.VPN
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> NetworkKind.WIFI
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> NetworkKind.CELLULAR
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> NetworkKind.ETHERNET
            else -> NetworkKind.UNKNOWN
        }
        NetworkInfo(
            kind = kind,
            isMetered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
            isValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        )
    } catch (_: SecurityException) {
        NetworkInfo(NetworkKind.UNKNOWN)
    } catch (_: Exception) {
        NetworkInfo(NetworkKind.UNKNOWN)
    }
}

/** 40c. 是否大概率在线：明确离线返回 false，其余（含 UNKNOWN）返回 true 放行请求。 */
fun isProbablyOnline(context: Context): Boolean =
    !currentNetworkInfo(context).isDefinitelyOffline

/**
 * 41a. 版本号比较：逐段比数字，`1.10.0 > 1.9.9`；容忍 `v` 前缀与缺段（1.2 == 1.2.0）；
 * 预发布后缀小于正式版（1.2.0-beta < 1.2.0）。返回负数 / 0 / 正数。
 */
fun compareVersions(a: String?, b: String?): Int {
    fun parse(raw: String?): Pair<List<Int>, String> {
        val text = raw?.trim()?.removePrefix("v")?.removePrefix("V").orEmpty()
        val main = text.substringBefore('-').substringBefore('+')
        val suffix = text.substringAfter('-', "").substringBefore('+')
        val parts = main.split('.').map { it.filter { ch -> ch.isDigit() }.toIntOrNull() ?: 0 }
        return parts to suffix
    }
    val (partsA, suffixA) = parse(a)
    val (partsB, suffixB) = parse(b)
    val length = maxOf(partsA.size, partsB.size)
    for (i in 0 until length) {
        val diff = (partsA.getOrElse(i) { 0 }) - (partsB.getOrElse(i) { 0 })
        if (diff != 0) return diff
    }
    return when {
        suffixA.isEmpty() && suffixB.isEmpty() -> 0
        suffixA.isEmpty() -> 1
        suffixB.isEmpty() -> -1
        else -> suffixA.compareTo(suffixB)
    }
}

/** 41b. [candidate] 是否比 [current] 新（检查更新提示用）。 */
fun isNewerVersion(candidate: String?, current: String?): Boolean =
    compareVersions(candidate, current) > 0

/** 41c. 本机 App 版本名，取不到返回空字符串。 */
fun appVersionName(context: Context): String = runCatching {
    val pm = context.applicationContext.packageManager
    val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(0))
    } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(context.packageName, 0)
    }
    info.versionName.orEmpty()
}.getOrDefault("")

/**
 * 42a. 安全执行：失败返回 null；但协程取消必须上抛，不能吞掉，
 * 否则页面关闭后任务还会继续跑。同步版与挂起版各一份。
 */
inline fun <T> runCatchingOrNull(block: () -> T): T? = try {
    block()
} catch (error: CancellationException) {
    throw error
} catch (_: Throwable) {
    null
}

/** 42b. 把异常翻译成用户能看懂的一句话（不暴露堆栈与内部地址）。 */
fun friendlyErrorMessage(error: Throwable?): String = when (error) {
    null -> "未知错误"
    is CancellationException -> "操作已取消"
    is UnknownHostException -> "连不上服务器，请检查网络与服务器地址"
    is SocketTimeoutException -> "请求超时，请稍后重试"
    is ApiException -> when (error.status) {
        0 -> error.message ?: "请先填写服务器地址"
        401 -> "登录已过期，请重新登录"
        403 -> "没有权限执行此操作"
        404 -> "请求的内容不存在"
        429 -> "请求太频繁，请稍后再试"
        in 500..599 -> "服务器暂时不可用 (${error.status})，请稍后重试"
        else -> error.message ?: "请求失败 (${error.status})"
    }
    is IOException -> "网络连接失败，请检查网络后重试"
    else -> error.message?.takeIf { it.isNotBlank() } ?: "操作失败，请稍后重试"
}

/**
 * 43. 简易熔断器：连续失败达到阈值后在冷却期内直接拒绝，
 * 避免服务器挂掉时每个页面都排队等超时。冷却结束放行一次试探，成功即恢复。
 */
class CircuitBreaker(
    private val failureThreshold: Int = 5,
    private val cooldownMillis: Long = 30_000
) {
    private val lock = Any()
    private var consecutiveFailures = 0
    private var openedAtMillis = 0L

    fun allowRequest(nowMillis: Long = System.currentTimeMillis()): Boolean =
        synchronized(lock) {
            consecutiveFailures < failureThreshold ||
                nowMillis - openedAtMillis >= cooldownMillis
        }

    fun recordSuccess() {
        synchronized(lock) {
            consecutiveFailures = 0
            openedAtMillis = 0L
        }
    }

    fun recordFailure(nowMillis: Long = System.currentTimeMillis()) {
        synchronized(lock) {
            consecutiveFailures++
            if (consecutiveFailures >= failureThreshold) openedAtMillis = nowMillis
        }
    }

    val isOpen: Boolean
        get() = synchronized(lock) {
            consecutiveFailures >= failureThreshold &&
                System.currentTimeMillis() - openedAtMillis < cooldownMillis
        }
}

/**
 * 44. 防重复提交闸门：同一 key 正在执行时再次 [tryAcquire] 返回 false，
 * 完成后 [release]。适合保存 / 删除按钮连点、弱网下重复提交。
 */
class RequestGate {
    private val lock = Any()
    private val inFlight = mutableSetOf<String>()

    fun tryAcquire(key: String): Boolean = synchronized(lock) { inFlight.add(key) }

    fun release(key: String) {
        synchronized(lock) { inFlight.remove(key) }
    }

    fun isInFlight(key: String): Boolean = synchronized(lock) { key in inFlight }

    /** 包一层执行：抢不到闸门直接返回 null，抢到则保证 finally 释放。 */
    inline fun <T> runOnce(key: String, block: () -> T): T? {
        if (!tryAcquire(key)) return null
        return try {
            block()
        } finally {
            release(key)
        }
    }
}

// =====================================================================
// 五、文本处理 / 搜索 / 分享 / 日期区间（45-49）
// =====================================================================

/** 45a. 中间省略：保留头尾，适合长品种名 / 长标题。`ABCDEFGHIJ` → `ABC…HIJ`。 */
fun truncateMiddle(raw: String?, maxLength: Int = 16): String {
    val text = raw?.trim().orEmpty()
    if (maxLength < 5 || text.length <= maxLength) return text
    val keep = (maxLength - 1) / 2
    return text.take(keep) + "…" + text.takeLast(maxLength - 1 - keep)
}

/** 45b. 隐私遮罩：[hide] 为 true 时把已格式化文本换成圆点（配合偏好 10）。 */
fun maskAmount(formatted: String, hide: Boolean): String =
    if (hide) "••••" else formatted

/** 45c. 文件名清洗：去掉路径分隔符与非法字符，防导出 / 分享时路径穿越。 */
fun sanitizeFileName(raw: String?, fallback: String = "export"): String {
    val cleaned = raw?.trim().orEmpty()
        .replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001F]"), "_")
        .trim('.', ' ')
        .take(80)
    return cleaned.ifBlank { fallback }
}

/** 46a. 空白规范化：连续空白（含全角空格 / 换行）压成单个空格并去首尾。 */
fun normalizeWhitespace(raw: String?): String =
    raw?.replace(Regex("[\\s　]+"), " ")?.trim().orEmpty()

/** 46b. 去掉 HTML 标签并还原常见实体，适合把富文本备注压成纯文本预览。 */
fun stripHtmlTags(raw: String?): String {
    val withoutTags = raw?.replace(Regex("<[^>]*>"), " ").orEmpty()
    return normalizeWhitespace(
        withoutTags
            .replace("&nbsp;", " ")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&amp;", "&")
    )
}

/** 46c. 头像占位字：取名称首个有效字符（中文取首字，英文取首字母大写）。 */
fun avatarInitial(raw: String?): String {
    val text = raw?.trim().orEmpty()
    val first = text.firstOrNull { it.isLetterOrDigit() } ?: return "?"
    return first.uppercaseChar().toString()
}

/** 47a. 搜索规范化：小写、全角转半角、去掉空格与标点，让 `XAU USD` 能搜到 `XAUUSD`。 */
fun normalizeForSearch(raw: String?): String {
    val text = raw?.lowercase(Locale.US).orEmpty()
    return buildString(text.length) {
        for (ch in text) {
            when {
                ch in 'ａ'..'ｚ' -> append('a' + (ch - 'ａ'))
                ch in '０'..'９' -> append('0' + (ch - '０'))
                ch.isLetterOrDigit() -> append(ch)
                else -> Unit // 空格与标点直接丢弃
            }
        }
    }
}

/** 47b. 宽容搜索匹配：规范化后包含即命中；空关键词视为命中（不筛选）。 */
fun matchesSearch(query: String?, vararg fields: String?): Boolean {
    val needle = normalizeForSearch(query)
    if (needle.isEmpty()) return true
    return fields.any { normalizeForSearch(it).contains(needle) }
}

/** 48a. 复制文本到剪贴板，成功返回 true（失败不抛异常）。 */
fun copyToClipboard(context: Context, label: String, text: String): Boolean = runCatching {
    val manager = context.applicationContext
        .getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        ?: return false
    manager.setPrimaryClip(ClipData.newPlainText(label, text))
    true
}.getOrDefault(false)

/**
 * 48b. 生成一笔交易的分享 / 复盘文本（纯文本，可粘贴到任何地方）。
 * 缺失字段自动省略，不出现 `null` / `-` 占位行。
 */
fun buildTradeShareText(
    symbol: String?,
    direction: String?,
    entryPrice: Double?,
    exitPrice: Double?,
    pnl: Double?,
    rMultiple: Double?,
    dateText: String?,
    note: String?,
    prefs: AppPrefs = AppPrefs()
): String {
    val lines = mutableListOf<String>()
    val title = listOfNotNull(
        normalizeSymbol(symbol).takeIf { it.isNotEmpty() },
        direction?.trim()?.takeIf { it.isNotEmpty() }
    ).joinToString(" ")
    if (title.isNotEmpty()) lines.add(title)
    if (!dateText.isNullOrBlank()) lines.add("日期：${fmtDateTextPref(dateText, prefs.dateFormat)}")
    if (!isBadNumber(entryPrice)) lines.add("入场：${fmtPrice(entryPrice, prefs.decimalPlaces)}")
    if (!isBadNumber(exitPrice)) lines.add("离场：${fmtPrice(exitPrice, prefs.decimalPlaces)}")
    if (!isBadNumber(pnl)) lines.add("盈亏：${fmtCurrency(pnl, prefs, signed = true)}")
    if (!isBadNumber(rMultiple)) lines.add("R倍数：${fmtRMultiple(rMultiple)}")
    val cleanNote = normalizeWhitespace(note)
    if (cleanNote.isNotEmpty()) lines.add("备注：$cleanNote")
    return lines.joinToString("\n")
}

/** 49a. 某天 00:00:00 的毫秒时间戳（本地时区）。 */
fun startOfDayMillis(epochMillis: Long = System.currentTimeMillis()): Long {
    val calendar = Calendar.getInstance()
    calendar.timeInMillis = epochMillis
    calendar.set(Calendar.HOUR_OF_DAY, 0)
    calendar.set(Calendar.MINUTE, 0)
    calendar.set(Calendar.SECOND, 0)
    calendar.set(Calendar.MILLISECOND, 0)
    return calendar.timeInMillis
}

/** 49b. 是否是今天（本地时区）。 */
fun isToday(epochMillis: Long?, nowMillis: Long = System.currentTimeMillis()): Boolean {
    if (epochMillis == null || epochMillis <= 0) return false
    return startOfDayMillis(epochMillis) == startOfDayMillis(nowMillis)
}

/** 49c. 本周区间（周一 00:00 到下周一 00:00，左闭右开），供“本周”筛选。 */
fun currentWeekRangeMillis(nowMillis: Long = System.currentTimeMillis()): Pair<Long, Long> {
    val calendar = Calendar.getInstance()
    calendar.timeInMillis = startOfDayMillis(nowMillis)
    // Calendar 周日=1 … 周六=7，换算成距周一的天数
    val daysSinceMonday = (calendar.get(Calendar.DAY_OF_WEEK) + 5) % 7
    calendar.add(Calendar.DAY_OF_YEAR, -daysSinceMonday)
    val start = calendar.timeInMillis
    calendar.add(Calendar.DAY_OF_YEAR, 7)
    return start to calendar.timeInMillis
}

/** 49d. 本月区间（1 号 00:00 到下月 1 号 00:00，左闭右开），供“本月”筛选。 */
fun currentMonthRangeMillis(nowMillis: Long = System.currentTimeMillis()): Pair<Long, Long> {
    val calendar = Calendar.getInstance()
    calendar.timeInMillis = startOfDayMillis(nowMillis)
    calendar.set(Calendar.DAY_OF_MONTH, 1)
    val start = calendar.timeInMillis
    calendar.add(Calendar.MONTH, 1)
    return start to calendar.timeInMillis
}

// =====================================================================
// 六、设置 UI（50）
// =====================================================================

/**
 * 50. 偏好设置区：可直接放进 SettingsScreen 的 LazyColumn 里 `item { PrefsSection(api) }`。
 *
 * - 所有改动即时落盘（[Prefs.applySnapshot] 一次提交），无“保存”按钮；
 * - 数字输入（风险% / 盈亏比）先校验再落盘，非法值只提示不写入；
 * - 底部有实时预览、网络状态、版本号、导出复制与恢复默认。
 *
 * 主题模式与界面风格（玻璃 / 莫奈）由 MainActivity 监听偏好变化即时生效；
 * 其余偏好（货币、小数位、日期格式、默认值、隐私遮罩等）供各页面读取快照后立即生效。
 */
@Composable
fun PrefsSection(api: Api) {
    val context = LocalContext.current
    val store = remember { Prefs(context) }
    var snapshot by remember { mutableStateOf(store.snapshot()) }
    var symbolText by remember { mutableStateOf(snapshot.defaultSymbol) }
    var timeframeText by remember { mutableStateOf(snapshot.defaultTimeframe) }
    var riskText by remember { mutableStateOf(trimNumberText(snapshot.riskPercent)) }
    var rrText by remember { mutableStateOf(trimNumberText(snapshot.rrTarget)) }
    var inputError by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var confirmReset by remember { mutableStateOf(false) }

    fun save(next: AppPrefs) {
        val sanitized = next.sanitized()
        store.applySnapshot(sanitized)
        snapshot = sanitized
    }

    AppCard(Modifier.fillMaxWidth()) {
        Column(
            Modifier.padding(snapshot.density.padding),
            verticalArrangement = Arrangement.spacedBy(snapshot.density.spacing)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    Icons.Default.Tune, null,
                    tint = MaterialTheme.colorScheme.primary
                )
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        "偏好设置",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    Text(
                        if (api.serverUrl.isBlank()) "保存在本机，与服务器无关"
                        else "保存在本机，换服务器也不会丢失",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall
                    )
                }
            }

            PrefsFieldLabel("外观风格")
            ChipsRow(
                options = UiStyle.entries.map { it.name to it.label },
                selected = snapshot.uiStyle.name,
                onSelect = { save(snapshot.copy(uiStyle = UiStyle.fromStored(it))) }
            )
            Text(
                if (snapshot.uiStyle == UiStyle.GLASS) {
                    "毛玻璃感：半透明卡片、大圆角、高光描边"
                } else {
                    "莫奈取色：跟随系统壁纸的 Material You 动态配色（Android 12+）"
                },
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )

            PrefsFieldLabel("主题（浅 / 深）")
            ChipsRow(
                options = ThemeMode.entries.map { it.name to it.label },
                selected = snapshot.themeMode.name,
                onSelect = { save(snapshot.copy(themeMode = ThemeMode.fromStored(it))) }
            )

            PrefsFieldLabel("列表密度")
            ChipsRow(
                options = UiDensity.entries.map { it.name to it.label },
                selected = snapshot.density.name,
                onSelect = { save(snapshot.copy(density = UiDensity.fromStored(it))) }
            )

            PrefsFieldLabel("显示货币")
            ChipsRow(
                options = DisplayCurrency.entries.map { it.name to it.label },
                selected = snapshot.currency.name,
                onSelect = { save(snapshot.copy(currency = DisplayCurrency.fromStored(it))) }
            )

            PrefsFieldLabel("小数位")
            ChipsRow(
                options = listOf(0, 1, 2, 3, 4, 6, 8).map { it.toString() to "${it}位" },
                selected = snapshot.decimalPlaces.toString(),
                onSelect = { save(snapshot.copy(decimalPlaces = it.toIntOrNull() ?: 2)) }
            )

            PrefsFieldLabel("日期格式")
            ChipsRow(
                options = DateFormatStyle.entries.map { it.name to it.label },
                selected = snapshot.dateFormat.name,
                onSelect = { save(snapshot.copy(dateFormat = DateFormatStyle.fromStored(it))) }
            )

            OutlinedTextField(
                value = symbolText,
                onValueChange = { input ->
                    symbolText = input
                    save(snapshot.copy(defaultSymbol = input))
                },
                label = { Text("默认品种（新建交易预填）") },
                placeholder = { Text("如 XAUUSD，可留空") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = timeframeText,
                onValueChange = { input ->
                    timeframeText = input
                    save(snapshot.copy(defaultTimeframe = input))
                },
                label = { Text("默认时间级别") },
                placeholder = { Text("如 H1，可留空") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )

            NumberField(
                label = "单笔风险 %（$MIN_RISK_PERCENT-$MAX_RISK_PERCENT）",
                value = riskText,
                onValueChange = { input ->
                    riskText = input
                    val parsed = parseNumberInput(input)
                    if (isValidRiskPercent(parsed)) {
                        inputError = null
                        save(snapshot.copy(riskPercent = parsed!!))
                    } else {
                        inputError = "风险百分比需在 $MIN_RISK_PERCENT-$MAX_RISK_PERCENT 之间"
                    }
                }
            )

            NumberField(
                label = "默认目标盈亏比 R（$MIN_RR_TARGET-$MAX_RR_TARGET）",
                value = rrText,
                onValueChange = { input ->
                    rrText = input
                    val parsed = parseNumberInput(input)
                    if (parsed != null && parsed in MIN_RR_TARGET..MAX_RR_TARGET) {
                        inputError = null
                        save(snapshot.copy(rrTarget = parsed))
                    } else {
                        inputError = "盈亏比需在 $MIN_RR_TARGET-$MAX_RR_TARGET 之间"
                    }
                }
            )
            MessageText(inputError, isError = true)

            PrefsFieldLabel("自动刷新")
            ChipsRow(
                options = AUTO_REFRESH_OPTIONS.map {
                    it.toString() to if (it == 0) "关闭" else "${it}分钟"
                },
                selected = snapshot.autoRefreshMinutes.toString(),
                onSelect = {
                    save(snapshot.copy(autoRefreshMinutes = it.toIntOrNull() ?: 0))
                }
            )

            PrefsFieldLabel("每页条数")
            ChipsRow(
                options = PAGE_SIZE_OPTIONS.map { it.toString() to "${it}条" },
                selected = snapshot.pageSize.toString(),
                onSelect = {
                    save(snapshot.copy(pageSize = it.toIntOrNull() ?: DEFAULT_PAGE_SIZE))
                }
            )

            PrefsFieldLabel("交易排序")
            ChipsRow(
                options = TradeSortOrder.entries.map { it.name to it.label },
                selected = snapshot.sortOrder.name,
                onSelect = { save(snapshot.copy(sortOrder = TradeSortOrder.fromStored(it))) }
            )

            PrefsFieldLabel("启动页签")
            ChipsRow(
                options = StartTab.entries.map { it.name to it.label },
                selected = snapshot.startTab.name,
                onSelect = { save(snapshot.copy(startTab = StartTab.fromStored(it))) }
            )

            PrefsSwitchRow(
                title = "隐藏金额",
                subtitle = "金额显示为圆点，适合截图或公共场合",
                checked = snapshot.hideAmounts,
                onCheckedChange = { save(snapshot.copy(hideAmounts = it)) }
            )
            PrefsSwitchRow(
                title = "删除前确认",
                subtitle = "删除交易 / 图片前先弹确认框",
                checked = snapshot.confirmBeforeDelete,
                onCheckedChange = { save(snapshot.copy(confirmBeforeDelete = it)) }
            )
            PrefsSwitchRow(
                title = "触感反馈",
                subtitle = "保存、删除等操作时轻震一下",
                checked = snapshot.hapticFeedback,
                onCheckedChange = { save(snapshot.copy(hapticFeedback = it)) }
            )
            PrefsSwitchRow(
                title = "记住筛选与搜索",
                subtitle = "重开 App 后恢复上次的搜索词",
                checked = snapshot.rememberFilters,
                onCheckedChange = { save(snapshot.copy(rememberFilters = it)) }
            )

            Spacer(Modifier.height(4.dp))
            Text(
                "预览：${fmtCurrency(1234.5, snapshot, signed = true)} · " +
                    "${fmtPercent(12.3, signed = true)} · " +
                    "${fmtRMultiple(snapshot.rrTarget)} · " +
                    fmtDatePref(System.currentTimeMillis(), snapshot.dateFormat),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyMedium
            )

            val network = remember { currentNetworkInfo(context) }
            val version = remember { appVersionName(context) }
            Text(
                "网络：${network.kind.label}" +
                    (if (network.isMetered && network.kind != NetworkKind.UNKNOWN) "（计费）" else "") +
                    (if (version.isNotBlank()) " · 版本 $version" else ""),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )

            MessageText(notice)

            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(
                    onClick = {
                        notice = if (copyToClipboard(context, "偏好设置", store.exportJson())) {
                            "偏好已复制到剪贴板，可粘贴备份"
                        } else {
                            "复制失败，请稍后重试"
                        }
                    },
                    modifier = Modifier.weight(1f)
                ) {
                    Text("导出偏好")
                }
                Button(
                    onClick = { confirmReset = true },
                    modifier = Modifier.weight(1f)
                ) {
                    Text("恢复默认")
                }
            }
        }
    }

    if (confirmReset) {
        ConfirmDialog(
            title = "恢复默认偏好",
            message = "主题、货币、默认值等偏好将恢复默认，登录会话与交易数据不受影响。",
            confirmText = "恢复默认",
            onDismiss = { confirmReset = false },
            onConfirm = {
                confirmReset = false
                store.resetAll()
                val defaults = store.snapshot()
                snapshot = defaults
                symbolText = defaults.defaultSymbol
                timeframeText = defaults.defaultTimeframe
                riskText = trimNumberText(defaults.riskPercent)
                rrText = trimNumberText(defaults.rrTarget)
                inputError = null
                notice = "已恢复默认偏好"
            }
        )
    }
}

/** 设置项小标题。 */
@Composable
private fun PrefsFieldLabel(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant
    )
}

/** 带说明的开关行：整行可读，开关在右侧。 */
@Composable
private fun PrefsSwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(
                subtitle,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )
        }
        Spacer(Modifier.width(12.dp))
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

/** 数字回填输入框时去掉多余尾零：1.0 → `1`，0.50 → `0.5`。 */
private fun trimNumberText(value: Double): String {
    if (value.isNaN() || value.isInfinite()) return ""
    var text = String.format(Locale.US, "%.4f", value)
    if (text.contains('.')) text = text.trimEnd('0').trimEnd('.')
    return text.ifBlank { "0" }
}

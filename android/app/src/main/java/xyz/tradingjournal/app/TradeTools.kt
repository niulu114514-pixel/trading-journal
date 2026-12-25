package xyz.tradingjournal.app

import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONObject
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round

/**
 * 交易工具集（共 50 项，编号 1-50）。
 *
 * 数据模型与现有代码一致：每笔交易是一个 [JSONObject]，字段为
 * id / symbol / direction（多、空）/ entry_time（yyyy-MM-dd）/ lots /
 * entry_price / exit_price / timeframe / trade_type / market_cycle /
 * exit_type / patterns（逗号分隔）/ return_amount / risk_reward_ratio /
 * effective_rr / result（胜、败、平）/ trade_logic / review。
 *
 * 1-48 为纯函数（不读全局状态、不做 IO，可单测）；49-50 为 Compose 组件，
 * 其中 49 内部用 LocalContext 做系统分享 / 剪贴板，调用方无需传 Context。
 * 只依赖现有依赖（Compose Material3、core-ktx、org.json、java.time）。
 */

// ---------- 内部基础取值（不编号） ----------

private val ISO_DATE: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd")

/** 交易日期字符串：优先 entry_time，缺失时退回 created_at，均取前 10 位。 */
private fun tradeDateText(trade: JSONObject): String {
    val entry = trade.text("entry_time").take(10)
    if (entry.length == 10) return entry
    return trade.text("created_at").take(10)
}

private fun tradeDate(trade: JSONObject): LocalDate? =
    runCatching { LocalDate.parse(tradeDateText(trade), ISO_DATE) }.getOrNull()

/** 结果：优先 result 字段（胜/败/平），缺失时按 return_amount 符号推导，无盈亏返回空串。 */
private fun derivedResult(trade: JSONObject): String {
    val raw = trade.text("result").trim()
    if (raw == "胜" || raw == "败" || raw == "平") return raw
    val amount = trade.numOrNull("return_amount") ?: return ""
    return when {
        amount > 0 -> "胜"
        amount < 0 -> "败"
        else -> "平"
    }
}

/** 盈亏比：risk_reward_ratio 缺失时退回 effective_rr。 */
private fun rrOf(trade: JSONObject): Double? =
    trade.numOrNull("risk_reward_ratio") ?: trade.numOrNull("effective_rr")

private fun splitTags(raw: String): List<String> =
    raw.split(',', '，', '、', ';', '；', '/', '|')
        .map { it.trim() }
        .filter { it.isNotEmpty() }

private fun validPositive(value: Double): Boolean =
    value > 0 && !value.isNaN() && !value.isInfinite()

// ---------- 1. 全文搜索 ----------

/**
 * 1. 全文搜索：在品种、方向、结果、时间级别、交易类型、市场周期、离场方式、
 * 形态、交易逻辑、复盘、日期中搜索。查询按空白拆词，多个词为 AND 关系；
 * 空查询返回全部。不区分大小写。
 */
fun searchTrades(trades: List<JSONObject>, query: String): List<JSONObject> {
    val tokens = query.trim().lowercase(Locale.US).split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (tokens.isEmpty()) return trades
    return trades.filter { trade ->
        val haystack = listOf(
            trade.text("symbol"), trade.text("direction"), derivedResult(trade),
            trade.text("timeframe"), trade.text("trade_type"), trade.text("market_cycle"),
            trade.text("exit_type"), trade.text("patterns"), trade.text("trade_logic"),
            trade.text("review"), tradeDateText(trade)
        ).joinToString(" ").lowercase(Locale.US)
        tokens.all { it in haystack }
    }
}

// ---------- 2. 多维筛选 ----------

/** 多维筛选条件：集合类为空表示不限；数值区间为 null 表示不限该端；日期为 yyyy-MM-dd。 */
data class TradeFilter(
    val query: String = "",
    val symbols: Set<String> = emptySet(),
    val directions: Set<String> = emptySet(),
    val results: Set<String> = emptySet(),
    val timeframes: Set<String> = emptySet(),
    val tradeTypes: Set<String> = emptySet(),
    val marketCycles: Set<String> = emptySet(),
    val exitTypes: Set<String> = emptySet(),
    val patterns: Set<String> = emptySet(),
    val patternMatchAll: Boolean = false,
    val dateFrom: String = "",
    val dateTo: String = "",
    val pnlMin: Double? = null,
    val pnlMax: Double? = null,
    val lotsMin: Double? = null,
    val lotsMax: Double? = null,
    val rrMin: Double? = null,
    val rrMax: Double? = null,
    val onlyWithLogic: Boolean = false,
    val onlyWithReview: Boolean = false
)

/** 2. 多维筛选：所有维度同时生效（AND），内部复用 1、5-9 的单项筛选。 */
fun filterTrades(trades: List<JSONObject>, filter: TradeFilter): List<JSONObject> {
    var result = searchTrades(trades, filter.query)
    result = filterBySymbols(result, filter.symbols)
    result = filterByDirectionAndResult(result, filter.directions, filter.results)
    result = filterByDateRange(result, filter.dateFrom, filter.dateTo)
    result = filterByPatterns(result, filter.patterns, filter.patternMatchAll)
    result = filterByFieldValues(result, "timeframe", filter.timeframes)
    result = filterByFieldValues(result, "trade_type", filter.tradeTypes)
    result = filterByFieldValues(result, "market_cycle", filter.marketCycles)
    result = filterByFieldValues(result, "exit_type", filter.exitTypes)
    result = filterByPnlRange(result, filter.pnlMin, filter.pnlMax)
    result = filterByLotsAndRrRange(
        result, filter.lotsMin, filter.lotsMax, filter.rrMin, filter.rrMax
    )
    if (filter.onlyWithLogic) result = result.filter { it.text("trade_logic").isNotBlank() }
    if (filter.onlyWithReview) result = result.filter { it.text("review").isNotBlank() }
    return result
}

// ---------- 3-9. 单项筛选 ----------

/** 3. 按品种筛选（不区分大小写，空集合返回全部）。 */
fun filterBySymbols(trades: List<JSONObject>, symbols: Set<String>): List<JSONObject> {
    if (symbols.isEmpty()) return trades
    val wanted = symbols.map { it.trim().uppercase(Locale.US) }.toSet()
    return trades.filter { it.text("symbol").trim().uppercase(Locale.US) in wanted }
}

/** 4. 按方向（多/空）与结果（胜/败/平）筛选，任一集合为空表示该维不限。 */
fun filterByDirectionAndResult(
    trades: List<JSONObject>,
    directions: Set<String> = emptySet(),
    results: Set<String> = emptySet()
): List<JSONObject> = trades.filter { trade ->
    (directions.isEmpty() || trade.text("direction").trim() in directions) &&
        (results.isEmpty() || derivedResult(trade) in results)
}

/**
 * 5. 按日期范围筛选（含两端）。from/to 为 yyyy-MM-dd，空串表示不限该端；
 * 日期无法解析的交易在设了任一端时被排除。
 */
fun filterByDateRange(
    trades: List<JSONObject>,
    from: String,
    to: String
): List<JSONObject> {
    val fromDate = runCatching { LocalDate.parse(from.trim().take(10), ISO_DATE) }.getOrNull()
    val toDate = runCatching { LocalDate.parse(to.trim().take(10), ISO_DATE) }.getOrNull()
    if (fromDate == null && toDate == null) return trades
    return trades.filter { trade ->
        val date = tradeDate(trade) ?: return@filter false
        (fromDate == null || !date.isBefore(fromDate)) &&
            (toDate == null || !date.isAfter(toDate))
    }
}

/** 6. 按形态/标签筛选：matchAll=false 任一命中，true 须全部命中；空集合返回全部。 */
fun filterByPatterns(
    trades: List<JSONObject>,
    patterns: Set<String>,
    matchAll: Boolean = false
): List<JSONObject> {
    if (patterns.isEmpty()) return trades
    return trades.filter { trade ->
        val own = extractTags(trade).toSet()
        if (matchAll) own.containsAll(patterns) else patterns.any { it in own }
    }
}

/**
 * 7. 按任意文本字段的取值集合筛选，如 timeframe / trade_type /
 * market_cycle / exit_type / symbol / direction。空集合返回全部。
 */
fun filterByFieldValues(
    trades: List<JSONObject>,
    field: String,
    values: Set<String>
): List<JSONObject> {
    if (values.isEmpty()) return trades
    val wanted = values.map { it.trim() }.toSet()
    return trades.filter { it.text(field).trim() in wanted }
}

/** 8. 按盈亏金额区间筛选；无 return_amount 的交易在设了任一端时被排除。 */
fun filterByPnlRange(
    trades: List<JSONObject>,
    min: Double?,
    max: Double?
): List<JSONObject> {
    if (min == null && max == null) return trades
    return trades.filter { trade ->
        val pnl = trade.numOrNull("return_amount") ?: return@filter false
        (min == null || pnl >= min) && (max == null || pnl <= max)
    }
}

/** 9. 按手数区间与盈亏比区间筛选；对应字段缺失且设了区间时被排除。 */
fun filterByLotsAndRrRange(
    trades: List<JSONObject>,
    lotsMin: Double? = null,
    lotsMax: Double? = null,
    rrMin: Double? = null,
    rrMax: Double? = null
): List<JSONObject> = trades.filter { trade ->
    val lotsOk = if (lotsMin == null && lotsMax == null) true else {
        val lots = trade.numOrNull("lots")
        lots != null && (lotsMin == null || lots >= lotsMin) && (lotsMax == null || lots <= lotsMax)
    }
    val rrOk = if (rrMin == null && rrMax == null) true else {
        val rr = rrOf(trade)
        rr != null && (rrMin == null || rr >= rrMin) && (rrMax == null || rr <= rrMax)
    }
    lotsOk && rrOk
}

// ---------- 10. 排序 ----------

enum class TradeSort {
    DATE_DESC, DATE_ASC, PNL_DESC, PNL_ASC, LOTS_DESC, RR_DESC, SYMBOL_ASC
}

/** 10. 排序：数值/日期缺失的交易始终排在末尾；同值时按 id 升序保持稳定。 */
fun sortTrades(trades: List<JSONObject>, sort: TradeSort): List<JSONObject> {
    val byId = compareBy<JSONObject> { it.int("id") }
    val comparator: Comparator<JSONObject> = when (sort) {
        TradeSort.DATE_DESC -> compareByDescending<JSONObject> {
            tradeDate(it)?.toEpochDay() ?: Long.MIN_VALUE
        }
        TradeSort.DATE_ASC -> compareBy<JSONObject> {
            tradeDate(it)?.toEpochDay() ?: Long.MAX_VALUE
        }
        TradeSort.PNL_DESC -> compareByDescending<JSONObject> {
            it.numOrNull("return_amount") ?: Double.NEGATIVE_INFINITY
        }
        TradeSort.PNL_ASC -> compareBy<JSONObject> {
            it.numOrNull("return_amount") ?: Double.POSITIVE_INFINITY
        }
        TradeSort.LOTS_DESC -> compareByDescending<JSONObject> {
            it.numOrNull("lots") ?: Double.NEGATIVE_INFINITY
        }
        TradeSort.RR_DESC -> compareByDescending<JSONObject> {
            rrOf(it) ?: Double.NEGATIVE_INFINITY
        }
        TradeSort.SYMBOL_ASC -> compareBy<JSONObject> {
            it.text("symbol").uppercase(Locale.US)
        }
    }
    return trades.sortedWith(comparator.then(byId))
}

// ---------- 11-16. 分组与统计 ----------

enum class TradeGroupKey {
    SYMBOL, DIRECTION, RESULT, TIMEFRAME, TRADE_TYPE, MARKET_CYCLE, EXIT_TYPE,
    PATTERN, MONTH, DATE, WEEKDAY
}

/**
 * 11. 分组：按指定维度把交易分组。空值归入「未填写」；PATTERN 按逗号拆分，
 * 一笔交易可同时出现在多个形态组（无形态归入「未填写」）；
 * WEEKDAY 为周一至周日。组间按笔数降序、组名升序。
 */
fun groupTradesBy(
    trades: List<JSONObject>,
    key: TradeGroupKey
): Map<String, List<JSONObject>> {
    val groups = linkedMapOf<String, MutableList<JSONObject>>()
    fun add(name: String, trade: JSONObject) {
        groups.getOrPut(name.ifBlank { "未填写" }) { mutableListOf() }.add(trade)
    }
    for (trade in trades) {
        when (key) {
            TradeGroupKey.SYMBOL -> add(trade.text("symbol").trim(), trade)
            TradeGroupKey.DIRECTION -> add(trade.text("direction").trim(), trade)
            TradeGroupKey.RESULT -> add(derivedResult(trade), trade)
            TradeGroupKey.TIMEFRAME -> add(trade.text("timeframe").trim(), trade)
            TradeGroupKey.TRADE_TYPE -> add(trade.text("trade_type").trim(), trade)
            TradeGroupKey.MARKET_CYCLE -> add(trade.text("market_cycle").trim(), trade)
            TradeGroupKey.EXIT_TYPE -> add(trade.text("exit_type").trim(), trade)
            TradeGroupKey.PATTERN -> {
                val tags = extractTags(trade)
                if (tags.isEmpty()) add("", trade) else tags.forEach { add(it, trade) }
            }
            TradeGroupKey.MONTH -> add(tradeDateText(trade).take(7), trade)
            TradeGroupKey.DATE -> add(tradeDateText(trade), trade)
            TradeGroupKey.WEEKDAY -> add(
                tradeDate(trade)?.let { weekdayLabel(it.dayOfWeek) } ?: "", trade
            )
        }
    }
    return groups.entries
        .sortedWith(compareByDescending<Map.Entry<String, List<JSONObject>>> { it.value.size }
            .thenBy { it.key })
        .associate { it.key to it.value.toList() }
}

private fun weekdayLabel(day: DayOfWeek): String = when (day) {
    DayOfWeek.MONDAY -> "周一"
    DayOfWeek.TUESDAY -> "周二"
    DayOfWeek.WEDNESDAY -> "周三"
    DayOfWeek.THURSDAY -> "周四"
    DayOfWeek.FRIDAY -> "周五"
    DayOfWeek.SATURDAY -> "周六"
    DayOfWeek.SUNDAY -> "周日"
}

/** 一组交易的汇总统计。金额类字段在无盈亏数据时为 0 / null。 */
data class TradeGroupStat(
    val name: String,
    val count: Int,
    val wins: Int,
    val losses: Int,
    val breakevens: Int,
    val winRate: Double?,
    val totalPnl: Double,
    val avgPnl: Double?,
    val totalLots: Double,
    val avgRr: Double?
)

/** 12. 分组汇总：对 11 的分组结果逐组算笔数、胜负、胜率、总/均盈亏、总手数、平均盈亏比。 */
fun summarizeGroups(groups: Map<String, List<JSONObject>>): List<TradeGroupStat> =
    groups.map { (name, list) ->
        val summary = summarizeTrades(list)
        TradeGroupStat(
            name = name,
            count = summary.count,
            wins = summary.wins,
            losses = summary.losses,
            breakevens = summary.breakevens,
            winRate = summary.winRate,
            totalPnl = summary.totalPnl,
            avgPnl = summary.avgPnl,
            totalLots = summary.totalLots,
            avgRr = summary.avgRr
        )
    }

/** 全部交易的汇总统计。winRate 为胜/(胜+负)，不含平局；profitFactor 无亏损时为 null。 */
data class TradeSummary(
    val count: Int,
    val wins: Int,
    val losses: Int,
    val breakevens: Int,
    val winRate: Double?,
    val totalPnl: Double,
    val avgPnl: Double?,
    val avgWin: Double?,
    val avgLoss: Double?,
    val grossProfit: Double,
    val grossLoss: Double,
    val profitFactor: Double?,
    val expectancy: Double?,
    val bestTrade: Double?,
    val worstTrade: Double?,
    val totalLots: Double,
    val avgRr: Double?
)

/**
 * 13. 总体汇总：笔数、胜/负/平、胜率、总盈亏、平均盈亏、平均盈利/亏损、
 * 毛利/毛损、盈利因子、期望值（每笔）、最佳/最差单笔、总手数、平均盈亏比。
 */
fun summarizeTrades(trades: List<JSONObject>): TradeSummary {
    val pnls = trades.mapNotNull { it.numOrNull("return_amount") }
    val wins = trades.count { derivedResult(it) == "胜" }
    val losses = trades.count { derivedResult(it) == "败" }
    val breakevens = trades.count { derivedResult(it) == "平" }
    val grossProfit = pnls.filter { it > 0 }.sum()
    val grossLoss = pnls.filter { it < 0 }.sum()
    val winPnls = pnls.filter { it > 0 }
    val lossPnls = pnls.filter { it < 0 }
    val rrs = trades.mapNotNull { rrOf(it) }
    return TradeSummary(
        count = trades.size,
        wins = wins,
        losses = losses,
        breakevens = breakevens,
        winRate = if (wins + losses > 0) wins.toDouble() / (wins + losses) else null,
        totalPnl = pnls.sum(),
        avgPnl = if (pnls.isNotEmpty()) pnls.average() else null,
        avgWin = if (winPnls.isNotEmpty()) winPnls.average() else null,
        avgLoss = if (lossPnls.isNotEmpty()) lossPnls.average() else null,
        grossProfit = grossProfit,
        grossLoss = grossLoss,
        profitFactor = if (grossLoss < 0) grossProfit / abs(grossLoss) else null,
        expectancy = if (pnls.isNotEmpty()) pnls.average() else null,
        bestTrade = pnls.maxOrNull(),
        worstTrade = pnls.minOrNull(),
        totalLots = trades.mapNotNull { it.numOrNull("lots") }.sum(),
        avgRr = if (rrs.isNotEmpty()) rrs.average() else null
    )
}

/**
 * 14. 资金曲线：按日期（同日按 id）累计盈亏，返回 (日期, 累计盈亏) 序列，
 * 无盈亏的交易跳过，可直接喂折线图。
 */
fun equityCurve(trades: List<JSONObject>): List<Pair<String, Double>> {
    var cumulative = 0.0
    return sortTrades(trades, TradeSort.DATE_ASC).mapNotNull { trade ->
        val pnl = trade.numOrNull("return_amount") ?: return@mapNotNull null
        cumulative += pnl
        tradeDateText(trade) to cumulative
    }
}

/** 最大回撤结果：金额、占峰值百分比（峰值<=0 时为 null）、峰值与谷值日期。 */
data class DrawdownResult(
    val maxDrawdown: Double,
    val maxDrawdownPct: Double?,
    val peakDate: String,
    val troughDate: String
)

/** 15. 最大回撤：基于 14 的累计曲线算峰到谷的最大跌幅。 */
fun maxDrawdown(trades: List<JSONObject>): DrawdownResult {
    val curve = equityCurve(trades)
    if (curve.isEmpty()) return DrawdownResult(0.0, null, "", "")
    var peak = curve.first().second
    var peakDate = curve.first().first
    var worst = 0.0
    var worstPct: Double? = null
    var worstPeakDate = peakDate
    var worstTroughDate = curve.first().first
    for ((date, value) in curve) {
        if (value > peak) {
            peak = value
            peakDate = date
        }
        val drawdown = peak - value
        if (drawdown > worst) {
            worst = drawdown
            worstPct = if (peak > 0) drawdown / peak * 100 else null
            worstPeakDate = peakDate
            worstTroughDate = date
        }
    }
    return DrawdownResult(worst, worstPct, worstPeakDate, worstTroughDate)
}

/** 连胜/连败：current 为正表示当前连胜、负表示当前连败、0 表示无/平局收尾。 */
data class TradeStreaks(
    val maxWinStreak: Int,
    val maxLossStreak: Int,
    val currentStreak: Int
)

/** 16. 连胜连败：按日期顺序统计最长连胜、最长连败与当前连续状态（平局打断）。 */
fun tradeStreaks(trades: List<JSONObject>): TradeStreaks {
    var maxWin = 0
    var maxLoss = 0
    var current = 0
    for (trade in sortTrades(trades, TradeSort.DATE_ASC)) {
        current = when (derivedResult(trade)) {
            "胜" -> if (current > 0) current + 1 else 1
            "败" -> if (current < 0) current - 1 else -1
            else -> 0
        }
        if (current > maxWin) maxWin = current
        if (-current > maxLoss) maxLoss = -current
    }
    return TradeStreaks(maxWin, maxLoss, current)
}

// ---------- 17-22. 导出 / 分享 / 复制模板 ----------

private fun csvCell(raw: String): String {
    // 防 CSV 公式注入：以 = + - @ 开头的文本单元格前置单引号
    val guarded = if (raw.isNotEmpty() && raw[0] in "=+-@") "'$raw" else raw
    return if (guarded.any { it == ',' || it == '"' || it == '\n' || it == '\r' }) {
        "\"" + guarded.replace("\"", "\"\"") + "\""
    } else {
        guarded
    }
}

private fun plainNumber(value: Double?): String {
    if (value == null || value.isNaN() || value.isInfinite()) return ""
    return if (value == value.toLong().toDouble()) value.toLong().toString()
    else String.format(Locale.US, "%.4f", value).trimEnd('0').trimEnd('.')
}

/**
 * 17. 导出 CSV 字符串：带 UTF-8 BOM（Excel 打开中文不乱码）、中文表头、
 * 标准引号转义与公式注入防护。调用方拿到字符串后自行写文件或分享。
 */
fun tradesToCsv(trades: List<JSONObject>): String {
    val header = listOf(
        "ID", "日期", "品种", "方向", "手数", "进场价", "出场价", "时间级别",
        "交易类型", "市场周期", "离场方式", "形态", "盈亏金额", "盈亏比",
        "结果", "交易逻辑", "复盘"
    )
    val builder = StringBuilder()
    builder.append('\uFEFF')
    builder.append(header.joinToString(",") { csvCell(it) }).append("\r\n")
    for (trade in trades) {
        val row = listOf(
            trade.int("id").toString(),
            tradeDateText(trade),
            trade.text("symbol"),
            trade.text("direction"),
            plainNumber(trade.numOrNull("lots")),
            plainNumber(trade.numOrNull("entry_price")),
            plainNumber(trade.numOrNull("exit_price")),
            trade.text("timeframe"),
            trade.text("trade_type"),
            trade.text("market_cycle"),
            trade.text("exit_type"),
            trade.text("patterns"),
            plainNumber(trade.numOrNull("return_amount")),
            plainNumber(rrOf(trade)),
            derivedResult(trade),
            trade.text("trade_logic"),
            trade.text("review")
        )
        builder.append(row.joinToString(",") { csvCell(it) }).append("\r\n")
    }
    return builder.toString()
}

/** 18. 导出 Markdown 表格：适合贴进笔记/聊天，单元格内竖线与换行已转义。 */
fun tradesToMarkdownTable(trades: List<JSONObject>): String {
    fun cell(raw: String): String =
        raw.replace("|", "\\|").replace("\n", " ").replace("\r", " ").trim()
    val builder = StringBuilder()
    builder.append("| 日期 | 品种 | 方向 | 手数 | 进场价 | 出场价 | 盈亏 | 盈亏比 | 结果 | 形态 |\n")
    builder.append("|---|---|---|---|---|---|---|---|---|---|\n")
    for (trade in trades) {
        val row = listOf(
            tradeDateText(trade),
            trade.text("symbol"),
            trade.text("direction"),
            plainNumber(trade.numOrNull("lots")),
            plainNumber(trade.numOrNull("entry_price")),
            plainNumber(trade.numOrNull("exit_price")),
            trade.numOrNull("return_amount")?.let { fmtMoney(it) } ?: "",
            plainNumber(rrOf(trade)),
            derivedResult(trade),
            trade.text("patterns")
        )
        builder.append(row.joinToString(" | ", prefix = "| ", postfix = " |\n") { cell(it) })
    }
    return builder.toString()
}

/** 19. 单笔交易分享文本：多行纯文本，空字段自动省略。 */
fun tradeShareText(trade: JSONObject): String {
    val lines = mutableListOf<String>()
    val title = listOf(
        trade.text("symbol").ifBlank { "交易" },
        trade.text("direction"),
        derivedResult(trade)
    ).filter { it.isNotBlank() }.joinToString(" · ")
    lines += "【$title】${tradeDateText(trade)}".trim()
    trade.numOrNull("lots")?.let { lines += "手数：${fmtNum(it)}" }
    val entry = trade.numOrNull("entry_price")
    val exit = trade.numOrNull("exit_price")
    if (entry != null || exit != null) {
        lines += "进场：${entry?.let { fmtNum(it, 4) } ?: "-"} → 出场：${exit?.let { fmtNum(it, 4) } ?: "-"}"
    }
    trade.numOrNull("return_amount")?.let { lines += "盈亏：${fmtMoney(it)}" }
    rrOf(trade)?.let { lines += "盈亏比：${fmtNum(it)}" }
    listOf(
        "时间级别" to trade.text("timeframe"),
        "交易类型" to trade.text("trade_type"),
        "市场周期" to trade.text("market_cycle"),
        "离场方式" to trade.text("exit_type"),
        "形态" to trade.text("patterns"),
        "交易逻辑" to trade.text("trade_logic"),
        "复盘" to trade.text("review")
    ).forEach { (label, value) ->
        if (value.isNotBlank()) lines += "$label：$value"
    }
    return lines.joinToString("\n")
}

/**
 * 20. 多笔交易分享文本：先给汇总（笔数/胜负/胜率/总盈亏/期望值），
 * 再逐笔一行摘要。maxLines 限制逐笔行数，超出注明省略笔数。
 */
fun tradesShareText(
    trades: List<JSONObject>,
    title: String = "交易汇总",
    maxLines: Int = 50
): String {
    val summary = summarizeTrades(trades)
    val lines = mutableListOf<String>()
    lines += "【$title】共 ${summary.count} 笔"
    lines += "胜 ${summary.wins} · 败 ${summary.losses} · 平 ${summary.breakevens}" +
        (summary.winRate?.let { " · 胜率 ${fmtNum(it * 100, 1)}%" } ?: "")
    lines += "总盈亏：${fmtMoney(summary.totalPnl)}" +
        (summary.expectancy?.let { " · 期望值 ${fmtMoney(it)}/笔" } ?: "") +
        (summary.profitFactor?.let { " · 盈利因子 ${fmtNum(it)}" } ?: "")
    lines += "——"
    trades.take(maxLines).forEach { trade ->
        lines += listOf(
            tradeDateText(trade),
            trade.text("symbol"),
            trade.text("direction"),
            trade.numOrNull("lots")?.let { "${fmtNum(it)}手" } ?: "",
            trade.numOrNull("return_amount")?.let { fmtMoney(it) } ?: "",
            derivedResult(trade)
        ).filter { it.isNotBlank() }.joinToString(" ")
    }
    if (trades.size > maxLines) lines += "…另有 ${trades.size - maxLines} 笔未列出"
    return lines.joinToString("\n")
}

/**
 * 21. 复制交易模板：生成一份可直接 POST /api/trades 的新交易载荷——
 * 保留品种/方向/手数/级别/类型/周期/离场/形态/逻辑，清空 id、出场价、
 * 盈亏、盈亏比与结果，日期改为 newDate（默认今天）。
 */
fun duplicateTradePayload(trade: JSONObject, newDate: String = todayText()): JSONObject {
    fun textOrNull(key: String): Any {
        val value = trade.text(key).trim()
        return if (value.isEmpty()) JSONObject.NULL else value
    }
    return JSONObject()
        .put("symbol", trade.text("symbol").trim())
        .put("entry_time", newDate)
        .put("direction", trade.text("direction").trim().ifBlank { "多" })
        .put("lots", trade.numOrNull("lots") ?: 1.0)
        .put("entry_price", trade.numOrNull("entry_price") ?: JSONObject.NULL)
        .put("exit_price", JSONObject.NULL)
        .put("timeframe", trade.text("timeframe").trim().ifBlank { "5M" })
        .put("trade_type", textOrNull("trade_type"))
        .put("market_cycle", textOrNull("market_cycle"))
        .put("exit_type", textOrNull("exit_type"))
        .put("patterns", textOrNull("patterns"))
        .put("return_amount", JSONObject.NULL)
        .put("risk_reward_ratio", JSONObject.NULL)
        .put("result", JSONObject.NULL)
        .put("trade_logic", textOrNull("trade_logic"))
        .put("review", JSONObject.NULL)
}

/**
 * 22. 复盘模板文本：按单笔交易生成结构化复盘提纲（已有逻辑/复盘会预填），
 * 适合复制到剪贴板后粘贴填写，或作为 review 字段的初始内容。
 */
fun reviewTemplateText(trade: JSONObject): String {
    val head = listOf(
        tradeDateText(trade),
        trade.text("symbol"),
        trade.text("direction"),
        trade.numOrNull("return_amount")?.let { fmtMoney(it) } ?: "",
        derivedResult(trade)
    ).filter { it.isNotBlank() }.joinToString(" ")
    return buildString {
        appendLine("【复盘】$head")
        appendLine("1. 进场理由：${trade.text("trade_logic")}")
        appendLine("2. 执行是否按计划（仓位/止损/止盈）：")
        appendLine("3. 做对了什么：")
        appendLine("4. 做错了什么：")
        appendLine("5. 情绪状态：")
        appendLine("6. 下次改进：")
        val review = trade.text("review")
        if (review.isNotBlank()) appendLine("原复盘：$review")
    }.trimEnd()
}

// ---------- 23-27. 标签 / 取值 / 日期预设 ----------

/**
 * 23. 提取单笔标签：patterns 逗号拆分 + 交易逻辑/复盘/形态中的 #话题 标签，
 * 去重并保持出现顺序。
 */
fun extractTags(trade: JSONObject): List<String> {
    val tags = linkedSetOf<String>()
    tags += splitTags(trade.text("patterns"))
    val hashtag = Regex("#([\\p{L}\\p{N}_-]+)")
    listOf("trade_logic", "review", "patterns").forEach { field ->
        hashtag.findAll(trade.text(field)).forEach { tags += it.groupValues[1] }
    }
    return tags.toList()
}

/** 24. 标签频次统计：全部交易的标签出现次数，按次数降序、名称升序。 */
fun tagFrequencies(trades: List<JSONObject>): List<Pair<String, Int>> {
    val counts = mutableMapOf<String, Int>()
    trades.forEach { trade ->
        extractTags(trade).forEach { tag -> counts[tag] = (counts[tag] ?: 0) + 1 }
    }
    return counts.entries
        .sortedWith(compareByDescending<Map.Entry<String, Int>> { it.value }.thenBy { it.key })
        .map { it.key to it.value }
}

/** 25. 字段 distinct 取值：如已有品种/级别/类型列表，供筛选 chips 使用，已排序去空。 */
fun distinctFieldValues(trades: List<JSONObject>, field: String): List<String> =
    trades.map { it.text(field).trim() }
        .filter { it.isNotEmpty() }
        .distinct()
        .sorted()

enum class DateRangePreset {
    TODAY, YESTERDAY, LAST_7_DAYS, LAST_30_DAYS,
    THIS_WEEK, THIS_MONTH, LAST_MONTH, THIS_YEAR, ALL_TIME
}

/**
 * 26. 日期范围预设：返回 (from, to) 两个 yyyy-MM-dd（含两端），
 * ALL_TIME 返回 ("", "")。today 可注入以便测试；本周以周一为始。
 */
fun dateRangePreset(
    preset: DateRangePreset,
    today: LocalDate = LocalDate.now()
): Pair<String, String> {
    fun fmt(date: LocalDate): String = date.format(ISO_DATE)
    return when (preset) {
        DateRangePreset.TODAY -> fmt(today) to fmt(today)
        DateRangePreset.YESTERDAY -> fmt(today.minusDays(1)) to fmt(today.minusDays(1))
        DateRangePreset.LAST_7_DAYS -> fmt(today.minusDays(6)) to fmt(today)
        DateRangePreset.LAST_30_DAYS -> fmt(today.minusDays(29)) to fmt(today)
        DateRangePreset.THIS_WEEK -> {
            val monday = today.minusDays((today.dayOfWeek.value - 1).toLong())
            fmt(monday) to fmt(monday.plusDays(6))
        }
        DateRangePreset.THIS_MONTH ->
            fmt(today.withDayOfMonth(1)) to fmt(today.withDayOfMonth(today.lengthOfMonth()))
        DateRangePreset.LAST_MONTH -> {
            val last = today.minusMonths(1)
            fmt(last.withDayOfMonth(1)) to fmt(last.withDayOfMonth(last.lengthOfMonth()))
        }
        DateRangePreset.THIS_YEAR ->
            fmt(today.withDayOfYear(1)) to fmt(today.withDayOfYear(today.lengthOfYear()))
        DateRangePreset.ALL_TIME -> "" to ""
    }
}

/** 27. 按日期预设筛选：26 + 5 的组合。 */
fun filterByDatePreset(
    trades: List<JSONObject>,
    preset: DateRangePreset,
    today: LocalDate = LocalDate.now()
): List<JSONObject> {
    val (from, to) = dateRangePreset(preset, today)
    return filterByDateRange(trades, from, to)
}

// ---------- 28-42. 盈亏 / 仓位 / 风险计算器（纯函数） ----------
// 约定：contractSize 为每手合约单位（XAUUSD 常见 100、外汇常见 100000、
// 指数期货按合约乘数填）；金额结果为报价货币，未做汇率换算处已注明。
// 入参非法（非正、NaN、无穷）时返回 null，UI 显示 "-"。

/**
 * 28. 盈亏计算：方向符号 × (出场-进场) × 手数 × 每手合约单位 - 成本
 * （佣金+隔夜费等合计 costs）。
 */
fun calcTradePnl(
    isLong: Boolean,
    entryPrice: Double,
    exitPrice: Double,
    lots: Double,
    contractSize: Double,
    costs: Double = 0.0
): Double? {
    if (!validPositive(entryPrice) || !validPositive(exitPrice) ||
        !validPositive(lots) || !validPositive(contractSize)
    ) return null
    val sign = if (isLong) 1.0 else -1.0
    return sign * (exitPrice - entryPrice) * lots * contractSize - costs
}

/**
 * 29. 点值计算：价格每波动一个 pip（pipSize）的金额 =
 * 手数 × 每手合约单位 × pipSize × 换算率（报价货币→账户货币，默认 1）。
 * 例：XAUUSD 1 手、合约 100、pip=0.01 → 1.0。
 */
fun calcPipValue(
    lots: Double,
    contractSize: Double,
    pipSize: Double,
    conversionRate: Double = 1.0
): Double? {
    if (!validPositive(lots) || !validPositive(contractSize) ||
        !validPositive(pipSize) || !validPositive(conversionRate)
    ) return null
    return lots * contractSize * pipSize * conversionRate
}

/** 30. 保证金计算：价格 × 手数 × 每手合约单位 / 杠杆。 */
fun calcMargin(
    price: Double,
    lots: Double,
    contractSize: Double,
    leverage: Double
): Double? {
    if (!validPositive(price) || !validPositive(lots) ||
        !validPositive(contractSize) || !validPositive(leverage)
    ) return null
    return price * lots * contractSize / leverage
}

/** 31. 风险金额：账户余额 × 单笔风险百分比（riskPct 如 1.0 表示 1%）。 */
fun calcRiskAmount(balance: Double, riskPct: Double): Double? {
    if (!validPositive(balance) || !validPositive(riskPct) || riskPct > 100) return null
    return balance * riskPct / 100.0
}

/**
 * 32. 仓位手数（按风险定仓）：风险金额 / (止损距离 × 每手合约单位)，
 * 再按 lotStep 向下取整并夹在 [minLots, maxLots]；结果小于 minLots 时
 * 返回 0.0 表示风险预算连最小手都开不了。
 */
fun calcPositionSizeLots(
    balance: Double,
    riskPct: Double,
    entryPrice: Double,
    stopPrice: Double,
    contractSize: Double,
    lotStep: Double = 0.01,
    minLots: Double = 0.01,
    maxLots: Double = 100.0
): Double? {
    val risk = calcRiskAmount(balance, riskPct) ?: return null
    if (!validPositive(entryPrice) || !validPositive(stopPrice) ||
        !validPositive(contractSize) || entryPrice == stopPrice
    ) return null
    val raw = risk / (abs(entryPrice - stopPrice) * contractSize)
    val normalized = normalizeLots(raw, lotStep, 0.0, maxLots)
    return if (normalized < minLots) 0.0 else normalized
}

/** 33. 持仓风险金额：止损距离 × 手数 × 每手合约单位（打到止损亏多少）。 */
fun calcPositionRisk(
    entryPrice: Double,
    stopPrice: Double,
    lots: Double,
    contractSize: Double
): Double? {
    if (!validPositive(entryPrice) || !validPositive(stopPrice) ||
        !validPositive(lots) || !validPositive(contractSize)
    ) return null
    return abs(entryPrice - stopPrice) * lots * contractSize
}

/** 34. R 倍数：实际盈亏 / 预设风险金额。 */
fun calcRMultiple(pnl: Double, riskAmount: Double): Double? {
    if (pnl.isNaN() || pnl.isInfinite() || !validPositive(riskAmount)) return null
    return pnl / riskAmount
}

/** 34（重载）. R 倍数（价格版）：方向收益距离 / 止损距离。 */
fun calcRMultiple(
    isLong: Boolean,
    entryPrice: Double,
    stopPrice: Double,
    exitPrice: Double
): Double? {
    if (!validPositive(entryPrice) || !validPositive(stopPrice) ||
        !validPositive(exitPrice) || entryPrice == stopPrice
    ) return null
    val sign = if (isLong) 1.0 else -1.0
    return sign * (exitPrice - entryPrice) / abs(entryPrice - stopPrice)
}

/** 35. 盈亏比（计划）：目标距离 / 止损距离。 */
fun calcRewardRiskRatio(entryPrice: Double, stopPrice: Double, targetPrice: Double): Double? {
    if (!validPositive(entryPrice) || !validPositive(stopPrice) ||
        !validPositive(targetPrice) || entryPrice == stopPrice
    ) return null
    return abs(targetPrice - entryPrice) / abs(entryPrice - stopPrice)
}

/** 36. 保本胜率：给定盈亏比 rr，长期不亏所需的最低胜率 = 1/(1+rr)，返回 0-1。 */
fun breakevenWinRate(rewardRiskRatio: Double): Double? {
    if (!validPositive(rewardRiskRatio)) return null
    return 1.0 / (1.0 + rewardRiskRatio)
}

/** 37. 期望值（每笔）：胜率×平均盈利 - 败率×|平均亏损|；winRate 为 0-1。 */
fun calcExpectancy(winRate: Double, avgWin: Double, avgLoss: Double): Double? {
    if (winRate.isNaN() || winRate < 0 || winRate > 1 ||
        avgWin.isNaN() || avgLoss.isNaN()
    ) return null
    return winRate * abs(avgWin) - (1 - winRate) * abs(avgLoss)
}

/**
 * 38. 凯利仓位比例：f = 胜率 - 败率/盈亏比，夹在 [0,1]。
 * 仅供参考，实盘通常用半凯利甚至更低。
 */
fun kellyFraction(winRate: Double, rewardRiskRatio: Double): Double? {
    if (winRate.isNaN() || winRate < 0 || winRate > 1 ||
        !validPositive(rewardRiskRatio)
    ) return null
    val raw = winRate - (1 - winRate) / rewardRiskRatio
    return raw.coerceIn(0.0, 1.0)
}

/** 价格波动结果：带方向的价格差、点数（pips）、百分比。 */
data class PriceMove(
    val signedMove: Double,
    val pips: Double?,
    val pct: Double
)

/** 39. 价格波动：按方向计算进场到出场的价格差、点数（需 pipSize）与涨跌幅%。 */
fun calcPriceMove(
    isLong: Boolean,
    entryPrice: Double,
    exitPrice: Double,
    pipSize: Double = 0.0
): PriceMove? {
    if (!validPositive(entryPrice) || !validPositive(exitPrice)) return null
    val sign = if (isLong) 1.0 else -1.0
    val move = sign * (exitPrice - entryPrice)
    return PriceMove(
        signedMove = move,
        pips = if (validPositive(pipSize)) move / pipSize else null,
        pct = move / entryPrice * 100
    )
}

/** 40. 按目标 R 反推止盈价：进场价 ± rr × 止损距离（多单加、空单减）。 */
fun targetPriceFromR(
    isLong: Boolean,
    entryPrice: Double,
    stopPrice: Double,
    rewardRiskRatio: Double
): Double? {
    if (!validPositive(entryPrice) || !validPositive(stopPrice) ||
        !validPositive(rewardRiskRatio) || entryPrice == stopPrice
    ) return null
    val sign = if (isLong) 1.0 else -1.0
    return entryPrice + sign * rewardRiskRatio * abs(entryPrice - stopPrice)
}

/**
 * 41. 手数规范化：按步长向下取整（不超风险预算），夹在 [minLots, maxLots]，
 * 并消除浮点尾差。非法入参返回 0.0。
 */
fun normalizeLots(
    lots: Double,
    lotStep: Double = 0.01,
    minLots: Double = 0.01,
    maxLots: Double = 100.0
): Double {
    if (lots.isNaN() || lots.isInfinite() || lots <= 0 || !validPositive(lotStep)) return 0.0
    val stepped = floor(lots / lotStep) * lotStep
    val rounded = round(stepped * 1e8) / 1e8
    return min(max(rounded, minLots), maxLots)
}

/** 保证金水平结果：水平百分比（净值/已用保证金×100）与可用保证金。 */
data class MarginLevel(
    val levelPct: Double?,
    val freeMargin: Double
)

/** 42. 保证金水平与可用保证金：levelPct 在已用保证金为 0 时为 null。 */
fun calcMarginLevel(equity: Double, usedMargin: Double): MarginLevel? {
    if (equity.isNaN() || equity.isInfinite() ||
        usedMargin.isNaN() || usedMargin.isInfinite() || usedMargin < 0
    ) return null
    return MarginLevel(
        levelPct = if (usedMargin > 0) equity / usedMargin * 100 else null,
        freeMargin = equity - usedMargin
    )
}

// ---------- 43-48. 周期统计 / 校验 / 解析 ----------

/** 一个周期（日/月）的盈亏汇总。 */
data class PeriodPnl(
    val period: String,
    val count: Int,
    val wins: Int,
    val losses: Int,
    val totalPnl: Double
)

private fun periodPnl(trades: List<JSONObject>, periodOf: (JSONObject) -> String): List<PeriodPnl> =
    trades.groupBy(periodOf)
        .filterKeys { it.isNotBlank() }
        .entries.sortedBy { it.key }
        .map { (period, list) ->
            PeriodPnl(
                period = period,
                count = list.size,
                wins = list.count { derivedResult(it) == "胜" },
                losses = list.count { derivedResult(it) == "败" },
                totalPnl = list.mapNotNull { it.numOrNull("return_amount") }.sum()
            )
        }

/** 43. 每日盈亏序列：按日期升序，供日历热力图/柱状图使用。 */
fun dailyPnlSeries(trades: List<JSONObject>): List<PeriodPnl> =
    periodPnl(trades) { tradeDateText(it) }

/** 44. 每月盈亏序列：period 为 yyyy-MM，按月升序。 */
fun monthlyPnlSeries(trades: List<JSONObject>): List<PeriodPnl> =
    periodPnl(trades) { tradeDateText(it).take(7) }

/** 星期维度统计。 */
data class WeekdayStat(
    val label: String,
    val count: Int,
    val wins: Int,
    val losses: Int,
    val winRate: Double?,
    val totalPnl: Double
)

/** 45. 星期几统计：固定返回周一到周日 7 项（无交易的星期计数为 0）。 */
fun weekdayPnlStats(trades: List<JSONObject>): List<WeekdayStat> {
    val byDay = trades.mapNotNull { trade ->
        tradeDate(trade)?.let { it.dayOfWeek to trade }
    }.groupBy({ it.first }, { it.second })
    return DayOfWeek.values().map { day ->
        val list = byDay[day].orEmpty()
        val wins = list.count { derivedResult(it) == "胜" }
        val losses = list.count { derivedResult(it) == "败" }
        WeekdayStat(
            label = weekdayLabel(day),
            count = list.size,
            wins = wins,
            losses = losses,
            winRate = if (wins + losses > 0) wins.toDouble() / (wins + losses) else null,
            totalPnl = list.mapNotNull { it.numOrNull("return_amount") }.sum()
        )
    }
}

/**
 * 46. 最佳/最差交易：返回 (盈利最高的 n 笔降序, 亏损最大的 n 笔升序)，
 * 无盈亏数据的交易不参与。
 */
fun bestAndWorstTrades(
    trades: List<JSONObject>,
    n: Int = 5
): Pair<List<JSONObject>, List<JSONObject>> {
    val withPnl = trades.filter { it.numOrNull("return_amount") != null }
    val best = sortTrades(withPnl, TradeSort.PNL_DESC)
        .filter { (it.numOrNull("return_amount") ?: 0.0) > 0 }.take(n)
    val worst = sortTrades(withPnl, TradeSort.PNL_ASC)
        .filter { (it.numOrNull("return_amount") ?: 0.0) < 0 }.take(n)
    return best to worst
}

/**
 * 47. 交易表单校验：返回中文错误列表，空列表表示可提交。
 * 规则与现有表单一致（手数>0、日期 yyyy-MM-dd），另加价格为正、
 * 方向只能多/空、盈亏与结果符号一致性检查。
 */
fun validateTradeInput(
    symbol: String,
    direction: String,
    entryTime: String,
    lots: String,
    entryPrice: String = "",
    exitPrice: String = "",
    returnAmount: String = "",
    result: String = ""
): List<String> {
    val errors = mutableListOf<String>()
    if (symbol.isBlank()) errors += "品种不能为空"
    if (direction.trim() != "多" && direction.trim() != "空") errors += "方向只能是多或空"
    val dateOk = runCatching {
        LocalDate.parse(entryTime.trim().take(10), ISO_DATE)
    }.isSuccess && entryTime.trim().length >= 10
    if (!dateOk) errors += "日期格式应为 yyyy-MM-dd"
    val lotsValue = lots.trim().toDoubleOrNull()
    if (lotsValue == null || lotsValue <= 0) errors += "手数必须大于 0"
    listOf("进场价" to entryPrice, "出场价" to exitPrice).forEach { (label, raw) ->
        if (raw.isNotBlank()) {
            val value = raw.trim().toDoubleOrNull()
            if (value == null || value <= 0) errors += "$label 必须是大于 0 的数字"
        }
    }
    val amount = returnAmount.trim().toDoubleOrNull()
    if (returnAmount.isNotBlank() && amount == null) errors += "盈亏金额必须是数字"
    if (amount != null && result.isNotBlank()) {
        val expected = when {
            amount > 0 -> "胜"
            amount < 0 -> "败"
            else -> "平"
        }
        if (result.trim() != expected) errors += "结果与盈亏金额符号不一致（应为$expected）"
    }
    return errors
}

/**
 * 48. 宽松数字解析：处理千分位逗号、货币符号、空格、括号负数、
 * 万/亿后缀与百分号（返回小数，如 "1.5%" → 0.015）。无法解析返回 null。
 */
fun parseFlexibleNumber(raw: String): Double? {
    var text = raw.trim().replace(",", "").replace("，", "").replace(" ", "")
        .replace("¥", "").replace("$", "").replace("￥", "")
    if (text.isEmpty()) return null
    var multiplier = 1.0
    var negative = false
    if (text.startsWith("(") && text.endsWith(")")) {
        negative = true
        text = text.drop(1).dropLast(1)
    }
    when {
        text.endsWith("%") -> {
            multiplier = 0.01
            text = text.dropLast(1)
        }
        text.endsWith("万") -> {
            multiplier = 10_000.0
            text = text.dropLast(1)
        }
        text.endsWith("亿") -> {
            multiplier = 100_000_000.0
            text = text.dropLast(1)
        }
    }
    val value = text.toDoubleOrNull() ?: return null
    val result = value * multiplier
    return if (negative) -abs(result) else result
}

// ---------- 49. 导出 / 分享按钮（Compose，需 Context，内部取） ----------

/**
 * 49. 导出分享按钮组：分享 CSV、分享汇总文本、复制 CSV 到剪贴板。
 * 内部用 LocalContext 发系统分享 Intent、LocalClipboardManager 复制，
 * 调用方只传交易列表。CSV 以纯文本分享（无需 FileProvider 配置）；
 * 列表为空时按钮禁用。
 */
@Composable
fun TradeExportShareButtons(
    trades: List<JSONObject>,
    modifier: Modifier = Modifier,
    shareTitle: String = "交易导出"
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }

    fun shareText(text: String, subject: String) {
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_SUBJECT, subject)
            putExtra(Intent.EXTRA_TEXT, text)
        }
        context.startActivity(Intent.createChooser(intent, subject))
    }

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = { shareText(tradesToCsv(trades), "$shareTitle.csv") },
                enabled = trades.isNotEmpty(),
                modifier = Modifier.weight(1f)
            ) { Text("分享 CSV") }
            OutlinedButton(
                onClick = { shareText(tradesShareText(trades, shareTitle), shareTitle) },
                enabled = trades.isNotEmpty(),
                modifier = Modifier.weight(1f)
            ) { Text("分享汇总") }
            OutlinedButton(
                onClick = {
                    clipboard.setText(AnnotatedString(tradesToCsv(trades)))
                    copied = true
                },
                enabled = trades.isNotEmpty(),
                modifier = Modifier.weight(1f)
            ) { Text(if (copied) "已复制" else "复制 CSV") }
        }
        if (trades.isEmpty()) {
            Text(
                "暂无可导出的交易",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )
        }
    }
}

// ---------- 50. 盈亏 / 仓位计算器卡片（Compose） ----------

/**
 * 50. 交易计算器卡片：输入方向、账户余额、单笔风险%、进场/止损/目标价、
 * 手数、每手合约单位与杠杆，实时算出建议手数、风险金额、止损距离、
 * 目标盈亏、计划盈亏比、保本胜率与所需保证金（复用 28-42 的纯函数）。
 * 默认值按 XAUUSD（合约单位 100）预填，改合约单位即可适配外汇/指数。
 */
@Composable
fun TradeCalculatorCard(modifier: Modifier = Modifier) {
    var direction by remember { mutableStateOf("多") }
    var balance by remember { mutableStateOf("10000") }
    var riskPct by remember { mutableStateOf("1") }
    var entry by remember { mutableStateOf("") }
    var stop by remember { mutableStateOf("") }
    var target by remember { mutableStateOf("") }
    var lots by remember { mutableStateOf("0.1") }
    var contractSize by remember { mutableStateOf("100") }
    var leverage by remember { mutableStateOf("100") }

    val isLong = direction == "多"
    val balanceValue = balance.toDoubleOrNull()
    val riskPctValue = riskPct.toDoubleOrNull()
    val entryValue = entry.toDoubleOrNull()
    val stopValue = stop.toDoubleOrNull()
    val targetValue = target.toDoubleOrNull()
    val lotsValue = lots.toDoubleOrNull()
    val contractValue = contractSize.toDoubleOrNull()
    val leverageValue = leverage.toDoubleOrNull()

    val riskAmount = if (balanceValue != null && riskPctValue != null) {
        calcRiskAmount(balanceValue, riskPctValue)
    } else null
    val suggestedLots = if (balanceValue != null && riskPctValue != null &&
        entryValue != null && stopValue != null && contractValue != null
    ) {
        calcPositionSizeLots(balanceValue, riskPctValue, entryValue, stopValue, contractValue)
    } else null
    val positionRisk = if (entryValue != null && stopValue != null &&
        lotsValue != null && contractValue != null
    ) {
        calcPositionRisk(entryValue, stopValue, lotsValue, contractValue)
    } else null
    val targetPnl = if (entryValue != null && targetValue != null &&
        lotsValue != null && contractValue != null
    ) {
        calcTradePnl(isLong, entryValue, targetValue, lotsValue, contractValue)
    } else null
    val rewardRisk = if (entryValue != null && stopValue != null && targetValue != null) {
        calcRewardRiskRatio(entryValue, stopValue, targetValue)
    } else null
    val margin = if (entryValue != null && lotsValue != null &&
        contractValue != null && leverageValue != null
    ) {
        calcMargin(entryValue, lotsValue, contractValue, leverageValue)
    } else null
    val stopDistance = if (entryValue != null && stopValue != null) {
        abs(entryValue - stopValue)
    } else null

    AppCard(modifier.fillMaxWidth()) {
        Column(
            Modifier.fillMaxWidth().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            SectionTitle("交易计算器")
            ChipsRow(
                options = listOf("多" to "多单", "空" to "空单"),
                selected = direction,
                onSelect = { direction = it }
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                NumberField("账户余额", balance, { balance = it }, Modifier.weight(1f))
                NumberField("单笔风险 %", riskPct, { riskPct = it }, Modifier.weight(1f))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                NumberField("进场价", entry, { entry = it }, Modifier.weight(1f))
                NumberField("止损价", stop, { stop = it }, Modifier.weight(1f))
                NumberField("目标价", target, { target = it }, Modifier.weight(1f))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                NumberField("手数", lots, { lots = it }, Modifier.weight(1f))
                NumberField("每手合约单位", contractSize, { contractSize = it }, Modifier.weight(1f))
                NumberField("杠杆", leverage, { leverage = it }, Modifier.weight(1f))
            }
            Spacer(Modifier.height(2.dp))
            CalculatorRow("风险金额", riskAmount?.let { fmtMoney(it) } ?: "-")
            CalculatorRow(
                "建议手数（按风险定仓）",
                suggestedLots?.let {
                    if (it == 0.0) "风险预算不足最小手" else "${fmtNum(it)} 手"
                } ?: "-"
            )
            CalculatorRow("止损距离", stopDistance?.let { fmtNum(it, 4) } ?: "-")
            CalculatorRow("当前手数打止损亏损", positionRisk?.let { fmtMoney(-it) } ?: "-")
            CalculatorRow(
                "到达目标盈亏",
                targetPnl?.let { fmtMoney(it) } ?: "-",
                valueColor = profitColor(targetPnl)
            )
            CalculatorRow("计划盈亏比", rewardRisk?.let { "${fmtNum(it)} : 1" } ?: "-")
            CalculatorRow(
                "保本胜率",
                rewardRisk?.let { breakevenWinRate(it) }
                    ?.let { "${fmtNum(it * 100, 1)}%" } ?: "-"
            )
            CalculatorRow("所需保证金", margin?.let { fmtMoney(it) } ?: "-")
            Text(
                "合约单位参考：XAUUSD 填 100，外汇填 100000，指数期货填合约乘数。结果为报价货币，未含点差与佣金。",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall
            )
        }
    }
}

@Composable
private fun CalculatorRow(
    label: String,
    value: String,
    valueColor: androidx.compose.ui.graphics.Color? = null
) {
    Row(Modifier.fillMaxWidth()) {
        Text(
            label,
            Modifier.weight(1f),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodyMedium
        )
        Spacer(Modifier.width(12.dp))
        Text(
            value,
            color = valueColor ?: MaterialTheme.colorScheme.onSurface,
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.bodyMedium
        )
    }
}

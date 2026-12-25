package xyz.tradingjournal.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject
import java.time.LocalDate
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * 交易数据分析：50 项纯函数指标（编号注释 1-50）+ [AnalyticsSection] 展示。
 *
 * 字段约定与 Trades.kt / Dashboard.kt 一致：
 * - 盈亏金额 return_amount（可缺失，缺失的交易不计入金额类指标）
 * - 结果 result：胜 / 败 / 平（缺失时按 return_amount 符号推断）
 * - 方向 direction：多 / 空；品种 symbol；开仓时间 entry_time（yyyy-MM-dd，可带时分）
 * - 手数 lots；进/出场价 entry_price / exit_price；盈亏比 risk_reward_ratio（兜底 effective_rr）
 * - 分组字段 timeframe / trade_type / market_cycle / exit_type / patterns
 *
 * 顺序类指标（曲线、回撤、连胜连败）先按 entry_time、created_at、id 升序排序，
 * 不依赖传入列表的原始顺序。没有本金数据，回撤 / Ulcer 均为金额口径；
 * 夏普 / 索提诺为单笔口径，未年化。
 */

// ---------- 结果数据类 ----------

data class AnalyticsOutcomeCounts(
    val wins: Int,
    val losses: Int,
    val flats: Int,
    val unknown: Int
) {
    val total: Int get() = wins + losses + flats + unknown
    val decided: Int get() = wins + losses
}

/** grossLoss 为负数（所有亏损之和），无亏损时为 0。 */
data class AnalyticsGross(val grossProfit: Double, val grossLoss: Double)

/** avgLoss 为负数。 */
data class AnalyticsAvgWinLoss(val avgWin: Double?, val avgLoss: Double?)

data class AnalyticsPercentiles(
    val p10: Double?,
    val p25: Double?,
    val p50: Double?,
    val p75: Double?,
    val p90: Double?
)

/** amount 为正数金额；percentOfPeak 为回撤占峰值累计盈亏的比例（峰值<=0 时为 null）。 */
data class AnalyticsDrawdown(
    val amount: Double,
    val percentOfPeak: Double?,
    val peakEquity: Double,
    val troughEquity: Double
)

data class AnalyticsGroupStat(
    val key: String,
    val trades: Int,
    val wins: Int,
    val losses: Int,
    val flats: Int,
    val winRate: Double?,
    val netPnl: Double,
    /** 净盈亏 / 有盈亏金额的笔数。 */
    val avgPnl: Double?,
    val grossProfit: Double,
    val grossLoss: Double,
    val profitFactor: Double?,
    val best: Double?,
    val worst: Double?
)

data class AnalyticsDailyStats(
    val activeDays: Int,
    val profitableDays: Int,
    val losingDays: Int,
    val flatDays: Int,
    val dayWinRate: Double?,
    val avgDailyPnl: Double?,
    val bestDay: Pair<String, Double>?,
    val worstDay: Pair<String, Double>?
)

data class AnalyticsRecentComparison(
    val recentTrades: Int,
    val priorTrades: Int,
    val recentWinRate: Double?,
    val priorWinRate: Double?,
    val recentExpectancy: Double?,
    val priorExpectancy: Double?,
    val winRateDelta: Double?,
    val expectancyDelta: Double?
)

data class AnalyticsRrStats(
    val count: Int,
    val avg: Double?,
    val median: Double?,
    val avgWinRr: Double?,
    val avgLossRr: Double?,
    val max: Double?
)

data class AnalyticsLotsStats(
    val count: Int,
    val totalLots: Double,
    val avgLots: Double?,
    val maxLots: Double?,
    val minLots: Double?
)

data class AnalyticsPriceMoveStats(
    val count: Int,
    /** 方向调整后的平均价差：多单 exit-entry，空单 entry-exit，正为有利。 */
    val avgFavorableMove: Double?,
    val favorableRate: Double?,
    val avgAbsMove: Double?
)

data class AnalyticsBucket(
    val from: Double,
    val to: Double,
    val count: Int,
    val netPnl: Double
)

/** 均为正数表示的单笔亏损金额（历史法 95%）。 */
data class AnalyticsTailRisk(val var95: Double?, val cvar95: Double?)

data class AnalyticsConcentration(
    val symbolCount: Int,
    val topSymbol: String?,
    /** 第一大品种毛盈利占全部毛盈利的比例。 */
    val topShareOfGrossProfit: Double?,
    /** 毛盈利份额的赫芬达尔指数（0-1，越大越集中）。 */
    val hhi: Double?
)

data class AnalyticsMoments(val skewness: Double?, val excessKurtosis: Double?)

data class AnalyticsDataQuality(
    val total: Int,
    val missingPnl: Int,
    val missingDate: Int,
    val missingSymbol: Int,
    val missingDirection: Int,
    val missingRr: Int,
    /** 盈亏、日期、品种三项都齐全的交易占比。 */
    val completeRate: Double?
)

// ---------- 50 项分析纯函数 ----------

object TradeAnalytics {

    // ----- 内部解析工具（不编号） -----

    private val dateRegex = Regex("""(\d{4})-(\d{2})-(\d{2})""")
    private val timeRegex = Regex("""[T ](\d{1,2}):(\d{2})""")
    private val patternSplitRegex = Regex("""[,，、/;；|]""")

    private data class DateParts(val year: Int, val month: Int, val day: Int, val hour: Int?) {
        val dateKey: String
            get() = year.toString().padStart(4, '0') + "-" +
                month.toString().padStart(2, '0') + "-" +
                day.toString().padStart(2, '0')
        val monthKey: String
            get() = year.toString().padStart(4, '0') + "-" + month.toString().padStart(2, '0')
    }

    private fun pnl(trade: JSONObject): Double? =
        trade.numOrNull("return_amount")?.takeIf { it.isFinite() }

    /** 胜 / 败 / 平；result 缺失时按盈亏符号推断，都没有返回 null。 */
    private fun outcome(trade: JSONObject): String? {
        val result = trade.text("result").trim()
        if (result == "胜" || result == "败" || result == "平") return result
        val amount = pnl(trade) ?: return null
        return when {
            amount > 0 -> "胜"
            amount < 0 -> "败"
            else -> "平"
        }
    }

    private fun rr(trade: JSONObject): Double? =
        (trade.numOrNull("risk_reward_ratio") ?: trade.numOrNull("effective_rr"))
            ?.takeIf { it.isFinite() }

    /** 按开仓时间升序（缺失排最后），再按创建时间、id 稳定排序。 */
    private fun sorted(trades: List<JSONObject>): List<JSONObject> =
        trades.sortedWith(
            compareBy<JSONObject>(
                { it.text("entry_time").ifBlank { "9999-12-31" } },
                { it.text("created_at") },
                { it.int("id") }
            )
        )

    /** 按时间顺序的盈亏序列（跳过缺盈亏金额的交易）。 */
    private fun pnls(trades: List<JSONObject>): List<Double> =
        sorted(trades).mapNotNull { pnl(it) }

    private fun parseDate(raw: String): DateParts? {
        val match = dateRegex.find(raw) ?: return null
        val year = match.groupValues[1].toIntOrNull() ?: return null
        val month = match.groupValues[2].toIntOrNull() ?: return null
        val day = match.groupValues[3].toIntOrNull() ?: return null
        try {
            LocalDate.of(year, month, day)
        } catch (_: Exception) {
            return null
        }
        val hour = timeRegex.find(raw)?.groupValues?.get(1)?.toIntOrNull()
            ?.takeIf { it in 0..23 }
        return DateParts(year, month, day, hour)
    }

    /** 开仓日期；entry_time 缺失/非法时兜底 created_at。 */
    private fun tradeDate(trade: JSONObject): DateParts? =
        parseDate(trade.text("entry_time")) ?: parseDate(trade.text("created_at"))

    private fun mean(values: List<Double>): Double? =
        if (values.isEmpty()) null else values.sum() / values.size

    /** 线性插值分位数，values 须已升序。 */
    private fun percentileOf(sortedValues: List<Double>, q: Double): Double? {
        if (sortedValues.isEmpty()) return null
        if (sortedValues.size == 1) return sortedValues[0]
        val pos = q.coerceIn(0.0, 1.0) * (sortedValues.size - 1)
        val lo = pos.toInt()
        val frac = pos - lo
        return if (lo + 1 < sortedValues.size) {
            sortedValues[lo] + frac * (sortedValues[lo + 1] - sortedValues[lo])
        } else {
            sortedValues[lo]
        }
    }

    private fun pearson(xs: List<Double>, ys: List<Double>): Double? {
        if (xs.size != ys.size || xs.size < 3) return null
        val mx = xs.sum() / xs.size
        val my = ys.sum() / ys.size
        var cov = 0.0
        var vx = 0.0
        var vy = 0.0
        for (i in xs.indices) {
            val dx = xs[i] - mx
            val dy = ys[i] - my
            cov += dx * dy
            vx += dx * dx
            vy += dy * dy
        }
        val denom = sqrt(vx * vy)
        return if (denom == 0.0) null else (cov / denom).coerceIn(-1.0, 1.0)
    }

    private fun groupStat(key: String, group: List<JSONObject>): AnalyticsGroupStat {
        val counts = outcomeCounts(group)
        val amounts = group.mapNotNull { pnl(it) }
        val gross = grossProfitLoss(group)
        return AnalyticsGroupStat(
            key = key,
            trades = group.size,
            wins = counts.wins,
            losses = counts.losses,
            flats = counts.flats,
            winRate = if (counts.decided == 0) null
            else counts.wins.toDouble() / counts.decided,
            netPnl = amounts.sum(),
            avgPnl = mean(amounts),
            grossProfit = gross.grossProfit,
            grossLoss = gross.grossLoss,
            profitFactor = if (gross.grossLoss < 0) gross.grossProfit / abs(gross.grossLoss)
            else null,
            best = amounts.maxOrNull(),
            worst = amounts.minOrNull()
        )
    }

    /**
     * 通用分组：一笔交易可落入多个组（形态），keys 返回空表示不计入任何组。
     * sortByNet=true 时按净盈亏降序，否则按组名升序（星期/小时/月等有序维度）。
     */
    private fun grouped(
        trades: List<JSONObject>,
        sortByNet: Boolean = true,
        keys: (JSONObject) -> List<String>
    ): List<AnalyticsGroupStat> {
        val map = mutableMapOf<String, MutableList<JSONObject>>()
        for (trade in trades) {
            for (key in keys(trade)) {
                map.getOrPut(key) { mutableListOf() }.add(trade)
            }
        }
        val stats = map.map { (key, group) -> groupStat(key, group) }
        return if (sortByNet) {
            stats.sortedWith(compareByDescending<AnalyticsGroupStat> { it.netPnl }
                .thenByDescending { it.trades })
        } else {
            stats.sortedBy { it.key }
        }
    }

    private fun fieldKey(trade: JSONObject, field: String): List<String> =
        listOf(trade.text(field).trim().ifBlank { "未填写" })

    // ----- 核心指标 -----

    // 1. 胜 / 败 / 平 / 未知计数
    fun outcomeCounts(trades: List<JSONObject>): AnalyticsOutcomeCounts {
        var wins = 0
        var losses = 0
        var flats = 0
        var unknown = 0
        for (trade in trades) {
            when (outcome(trade)) {
                "胜" -> wins++
                "败" -> losses++
                "平" -> flats++
                else -> unknown++
            }
        }
        return AnalyticsOutcomeCounts(wins, losses, flats, unknown)
    }

    // 2. 胜率：胜 / (胜 + 败)，平局不计入分母
    fun winRate(trades: List<JSONObject>): Double? {
        val counts = outcomeCounts(trades)
        return if (counts.decided == 0) null
        else counts.wins.toDouble() / counts.decided
    }

    // 3. 净盈亏：所有 return_amount 之和
    fun netPnl(trades: List<JSONObject>): Double =
        trades.mapNotNull { pnl(it) }.sum()

    // 4. 毛盈利 / 毛亏损
    fun grossProfitLoss(trades: List<JSONObject>): AnalyticsGross {
        var profit = 0.0
        var loss = 0.0
        for (trade in trades) {
            val amount = pnl(trade) ?: continue
            if (amount > 0) profit += amount else if (amount < 0) loss += amount
        }
        return AnalyticsGross(profit, loss)
    }

    // 5. 利润因子：毛盈利 / |毛亏损|（无亏损时为 null，界面显示 ∞）
    fun profitFactor(trades: List<JSONObject>): Double? {
        val gross = grossProfitLoss(trades)
        return if (gross.grossLoss < 0) gross.grossProfit / abs(gross.grossLoss) else null
    }

    // 6. 期望值：每笔平均盈亏（分母为有盈亏金额的笔数）
    fun expectancy(trades: List<JSONObject>): Double? =
        mean(trades.mapNotNull { pnl(it) })

    // 7. 平均盈利 / 平均亏损（按金额符号划分）
    fun avgWinLoss(trades: List<JSONObject>): AnalyticsAvgWinLoss {
        val amounts = trades.mapNotNull { pnl(it) }
        return AnalyticsAvgWinLoss(
            avgWin = mean(amounts.filter { it > 0 }),
            avgLoss = mean(amounts.filter { it < 0 })
        )
    }

    // 8. 盈亏比（赔率）：平均盈利 / |平均亏损|
    fun payoffRatio(trades: List<JSONObject>): Double? {
        val avg = avgWinLoss(trades)
        val win = avg.avgWin ?: return null
        val loss = avg.avgLoss ?: return null
        return if (loss < 0) win / abs(loss) else null
    }

    // 9. 单笔盈亏中位数
    fun medianPnl(trades: List<JSONObject>): Double? =
        percentileOf(trades.mapNotNull { pnl(it) }.sorted(), 0.5)

    // 10. 单笔盈亏分位数 p10 / p25 / p50 / p75 / p90（线性插值）
    fun pnlPercentiles(trades: List<JSONObject>): AnalyticsPercentiles {
        val sortedAmounts = trades.mapNotNull { pnl(it) }.sorted()
        return AnalyticsPercentiles(
            p10 = percentileOf(sortedAmounts, 0.10),
            p25 = percentileOf(sortedAmounts, 0.25),
            p50 = percentileOf(sortedAmounts, 0.50),
            p75 = percentileOf(sortedAmounts, 0.75),
            p90 = percentileOf(sortedAmounts, 0.90)
        )
    }

    // 11. 单笔盈亏标准差（样本标准差，n-1）
    fun pnlStdDev(trades: List<JSONObject>): Double? {
        val amounts = trades.mapNotNull { pnl(it) }
        if (amounts.size < 2) return null
        val m = amounts.sum() / amounts.size
        val variance = amounts.sumOf { (it - m) * (it - m) } / (amounts.size - 1)
        return sqrt(variance)
    }

    // 12. 夏普比率（单笔口径）：期望 / 标准差，未年化
    fun sharpeRatio(trades: List<JSONObject>): Double? {
        val m = expectancy(trades) ?: return null
        val sd = pnlStdDev(trades) ?: return null
        return if (sd == 0.0) null else m / sd
    }

    // 13. 索提诺比率（单笔口径）：期望 / 下行偏差，只惩罚亏损波动
    fun sortinoRatio(trades: List<JSONObject>): Double? {
        val amounts = trades.mapNotNull { pnl(it) }
        if (amounts.isEmpty()) return null
        val m = amounts.sum() / amounts.size
        val downside = sqrt(
            amounts.sumOf { val d = min(it, 0.0); d * d } / amounts.size
        )
        return if (downside == 0.0) null else m / downside
    }

    // 14. 最大回撤：累计盈亏曲线峰值到谷值的最大跌幅（金额）
    fun maxDrawdown(trades: List<JSONObject>): AnalyticsDrawdown {
        var equity = 0.0
        var peak = 0.0
        var worstAmount = 0.0
        var worstPeak = 0.0
        var worstTrough = 0.0
        for (amount in pnls(trades)) {
            equity += amount
            if (equity > peak) peak = equity
            val drawdown = peak - equity
            if (drawdown > worstAmount) {
                worstAmount = drawdown
                worstPeak = peak
                worstTrough = equity
            }
        }
        return AnalyticsDrawdown(
            amount = worstAmount,
            percentOfPeak = if (worstPeak > 0) worstAmount / worstPeak else null,
            peakEquity = worstPeak,
            troughEquity = worstTrough
        )
    }

    // 15. 卡玛比率：净盈亏 / 最大回撤（无本金与年化口径时的替代定义）
    fun calmarRatio(trades: List<JSONObject>): Double? {
        val drawdown = maxDrawdown(trades).amount
        return if (drawdown > 0) netPnl(trades) / drawdown else null
    }

    // 16. 当前回撤：历史峰值累计盈亏 - 当前累计盈亏（在新高时为 0）
    fun currentDrawdown(trades: List<JSONObject>): Double {
        var equity = 0.0
        var peak = 0.0
        for (amount in pnls(trades)) {
            equity += amount
            if (equity > peak) peak = equity
        }
        return peak - equity
    }

    // 17. 最长连胜（平局 / 未知打断）
    fun longestWinStreak(trades: List<JSONObject>): Int {
        var best = 0
        var run = 0
        for (trade in sorted(trades)) {
            if (outcome(trade) == "胜") {
                run++
                if (run > best) best = run
            } else {
                run = 0
            }
        }
        return best
    }

    // 18. 最长连败（平局 / 未知打断）
    fun longestLossStreak(trades: List<JSONObject>): Int {
        var best = 0
        var run = 0
        for (trade in sorted(trades)) {
            if (outcome(trade) == "败") {
                run++
                if (run > best) best = run
            } else {
                run = 0
            }
        }
        return best
    }

    // 19. 当前连赢 / 连亏：正数连赢、负数连亏、最近一笔为平/未知或无交易时为 0
    fun currentStreak(trades: List<JSONObject>): Int {
        val ordered = sorted(trades)
        if (ordered.isEmpty()) return 0
        val last = outcome(ordered.last()) ?: return 0
        if (last == "平") return 0
        var run = 0
        for (trade in ordered.asReversed()) {
            if (outcome(trade) == last) run++ else break
        }
        return if (last == "胜") run else -run
    }

    // 20. 累计盈亏曲线：按时间顺序逐笔累计（不含起始 0 点）
    fun equityCurve(trades: List<JSONObject>): List<Double> {
        var equity = 0.0
        return pnls(trades).map { amount ->
            equity += amount
            equity
        }
    }

    // 21. 单笔最大盈利 / 最大亏损
    fun bestWorstTrade(trades: List<JSONObject>): Pair<Double?, Double?> {
        val amounts = trades.mapNotNull { pnl(it) }
        return amounts.maxOrNull() to amounts.minOrNull()
    }

    // ----- 分组统计（每组含笔数 / 胜率 / 净盈亏 / 利润因子等） -----

    // 22. 按品种分组（symbol），按净盈亏降序
    fun bySymbol(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { fieldKey(it, "symbol") }

    // 23. 按方向分组（多 / 空）
    fun byDirection(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { fieldKey(it, "direction") }

    // 24. 按结果分组（胜 / 败 / 平 / 未知）
    fun byResult(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { listOf(outcome(it) ?: "未知") }

    // 25. 按星期几分组（周一至周日全列出，无交易的星期为 0 笔）
    fun byWeekday(trades: List<JSONObject>): List<AnalyticsGroupStat> {
        val labels = listOf("周一", "周二", "周三", "周四", "周五", "周六", "周日")
        val stats = grouped(trades, sortByNet = false) { trade ->
            val date = tradeDate(trade) ?: return@grouped emptyList()
            val weekday = LocalDate.of(date.year, date.month, date.day).dayOfWeek.value
            listOf(labels[weekday - 1])
        }.associateBy { it.key }
        return labels.map { label -> stats[label] ?: groupStat(label, emptyList()) }
    }

    // 26. 按开仓小时分组（仅 entry_time 带时分的交易；纯日期记录不计入）
    fun byHour(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades, sortByNet = false) { trade ->
            val hour = parseDate(trade.text("entry_time"))?.hour
                ?: return@grouped emptyList()
            listOf(hour.toString().padStart(2, '0') + "时")
        }

    // 27. 按月分组（yyyy-MM），按时间升序
    fun byMonth(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades, sortByNet = false) { trade ->
            val date = tradeDate(trade) ?: return@grouped emptyList()
            listOf(date.monthKey)
        }

    // 28. 按时间级别分组（timeframe）
    fun byTimeframe(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { fieldKey(it, "timeframe") }

    // 29. 按交易类型分组（trade_type）
    fun byTradeType(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { fieldKey(it, "trade_type") }

    // 30. 按市场周期分组（market_cycle）
    fun byMarketCycle(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { fieldKey(it, "market_cycle") }

    // 31. 按离场方式分组（exit_type）
    fun byExitType(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { fieldKey(it, "exit_type") }

    // 32. 按形态分组（patterns 按 ,，、/;；| 拆分，一笔可计入多个形态）
    fun byPattern(trades: List<JSONObject>): List<AnalyticsGroupStat> =
        grouped(trades) { trade ->
            val parts = trade.text("patterns")
                .split(patternSplitRegex)
                .map { it.trim() }
                .filter { it.isNotBlank() }
                .distinct()
            parts.ifEmpty { listOf("未填写") }
        }

    // ----- 时间与趋势 -----

    // 33. 每日盈亏统计：活跃天数、日胜率、平均日盈亏、最佳 / 最差交易日
    fun dailyStats(trades: List<JSONObject>): AnalyticsDailyStats {
        val byDay = mutableMapOf<String, Double>()
        for (trade in trades) {
            val amount = pnl(trade) ?: continue
            val date = tradeDate(trade) ?: continue
            byDay[date.dateKey] = (byDay[date.dateKey] ?: 0.0) + amount
        }
        val days = byDay.entries.sortedBy { it.key }
        val profitable = days.count { it.value > 0 }
        val losing = days.count { it.value < 0 }
        val decided = profitable + losing
        return AnalyticsDailyStats(
            activeDays = days.size,
            profitableDays = profitable,
            losingDays = losing,
            flatDays = days.size - decided,
            dayWinRate = if (decided == 0) null else profitable.toDouble() / decided,
            avgDailyPnl = mean(days.map { it.value }),
            bestDay = days.maxByOrNull { it.value }?.let { it.key to it.value },
            worstDay = days.minByOrNull { it.value }?.let { it.key to it.value }
        )
    }

    // 34. 最近 N 笔胜率（滚动窗口，默认 20 笔）
    fun rollingWinRate(trades: List<JSONObject>, window: Int = 20): Double? =
        winRate(sorted(trades).takeLast(max(window, 1)))

    // 35. 近期 vs 前期对比：最近 window 笔与紧邻的前 window 笔的胜率 / 期望差
    fun recentVsPrior(
        trades: List<JSONObject>,
        window: Int = 20
    ): AnalyticsRecentComparison {
        val ordered = sorted(trades)
        val size = max(window, 1)
        val recent = ordered.takeLast(size)
        val prior = ordered.dropLast(recent.size).takeLast(size)
        val recentRate = winRate(recent)
        val priorRate = winRate(prior)
        val recentExp = expectancy(recent)
        val priorExp = expectancy(prior)
        return AnalyticsRecentComparison(
            recentTrades = recent.size,
            priorTrades = prior.size,
            recentWinRate = recentRate,
            priorWinRate = priorRate,
            recentExpectancy = recentExp,
            priorExpectancy = priorExp,
            winRateDelta = if (recentRate != null && priorRate != null) {
                recentRate - priorRate
            } else null,
            expectancyDelta = if (recentExp != null && priorExp != null) {
                recentExp - priorExp
            } else null
        )
    }

    // ----- 盈亏比 / 手数 / 价格 -----

    // 36. 计划盈亏比统计：均值 / 中位 / 胜单均值 / 败单均值 / 最大
    fun rrStats(trades: List<JSONObject>): AnalyticsRrStats {
        val all = trades.mapNotNull { rr(it) }
        val winRr = trades.filter { outcome(it) == "胜" }.mapNotNull { rr(it) }
        val lossRr = trades.filter { outcome(it) == "败" }.mapNotNull { rr(it) }
        return AnalyticsRrStats(
            count = all.size,
            avg = mean(all),
            median = percentileOf(all.sorted(), 0.5),
            avgWinRr = mean(winRr),
            avgLossRr = mean(lossRr),
            max = all.maxOrNull()
        )
    }

    // 37. 盈亏比与实际盈亏的 Pearson 相关系数（正相关说明高 RR 单更赚钱）
    fun rrPnlCorrelation(trades: List<JSONObject>): Double? {
        val pairs = trades.mapNotNull { trade ->
            val r = rr(trade) ?: return@mapNotNull null
            val amount = pnl(trade) ?: return@mapNotNull null
            r to amount
        }
        return pearson(pairs.map { it.first }, pairs.map { it.second })
    }

    // 38. 手数统计：总手数 / 平均 / 最大 / 最小
    fun lotsStats(trades: List<JSONObject>): AnalyticsLotsStats {
        val lots = trades.mapNotNull {
            it.numOrNull("lots")?.takeIf { value -> value.isFinite() && value > 0 }
        }
        return AnalyticsLotsStats(
            count = lots.size,
            totalLots = lots.sum(),
            avgLots = mean(lots),
            maxLots = lots.maxOrNull(),
            minLots = lots.minOrNull()
        )
    }

    // 39. 每手盈亏：有手数记录交易的净盈亏 / 总手数
    fun pnlPerLot(trades: List<JSONObject>): Double? {
        var totalPnl = 0.0
        var totalLots = 0.0
        for (trade in trades) {
            val amount = pnl(trade) ?: continue
            val lots = trade.numOrNull("lots")
                ?.takeIf { it.isFinite() && it > 0 } ?: continue
            totalPnl += amount
            totalLots += lots
        }
        return if (totalLots > 0) totalPnl / totalLots else null
    }

    // 40. 进出场价差统计：方向调整后平均有利变动与有利占比
    fun priceMoveStats(trades: List<JSONObject>): AnalyticsPriceMoveStats {
        val moves = trades.mapNotNull { trade ->
            val entry = trade.numOrNull("entry_price")?.takeIf { it.isFinite() }
                ?: return@mapNotNull null
            val exit = trade.numOrNull("exit_price")?.takeIf { it.isFinite() }
                ?: return@mapNotNull null
            when (trade.text("direction").trim()) {
                "多" -> exit - entry
                "空" -> entry - exit
                else -> null
            }
        }
        return AnalyticsPriceMoveStats(
            count = moves.size,
            avgFavorableMove = mean(moves),
            favorableRate = if (moves.isEmpty()) null
            else moves.count { it > 0 }.toDouble() / moves.size,
            avgAbsMove = mean(moves.map { abs(it) })
        )
    }

    // ----- 分布与风险 -----

    // 41. 单笔盈亏分布直方图：等宽分桶（默认 8 桶，含每桶笔数与净盈亏）
    fun distributionBuckets(
        trades: List<JSONObject>,
        bucketCount: Int = 8
    ): List<AnalyticsBucket> {
        val amounts = trades.mapNotNull { pnl(it) }
        if (amounts.isEmpty()) return emptyList()
        val lo = amounts.min()
        val hi = amounts.max()
        val count = max(bucketCount, 1)
        if (lo == hi) return listOf(AnalyticsBucket(lo, hi, amounts.size, amounts.sum()))
        val width = (hi - lo) / count
        val counts = IntArray(count)
        val sums = DoubleArray(count)
        for (amount in amounts) {
            val index = ((amount - lo) / width).toInt().coerceIn(0, count - 1)
            counts[index]++
            sums[index] += amount
        }
        return (0 until count).map { i ->
            AnalyticsBucket(
                from = lo + i * width,
                to = lo + (i + 1) * width,
                count = counts[i],
                netPnl = sums[i]
            )
        }
    }

    // 42. 尾部风险：历史法 95% 单笔 VaR 与 CVaR（期望短缺），正数表示亏损金额
    fun tailRisk95(trades: List<JSONObject>): AnalyticsTailRisk {
        val amounts = trades.mapNotNull { pnl(it) }.sorted()
        if (amounts.size < 2) return AnalyticsTailRisk(null, null)
        val threshold = percentileOf(amounts, 0.05) ?: return AnalyticsTailRisk(null, null)
        val tail = amounts.filter { it <= threshold }
        return AnalyticsTailRisk(
            var95 = max(0.0, -threshold),
            cvar95 = mean(tail)?.let { max(0.0, -it) }
        )
    }

    // 43. Kelly 仓位比例：f = 胜率 - (1-胜率)/盈亏比（负数表示无优势）
    fun kellyFraction(trades: List<JSONObject>): Double? {
        val rate = winRate(trades) ?: return null
        val payoff = payoffRatio(trades) ?: return null
        return if (payoff > 0) rate - (1 - rate) / payoff else null
    }

    // 44. 保本胜率：1 / (1 + 盈亏比)，实际胜率高于它才盈利
    fun breakevenWinRate(trades: List<JSONObject>): Double? {
        val payoff = payoffRatio(trades) ?: return null
        return if (payoff > 0) 1.0 / (1.0 + payoff) else null
    }

    // 45. 品种集中度：第一大品种毛盈利占比与 HHI 指数
    fun symbolConcentration(trades: List<JSONObject>): AnalyticsConcentration {
        val symbols = bySymbol(trades)
        val totalGross = symbols.sumOf { it.grossProfit }
        val top = symbols.maxByOrNull { it.grossProfit }
        return AnalyticsConcentration(
            symbolCount = symbols.size,
            topSymbol = top?.key,
            topShareOfGrossProfit = if (totalGross > 0 && top != null) {
                top.grossProfit / totalGross
            } else null,
            hhi = if (totalGross > 0) {
                symbols.sumOf { val share = it.grossProfit / totalGross; share * share }
            } else null
        )
    }

    // 46. 最长水下期：累计盈亏连续低于历史峰值的最长笔数
    fun longestUnderwaterTrades(trades: List<JSONObject>): Int {
        var equity = 0.0
        var peak = 0.0
        var run = 0
        var best = 0
        for (amount in pnls(trades)) {
            equity += amount
            if (equity >= peak) {
                peak = equity
                run = 0
            } else {
                run++
                if (run > best) best = run
            }
        }
        return best
    }

    // 47. Ulcer 指数：逐笔回撤深度的均方根（金额口径，惩罚深而久的回撤）
    fun ulcerIndex(trades: List<JSONObject>): Double? {
        val amounts = pnls(trades)
        if (amounts.isEmpty()) return null
        var equity = 0.0
        var peak = 0.0
        var sumSquares = 0.0
        for (amount in amounts) {
            equity += amount
            if (equity > peak) peak = equity
            val drawdown = peak - equity
            sumSquares += drawdown * drawdown
        }
        return sqrt(sumSquares / amounts.size)
    }

    // 48. 单笔盈亏偏度与超额峰度（正偏=大赚小亏，峰度高=极端单笔多）
    fun skewnessKurtosis(trades: List<JSONObject>): AnalyticsMoments {
        val amounts = trades.mapNotNull { pnl(it) }
        if (amounts.size < 3) return AnalyticsMoments(null, null)
        val m = amounts.sum() / amounts.size
        var m2 = 0.0
        var m3 = 0.0
        var m4 = 0.0
        for (amount in amounts) {
            val d = amount - m
            val d2 = d * d
            m2 += d2
            m3 += d2 * d
            m4 += d2 * d2
        }
        m2 /= amounts.size
        m3 /= amounts.size
        m4 /= amounts.size
        if (m2 == 0.0) return AnalyticsMoments(null, null)
        return AnalyticsMoments(
            skewness = m3 / (m2 * sqrt(m2)),
            excessKurtosis = m4 / (m2 * m2) - 3.0
        )
    }

    // 49. 盈亏序列一阶自相关（正=连赢连亏倾向，负=盈亏交替倾向）
    fun pnlAutocorrelation(trades: List<JSONObject>): Double? {
        val amounts = pnls(trades)
        if (amounts.size < 4) return null
        return pearson(amounts.dropLast(1), amounts.drop(1))
    }

    // 50. 数据完整性：各关键字段缺失笔数与完整率
    fun dataQuality(trades: List<JSONObject>): AnalyticsDataQuality {
        var missingPnl = 0
        var missingDate = 0
        var missingSymbol = 0
        var missingDirection = 0
        var missingRr = 0
        var complete = 0
        for (trade in trades) {
            val hasPnl = pnl(trade) != null
            val hasDate = tradeDate(trade) != null
            val hasSymbol = trade.text("symbol").isNotBlank()
            if (!hasPnl) missingPnl++
            if (!hasDate) missingDate++
            if (!hasSymbol) missingSymbol++
            if (trade.text("direction").isBlank()) missingDirection++
            if (rr(trade) == null) missingRr++
            if (hasPnl && hasDate && hasSymbol) complete++
        }
        return AnalyticsDataQuality(
            total = trades.size,
            missingPnl = missingPnl,
            missingDate = missingDate,
            missingSymbol = missingSymbol,
            missingDirection = missingDirection,
            missingRr = missingRr,
            completeRate = if (trades.isEmpty()) null
            else complete.toDouble() / trades.size
        )
    }
}

// ---------- 展示 ----------

private fun fmtPct(rate: Double?): String =
    if (rate == null || rate.isNaN() || rate.isInfinite()) "-"
    else fmtNum(rate * 100, 1) + "%"

private fun fmtDeltaPp(delta: Double?): String {
    if (delta == null || delta.isNaN() || delta.isInfinite()) return "-"
    val sign = if (delta > 0) "+" else ""
    return sign + fmtNum(delta * 100, 1) + "pp"
}

private data class AnalyticsMetric(
    val label: String,
    val value: String,
    val color: Color? = null
)

@Composable
private fun AnalyticsCard(title: String, content: @Composable () -> Unit) {
    AppCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(Modifier.height(12.dp))
            content()
        }
    }
}

@Composable
private fun AnalyticsMetricGrid(items: List<AnalyticsMetric>) {
    Column {
        items.chunked(2).forEach { row ->
            Row(Modifier.fillMaxWidth()) {
                row.forEach { item ->
                    Column(Modifier.weight(1f)) {
                        Text(
                            item.label,
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            item.value,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Bold,
                            color = item.color ?: MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                if (row.size == 1) Spacer(Modifier.weight(1f))
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun AnalyticsGroupTable(
    title: String,
    stats: List<AnalyticsGroupStat>,
    limit: Int = 12,
    takeLast: Boolean = false,
    emptyText: String = "暂无数据"
) {
    AnalyticsCard(title) {
        if (stats.isEmpty()) {
            Text(
                emptyText,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyMedium
            )
            return@AnalyticsCard
        }
        val shown = if (takeLast) stats.takeLast(limit) else stats.take(limit)
        val maxAbs = shown.maxOfOrNull { abs(it.netPnl) } ?: 0.0
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            shown.forEach { stat ->
                Column {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            stat.key,
                            Modifier.weight(1f),
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            "${stat.trades}笔",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            "胜率 ${fmtPct(stat.winRate)}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            fmtMoney(stat.netPnl),
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Bold,
                            color = profitColor(stat.netPnl)
                        )
                    }
                    Spacer(Modifier.height(4.dp))
                    Box(
                        Modifier.fillMaxWidth().height(6.dp)
                            .clip(RoundedCornerShape(3.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant)
                    ) {
                        val fraction = if (maxAbs > 0) {
                            (abs(stat.netPnl) / maxAbs).toFloat().coerceIn(0f, 1f)
                        } else 0f
                        if (fraction > 0f) {
                            Box(
                                Modifier.fillMaxWidth(fraction).height(6.dp)
                                    .clip(RoundedCornerShape(3.dp))
                                    .background(profitColor(stat.netPnl))
                            )
                        }
                    }
                }
            }
            if (stats.size > shown.size) {
                Text(
                    "其余 ${stats.size - shown.size} 组未显示",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
    }
}

@Composable
private fun AnalyticsEquitySparkline(curve: List<Double>) {
    val lineColor = if ((curve.lastOrNull() ?: 0.0) >= 0) {
        TradeColors.Profit
    } else {
        TradeColors.Loss
    }
    val zeroColor = MaterialTheme.colorScheme.outlineVariant
    Canvas(Modifier.fillMaxWidth().height(140.dp)) {
        val points = listOf(0.0) + curve
        val minValue = min(0.0, points.min())
        val maxValue = max(0.0, points.max())
        val range = if (maxValue == minValue) 1.0 else maxValue - minValue
        val pad = 10f
        fun x(index: Int): Float =
            if (points.size == 1) size.width / 2
            else index * size.width / (points.size - 1)
        fun y(value: Double): Float =
            (size.height - pad - (value - minValue) / range * (size.height - 2 * pad))
                .toFloat()
        drawLine(
            color = zeroColor,
            start = Offset(0f, y(0.0)),
            end = Offset(size.width, y(0.0)),
            strokeWidth = 1.5f
        )
        for (i in 1 until points.size) {
            drawLine(
                color = lineColor,
                start = Offset(x(i - 1), y(points[i - 1])),
                end = Offset(x(i), y(points[i])),
                strokeWidth = 3f
            )
        }
        drawCircle(
            color = TradeColors.Accent,
            radius = 6f,
            center = Offset(x(points.lastIndex), y(points.last()))
        )
    }
}

@Composable
private fun AnalyticsBucketBars(buckets: List<AnalyticsBucket>) {
    if (buckets.isEmpty()) {
        Text(
            "暂无盈亏数据",
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodyMedium
        )
        return
    }
    val maxCount = buckets.maxOf { it.count }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        buckets.forEach { bucket ->
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    "${fmtNum(bucket.from, 0)} ~ ${fmtNum(bucket.to, 0)}",
                    Modifier.width(118.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1
                )
                Box(
                    Modifier.weight(1f).height(14.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                ) {
                    val fraction = if (maxCount > 0) {
                        bucket.count.toFloat() / maxCount
                    } else 0f
                    if (fraction > 0f) {
                        Box(
                            Modifier.fillMaxWidth(fraction).height(14.dp)
                                .clip(RoundedCornerShape(4.dp))
                                .background(profitColor((bucket.from + bucket.to) / 2))
                        )
                    }
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    "${bucket.count}笔",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
    }
}

/**
 * 数据分析区块：展示 TradeAnalytics 的全部 50 项指标。
 * 传入全部交易（顺序不限），内部按开仓时间排序计算。
 */
@Composable
fun AnalyticsSection(trades: List<JSONObject>) {
    Column(
        Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        SectionTitle("数据分析")
        if (trades.isEmpty()) {
            EmptyState("暂无交易数据", "有交易记录后，这里会显示胜率、回撤、分组等 50 项分析")
            return@Column
        }
        Text(
            "基于全部 ${trades.size} 笔交易，按开仓时间排序计算",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        val counts = TradeAnalytics.outcomeCounts(trades)
        val rate = TradeAnalytics.winRate(trades)
        val net = TradeAnalytics.netPnl(trades)
        val gross = TradeAnalytics.grossProfitLoss(trades)
        val factor = TradeAnalytics.profitFactor(trades)
        val expectancy = TradeAnalytics.expectancy(trades)
        val avgWinLoss = TradeAnalytics.avgWinLoss(trades)
        val payoff = TradeAnalytics.payoffRatio(trades)
        val median = TradeAnalytics.medianPnl(trades)
        val percentiles = TradeAnalytics.pnlPercentiles(trades)
        val stdDev = TradeAnalytics.pnlStdDev(trades)
        val sharpe = TradeAnalytics.sharpeRatio(trades)
        val sortino = TradeAnalytics.sortinoRatio(trades)
        val drawdown = TradeAnalytics.maxDrawdown(trades)
        val calmar = TradeAnalytics.calmarRatio(trades)
        val currentDd = TradeAnalytics.currentDrawdown(trades)
        val bestWorst = TradeAnalytics.bestWorstTrade(trades)
        val curve = TradeAnalytics.equityCurve(trades)
        val daily = TradeAnalytics.dailyStats(trades)
        val rolling = TradeAnalytics.rollingWinRate(trades)
        val recent = TradeAnalytics.recentVsPrior(trades)
        val rr = TradeAnalytics.rrStats(trades)
        val rrCorr = TradeAnalytics.rrPnlCorrelation(trades)
        val lots = TradeAnalytics.lotsStats(trades)
        val perLot = TradeAnalytics.pnlPerLot(trades)
        val priceMove = TradeAnalytics.priceMoveStats(trades)
        val buckets = TradeAnalytics.distributionBuckets(trades)
        val tail = TradeAnalytics.tailRisk95(trades)
        val kelly = TradeAnalytics.kellyFraction(trades)
        val breakeven = TradeAnalytics.breakevenWinRate(trades)
        val concentration = TradeAnalytics.symbolConcentration(trades)
        val underwater = TradeAnalytics.longestUnderwaterTrades(trades)
        val ulcer = TradeAnalytics.ulcerIndex(trades)
        val moments = TradeAnalytics.skewnessKurtosis(trades)
        val autocorr = TradeAnalytics.pnlAutocorrelation(trades)
        val quality = TradeAnalytics.dataQuality(trades)
        val streak = TradeAnalytics.currentStreak(trades)

        AnalyticsCard("核心指标") {
            AnalyticsMetricGrid(
                listOf(
                    AnalyticsMetric(
                        "胜 / 败 / 平",
                        "${counts.wins} / ${counts.losses} / ${counts.flats}" +
                            if (counts.unknown > 0) "（未知${counts.unknown}）" else ""
                    ),
                    AnalyticsMetric("胜率", fmtPct(rate)),
                    AnalyticsMetric("净盈亏", fmtMoney(net), profitColor(net)),
                    AnalyticsMetric("期望值/笔", fmtMoney(expectancy), profitColor(expectancy)),
                    AnalyticsMetric("毛盈利", fmtMoney(gross.grossProfit), TradeColors.Profit),
                    AnalyticsMetric("毛亏损", fmtMoney(gross.grossLoss), TradeColors.Loss),
                    AnalyticsMetric(
                        "利润因子",
                        factor?.let { fmtNum(it) }
                            ?: if (gross.grossProfit > 0) "∞" else "-"
                    ),
                    AnalyticsMetric(
                        "盈亏比",
                        payoff?.let { fmtNum(it) }
                            ?: if (avgWinLoss.avgWin != null) "∞" else "-"
                    ),
                    AnalyticsMetric("平均盈利", fmtMoney(avgWinLoss.avgWin), TradeColors.Profit),
                    AnalyticsMetric("平均亏损", fmtMoney(avgWinLoss.avgLoss), TradeColors.Loss),
                    AnalyticsMetric("单笔中位数", fmtMoney(median), profitColor(median)),
                    AnalyticsMetric("单笔标准差", fmtNum(stdDev)),
                    AnalyticsMetric("夏普（单笔）", fmtNum(sharpe), profitColor(sharpe)),
                    AnalyticsMetric("索提诺（单笔）", fmtNum(sortino), profitColor(sortino)),
                    AnalyticsMetric(
                        "卡玛（净利/回撤）",
                        calmar?.let { fmtNum(it) } ?: if (net > 0) "∞" else "-",
                        profitColor(calmar)
                    ),
                    AnalyticsMetric("保本胜率", fmtPct(breakeven)),
                    AnalyticsMetric(
                        "最大单笔盈利",
                        fmtMoney(bestWorst.first),
                        TradeColors.Profit
                    ),
                    AnalyticsMetric(
                        "最大单笔亏损",
                        fmtMoney(bestWorst.second),
                        TradeColors.Loss
                    ),
                    AnalyticsMetric(
                        "Kelly 仓位比例",
                        fmtPct(kelly),
                        profitColor(kelly)
                    ),
                    AnalyticsMetric("每手盈亏", fmtMoney(perLot), profitColor(perLot))
                )
            )
            Text(
                "单笔盈亏分位数：p10 ${fmtMoney(percentiles.p10)} · " +
                    "p25 ${fmtMoney(percentiles.p25)} · p50 ${fmtMoney(percentiles.p50)} · " +
                    "p75 ${fmtMoney(percentiles.p75)} · p90 ${fmtMoney(percentiles.p90)}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }

        AnalyticsCard("累计盈亏曲线") {
            if (curve.isEmpty()) {
                Text(
                    "暂无盈亏数据",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium
                )
            } else {
                AnalyticsEquitySparkline(curve)
                Spacer(Modifier.height(8.dp))
                Text(
                    "终点 ${fmtMoney(curve.last())} · 峰值 ${fmtMoney(max(0.0, curve.max()))} · " +
                        "谷值 ${fmtMoney(min(0.0, curve.min()))}（共 ${curve.size} 笔有盈亏记录）",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }

        AnalyticsCard("风险与分布") {
            AnalyticsMetricGrid(
                listOf(
                    AnalyticsMetric(
                        "最大回撤",
                        fmtMoney(-drawdown.amount) +
                            (drawdown.percentOfPeak?.let { "（${fmtPct(it)}）" } ?: ""),
                        TradeColors.Loss
                    ),
                    AnalyticsMetric(
                        "当前回撤",
                        if (currentDd == 0.0) "新高" else fmtMoney(-currentDd),
                        if (currentDd == 0.0) TradeColors.Profit else TradeColors.Loss
                    ),
                    AnalyticsMetric("最长水下期", "$underwater 笔"),
                    AnalyticsMetric("Ulcer 指数", fmtNum(ulcer)),
                    AnalyticsMetric(
                        "VaR 95%（单笔）",
                        tail.var95?.let { fmtMoney(-it) } ?: "-",
                        TradeColors.Loss
                    ),
                    AnalyticsMetric(
                        "CVaR 95%（单笔）",
                        tail.cvar95?.let { fmtMoney(-it) } ?: "-",
                        TradeColors.Loss
                    ),
                    AnalyticsMetric("偏度", fmtNum(moments.skewness)),
                    AnalyticsMetric("超额峰度", fmtNum(moments.excessKurtosis)),
                    AnalyticsMetric("盈亏自相关", fmtNum(autocorr)),
                    AnalyticsMetric(
                        "品种集中度",
                        concentration.topSymbol?.let { symbol ->
                            "$symbol ${fmtPct(concentration.topShareOfGrossProfit)}"
                        } ?: "-"
                    ),
                    AnalyticsMetric("HHI 指数", fmtNum(concentration.hhi, 3)),
                    AnalyticsMetric("交易品种数", "${concentration.symbolCount} 个")
                )
            )
            Text(
                "单笔盈亏分布",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold
            )
            Spacer(Modifier.height(8.dp))
            AnalyticsBucketBars(buckets)
        }

        AnalyticsCard("连胜连败与近期趋势") {
            AnalyticsMetricGrid(
                listOf(
                    AnalyticsMetric(
                        "最长连胜",
                        "${TradeAnalytics.longestWinStreak(trades)} 笔",
                        TradeColors.Profit
                    ),
                    AnalyticsMetric(
                        "最长连败",
                        "${TradeAnalytics.longestLossStreak(trades)} 笔",
                        TradeColors.Loss
                    ),
                    AnalyticsMetric(
                        "当前状态",
                        when {
                            streak > 0 -> "连赢 $streak 笔"
                            streak < 0 -> "连亏 ${-streak} 笔"
                            else -> "-"
                        },
                        profitColor(streak.toDouble())
                    ),
                    AnalyticsMetric("最近20笔胜率", fmtPct(rolling)),
                    AnalyticsMetric(
                        "近期胜率变化",
                        fmtDeltaPp(recent.winRateDelta),
                        profitColor(recent.winRateDelta)
                    ),
                    AnalyticsMetric(
                        "近期期望变化",
                        fmtMoney(recent.expectancyDelta),
                        profitColor(recent.expectancyDelta)
                    ),
                    AnalyticsMetric(
                        "活跃交易日",
                        "${daily.activeDays} 天（盈${daily.profitableDays}/亏${daily.losingDays}）"
                    ),
                    AnalyticsMetric("日胜率", fmtPct(daily.dayWinRate)),
                    AnalyticsMetric(
                        "平均日盈亏",
                        fmtMoney(daily.avgDailyPnl),
                        profitColor(daily.avgDailyPnl)
                    ),
                    AnalyticsMetric(
                        "最佳交易日",
                        daily.bestDay?.let { "${it.first} ${fmtMoney(it.second)}" } ?: "-",
                        TradeColors.Profit
                    ),
                    AnalyticsMetric(
                        "最差交易日",
                        daily.worstDay?.let { "${it.first} ${fmtMoney(it.second)}" } ?: "-",
                        TradeColors.Loss
                    )
                )
            )
            Text(
                "近期对比：最近 ${recent.recentTrades} 笔 vs 此前 ${recent.priorTrades} 笔，" +
                    "胜率 ${fmtPct(recent.priorWinRate)} → ${fmtPct(recent.recentWinRate)}，" +
                    "期望 ${fmtMoney(recent.priorExpectancy)} → ${fmtMoney(recent.recentExpectancy)}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }

        AnalyticsCard("盈亏比、手数与价差") {
            AnalyticsMetricGrid(
                listOf(
                    AnalyticsMetric(
                        "计划盈亏比均值",
                        if (rr.count > 0) "${fmtNum(rr.avg)}（${rr.count}笔）" else "-"
                    ),
                    AnalyticsMetric("计划盈亏比中位", fmtNum(rr.median)),
                    AnalyticsMetric("胜单平均盈亏比", fmtNum(rr.avgWinRr), TradeColors.Profit),
                    AnalyticsMetric("败单平均盈亏比", fmtNum(rr.avgLossRr), TradeColors.Loss),
                    AnalyticsMetric("最大计划盈亏比", fmtNum(rr.max)),
                    AnalyticsMetric("盈亏比-盈亏相关", fmtNum(rrCorr), profitColor(rrCorr)),
                    AnalyticsMetric(
                        "总手数",
                        if (lots.count > 0) fmtNum(lots.totalLots) else "-"
                    ),
                    AnalyticsMetric("平均手数", fmtNum(lots.avgLots)),
                    AnalyticsMetric("最大手数", fmtNum(lots.maxLots)),
                    AnalyticsMetric("最小手数", fmtNum(lots.minLots)),
                    AnalyticsMetric(
                        "平均有利价差",
                        if (priceMove.count > 0) fmtNum(priceMove.avgFavorableMove, 4) else "-",
                        profitColor(priceMove.avgFavorableMove)
                    ),
                    AnalyticsMetric("价差有利占比", fmtPct(priceMove.favorableRate)),
                    AnalyticsMetric("平均价差幅度", fmtNum(priceMove.avgAbsMove, 4))
                )
            )
        }

        AnalyticsGroupTable("按品种", TradeAnalytics.bySymbol(trades))
        AnalyticsGroupTable("按方向", TradeAnalytics.byDirection(trades))
        AnalyticsGroupTable("按结果", TradeAnalytics.byResult(trades))
        AnalyticsGroupTable("按星期", TradeAnalytics.byWeekday(trades), limit = 7)
        AnalyticsGroupTable(
            "按开仓小时",
            TradeAnalytics.byHour(trades),
            limit = 24,
            emptyText = "开仓时间未记录时分，无法按小时统计"
        )
        AnalyticsGroupTable(
            "按月",
            TradeAnalytics.byMonth(trades),
            limit = 12,
            takeLast = true
        )
        AnalyticsGroupTable("按时间级别", TradeAnalytics.byTimeframe(trades))
        AnalyticsGroupTable("按交易类型", TradeAnalytics.byTradeType(trades))
        AnalyticsGroupTable("按市场周期", TradeAnalytics.byMarketCycle(trades))
        AnalyticsGroupTable("按离场方式", TradeAnalytics.byExitType(trades))
        AnalyticsGroupTable("按形态", TradeAnalytics.byPattern(trades))

        AnalyticsCard("数据完整性") {
            AnalyticsMetricGrid(
                listOf(
                    AnalyticsMetric("完整率", fmtPct(quality.completeRate)),
                    AnalyticsMetric("缺盈亏金额", "${quality.missingPnl} 笔"),
                    AnalyticsMetric("缺日期", "${quality.missingDate} 笔"),
                    AnalyticsMetric("缺品种", "${quality.missingSymbol} 笔"),
                    AnalyticsMetric("缺方向", "${quality.missingDirection} 笔"),
                    AnalyticsMetric("缺盈亏比", "${quality.missingRr} 笔")
                )
            )
            Text(
                "口径说明：胜率 = 胜/(胜+败)；夏普/索提诺为单笔口径未年化；" +
                    "无本金数据，回撤与 Ulcer 为金额口径，卡玛 = 净盈亏/最大回撤；" +
                    "VaR/CVaR 为历史法，小样本仅供参考；Kelly 为理论上限，实盘通常取半凯利或更低。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
}

package xyz.tradingjournal.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BarChart
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.ShowChart
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.max

private data class DashboardData(
    val overview: JSONObject,
    val equity: List<JSONObject>,
    val symbols: List<JSONObject>,
    val monthly: List<JSONObject>,
    val trades: List<JSONObject>
)

private suspend fun loadDashboard(api: Api): DashboardData = coroutineScope {
    val overview = async(Dispatchers.IO) { api.request("/api/stats/overview") }
    val equity = async(Dispatchers.IO) {
        runCatching { api.request("/api/stats/equity").arrayOf("trades", "items", "data") }
            .getOrDefault(emptyList())
    }
    val symbols = async(Dispatchers.IO) {
        runCatching { api.request("/api/stats/symbols").arrayOf("items", "symbols", "data") }
            .getOrDefault(emptyList())
    }
    val monthly = async(Dispatchers.IO) {
        runCatching { api.request("/api/stats/monthly").arrayOf("items", "monthly", "data") }
            .getOrDefault(emptyList())
    }
    val trades = async(Dispatchers.IO) {
        runCatching { api.request("/api/trades?page=1&limit=500").arrayOf("trades", "items", "data") }
            .getOrDefault(emptyList())
    }
    DashboardData(overview.await(), equity.await(), symbols.await(), monthly.await(), trades.await())
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DashboardScreen(api: Api, tablet: Boolean) {
    var data by remember { mutableStateOf<DashboardData?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun reload() {
        if (refreshing) return
        refreshing = true
        scope.launch {
            try {
                data = loadDashboard(api)
                error = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (data == null) error = e.message ?: "加载失败"
            } finally {
                refreshing = false
            }
        }
    }

    LaunchedEffect(Unit) { reload() }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("数据看板", fontWeight = FontWeight.Bold)
                        Text(
                            api.serverUrl.removePrefix("https://").removePrefix("http://"),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                },
                actions = {
                    IconButton(onClick = { reload() }, enabled = !refreshing) {
                        Icon(Icons.Default.Refresh, "刷新")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                )
            )
        }
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            val current = data
            when {
                current == null && error != null -> ErrorState(error!!) { reload() }
                current == null -> LoadingState("正在加载看板…")
                else -> DashboardContent(api, current, tablet)
            }
            if (refreshing && current != null) {
                LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopCenter).semantics { contentDescription = "正在刷新看板" })
            }
        }
    }
}

@Composable
private fun DashboardContent(api: Api, data: DashboardData, tablet: Boolean) {
    val overview = data.overview
    val total = overview.int("total")
    val wins = overview.int("wins")
    val losses = overview.int("losses")
    val breakevens = overview.int("breakevens")
    val decided = wins + losses + breakevens
    val winRate = if (decided > 0) wins * 100.0 / decided else null
    val grossProfit = overview.numOrNull("gross_profit")
    val grossLoss = overview.numOrNull("gross_loss")
    val profitFactor = overview.numOrNull("profit_factor")
        ?: if (grossProfit != null && grossLoss != null && grossLoss > 0) {
            grossProfit / grossLoss
        } else null

    val cards = listOf(
        StatCardData("总盈亏", fmtMoney(overview.numOrNull("total_return")), profitColor(overview.numOrNull("total_return"))),
        StatCardData("交易笔数", total.toString(), TradeColors.Accent),
        StatCardData("胜率", winRate?.let { fmtNum(it, 1) + "%" } ?: "-", TradeColors.Amber),
        StatCardData("胜 / 败 / 平", "$wins / $losses / $breakevens", TradeColors.Flat),
        StatCardData("平均盈亏比", fmtNum(overview.numOrNull("avg_rr")), TradeColors.Accent),
        StatCardData("利润因子", fmtNum(profitFactor), TradeColors.Profit),
        StatCardData("期望值", fmtMoney(overview.numOrNull("expectancy")), profitColor(overview.numOrNull("expectancy"))),
        StatCardData("最佳单笔", fmtMoney(overview.numOrNull("best_trade")), TradeColors.Profit),
        StatCardData("最差单笔", fmtMoney(overview.numOrNull("worst_trade")), TradeColors.Loss),
        StatCardData("平均盈利", fmtMoney(overview.numOrNull("avg_win")), TradeColors.Profit),
        StatCardData("平均亏损", fmtMoney(overview.numOrNull("avg_loss")), TradeColors.Loss),
        StatCardData("总手数", fmtNum(overview.numOrNull("total_lots")), TradeColors.Flat)
    )

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)
    ) {
        item { SectionTitle("核心指标") }
        item {
            val columns = if (tablet) 4 else 2
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                cards.chunked(columns).forEach { rowCards ->
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        rowCards.forEach { card ->
                            StatCard(card, Modifier.weight(1f))
                        }
                        repeat(columns - rowCards.size) {
                            Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }
        }

        item { SectionTitle("收益曲线") }
        item { EquityChartCard(data.equity) }

        item { SectionTitle("AI 分析") }
        item {
            AppCard(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text(
                        "用你在设置里配置的模型，分析当前统计数据",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall
                    )
                    Spacer(Modifier.height(12.dp))
                    AiAnalysisContent(api)
                }
            }
        }

        if (data.monthly.isNotEmpty()) {
            item { SectionTitle("月度与品种") }
            item { MonthlyCard(data.monthly) }
        }

        if (data.monthly.isEmpty()) {
            item { SectionTitle("月度与品种") }
        }
        item {
            Text(
                "品种表现",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold
            )
        }
        if (data.symbols.isEmpty()) {
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    EmptyState("暂无品种数据", "记录交易后这里会按品种汇总表现", Icons.Default.BarChart)
                }
            }
        } else {
            items(data.symbols, key = { it.text("symbol") + it.int("trades") }) { symbol ->
                SymbolRow(symbol)
            }
        }
        item { SectionTitle("深度分析") }
        item { AnalyticsSection(data.trades) }
        item { SectionTitle("图表工具") }
        item {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                TjBarChart(data.monthly.map { TjPoint(it.text("month"), it.num("return_amount")) })
                TjDonutChart(listOf(TjSlice("胜", wins.toDouble()), TjSlice("败", losses.toDouble()), TjSlice("平", breakevens.toDouble())))
                TjWinRateGauge(((winRate ?: 0.0) / 100.0).toFloat())
                TjHeatmapCalendar(data.trades.map { it.num("return_amount") })
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

private data class StatCardData(val label: String, val value: String, val color: Color)

@Composable
private fun StatCard(card: StatCardData, modifier: Modifier = Modifier) {
    AppCard(modifier) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(8.dp).clip(CircleShape).background(card.color)
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    card.label,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyMedium,
                    softWrap = true,
                    maxLines = 2
                )
            }
            Spacer(Modifier.height(10.dp))
            // 字号自适应 + 允许换行：胜/败/平、长金额都完整显示，不再省略截断。
            AutoSizeText(
                text = card.value,
                modifier = Modifier.fillMaxWidth(),
                color = card.color,
                fontWeight = FontWeight.Bold,
                maxFontSize = 24.sp,
                minFontSize = 12.sp
            )
        }
    }
}

@Composable
private fun EquityChartCard(equity: List<JSONObject>) {
    // 优先用服务端给出的累计字段，否则按 return_amount 逐笔累计；同时保留日期标签。
    val points = remember(equity) {
        var cumulative = 0.0
        equity.mapIndexed { index, item ->
            val direct = item.numOrNull("cumulative") ?: item.numOrNull("equity")
                ?: item.numOrNull("cumulative_return") ?: item.numOrNull("balance")
            if (direct != null) {
                cumulative = direct
            } else {
                cumulative += item.num("return_amount")
            }
            val label = item.text("trade_date").ifBlank { item.text("date") }
                .ifBlank { item.text("created_at").take(10) }
                .ifBlank { "第 ${index + 1} 笔" }
            label to cumulative
        }
    }
    var selected by remember(points) { mutableIntStateOf(points.lastIndex.coerceAtLeast(0)) }
    AppCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp)) {
            if (points.size < 2) {
                EmptyState("暂无收益曲线", "至少需要两笔已出结果的交易", Icons.Default.ShowChart)
            } else {
                val values = points.map { it.second }
                val lineColor = if (values.last() >= 0) TradeColors.Profit else TradeColors.Loss
                val gridColor = MaterialTheme.colorScheme.outlineVariant
                val tooltipBg = MaterialTheme.colorScheme.surfaceContainerHighest
                val tooltipFg = MaterialTheme.colorScheme.onSurface
                val sel = selected.coerceIn(0, points.lastIndex)
                val selDelta = if (sel > 0) values[sel] - values[sel - 1] else values[sel]

                // 选中点信息条（tooltip 的文字版，滑动时实时更新）
                Row(
                    Modifier.fillMaxWidth(),
                    Arrangement.SpaceBetween,
                    Alignment.CenterVertically
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            points[sel].first,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall,
                            softWrap = true,
                            maxLines = 2
                        )
                        AutoSizeText(
                            text = fmtMoney(values[sel]),
                            color = profitColor(values[sel]),
                            fontWeight = FontWeight.Bold,
                            maxFontSize = 22.sp,
                            minFontSize = 13.sp
                        )
                    }
                    Column(horizontalAlignment = Alignment.End) {
                        Text(
                            "本笔变化",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall
                        )
                        Text(
                            fmtMoney(selDelta),
                            color = profitColor(selDelta),
                            fontWeight = FontWeight.SemiBold,
                            softWrap = true,
                            maxLines = 2
                        )
                    }
                }
                Spacer(Modifier.height(8.dp))

                Canvas(
                    Modifier.fillMaxWidth().height(240.dp)
                        // 点按定位
                        .pointerInput(points) {
                            detectTapGestures { offset ->
                                val idx = (offset.x / size.width * points.lastIndex)
                                    .toInt().coerceIn(0, points.lastIndex)
                                selected = idx
                            }
                        }
                        // 左右滑动 scrub 查看任意一点金额
                        .pointerInput(points) {
                            detectHorizontalDragGestures(
                                onDragStart = { offset ->
                                    selected = (offset.x / size.width * points.lastIndex)
                                        .toInt().coerceIn(0, points.lastIndex)
                                },
                                onHorizontalDrag = { change, _ ->
                                    change.consume()
                                    selected = (change.position.x / size.width * points.lastIndex)
                                        .toInt().coerceIn(0, points.lastIndex)
                                }
                            )
                        }
                ) {
                    val minValue = minOf(0.0, values.min())
                    val maxValue = maxOf(0.0, values.max())
                    val range = (maxValue - minValue).takeIf { it > 0 } ?: 1.0
                    val topPad = 34f
                    val bottomPad = 12f
                    val chartHeight = size.height - topPad - bottomPad
                    fun x(index: Int): Float =
                        size.width * index / points.lastIndex.coerceAtLeast(1)
                    fun y(value: Double): Float =
                        (topPad + (maxValue - value) / range * chartHeight).toFloat()

                    for (i in 0..4) {
                        val gy = topPad + chartHeight * i / 4f
                        drawLine(
                            gridColor.copy(alpha = 0.5f),
                            Offset(0f, gy), Offset(size.width, gy), strokeWidth = 1f
                        )
                    }
                    val zeroY = y(0.0)
                    drawLine(
                        gridColor, Offset(0f, zeroY), Offset(size.width, zeroY),
                        strokeWidth = 1.5f
                    )

                    val linePath = Path().apply {
                        moveTo(x(0), y(values[0]))
                        for (i in 1 until values.size) lineTo(x(i), y(values[i]))
                    }
                    val fillPath = Path().apply {
                        addPath(linePath)
                        lineTo(x(values.lastIndex), zeroY)
                        lineTo(x(0), zeroY)
                        close()
                    }
                    drawPath(
                        fillPath,
                        brush = Brush.verticalGradient(
                            listOf(lineColor.copy(alpha = 0.35f), lineColor.copy(alpha = 0.02f))
                        )
                    )
                    drawPath(
                        linePath,
                        color = lineColor,
                        style = Stroke(width = 3.5f, cap = StrokeCap.Round)
                    )
                    drawCircle(
                        lineColor, radius = 6f,
                        center = Offset(x(values.lastIndex), y(values.last()))
                    )

                    // 选中点：竖线 + 高亮点 + tooltip 气泡（日期 + 累计金额）
                    val sx = x(sel)
                    val sy = y(values[sel])
                    drawLine(
                        lineColor.copy(alpha = 0.65f),
                        Offset(sx, topPad - 6f), Offset(sx, size.height - bottomPad),
                        strokeWidth = 2f
                    )
                    drawCircle(Color.White, radius = 9f, center = Offset(sx, sy))
                    drawCircle(lineColor, radius = 6.5f, center = Offset(sx, sy))

                    val tipText = "${points[sel].first}  ${fmtMoney(values[sel])}"
                    val paint = android.graphics.Paint().apply {
                        isAntiAlias = true
                        textSize = 34f
                        color = tooltipFg.toArgb()
                        typeface = android.graphics.Typeface.DEFAULT_BOLD
                    }
                    val textWidth = paint.measureText(tipText)
                    val boxW = textWidth + 36f
                    val boxH = 56f
                    val boxX = (sx - boxW / 2f).coerceIn(0f, (size.width - boxW).coerceAtLeast(0f))
                    val boxY = 0f
                    drawContext.canvas.nativeCanvas.apply {
                        val bgPaint = android.graphics.Paint().apply {
                            isAntiAlias = true
                            color = tooltipBg.toArgb()
                        }
                        drawRoundRect(boxX, boxY, boxX + boxW, boxY + boxH, 16f, 16f, bgPaint)
                        drawText(tipText, boxX + 18f, boxY + 38f, paint)
                    }
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    "点按或左右滑动曲线，查看任意一笔的累计金额",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall
                )
                Spacer(Modifier.height(12.dp))
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
                    ChartLegend("最高", fmtMoney(values.max()), TradeColors.Profit)
                    ChartLegend("最低", fmtMoney(values.min()), TradeColors.Loss)
                    ChartLegend("当前累计", fmtMoney(values.last()), profitColor(values.last()))
                }
            }
        }
    }
}

@Composable
private fun ChartLegend(label: String, value: String, color: Color) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(
            label,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.bodySmall
        )
        Text(
            value, color = color, fontWeight = FontWeight.SemiBold,
            softWrap = true, maxLines = 2
        )
    }
}

@Composable
private fun MonthlyCard(monthly: List<JSONObject>) {
    val maxAbs = monthly.maxOfOrNull { abs(it.num("total_return")) }?.takeIf { it > 0 } ?: 1.0
    AppCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            monthly.take(12).forEach { month ->
                val totalReturn = month.numOrNull("total_return")
                val trades = month.int("total_trades", month.int("trades"))
                val wins = month.int("win_count", month.int("wins"))
                val rawRate = month.numOrNull("win_rate")
                val winRate = when {
                    rawRate == null -> null
                    rawRate in 0.0..1.0 -> rawRate * 100
                    else -> rawRate
                }
                Column {
                    Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
                        Text(
                            month.textOr("month", month.textOr("period", "-")),
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            fmtMoney(totalReturn),
                            color = profitColor(totalReturn),
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        buildString {
                            append("$trades 笔 · 胜 $wins")
                            if (winRate != null) append(" · 胜率 ${fmtNum(winRate, 1)}%")
                            month.numOrNull("avg_rr")?.let { append(" · 盈亏比 ${fmtNum(it)}") }
                        },
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall
                    )
                    Spacer(Modifier.height(6.dp))
                    Box(
                        Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant)
                    ) {
                        val fraction = (abs(totalReturn ?: 0.0) / maxAbs).toFloat()
                            .coerceIn(0.02f, 1f)
                        Box(
                            Modifier.fillMaxWidth(fraction).height(8.dp)
                                .clip(RoundedCornerShape(4.dp))
                                .background(profitColor(totalReturn))
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SymbolRow(symbol: JSONObject) {
    val totalReturn = symbol.numOrNull("total_return")
    AppCard(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().padding(16.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                Modifier.size(44.dp).clip(RoundedCornerShape(12.dp))
                    .background(MaterialTheme.colorScheme.secondaryContainer),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    symbol.text("symbol").take(2).ifBlank { "?" },
                    color = MaterialTheme.colorScheme.onSecondaryContainer,
                    fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.bodySmall
                )
            }
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    symbol.textOr("symbol", "-"),
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    buildString {
                        append("${symbol.int("trades")} 笔")
                        append(" · 胜 ${symbol.int("wins")}")
                        symbol.numOrNull("avg_rr")?.let { append(" · 盈亏比 ${fmtNum(it)}") }
                    },
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall
                )
            }
            Text(
                fmtMoney(totalReturn),
                color = profitColor(totalReturn),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold
            )
        }
    }
}

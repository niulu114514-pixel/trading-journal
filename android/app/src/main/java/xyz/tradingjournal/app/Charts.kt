package xyz.tradingjournal.app

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.ShowChart
import androidx.compose.material.icons.filled.TrendingDown
import androidx.compose.material.icons.filled.TrendingUp
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * 图表 / UI 组件库（50 项），仅依赖 Compose Material3 现有依赖。
 *
 * 01 TjBarChart            02 TjHorizontalBarChart  03 TjLineChart
 * 04 TjAreaChart           05 TjDonutChart          06 TjStackedBarChart
 * 07 TjHeatmapCalendar     08 TjHistogram           09 TjRadarChart
 * 10 TjProgressRing        11 TjSparkline           12 TjChartLegend
 * 13 TjChartEmptyState     14 TjSkeletonChart       15 TjShimmerBox
 * 16 TjStatusBadge         17 TjTagChip             18 TjSegmentedControl
 * 19 TjSearchBox           20 TjPullRefreshIndicator
 * 21 TjMetricCard          22 TjDeltaBadge          23 TjWinRateGauge
 * 24 TjEquityCurve         25 TjDrawdownChart       26 TjCandlestickChart
 * 27 TjScatterPlot         28 TjWaterfallChart      29 TjFunnelChart
 * 30 TjProportionalBlocks  31 TjTradeTimeline       32 TjWeekdayBars
 * 33 TjHourHeatStrip       34 TjBoxPlot             35 TjCumulativeBars
 * 36 TjDualLineChart       37 TjPercentStackedBar   38 TjScoreDots
 * 39 TjProgressSteps       40 TjLabeledSlider       41 TjToggleRow
 * 42 TjFilterChipRow       43 TjDropdownSelector    44 TjSectionHeader
 * 45 TjInfoBanner          46 TjChartErrorState     47 TjLoadingOverlay
 * 48 TjSymbolAvatar        49 TjKeyValueRow         50 TjChartTooltipCard
 *
 * 约定：空数据一律安全降级（不崩溃）；正值默认盈利绿、负值亏损红，
 * 与 [TradeColors] 一致；数值格式化可由调用方注入。
 */

// ---------- 数据模型 ----------

/** 带标签的单值数据点（柱状 / 折线 / 面积等通用）。 */
data class TjPoint(val label: String, val value: Double)

/** 环形 / 占比类切片；color 为 null 时按调色板轮换。 */
data class TjSlice(val label: String, val value: Double, val color: Color? = null)

/** K 线单根蜡烛。 */
data class TjCandle(
    val label: String,
    val open: Double,
    val high: Double,
    val low: Double,
    val close: Double
)

/** 散点图数据点。 */
data class TjScatterPoint(val x: Double, val y: Double, val label: String = "")

/** 默认分类调色板（深色主题下可读）。 */
val TjPalette: List<Color> = listOf(
    TradeColors.Profit, TradeColors.Accent, TradeColors.Amber,
    TradeColors.Loss, Color(0xFFA78BFA), Color(0xFF2DD4BF),
    Color(0xFFF472B6), Color(0xFF94A3B8)
)

private fun tjColor(index: Int): Color = TjPalette[((index % TjPalette.size) + TjPalette.size) % TjPalette.size]

private fun signedColor(value: Double, positive: Color, negative: Color, flat: Color): Color =
    when {
        value > 0.0 -> positive
        value < 0.0 -> negative
        else -> flat
    }

/** 紧凑数值格式：1234 -> 1.2k，1234567 -> 1.2M。 */
fun tjCompact(value: Double): String {
    val a = abs(value)
    val sign = if (value < 0) "-" else ""
    return when {
        a >= 1_000_000.0 -> "$sign${trim1(a / 1_000_000.0)}M"
        a >= 1_000.0 -> "$sign${trim1(a / 1_000.0)}k"
        a >= 100.0 -> "$sign${a.toInt()}"
        a == 0.0 -> "0"
        else -> "$sign${trim1(a)}"
    }
}

private fun trim1(v: Double): String {
    val s = String.format(java.util.Locale.US, "%.1f", v)
    return if (s.endsWith(".0")) s.dropLast(2) else s
}

// ---------- 01 柱状图（正负双向） ----------

@Composable
fun TjBarChart(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp,
    positiveColor: Color = TradeColors.Profit,
    negativeColor: Color = TradeColors.Loss,
    showLabels: Boolean = true,
    showValues: Boolean = false,
    valueFormatter: (Double) -> String = ::tjCompact,
    onBarClick: ((TjPoint) -> Unit)? = null
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val maxAbs = max(1e-9, points.maxOf { abs(it.value) })
    val axisColor = MaterialTheme.colorScheme.outlineVariant
    Column(modifier = modifier.semantics { contentDescription = "柱状图，共 ${points.size} 项" }) {
        Row(
            modifier = Modifier.fillMaxWidth().height(height),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            points.forEach { point ->
                val fraction = (abs(point.value) / maxAbs).toFloat().coerceIn(0f, 1f)
                val color = signedColor(point.value, positiveColor, negativeColor, TradeColors.Flat)
                Column(
                    modifier = Modifier.weight(1f).fillMaxSize()
                        .then(if (onBarClick != null) Modifier.clickable { onBarClick(point) } else Modifier),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    if (showValues) {
                        Text(
                            valueFormatter(point.value),
                            style = MaterialTheme.typography.labelSmall,
                            color = color, maxLines = 1
                        )
                    }
                    Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                        // 零轴
                        Box(
                            Modifier.align(Alignment.Center).fillMaxWidth().height(1.dp)
                                .background(axisColor)
                        )
                        val barHeight = (height.value * 0.42f * fraction).dp
                        Box(
                            Modifier.align(
                                if (point.value >= 0) Alignment.BottomCenter else Alignment.TopCenter
                            ).offset(y = if (point.value >= 0) (-height.value * 0.08f).dp else (height.value * 0.08f).dp)
                                .width(14.dp).height(maxOf(barHeight, 2.dp))
                                .clip(RoundedCornerShape(3.dp)).background(color)
                        )
                    }
                    if (showLabels) {
                        Text(
                            point.label, style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center
                        )
                    }
                }
            }
        }
    }
}

// ---------- 02 横向条形图 ----------

@Composable
fun TjHorizontalBarChart(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    positiveColor: Color = TradeColors.Profit,
    negativeColor: Color = TradeColors.Loss,
    valueFormatter: (Double) -> String = ::tjCompact,
    onBarClick: ((TjPoint) -> Unit)? = null
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier)
        return
    }
    val maxAbs = max(1e-9, points.maxOf { abs(it.value) })
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        points.forEach { point ->
            val fraction by animateFloatAsState(
                targetValue = (abs(point.value) / maxAbs).toFloat().coerceIn(0f, 1f),
                animationSpec = tween(450), label = "hbar"
            )
            val color = signedColor(point.value, positiveColor, negativeColor, TradeColors.Flat)
            Row(
                modifier = Modifier.fillMaxWidth()
                    .then(if (onBarClick != null) Modifier.clickable { onBarClick(point) } else Modifier),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    point.label, modifier = Modifier.width(72.dp),
                    style = MaterialTheme.typography.bodySmall, maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Box(
                    Modifier.weight(1f).height(14.dp).clip(RoundedCornerShape(7.dp))
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                ) {
                    Box(
                        Modifier.fillMaxWidth(fraction).height(14.dp)
                            .clip(RoundedCornerShape(7.dp)).background(color)
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    valueFormatter(point.value), modifier = Modifier.width(56.dp),
                    style = MaterialTheme.typography.bodySmall, color = color,
                    textAlign = TextAlign.End, maxLines = 1
                )
            }
        }
    }
}

// ---------- 03 折线图 ----------

@Composable
fun TjLineChart(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp,
    lineColor: Color = TradeColors.Accent,
    showDots: Boolean = true,
    showGrid: Boolean = true,
    showLabels: Boolean = true
) {
    TjLineAreaCore(points, modifier, height, lineColor, fill = false, showDots, showGrid, showLabels)
}

// ---------- 04 面积图 ----------

@Composable
fun TjAreaChart(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp,
    lineColor: Color = TradeColors.Profit,
    showDots: Boolean = false,
    showGrid: Boolean = true,
    showLabels: Boolean = true
) {
    TjLineAreaCore(points, modifier, height, lineColor, fill = true, showDots, showGrid, showLabels)
}

@Composable
private fun TjLineAreaCore(
    points: List<TjPoint>,
    modifier: Modifier,
    height: Dp,
    lineColor: Color,
    fill: Boolean,
    showDots: Boolean,
    showGrid: Boolean,
    showLabels: Boolean
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val gridColor = MaterialTheme.colorScheme.outlineVariant
    Column(modifier = modifier) {
        Canvas(Modifier.fillMaxWidth().height(height)) {
            val values = points.map { it.value }
            var lo = values.min()
            var hi = values.max()
            if (hi - lo < 1e-9) { hi += 1.0; lo -= 1.0 }
            val pad = (hi - lo) * 0.08
            hi += pad; lo -= pad
            fun xAt(i: Int): Float =
                if (points.size == 1) size.width / 2f
                else size.width * i / (points.size - 1).toFloat()
            fun yAt(v: Double): Float =
                size.height * (1f - ((v - lo) / (hi - lo)).toFloat())
            if (showGrid) {
                repeat(4) { g ->
                    val y = size.height * g / 3f
                    drawLine(gridColor, Offset(0f, y), Offset(size.width, y), strokeWidth = 1f)
                }
                if (lo < 0.0 && hi > 0.0) {
                    drawLine(gridColor, Offset(0f, yAt(0.0)), Offset(size.width, yAt(0.0)), strokeWidth = 1.5f)
                }
            }
            val path = Path()
            points.forEachIndexed { i, p ->
                val x = xAt(i); val y = yAt(p.value)
                if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            if (fill) {
                val area = Path().apply {
                    addPath(path)
                    lineTo(xAt(points.lastIndex), size.height)
                    lineTo(xAt(0), size.height)
                    close()
                }
                drawPath(
                    area,
                    brush = Brush.verticalGradient(
                        listOf(lineColor.copy(alpha = 0.35f), lineColor.copy(alpha = 0.02f))
                    )
                )
            }
            drawPath(path, lineColor, style = Stroke(width = 2.5f, cap = StrokeCap.Round))
            if (showDots) {
                points.forEachIndexed { i, p ->
                    drawCircle(lineColor, radius = 3.5f, center = Offset(xAt(i), yAt(p.value)))
                }
            }
        }
        if (showLabels && points.size > 1) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(points.first().label, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                Text(points.last().label, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
            }
        }
    }
}

// ---------- 05 环形图 ----------

@Composable
fun TjDonutChart(
    slices: List<TjSlice>,
    modifier: Modifier = Modifier,
    size: Dp = 160.dp,
    strokeWidth: Dp = 22.dp,
    centerTitle: String = "",
    centerSubtitle: String = "",
    showLegend: Boolean = true
) {
    val total = slices.sumOf { max(0.0, it.value) }
    if (slices.isEmpty() || total <= 0.0) {
        TjChartEmptyState(modifier = modifier.height(size))
        return
    }
    Row(modifier = modifier, verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(size), contentAlignment = Alignment.Center) {
            Canvas(Modifier.fillMaxSize()) {
                val stroke = strokeWidth.toPx()
                val arcSize = Size(this.size.width - stroke, this.size.height - stroke)
                val topLeft = Offset(stroke / 2f, stroke / 2f)
                var start = -90f
                slices.forEachIndexed { i, slice ->
                    val sweep = (max(0.0, slice.value) / total * 360.0).toFloat()
                    if (sweep > 0f) {
                        drawArc(
                            color = slice.color ?: tjColor(i),
                            startAngle = start, sweepAngle = sweep - 1.5f,
                            useCenter = false, topLeft = topLeft, size = arcSize,
                            style = Stroke(width = stroke, cap = StrokeCap.Butt)
                        )
                    }
                    start += sweep
                }
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                if (centerTitle.isNotEmpty()) {
                    Text(centerTitle, style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold, maxLines = 1)
                }
                if (centerSubtitle.isNotEmpty()) {
                    Text(centerSubtitle, style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                }
            }
        }
        if (showLegend) {
            Spacer(Modifier.width(16.dp))
            TjChartLegend(
                items = slices.mapIndexed { i, s ->
                    TjSlice(
                        "${s.label} ${(max(0.0, s.value) / total * 100).toInt()}%",
                        s.value, s.color ?: tjColor(i)
                    )
                },
                modifier = Modifier.weight(1f)
            )
        }
    }
}

// ---------- 06 堆叠柱状图 ----------

/** 每组 [TjPoint] 的 label 为组名，value 为该组总量占位不用；实际分段由 [segments] 提供。 */
@Composable
fun TjStackedBarChart(
    groups: List<Pair<String, List<Double>>>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp,
    colors: List<Color> = TjPalette
) {
    if (groups.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val maxTotal = max(1e-9, groups.maxOf { (_, segs) -> segs.sumOf { max(0.0, it) } })
    Row(
        modifier = modifier.fillMaxWidth().height(height),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.Bottom
    ) {
        groups.forEach { (label, segments) ->
            Column(
                Modifier.weight(1f).fillMaxSize(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Bottom
            ) {
                Column(
                    Modifier.width(20.dp).clip(RoundedCornerShape(4.dp)),
                    verticalArrangement = Arrangement.Bottom
                ) {
                    segments.asReversed().forEachIndexed { revIdx, seg ->
                        val idx = segments.lastIndex - revIdx
                        val h = (height.value * 0.82f * (max(0.0, seg) / maxTotal).toFloat()).dp
                        if (h > 0.dp) {
                            Box(
                                Modifier.fillMaxWidth().height(h)
                                    .background(colors[idx % colors.size])
                            )
                        }
                    }
                }
                Spacer(Modifier.height(4.dp))
                Text(label, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

// ---------- 07 热力日历 ----------

/**
 * 按周分列的热力日历：[values] 顺序填充，每列 7 天（周一在上）。
 * 正绿负红，颜色深浅按绝对值占最大值的比例。
 */
@Composable
fun TjHeatmapCalendar(
    values: List<Double>,
    modifier: Modifier = Modifier,
    cellSize: Dp = 14.dp,
    cellGap: Dp = 3.dp,
    onCellClick: ((Int, Double) -> Unit)? = null
) {
    if (values.isEmpty()) {
        TjChartEmptyState(modifier = modifier)
        return
    }
    val maxAbs = max(1e-9, values.maxOf { abs(it) })
    val emptyColor = MaterialTheme.colorScheme.surfaceVariant
    val weeks = (values.size + 6) / 7
    Row(
        modifier = modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(cellGap)
    ) {
        repeat(weeks) { week ->
            Column(verticalArrangement = Arrangement.spacedBy(cellGap)) {
                repeat(7) { day ->
                    val index = week * 7 + day
                    if (index < values.size) {
                        val v = values[index]
                        val alpha = 0.18f + 0.82f * (abs(v) / maxAbs).toFloat()
                        val color = when {
                            v > 0.0 -> TradeColors.Profit.copy(alpha = alpha)
                            v < 0.0 -> TradeColors.Loss.copy(alpha = alpha)
                            else -> emptyColor
                        }
                        Box(
                            Modifier.size(cellSize).clip(RoundedCornerShape(3.dp))
                                .background(color)
                                .then(
                                    if (onCellClick != null)
                                        Modifier.clickable { onCellClick(index, v) } else Modifier
                                )
                        )
                    } else {
                        Spacer(Modifier.size(cellSize))
                    }
                }
            }
        }
    }
}

// ---------- 08 分布直方图 ----------

@Composable
fun TjHistogram(
    values: List<Double>,
    modifier: Modifier = Modifier,
    bins: Int = 12,
    height: Dp = 140.dp,
    barColor: Color = TradeColors.Accent,
    valueFormatter: (Double) -> String = ::tjCompact
) {
    if (values.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val safeBins = bins.coerceIn(1, 60)
    val lo = values.min()
    val hi = values.max()
    val span = if (hi - lo < 1e-9) 1.0 else hi - lo
    val counts = remember(values, safeBins) {
        val c = IntArray(safeBins)
        values.forEach { v ->
            val idx = (((v - lo) / span) * safeBins).toInt().coerceIn(0, safeBins - 1)
            c[idx]++
        }
        c.toList()
    }
    val maxCount = max(1, counts.max())
    Column(modifier = modifier) {
        Row(
            Modifier.fillMaxWidth().height(height),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            verticalAlignment = Alignment.Bottom
        ) {
            counts.forEach { count ->
                val h = (height.value * 0.92f * count / maxCount).dp
                Box(
                    Modifier.weight(1f).height(maxOf(h, 2.dp))
                        .clip(RoundedCornerShape(topStart = 3.dp, topEnd = 3.dp))
                        .background(if (count == 0) MaterialTheme.colorScheme.surfaceVariant else barColor)
                )
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(valueFormatter(lo), style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text("n=${values.size}", style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(valueFormatter(hi), style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

// ---------- 09 雷达图（多边形） ----------

/** [points] value 建议归一到 0..[maxValue]，至少 3 个维度。 */
@Composable
fun TjRadarChart(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    size: Dp = 200.dp,
    maxValue: Double = 100.0,
    fillColor: Color = TradeColors.Accent
) {
    if (points.size < 3) {
        TjChartEmptyState(modifier = modifier.height(size), message = "至少需要 3 个维度")
        return
    }
    val gridColor = MaterialTheme.colorScheme.outlineVariant
    Column(modifier = modifier, horizontalAlignment = Alignment.CenterHorizontally) {
        Canvas(Modifier.size(size)) {
            val cx = this.size.width / 2f
            val cy = this.size.height / 2f
            val radius = min(cx, cy) * 0.88f
            fun vertex(i: Int, fraction: Float): Offset {
                val angle = -PI / 2 + 2 * PI * i / points.size
                return Offset(
                    cx + (radius * fraction * cos(angle)).toFloat(),
                    cy + (radius * fraction * sin(angle)).toFloat()
                )
            }
            // 网格环 + 辐条
            listOf(0.33f, 0.66f, 1f).forEach { ring ->
                val ringPath = Path()
                points.indices.forEach { i ->
                    val p = vertex(i, ring)
                    if (i == 0) ringPath.moveTo(p.x, p.y) else ringPath.lineTo(p.x, p.y)
                }
                ringPath.close()
                drawPath(ringPath, gridColor, style = Stroke(width = 1f))
            }
            points.indices.forEach { i ->
                drawLine(gridColor, Offset(cx, cy), vertex(i, 1f), strokeWidth = 1f)
            }
            // 数据多边形
            val dataPath = Path()
            points.forEachIndexed { i, point ->
                val f = (point.value / max(1e-9, maxValue)).toFloat().coerceIn(0f, 1f)
                val p = vertex(i, f)
                if (i == 0) dataPath.moveTo(p.x, p.y) else dataPath.lineTo(p.x, p.y)
            }
            dataPath.close()
            drawPath(dataPath, fillColor.copy(alpha = 0.28f))
            drawPath(dataPath, fillColor, style = Stroke(width = 2f))
            points.forEachIndexed { i, point ->
                val f = (point.value / max(1e-9, maxValue)).toFloat().coerceIn(0f, 1f)
                drawCircle(fillColor, radius = 3f, center = vertex(i, f))
            }
        }
        Spacer(Modifier.height(6.dp))
        TjChartLegend(
            items = points.map { TjSlice("${it.label} ${tjCompact(it.value)}", it.value, fillColor) },
            horizontal = true
        )
    }
}

// ---------- 10 进度环 ----------

@Composable
fun TjProgressRing(
    progress: Float,
    modifier: Modifier = Modifier,
    size: Dp = 96.dp,
    strokeWidth: Dp = 10.dp,
    color: Color = TradeColors.Profit,
    label: String = "",
    subLabel: String = ""
) {
    val animated by animateFloatAsState(
        progress.coerceIn(0f, 1f), animationSpec = tween(600), label = "ring"
    )
    val trackColor = MaterialTheme.colorScheme.surfaceVariant
    Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize()) {
            val stroke = strokeWidth.toPx()
            val arcSize = Size(this.size.width - stroke, this.size.height - stroke)
            val topLeft = Offset(stroke / 2f, stroke / 2f)
            drawArc(trackColor, -90f, 360f, false, topLeft, arcSize, style = Stroke(stroke))
            drawArc(
                color, -90f, 360f * animated, false, topLeft, arcSize,
                style = Stroke(stroke, cap = StrokeCap.Round)
            )
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                label.ifEmpty { "${(progress.coerceIn(0f, 1f) * 100).toInt()}%" },
                style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold
            )
            if (subLabel.isNotEmpty()) {
                Text(subLabel, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

// ---------- 11 迷你 sparkline ----------

@Composable
fun TjSparkline(
    values: List<Double>,
    modifier: Modifier = Modifier,
    width: Dp = 72.dp,
    height: Dp = 28.dp,
    color: Color? = null,
    showEndDot: Boolean = true,
    filled: Boolean = true
) {
    val lineColor = color ?: if (values.size >= 2 && values.last() < values.first())
        TradeColors.Loss else TradeColors.Profit
    Canvas(modifier = modifier.size(width, height)) {
        if (values.size < 2) {
            drawLine(
                lineColor, Offset(0f, size.height / 2f),
                Offset(size.width, size.height / 2f), strokeWidth = 2f
            )
            return@Canvas
        }
        var lo = values.min(); var hi = values.max()
        if (hi - lo < 1e-9) { hi += 1.0; lo -= 1.0 }
        fun xAt(i: Int) = size.width * i / (values.size - 1).toFloat()
        fun yAt(v: Double) = size.height * (1f - ((v - lo) / (hi - lo)).toFloat())
        val path = Path()
        values.forEachIndexed { i, v ->
            if (i == 0) path.moveTo(xAt(i), yAt(v)) else path.lineTo(xAt(i), yAt(v))
        }
        if (filled) {
            val area = Path().apply {
                addPath(path)
                lineTo(xAt(values.lastIndex), size.height)
                lineTo(xAt(0), size.height)
                close()
            }
            drawPath(area, lineColor.copy(alpha = 0.18f))
        }
        drawPath(path, lineColor, style = Stroke(width = 2f, cap = StrokeCap.Round))
        if (showEndDot) {
            drawCircle(lineColor, radius = 3f, center = Offset(xAt(values.lastIndex), yAt(values.last())))
        }
    }
}

// ---------- 12 图例 ----------

@Composable
fun TjChartLegend(
    items: List<TjSlice>,
    modifier: Modifier = Modifier,
    horizontal: Boolean = false
) {
    if (horizontal) {
        Row(
            modifier = modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            items.forEachIndexed { i, item -> TjLegendItem(item, item.color ?: tjColor(i)) }
        }
    } else {
        Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            items.forEachIndexed { i, item -> TjLegendItem(item, item.color ?: tjColor(i)) }
        }
    }
}

@Composable
private fun TjLegendItem(item: TjSlice, color: Color) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(10.dp).clip(RoundedCornerShape(3.dp)).background(color))
        Spacer(Modifier.width(6.dp))
        Text(item.label, style = MaterialTheme.typography.bodySmall, maxLines = 1,
            overflow = TextOverflow.Ellipsis)
    }
}

// ---------- 13 空状态 ----------

@Composable
fun TjChartEmptyState(
    modifier: Modifier = Modifier,
    message: String = "暂无数据",
    hint: String = "",
    actionLabel: String = "",
    onAction: (() -> Unit)? = null
) {
    Column(
        modifier = modifier.fillMaxWidth().padding(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Icon(
            Icons.Filled.ShowChart, contentDescription = null,
            modifier = Modifier.size(36.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f)
        )
        Spacer(Modifier.height(8.dp))
        Text(message, style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        if (hint.isNotEmpty()) {
            Spacer(Modifier.height(4.dp))
            Text(hint, style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                textAlign = TextAlign.Center)
        }
        if (actionLabel.isNotEmpty() && onAction != null) {
            Spacer(Modifier.height(8.dp))
            TextButton(onClick = onAction) { Text(actionLabel) }
        }
    }
}

// ---------- 14 骨架屏（图表卡片占位） ----------

@Composable
fun TjSkeletonChart(
    modifier: Modifier = Modifier,
    showTitle: Boolean = true,
    bars: Int = 7
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (showTitle) {
                TjShimmerBox(Modifier.fillMaxWidth(0.45f).height(18.dp))
                TjShimmerBox(Modifier.fillMaxWidth(0.7f).height(14.dp))
            }
            Row(
                Modifier.fillMaxWidth().height(120.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.Bottom
            ) {
                val heights = listOf(0.45f, 0.75f, 0.55f, 0.95f, 0.65f, 0.85f, 0.5f, 0.7f)
                repeat(bars.coerceIn(1, 16)) { i ->
                    TjShimmerBox(
                        Modifier.weight(1f).height((120f * heights[i % heights.size]).dp)
                    )
                }
            }
            TjShimmerBox(Modifier.fillMaxWidth().height(12.dp))
        }
    }
}

// ---------- 15 shimmer 微光块 ----------

@Composable
fun TjShimmerBox(modifier: Modifier = Modifier, cornerRadius: Dp = 8.dp) {
    val transition = rememberInfiniteTransition(label = "shimmer")
    val offset by transition.animateFloat(
        initialValue = -1f, targetValue = 2f,
        animationSpec = infiniteRepeatable(tween(1200, easing = LinearEasing), RepeatMode.Restart),
        label = "shimmerOffset"
    )
    val base = MaterialTheme.colorScheme.surfaceVariant
    val highlight = MaterialTheme.colorScheme.surfaceContainerHighest
    Box(
        modifier.clip(RoundedCornerShape(cornerRadius)).background(
            Brush.horizontalGradient(
                colors = listOf(base, highlight, base),
                startX = offset * 300f, endX = offset * 300f + 300f
            )
        )
    )
}

// ---------- 16 状态徽章 ----------

enum class TjBadgeTone { Profit, Loss, Neutral, Warning, Info }

@Composable
fun TjStatusBadge(
    text: String,
    modifier: Modifier = Modifier,
    tone: TjBadgeTone = TjBadgeTone.Neutral,
    showDot: Boolean = true
) {
    val color = when (tone) {
        TjBadgeTone.Profit -> TradeColors.Profit
        TjBadgeTone.Loss -> TradeColors.Loss
        TjBadgeTone.Warning -> TradeColors.Amber
        TjBadgeTone.Info -> TradeColors.Accent
        TjBadgeTone.Neutral -> TradeColors.Flat
    }
    Surface(
        modifier = modifier, shape = RoundedCornerShape(50),
        color = color.copy(alpha = 0.16f),
        border = BorderStroke(1.dp, color.copy(alpha = 0.45f))
    ) {
        Row(
            Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (showDot) {
                Box(Modifier.size(6.dp).clip(CircleShape).background(color))
                Spacer(Modifier.width(5.dp))
            }
            Text(text, style = MaterialTheme.typography.labelSmall,
                color = color, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
    }
}

// ---------- 17 标签 ----------

@Composable
fun TjTagChip(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = TradeColors.Accent,
    selected: Boolean = false,
    onClick: (() -> Unit)? = null,
    onRemove: (() -> Unit)? = null
) {
    Surface(
        modifier = modifier.then(if (onClick != null) Modifier.clickable { onClick() } else Modifier),
        shape = RoundedCornerShape(8.dp),
        color = if (selected) color.copy(alpha = 0.28f) else color.copy(alpha = 0.12f),
        border = BorderStroke(1.dp, color.copy(alpha = if (selected) 0.8f else 0.35f))
    ) {
        Row(
            Modifier.padding(start = 8.dp, end = if (onRemove != null) 2.dp else 8.dp,
                top = 3.dp, bottom = 3.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(text, style = MaterialTheme.typography.labelSmall, color = color, maxLines = 1)
            if (onRemove != null) {
                IconButton(onClick = onRemove, modifier = Modifier.size(18.dp)) {
                    Icon(Icons.Filled.Close, contentDescription = "移除 $text",
                        modifier = Modifier.size(12.dp), tint = color)
                }
            }
        }
    }
}

// ---------- 18 分段控件 ----------

@Composable
fun TjSegmentedControl(
    options: List<String>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier
) {
    if (options.isEmpty()) return
    Row(
        modifier = modifier.clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(12.dp))
            .padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp)
    ) {
        options.forEachIndexed { i, option ->
            val selected = i == selectedIndex
            Box(
                Modifier.weight(1f).clip(RoundedCornerShape(9.dp))
                    .background(if (selected) MaterialTheme.colorScheme.primary else Color.Transparent)
                    .clickable { onSelect(i) }
                    .padding(vertical = 8.dp, horizontal = 6.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    option, style = MaterialTheme.typography.labelLarge, maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = if (selected) MaterialTheme.colorScheme.onPrimary
                    else MaterialTheme.colorScheme.onSurfaceVariant,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
                )
            }
        }
    }
}

// ---------- 19 搜索框 ----------

@Composable
fun TjSearchBox(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = "搜索品种 / 标签 / 备注",
    onSearch: (() -> Unit)? = null
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier.fillMaxWidth(),
        placeholder = { Text(placeholder, maxLines = 1) },
        leadingIcon = { Icon(Icons.Filled.Search, contentDescription = "搜索") },
        trailingIcon = if (value.isNotEmpty()) {
            {
                IconButton(onClick = { onValueChange("") }) {
                    Icon(Icons.Filled.Close, contentDescription = "清空搜索")
                }
            }
        } else null,
        singleLine = true,
        shape = RoundedCornerShape(14.dp),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { onSearch?.invoke() })
    )
}

// ---------- 20 下拉刷新指示器 ----------

/**
 * 下拉刷新视觉指示：[pullFraction] 0..1 为下拉进度，[refreshing] 时转圈。
 * 手势本身由调用方（如 PullToRefreshBox / 自定义 overscroll）驱动。
 */
@Composable
fun TjPullRefreshIndicator(
    refreshing: Boolean,
    pullFraction: Float = 0f,
    modifier: Modifier = Modifier
) {
    val rotation by animateFloatAsState(
        if (refreshing) 0f else pullFraction.coerceIn(0f, 1f) * 270f,
        animationSpec = tween(150), label = "pullRotate"
    )
    val visible = refreshing || pullFraction > 0.02f
    Box(
        modifier = modifier.fillMaxWidth()
            .height(if (visible) 44.dp else 0.dp)
            .alpha(if (visible) 1f else 0f),
        contentAlignment = Alignment.Center
    ) {
        Surface(
            shape = CircleShape,
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
            shadowElevation = 3.dp
        ) {
            Box(Modifier.size(34.dp), contentAlignment = Alignment.Center) {
                if (refreshing) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    Icon(
                        Icons.Filled.Refresh,
                        contentDescription = if (pullFraction >= 1f) "松手刷新" else "下拉刷新",
                        modifier = Modifier.size(18.dp).rotate(rotation),
                        tint = MaterialTheme.colorScheme.primary
                    )
                }
            }
        }
    }
}

// ---------- 21 指标卡 ----------

@Composable
fun TjMetricCard(
    title: String,
    value: String,
    modifier: Modifier = Modifier,
    subtitle: String = "",
    delta: Double? = null,
    sparkValues: List<Double> = emptyList(),
    valueColor: Color = MaterialTheme.colorScheme.onSurface,
    onClick: (() -> Unit)? = null
) {
    Card(
        modifier = modifier.then(if (onClick != null) Modifier.clickable { onClick() } else Modifier),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(title, style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (delta != null) TjDeltaBadge(delta)
            }
            Text(value, style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold, color = valueColor, maxLines = 1)
            if (subtitle.isNotEmpty()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)
            }
            if (sparkValues.size >= 2) {
                TjSparkline(sparkValues, modifier = Modifier.fillMaxWidth(), width = 160.dp)
            }
        }
    }
}

// ---------- 22 涨跌徽章 ----------

@Composable
fun TjDeltaBadge(
    deltaPercent: Double,
    modifier: Modifier = Modifier,
    digits: Int = 2
) {
    val color = signedColor(deltaPercent, TradeColors.Profit, TradeColors.Loss, TradeColors.Flat)
    val sign = if (deltaPercent > 0) "+" else ""
    Surface(
        modifier = modifier, shape = RoundedCornerShape(50),
        color = color.copy(alpha = 0.15f)
    ) {
        Row(
            Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                if (deltaPercent < 0) Icons.Filled.TrendingDown else Icons.Filled.TrendingUp,
                contentDescription = null, modifier = Modifier.size(13.dp), tint = color
            )
            Spacer(Modifier.width(3.dp))
            Text(
                "$sign${String.format(java.util.Locale.US, "%.${digits}f", deltaPercent)}%",
                style = MaterialTheme.typography.labelSmall, color = color,
                fontWeight = FontWeight.SemiBold, maxLines = 1
            )
        }
    }
}

// ---------- 23 胜率半圆仪表 ----------

@Composable
fun TjWinRateGauge(
    winRate: Float,
    modifier: Modifier = Modifier,
    size: Dp = 180.dp,
    label: String = "胜率"
) {
    val animated by animateFloatAsState(winRate.coerceIn(0f, 1f), tween(700), label = "gauge")
    val trackColor = MaterialTheme.colorScheme.surfaceVariant
    val color = when {
        winRate >= 0.55f -> TradeColors.Profit
        winRate >= 0.45f -> TradeColors.Amber
        else -> TradeColors.Loss
    }
    Box(
        modifier = modifier.width(size).height(size * 0.62f),
        contentAlignment = Alignment.BottomCenter
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val stroke = 16.dp.toPx()
            val arcSize = Size(this.size.width - stroke, (this.size.width - stroke))
            val topLeft = Offset(stroke / 2f, stroke / 2f)
            drawArc(trackColor, 180f, 180f, false, topLeft, arcSize,
                style = Stroke(stroke, cap = StrokeCap.Round))
            drawArc(color, 180f, 180f * animated, false, topLeft, arcSize,
                style = Stroke(stroke, cap = StrokeCap.Round))
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text("${(winRate.coerceIn(0f, 1f) * 100).toInt()}%",
                style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
            Text(label, style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

// ---------- 24 资金曲线（带高低标注） ----------

@Composable
fun TjEquityCurve(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 180.dp,
    valueFormatter: (Double) -> String = ::tjCompact
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val rising = points.last().value >= points.first().value
    val color = if (rising) TradeColors.Profit else TradeColors.Loss
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("最高 ${valueFormatter(points.maxOf { it.value })}",
                style = MaterialTheme.typography.labelSmall, color = TradeColors.Profit)
            Text("最低 ${valueFormatter(points.minOf { it.value })}",
                style = MaterialTheme.typography.labelSmall, color = TradeColors.Loss)
            Text("最新 ${valueFormatter(points.last().value)}",
                style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
        }
        TjAreaChart(points, height = height, lineColor = color, showDots = points.size <= 30)
    }
}

// ---------- 25 回撤图 ----------

/** [drawdowns] 应为 <= 0 的回撤序列（正值会被取负处理）。 */
@Composable
fun TjDrawdownChart(
    drawdowns: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 120.dp,
    valueFormatter: (Double) -> String = { "${trim1(it)}%" }
) {
    if (drawdowns.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val normalized = drawdowns.map { TjPoint(it.label, -abs(it.value)) }
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            "最大回撤 ${valueFormatter(normalized.minOf { it.value })}",
            style = MaterialTheme.typography.labelSmall, color = TradeColors.Loss
        )
        TjAreaChart(normalized, height = height, lineColor = TradeColors.Loss)
    }
}

// ---------- 26 K 线迷你图 ----------

@Composable
fun TjCandlestickChart(
    candles: List<TjCandle>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp
) {
    if (candles.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val gridColor = MaterialTheme.colorScheme.outlineVariant
    Canvas(modifier = modifier.fillMaxWidth().height(height)) {
        var lo = candles.minOf { it.low }
        var hi = candles.maxOf { it.high }
        if (hi - lo < 1e-9) { hi += 1.0; lo -= 1.0 }
        fun yAt(v: Double) = size.height * (1f - ((v - lo) / (hi - lo)).toFloat())
        repeat(4) { g ->
            val y = size.height * g / 3f
            drawLine(gridColor, Offset(0f, y), Offset(size.width, y), strokeWidth = 1f)
        }
        val slot = size.width / candles.size
        val bodyWidth = max(2f, slot * 0.6f)
        candles.forEachIndexed { i, candle ->
            val cx = slot * i + slot / 2f
            val up = candle.close >= candle.open
            val color = if (up) TradeColors.Profit else TradeColors.Loss
            drawLine(color, Offset(cx, yAt(candle.high)), Offset(cx, yAt(candle.low)), strokeWidth = 1.5f)
            val top = yAt(max(candle.open, candle.close))
            val bottom = yAt(min(candle.open, candle.close))
            drawRoundRect(
                color = color,
                topLeft = Offset(cx - bodyWidth / 2f, top),
                size = Size(bodyWidth, max(2f, bottom - top)),
                cornerRadius = CornerRadius(1.5f, 1.5f)
            )
        }
    }
}

// ---------- 27 散点图 ----------

@Composable
fun TjScatterPlot(
    points: List<TjScatterPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 180.dp,
    xLabel: String = "",
    yLabel: String = ""
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val gridColor = MaterialTheme.colorScheme.outlineVariant
    Column(modifier = modifier) {
        if (yLabel.isNotEmpty()) {
            Text(yLabel, style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Canvas(Modifier.fillMaxWidth().height(height)) {
            var xLo = min(0.0, points.minOf { it.x }); var xHi = max(0.0, points.maxOf { it.x })
            var yLo = min(0.0, points.minOf { it.y }); var yHi = max(0.0, points.maxOf { it.y })
            if (xHi - xLo < 1e-9) { xHi += 1.0; xLo -= 1.0 }
            if (yHi - yLo < 1e-9) { yHi += 1.0; yLo -= 1.0 }
            fun xAt(v: Double) = size.width * ((v - xLo) / (xHi - xLo)).toFloat()
            fun yAt(v: Double) = size.height * (1f - ((v - yLo) / (yHi - yLo)).toFloat())
            drawLine(gridColor, Offset(xAt(0.0), 0f), Offset(xAt(0.0), size.height), strokeWidth = 1f)
            drawLine(gridColor, Offset(0f, yAt(0.0)), Offset(size.width, yAt(0.0)), strokeWidth = 1f)
            points.forEach { p ->
                val color = signedColor(p.y, TradeColors.Profit, TradeColors.Loss, TradeColors.Flat)
                drawCircle(color.copy(alpha = 0.75f), radius = 4.5f, center = Offset(xAt(p.x), yAt(p.y)))
            }
        }
        if (xLabel.isNotEmpty()) {
            Text(xLabel, style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.align(Alignment.End))
        }
    }
}

// ---------- 28 瀑布图 ----------

@Composable
fun TjWaterfallChart(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp,
    showLabels: Boolean = true
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    // 累计区间 [start, end]
    val spans = remember(points) {
        var acc = 0.0
        points.map { p -> val s = acc; acc += p.value; s to acc }
    }
    val lo = min(0.0, spans.minOf { min(it.first, it.second) })
    val hi = max(0.0, spans.maxOf { max(it.first, it.second) })
    val span = if (hi - lo < 1e-9) 1.0 else hi - lo
    Row(
        modifier = modifier.fillMaxWidth().height(height),
        horizontalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        points.forEachIndexed { i, point ->
            val (start, end) = spans[i]
            val topFrac = ((hi - max(start, end)) / span).toFloat()
            val barFrac = (abs(point.value) / span).toFloat()
            val color = signedColor(point.value, TradeColors.Profit, TradeColors.Loss, TradeColors.Flat)
            Column(Modifier.weight(1f).fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    Box(
                        Modifier.align(Alignment.TopCenter)
                            .offset(y = (height.value * 0.85f * topFrac).dp)
                            .width(16.dp)
                            .height(maxOf((height.value * 0.85f * barFrac).dp, 3.dp))
                            .clip(RoundedCornerShape(3.dp)).background(color)
                    )
                }
                if (showLabels) {
                    Text(point.label, style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

// ---------- 29 漏斗图 ----------

@Composable
fun TjFunnelChart(
    stages: List<TjPoint>,
    modifier: Modifier = Modifier,
    valueFormatter: (Double) -> String = ::tjCompact
) {
    if (stages.isEmpty()) {
        TjChartEmptyState(modifier = modifier)
        return
    }
    val maxValue = max(1e-9, stages.maxOf { it.value })
    Column(
        modifier = modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        stages.forEachIndexed { i, stage ->
            val fraction = (stage.value / maxValue).toFloat().coerceIn(0.08f, 1f)
            Box(
                Modifier.fillMaxWidth(fraction).height(36.dp)
                    .clip(RoundedCornerShape(8.dp)).background(tjColor(i).copy(alpha = 0.85f)),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    "${stage.label} ${valueFormatter(stage.value)}",
                    style = MaterialTheme.typography.labelMedium,
                    color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1
                )
            }
        }
    }
}

// ---------- 30 占比色块（treemap-lite） ----------

@Composable
fun TjProportionalBlocks(
    slices: List<TjSlice>,
    modifier: Modifier = Modifier,
    height: Dp = 96.dp,
    onSliceClick: ((TjSlice) -> Unit)? = null
) {
    val total = slices.sumOf { max(0.0, it.value) }
    if (slices.isEmpty() || total <= 0.0) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    Row(
        modifier = modifier.fillMaxWidth().height(height)
            .clip(RoundedCornerShape(12.dp)),
        horizontalArrangement = Arrangement.spacedBy(2.dp)
    ) {
        slices.forEachIndexed { i, slice ->
            val weight = (max(0.0, slice.value) / total).toFloat().coerceAtLeast(0.02f)
            Box(
                Modifier.weight(weight).fillMaxSize()
                    .background((slice.color ?: tjColor(i)).copy(alpha = 0.85f))
                    .then(if (onSliceClick != null) Modifier.clickable { onSliceClick(slice) } else Modifier)
                    .padding(6.dp),
                contentAlignment = Alignment.BottomStart
            ) {
                Column {
                    Text(slice.label, style = MaterialTheme.typography.labelSmall,
                        color = Color.White, fontWeight = FontWeight.SemiBold,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("${(max(0.0, slice.value) / total * 100).toInt()}%",
                        style = MaterialTheme.typography.labelSmall, color = Color.White)
                }
            }
        }
    }
}

// ---------- 31 交易时间线 ----------

@Composable
fun TjTradeTimeline(
    events: List<TjPoint>,
    modifier: Modifier = Modifier,
    valueFormatter: (Double) -> String = ::tjCompact
) {
    if (events.isEmpty()) {
        TjChartEmptyState(modifier = modifier)
        return
    }
    Column(modifier = modifier) {
        events.forEachIndexed { i, event ->
            val color = signedColor(event.value, TradeColors.Profit, TradeColors.Loss, TradeColors.Flat)
            Row(Modifier.fillMaxWidth()) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(Modifier.size(11.dp).clip(CircleShape).background(color)
                        .border(2.dp, MaterialTheme.colorScheme.background, CircleShape))
                    if (i < events.lastIndex) {
                        Box(Modifier.width(2.dp).height(28.dp)
                            .background(MaterialTheme.colorScheme.outlineVariant))
                    }
                }
                Spacer(Modifier.width(10.dp))
                Row(
                    Modifier.weight(1f).padding(bottom = 14.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(event.label, style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.weight(1f), maxLines = 1,
                        overflow = TextOverflow.Ellipsis)
                    Text(valueFormatter(event.value), style = MaterialTheme.typography.bodyMedium,
                        color = color, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

// ---------- 32 星期盈亏条 ----------

/** [values] 长度不足 7 时补零，超出截断；顺序周一到周日。 */
@Composable
fun TjWeekdayBars(
    values: List<Double>,
    modifier: Modifier = Modifier,
    height: Dp = 140.dp
) {
    val labels = listOf("一", "二", "三", "四", "五", "六", "日")
    val points = labels.mapIndexed { i, label -> TjPoint("周$label", values.getOrElse(i) { 0.0 }) }
    TjBarChart(points, modifier = modifier, height = height, showValues = true)
}

// ---------- 33 小时热力条（24h） ----------

@Composable
fun TjHourHeatStrip(
    values: List<Double>,
    modifier: Modifier = Modifier,
    height: Dp = 40.dp
) {
    val padded = List(24) { values.getOrElse(it) { 0.0 } }
    val maxAbs = max(1e-9, padded.maxOf { abs(it) })
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier.fillMaxWidth().height(height),
            horizontalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            padded.forEach { v ->
                val alpha = 0.15f + 0.85f * (abs(v) / maxAbs).toFloat()
                val color = when {
                    v > 0.0 -> TradeColors.Profit.copy(alpha = alpha)
                    v < 0.0 -> TradeColors.Loss.copy(alpha = alpha)
                    else -> MaterialTheme.colorScheme.surfaceVariant
                }
                Box(Modifier.weight(1f).fillMaxSize().clip(RoundedCornerShape(3.dp)).background(color))
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            listOf("0时", "6时", "12时", "18时", "23时").forEach {
                Text(it, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

// ---------- 34 箱线图 ----------

@Composable
fun TjBoxPlot(
    values: List<Double>,
    modifier: Modifier = Modifier,
    height: Dp = 72.dp,
    valueFormatter: (Double) -> String = ::tjCompact
) {
    if (values.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val sorted = remember(values) { values.sorted() }
    fun quantile(q: Double): Double {
        if (sorted.size == 1) return sorted[0]
        val pos = q * (sorted.size - 1)
        val lower = pos.toInt()
        val frac = pos - lower
        return sorted[lower] + frac * (sorted[min(lower + 1, sorted.lastIndex)] - sorted[lower])
    }
    val lo = sorted.first(); val hi = sorted.last()
    val q1 = quantile(0.25); val median = quantile(0.5); val q3 = quantile(0.75)
    val span = if (hi - lo < 1e-9) 1.0 else hi - lo
    val boxColor = TradeColors.Accent
    val whiskerColor = MaterialTheme.colorScheme.onSurfaceVariant
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Canvas(Modifier.fillMaxWidth().height(height)) {
            fun xAt(v: Double) = size.width * ((v - lo) / span).toFloat()
            val cy = size.height / 2f
            val boxH = size.height * 0.5f
            // 须
            drawLine(whiskerColor, Offset(xAt(lo), cy), Offset(xAt(q1), cy), strokeWidth = 2f)
            drawLine(whiskerColor, Offset(xAt(q3), cy), Offset(xAt(hi), cy), strokeWidth = 2f)
            drawLine(whiskerColor, Offset(xAt(lo), cy - boxH / 3f), Offset(xAt(lo), cy + boxH / 3f), strokeWidth = 2f)
            drawLine(whiskerColor, Offset(xAt(hi), cy - boxH / 3f), Offset(xAt(hi), cy + boxH / 3f), strokeWidth = 2f)
            // 箱体 + 中位数
            drawRoundRect(
                color = boxColor.copy(alpha = 0.30f),
                topLeft = Offset(xAt(q1), cy - boxH / 2f),
                size = Size(max(2f, xAt(q3) - xAt(q1)), boxH),
                cornerRadius = CornerRadius(4f, 4f)
            )
            drawRoundRect(
                color = boxColor,
                topLeft = Offset(xAt(q1), cy - boxH / 2f),
                size = Size(max(2f, xAt(q3) - xAt(q1)), boxH),
                cornerRadius = CornerRadius(4f, 4f),
                style = Stroke(width = 2f)
            )
            drawLine(TradeColors.Amber, Offset(xAt(median), cy - boxH / 2f),
                Offset(xAt(median), cy + boxH / 2f), strokeWidth = 3f)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("最小 ${valueFormatter(lo)}", style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text("中位 ${valueFormatter(median)}", style = MaterialTheme.typography.labelSmall,
                color = TradeColors.Amber)
            Text("最大 ${valueFormatter(hi)}", style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

// ---------- 35 累计柱状（累计盈亏台阶） ----------

@Composable
fun TjCumulativeBars(
    points: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 150.dp
) {
    if (points.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val cumulative = remember(points) {
        var acc = 0.0
        points.map { acc += it.value; TjPoint(it.label, acc) }
    }
    TjBarChart(cumulative, modifier = modifier, height = height)
}

// ---------- 36 双线对比图 ----------

@Composable
fun TjDualLineChart(
    primary: List<TjPoint>,
    secondary: List<TjPoint>,
    modifier: Modifier = Modifier,
    height: Dp = 160.dp,
    primaryLabel: String = "本期",
    secondaryLabel: String = "上期",
    primaryColor: Color = TradeColors.Accent,
    secondaryColor: Color = TradeColors.Flat
) {
    if (primary.isEmpty() && secondary.isEmpty()) {
        TjChartEmptyState(modifier = modifier.height(height))
        return
    }
    val gridColor = MaterialTheme.colorScheme.outlineVariant
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Canvas(Modifier.fillMaxWidth().height(height)) {
            val all = primary.map { it.value } + secondary.map { it.value }
            var lo = all.min(); var hi = all.max()
            if (hi - lo < 1e-9) { hi += 1.0; lo -= 1.0 }
            fun yAt(v: Double) = size.height * (1f - ((v - lo) / (hi - lo)).toFloat())
            repeat(4) { g ->
                val y = size.height * g / 3f
                drawLine(gridColor, Offset(0f, y), Offset(size.width, y), strokeWidth = 1f)
            }
            fun drawSeries(series: List<TjPoint>, color: Color, dashed: Boolean) {
                if (series.isEmpty()) return
                val path = Path()
                series.forEachIndexed { i, p ->
                    val x = if (series.size == 1) size.width / 2f
                    else size.width * i / (series.size - 1).toFloat()
                    if (i == 0) path.moveTo(x, yAt(p.value)) else path.lineTo(x, yAt(p.value))
                }
                drawPath(
                    path, color.copy(alpha = if (dashed) 0.7f else 1f),
                    style = Stroke(
                        width = 2.5f, cap = StrokeCap.Round,
                        pathEffect = if (dashed)
                            androidx.compose.ui.graphics.PathEffect.dashPathEffect(floatArrayOf(10f, 8f))
                        else null
                    )
                )
            }
            drawSeries(secondary, secondaryColor, dashed = true)
            drawSeries(primary, primaryColor, dashed = false)
        }
        TjChartLegend(
            items = listOf(
                TjSlice(primaryLabel, 1.0, primaryColor),
                TjSlice(secondaryLabel, 1.0, secondaryColor)
            ),
            horizontal = true
        )
    }
}

// ---------- 37 百分比堆叠条（100% 条） ----------

@Composable
fun TjPercentStackedBar(
    slices: List<TjSlice>,
    modifier: Modifier = Modifier,
    height: Dp = 18.dp,
    showLegend: Boolean = true
) {
    val total = slices.sumOf { max(0.0, it.value) }
    if (slices.isEmpty() || total <= 0.0) {
        TjChartEmptyState(modifier = modifier)
        return
    }
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth().height(height).clip(RoundedCornerShape(50)),
            horizontalArrangement = Arrangement.spacedBy(1.dp)
        ) {
            slices.forEachIndexed { i, slice ->
                val weight = (max(0.0, slice.value) / total).toFloat().coerceAtLeast(0.01f)
                Box(
                    Modifier.weight(weight).fillMaxSize()
                        .background(slice.color ?: tjColor(i))
                )
            }
        }
        if (showLegend) {
            TjChartLegend(
                items = slices.mapIndexed { i, s ->
                    TjSlice("${s.label} ${(max(0.0, s.value) / total * 100).toInt()}%",
                        s.value, s.color ?: tjColor(i))
                },
                horizontal = true
            )
        }
    }
}

// ---------- 38 评分圆点 ----------

@Composable
fun TjScoreDots(
    score: Int,
    modifier: Modifier = Modifier,
    maxScore: Int = 5,
    color: Color = TradeColors.Amber,
    dotSize: Dp = 10.dp
) {
    Row(modifier = modifier, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        repeat(maxScore.coerceAtLeast(1)) { i ->
            Box(
                Modifier.size(dotSize).clip(CircleShape)
                    .background(
                        if (i < score) color
                        else MaterialTheme.colorScheme.surfaceVariant
                    )
            )
        }
    }
}

// ---------- 39 步骤进度 ----------

@Composable
fun TjProgressSteps(
    steps: List<String>,
    currentIndex: Int,
    modifier: Modifier = Modifier
) {
    if (steps.isEmpty()) return
    Row(modifier = modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        steps.forEachIndexed { i, step ->
            val done = i < currentIndex
            val current = i == currentIndex
            val color = when {
                done || current -> MaterialTheme.colorScheme.primary
                else -> MaterialTheme.colorScheme.surfaceVariant
            }
            Column(
                Modifier.weight(1f),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Box(
                        Modifier.weight(1f).height(2.dp)
                            .background(if (i == 0) Color.Transparent else color)
                    )
                    Box(
                        Modifier.size(26.dp).clip(CircleShape).background(color),
                        contentAlignment = Alignment.Center
                    ) {
                        if (done) {
                            Icon(Icons.Filled.Check, contentDescription = "已完成",
                                modifier = Modifier.size(15.dp),
                                tint = MaterialTheme.colorScheme.onPrimary)
                        } else {
                            Text("${i + 1}", style = MaterialTheme.typography.labelSmall,
                                color = if (current) MaterialTheme.colorScheme.onPrimary
                                else MaterialTheme.colorScheme.onSurfaceVariant,
                                fontWeight = FontWeight.Bold)
                        }
                    }
                    Box(
                        Modifier.weight(1f).height(2.dp)
                            .background(if (i == steps.lastIndex) Color.Transparent else color)
                    )
                }
                Spacer(Modifier.height(4.dp))
                Text(step, style = MaterialTheme.typography.labelSmall,
                    color = if (done || current) MaterialTheme.colorScheme.onSurface
                    else MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center, maxLines = 1,
                    overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

// ---------- 40 带标签滑杆 ----------

@Composable
fun TjLabeledSlider(
    label: String,
    value: Float,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
    valueRange: ClosedFloatingPointRange<Float> = 0f..100f,
    steps: Int = 0,
    valueText: String = value.toInt().toString()
) {
    Column(modifier = modifier) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(label, style = MaterialTheme.typography.bodyMedium)
            Text(valueText, style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.primary)
        }
        Slider(
            value = value.coerceIn(valueRange.start, valueRange.endInclusive),
            onValueChange = onValueChange,
            valueRange = valueRange,
            steps = steps
        )
    }
}

// ---------- 41 开关行 ----------

@Composable
fun TjToggleRow(
    title: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String = ""
) {
    Row(
        modifier = modifier.fillMaxWidth()
            .clickable { onCheckedChange(!checked) }
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            if (subtitle.isNotEmpty()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

// ---------- 42 筛选 chip 行 ----------

@Composable
fun TjFilterChipRow(
    options: List<String>,
    selected: Set<String>,
    onToggle: (String) -> Unit,
    modifier: Modifier = Modifier,
    singleSelect: Boolean = false
) {
    Row(
        modifier = modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        options.forEach { option ->
            val isSelected = option in selected
            FilterChip(
                selected = isSelected,
                onClick = { onToggle(option) },
                label = { Text(option) },
                leadingIcon = if (isSelected && !singleSelect) {
                    { Icon(Icons.Filled.Check, contentDescription = null, modifier = Modifier.size(16.dp)) }
                } else null
            )
        }
    }
}

// ---------- 43 下拉选择器 ----------

@Composable
fun TjDropdownSelector(
    label: String,
    options: List<String>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier
) {
    var expanded by remember { mutableStateOf(false) }
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (label.isNotEmpty()) {
            Text(label, style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Box {
            OutlinedButton(
                onClick = { expanded = true },
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp)
            ) {
                Text(
                    options.getOrElse(selectedIndex) { "请选择" },
                    modifier = Modifier.weight(1f), textAlign = TextAlign.Start, maxLines = 1
                )
                Icon(Icons.Filled.ArrowDropDown, contentDescription = "展开选项")
            }
            DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                options.forEachIndexed { i, option ->
                    DropdownMenuItem(
                        text = { Text(option) },
                        leadingIcon = if (i == selectedIndex) {
                            { Icon(Icons.Filled.Check, contentDescription = null) }
                        } else null,
                        onClick = {
                            expanded = false
                            onSelect(i)
                        }
                    )
                }
            }
        }
    }
}

// ---------- 44 区块标题（带操作） ----------

@Composable
fun TjSectionHeader(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String = "",
    actionLabel: String = "",
    onAction: (() -> Unit)? = null
) {
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (subtitle.isNotEmpty()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1,
                    overflow = TextOverflow.Ellipsis)
            }
        }
        if (actionLabel.isNotEmpty() && onAction != null) {
            TextButton(onClick = onAction) { Text(actionLabel) }
        }
    }
}

// ---------- 45 信息横幅 ----------

enum class TjBannerTone { Info, Warning, Error, Success }

@Composable
fun TjInfoBanner(
    message: String,
    modifier: Modifier = Modifier,
    tone: TjBannerTone = TjBannerTone.Info,
    actionLabel: String = "",
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null
) {
    val color = when (tone) {
        TjBannerTone.Info -> TradeColors.Accent
        TjBannerTone.Warning -> TradeColors.Amber
        TjBannerTone.Error -> TradeColors.Loss
        TjBannerTone.Success -> TradeColors.Profit
    }
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = color.copy(alpha = 0.13f),
        border = BorderStroke(1.dp, color.copy(alpha = 0.4f))
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                if (tone == TjBannerTone.Warning || tone == TjBannerTone.Error)
                    Icons.Filled.Warning else Icons.Filled.Info,
                contentDescription = null, tint = color, modifier = Modifier.size(18.dp)
            )
            Spacer(Modifier.width(8.dp))
            Text(message, style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.weight(1f))
            if (actionLabel.isNotEmpty() && onAction != null) {
                TextButton(onClick = onAction) { Text(actionLabel, color = color) }
            }
            if (onDismiss != null) {
                IconButton(onClick = onDismiss, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.Filled.Close, contentDescription = "关闭提示",
                        modifier = Modifier.size(16.dp))
                }
            }
        }
    }
}

// ---------- 46 图表错误状态（带重试） ----------

@Composable
fun TjChartErrorState(
    message: String,
    modifier: Modifier = Modifier,
    onRetry: (() -> Unit)? = null
) {
    Column(
        modifier = modifier.fillMaxWidth().padding(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Icon(Icons.Filled.CloudOff, contentDescription = null,
            modifier = Modifier.size(36.dp), tint = TradeColors.Loss)
        Spacer(Modifier.height(8.dp))
        Text(message, style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center)
        if (onRetry != null) {
            Spacer(Modifier.height(10.dp))
            Button(onClick = onRetry) {
                Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("重试")
            }
        }
    }
}

// ---------- 47 加载遮罩 ----------

/** 包裹内容并在 [loading] 时叠加半透明遮罩 + 进度环（可带线性进度）。 */
@Composable
fun TjLoadingOverlay(
    loading: Boolean,
    modifier: Modifier = Modifier,
    message: String = "加载中…",
    progress: Float? = null,
    content: @Composable () -> Unit
) {
    Box(modifier = modifier) {
        content()
        if (loading) {
            Box(
                Modifier.matchParentSize()
                    .background(MaterialTheme.colorScheme.background.copy(alpha = 0.65f)),
                contentAlignment = Alignment.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.padding(24.dp)
                ) {
                    CircularProgressIndicator()
                    if (progress != null) {
                        LinearProgressIndicator(
                            progress = { progress.coerceIn(0f, 1f) },
                            modifier = Modifier.fillMaxWidth(0.7f)
                        )
                    }
                    Text(message, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}

// ---------- 48 品种头像（首字母色块） ----------

@Composable
fun TjSymbolAvatar(
    symbol: String,
    modifier: Modifier = Modifier,
    size: Dp = 40.dp
) {
    val clean = symbol.trim().uppercase()
    val initials = when {
        clean.isEmpty() -> "?"
        clean.length >= 2 -> clean.take(2)
        else -> clean
    }
    val color = tjColor(clean.hashCode())
    Box(
        modifier = modifier.size(size).clip(RoundedCornerShape(size * 0.3f))
            .background(color.copy(alpha = 0.20f))
            .border(1.dp, color.copy(alpha = 0.45f), RoundedCornerShape(size * 0.3f)),
        contentAlignment = Alignment.Center
    ) {
        Text(initials, style = MaterialTheme.typography.labelLarge,
            color = color, fontWeight = FontWeight.Bold, maxLines = 1)
    }
}

// ---------- 49 键值行 ----------

@Composable
fun TjKeyValueRow(
    key: String,
    value: String,
    modifier: Modifier = Modifier,
    valueColor: Color = MaterialTheme.colorScheme.onSurface,
    showDivider: Boolean = true
) {
    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().padding(vertical = 9.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(key, style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.width(12.dp))
            Text(value, style = MaterialTheme.typography.bodyMedium,
                color = valueColor, fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.End, maxLines = 1)
        }
        if (showDivider) {
            Box(
                Modifier.fillMaxWidth().height(1.dp)
                    .background(MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f))
            )
        }
    }
}

// ---------- 50 图表提示卡（tooltip 样式） ----------

/** 选中数据点时展示的浮动提示卡：标题 + 多行键值，可带关闭按钮。 */
@Composable
fun TjChartTooltipCard(
    title: String,
    rows: List<Pair<String, String>>,
    modifier: Modifier = Modifier,
    accentColor: Color = TradeColors.Accent,
    onDismiss: (() -> Unit)? = null
) {
    Card(
        modifier = modifier,
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerHigh
        ),
        elevation = CardDefaults.cardElevation(defaultElevation = 6.dp),
        border = BorderStroke(1.dp, accentColor.copy(alpha = 0.5f))
    ) {
        Column(
            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(accentColor))
                Spacer(Modifier.width(6.dp))
                Text(title, style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f),
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (onDismiss != null) {
                    IconButton(onClick = onDismiss, modifier = Modifier.size(24.dp)) {
                        Icon(Icons.Filled.Close, contentDescription = "关闭",
                            modifier = Modifier.size(14.dp))
                    }
                }
            }
            rows.forEach { (key, value) ->
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(key, style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Spacer(Modifier.width(16.dp))
                    Text(value, style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

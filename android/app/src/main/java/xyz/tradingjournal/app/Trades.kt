package xyz.tradingjournal.app

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CandlestickChart
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

private const val TRADE_PAGE_SIZE = 30

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TradesScreen(api: Api, tablet: Boolean) {
    var trades by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var total by remember { mutableIntStateOf(0) }
    var page by remember { mutableIntStateOf(1) }
    var loading by remember { mutableStateOf(true) }
    var loadingMore by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }

    var symbolFilter by remember { mutableStateOf("") }
    var resultFilter by remember { mutableStateOf("") }
    var directionFilter by remember { mutableStateOf("") }

    var selected by remember { mutableStateOf<JSONObject?>(null) }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var showForm by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf<JSONObject?>(null) }
    val scope = rememberCoroutineScope()

    fun load(targetPage: Int, symbol: String, result: String, direction: String, append: Boolean) {
        if (append) loadingMore = true else loading = true
        scope.launch {
            try {
                val query = buildString {
                    append("/api/trades?page=$targetPage&limit=$TRADE_PAGE_SIZE")
                    if (symbol.isNotBlank()) append("&symbol=${Api.encode(symbol.trim())}")
                    if (result.isNotBlank()) append("&result=${Api.encode(result)}")
                    if (direction.isNotBlank()) append("&direction=${Api.encode(direction)}")
                }
                val response = withContext(Dispatchers.IO) { api.request(query) }
                val items = response.arrayOf("trades", "items", "data")
                trades = if (append) trades + items else items
                total = response.int("total", trades.size)
                page = targetPage
                error = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (append) actionError = e.message ?: "加载更多失败"
                else error = e.message ?: "加载失败"
            } finally {
                loading = false
                loadingMore = false
            }
        }
    }

    fun reload() = load(1, symbolFilter, resultFilter, directionFilter, append = false)

    LaunchedEffect(Unit) { load(1, "", "", "", append = false) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("交易日志", fontWeight = FontWeight.Bold)
                        Text(
                            if (total > 0) "共 $total 笔" else "记录与复盘",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                },
                actions = {
                    IconButton(onClick = { reload() }, enabled = !loading) {
                        Icon(Icons.Default.Refresh, "刷新")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                )
            )
        },
        floatingActionButton = {
            FloatingActionButton(onClick = {
                editing = null
                showForm = true
            }) {
                Icon(Icons.Default.Add, "新增交易")
            }
        }
    ) { padding ->
        Row(Modifier.fillMaxSize().padding(padding)) {
            Column(Modifier.weight(1f).fillMaxHeight()) {
                Column(
                    Modifier.padding(horizontal = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(
                            value = symbolFilter,
                            onValueChange = { symbolFilter = it },
                            label = { Text("品种") },
                            placeholder = { Text("如 XAUUSD") },
                            leadingIcon = { Icon(Icons.Default.Search, null) },
                            singleLine = true,
                            modifier = Modifier.weight(1f)
                        )
                        Spacer(Modifier.width(10.dp))
                        Button(
                            onClick = { reload() },
                            modifier = Modifier.height(56.dp),
                            shape = RoundedCornerShape(12.dp)
                        ) { Text("筛选") }
                    }
                    ChipsRow(
                        options = listOf(
                            "" to "全部结果", "胜" to "胜", "败" to "败", "平" to "平"
                        ),
                        selected = resultFilter,
                        onSelect = { value ->
                            resultFilter = value
                            load(1, symbolFilter, value, directionFilter, append = false)
                        }
                    )
                    ChipsRow(
                        options = listOf(
                            "" to "全部方向", "多" to "多单", "空" to "空单"
                        ),
                        selected = directionFilter,
                        onSelect = { value ->
                            directionFilter = value
                            load(1, symbolFilter, resultFilter, value, append = false)
                        }
                    )
                    MessageText(actionError, isError = true)
                }
                Spacer(Modifier.height(8.dp))
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    when {
                        loading && trades.isEmpty() -> LoadingState("正在加载交易…")
                        error != null && trades.isEmpty() -> ErrorState(error!!) { reload() }
                        trades.isEmpty() -> EmptyState(
                            "暂无交易记录",
                            "点右下角 + 新增第一笔交易",
                            Icons.Default.CandlestickChart,
                            actionText = "新增交易",
                            onAction = {
                                editing = null
                                showForm = true
                            }
                        )
                        else -> LazyColumn(
                            Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(
                                start = 16.dp, end = 16.dp, bottom = 96.dp
                            ),
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            item { TradeCalculatorCard() }
                            item { TradeExportShareButtons(trades) }
                            items(trades, key = { it.int("id") }) { trade ->
                                TradeRow(trade) { selected = trade }
                            }
                            if (trades.size < total) {
                                item {
                                    OutlinedButton(
                                        onClick = {
                                            load(
                                                page + 1, symbolFilter, resultFilter,
                                                directionFilter, append = true
                                            )
                                        },
                                        enabled = !loadingMore,
                                        modifier = Modifier.fillMaxWidth()
                                    ) {
                                        if (loadingMore) {
                                            CircularProgressIndicator(
                                                Modifier.size(18.dp), strokeWidth = 2.dp
                                            )
                                            Spacer(Modifier.width(8.dp))
                                        }
                                        Text("加载更多（${trades.size} / $total）")
                                    }
                                }
                            }
                        }
                    }
                    if (loading && trades.isNotEmpty()) {
                        LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopCenter))
                    }
                }
            }
            if (tablet && selected != null) {
                Box(
                    Modifier.weight(1f).fillMaxHeight()
                        .padding(start = 4.dp, end = 16.dp, top = 8.dp, bottom = 16.dp)
                ) {
                    TradeDetailCard(
                        api = api,
                        trade = selected!!,
                        onClose = { selected = null },
                        onEdit = {
                            editing = selected
                            showForm = true
                        },
                        onDelete = { deleting = selected }
                    )
                }
            }
        }
    }

    if (!tablet && selected != null) {
        AlertDialog(
            onDismissRequest = { selected = null },
            title = {
                Text(
                    "${selected!!.textOr("symbol", "交易详情")} · ${selected!!.text("direction")}"
                )
            },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    TradeDetailBody(api, selected!!)
                }
            },
            confirmButton = {
                Row {
                    TextButton(onClick = { deleting = selected }) {
                        Text("删除", color = MaterialTheme.colorScheme.error)
                    }
                    Button(onClick = {
                        editing = selected
                        showForm = true
                    }) { Text("编辑") }
                }
            },
            dismissButton = {
                TextButton(onClick = { selected = null }) { Text("关闭") }
            }
        )
    }

    if (showForm) {
        TradeFormDialog(
            api = api,
            existing = editing,
            onClose = { showForm = false },
            onSaved = {
                showForm = false
                selected = null
                reload()
            }
        )
    }

    deleting?.let { trade ->
        ConfirmDialog(
            title = "删除交易",
            message = "确定删除 ${trade.textOr("symbol", "这笔")} " +
                "${trade.text("entry_time")} 的交易吗？删除后无法恢复。",
            confirmText = "删除",
            onDismiss = { deleting = null },
            onConfirm = {
                deleting = null
                scope.launch {
                    try {
                        withContext(Dispatchers.IO) {
                            api.request("/api/trades/${trade.int("id")}", "DELETE")
                        }
                        selected = null
                        reload()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        actionError = e.message ?: "删除失败"
                    }
                }
            }
        )
    }
}

@Composable
private fun TradeRow(trade: JSONObject, onClick: () -> Unit) {
    val direction = trade.text("direction")
    val amount = trade.numOrNull("return_amount")
    val result = trade.text("result")
    AppCard(Modifier.fillMaxWidth().clickable { onClick() }) {
        Row(
            Modifier.fillMaxWidth().padding(16.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                Modifier.size(44.dp).clip(CircleShape).background(
                    when (direction) {
                        "多" -> TradeColors.Long.copy(alpha = 0.18f)
                        "空" -> TradeColors.Short.copy(alpha = 0.18f)
                        else -> MaterialTheme.colorScheme.surfaceVariant
                    }
                ),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    direction.ifBlank { "-" },
                    color = when (direction) {
                        "多" -> TradeColors.Long
                        "空" -> TradeColors.Short
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    fontWeight = FontWeight.Bold
                )
            }
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        trade.textOr("symbol", "-"),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    val timeframe = trade.text("timeframe")
                    if (timeframe.isNotBlank()) {
                        Spacer(Modifier.width(8.dp))
                        Text(
                            timeframe,
                            color = TradeColors.Accent,
                            style = MaterialTheme.typography.labelMedium
                        )
                    }
                    if (result.isNotBlank()) {
                        Spacer(Modifier.width(8.dp))
                        Text(
                            result,
                            color = when (result) {
                                "胜" -> TradeColors.Profit
                                "败" -> TradeColors.Loss
                                else -> TradeColors.Flat
                            },
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
                Text(
                    buildString {
                        append(trade.text("entry_time"))
                        trade.numOrNull("lots")?.let { append(" · ${fmtNum(it)} 手") }
                        val extra = trade.text("trade_type").ifBlank { trade.text("patterns") }
                        if (extra.isNotBlank()) append(" · $extra")
                    },
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Spacer(Modifier.width(10.dp))
            Text(
                fmtMoney(amount),
                color = profitColor(amount),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold
            )
        }
    }
}

@Composable
private fun TradeDetailCard(
    api: Api,
    trade: JSONObject,
    onClose: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit
) {
    AppCard(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().padding(20.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "${trade.textOr("symbol", "交易详情")} · ${trade.text("direction")}",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                IconButton(onClick = onEdit) { Icon(Icons.Default.Edit, "编辑") }
                IconButton(onClick = onDelete) {
                    Icon(Icons.Default.Delete, "删除", tint = MaterialTheme.colorScheme.error)
                }
                IconButton(onClick = onClose) { Icon(Icons.Default.Close, "关闭") }
            }
            Spacer(Modifier.height(12.dp))
            Column(Modifier.verticalScroll(rememberScrollState())) {
                TradeDetailBody(api, trade)
            }
        }
    }
}

@Composable
private fun TradeDetailBody(api: Api, trade: JSONObject) {
    val amount = trade.numOrNull("return_amount")
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
            Text("盈亏", color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(
                fmtMoney(amount),
                color = profitColor(amount),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.Bold
            )
        }
        val rows = listOf(
            "方向" to trade.text("direction"),
            "开仓时间" to trade.text("entry_time"),
            "手数" to trade.numOrNull("lots")?.let { fmtNum(it) }.orEmpty(),
            "进场价" to trade.numOrNull("entry_price")?.let { fmtNum(it, 4) }.orEmpty(),
            "出场价" to trade.numOrNull("exit_price")?.let { fmtNum(it, 4) }.orEmpty(),
            "时间级别" to trade.text("timeframe"),
            "交易类型" to trade.text("trade_type"),
            "市场周期" to trade.text("market_cycle"),
            "离场方式" to trade.text("exit_type"),
            "形态" to trade.text("patterns"),
            "结果" to trade.text("result"),
            "盈亏比" to (trade.numOrNull("risk_reward_ratio")
                ?: trade.numOrNull("effective_rr"))?.let { fmtNum(it) }.orEmpty()
        )
        rows.forEach { (label, value) ->
            if (value.isNotBlank()) {
                Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
                    Text(label, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Spacer(Modifier.width(24.dp))
                    Text(value, fontWeight = FontWeight.Medium)
                }
            }
        }
        val logic = trade.text("trade_logic")
        if (logic.isNotBlank()) {
            Spacer(Modifier.height(4.dp))
            Text("交易逻辑", style = MaterialTheme.typography.titleSmall)
            Text(logic, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        val review = trade.text("review")
        if (review.isNotBlank()) {
            Spacer(Modifier.height(4.dp))
            Text("复盘", style = MaterialTheme.typography.titleSmall)
            Text(review, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        val chart = trade.text("daily_chart_image")
        if (chart.isNotBlank()) {
            Spacer(Modifier.height(4.dp))
            Text("当日K线", style = MaterialTheme.typography.titleSmall)
            RemoteImage(
                api, chart,
                Modifier.fillMaxWidth().height(220.dp).clip(RoundedCornerShape(16.dp))
            )
        }
    }
}

@Composable
private fun TradeFormDialog(
    api: Api,
    existing: JSONObject?,
    onClose: () -> Unit,
    onSaved: () -> Unit
) {
    var options by remember { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
    var symbol by remember { mutableStateOf(existing?.text("symbol") ?: "") }
    var entryTime by remember {
        mutableStateOf(existing?.text("entry_time")?.take(10)?.ifBlank { todayText() } ?: todayText())
    }
    var direction by remember { mutableStateOf(existing?.text("direction")?.ifBlank { "多" } ?: "多") }
    var lots by remember { mutableStateOf(existing?.numOrNull("lots")?.let { trimNumber(it) } ?: "1") }
    var entryPrice by remember {
        mutableStateOf(existing?.numOrNull("entry_price")?.let { trimNumber(it) } ?: "")
    }
    var exitPrice by remember {
        mutableStateOf(existing?.numOrNull("exit_price")?.let { trimNumber(it) } ?: "")
    }
    var timeframe by remember { mutableStateOf(existing?.text("timeframe") ?: "") }
    var tradeType by remember { mutableStateOf(existing?.text("trade_type") ?: "") }
    var marketCycle by remember { mutableStateOf(existing?.text("market_cycle") ?: "") }
    var exitType by remember { mutableStateOf(existing?.text("exit_type") ?: "") }
    var patterns by remember { mutableStateOf(existing?.text("patterns") ?: "") }
    var returnAmount by remember {
        mutableStateOf(existing?.numOrNull("return_amount")?.let { trimNumber(it) } ?: "")
    }
    var riskReward by remember {
        mutableStateOf(existing?.numOrNull("risk_reward_ratio")?.let { trimNumber(it) } ?: "")
    }
    var tradeLogic by remember { mutableStateOf(existing?.text("trade_logic") ?: "") }
    var review by remember { mutableStateOf(existing?.text("review") ?: "") }
    var error by remember { mutableStateOf<String?>(null) }
    var saving by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(Unit) {
        options = withContext(Dispatchers.IO) { settingOptions(api) }
        if (existing == null) {
            if (symbol.isBlank()) symbol = options["symbol"]?.firstOrNull() ?: ""
            if (timeframe.isBlank()) timeframe = options["timeframe"]?.firstOrNull() ?: "5M"
        }
    }

    fun save() {
        if (symbol.isBlank()) {
            error = "请填写交易品种"
            return
        }
        if (entryTime.isBlank()) {
            error = "请选择开仓日期"
            return
        }
        val lotsValue = lots.toDoubleOrNull()
        if (lotsValue == null || lotsValue <= 0) {
            error = "手数必须大于 0"
            return
        }
        saving = true
        error = null
        scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val amount = returnAmount.trim().toDoubleOrNull()
                    val body = JSONObject()
                        .put("symbol", symbol.trim())
                        .put("entry_time", entryTime.trim())
                        .put("direction", direction)
                        .put("lots", lotsValue)
                        .put("entry_price", entryPrice.trim().toDoubleOrNull() ?: JSONObject.NULL)
                        .put("exit_price", exitPrice.trim().toDoubleOrNull() ?: JSONObject.NULL)
                        .put("timeframe", timeframe.trim().ifBlank { "5M" })
                        .put("trade_type", jsonText(tradeType.trim()))
                        .put("market_cycle", jsonText(marketCycle.trim()))
                        .put("exit_type", jsonText(exitType.trim()))
                        .put("patterns", jsonText(patterns.trim()))
                        .put("return_amount", amount ?: JSONObject.NULL)
                        .put(
                            "risk_reward_ratio",
                            riskReward.trim().toDoubleOrNull() ?: JSONObject.NULL
                        )
                        .put(
                            "result",
                            when {
                                amount == null -> JSONObject.NULL
                                amount > 0 -> "胜"
                                amount < 0 -> "败"
                                else -> "平"
                            }
                        )
                        .put("trade_logic", jsonText(tradeLogic.trim()))
                        .put("review", jsonText(review.trim()))
                    if (existing == null) api.request("/api/trades", "POST", body)
                    else api.request("/api/trades/${existing.int("id")}", "PUT", body)
                }
                onSaved()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message ?: "保存失败"
            } finally {
                saving = false
            }
        }
    }

    Dialog(
        onDismissRequest = onClose,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        AppCard(Modifier.fillMaxSize().padding(16.dp)) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        if (existing == null) "新增交易" else "编辑交易",
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = onClose) { Icon(Icons.Default.Close, "关闭") }
                }
                LazyColumn(
                    Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(20.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp)
                ) {
                    item {
                        OptionField(
                            "品种", symbol, options["symbol"].orEmpty(),
                            { symbol = it }, placeholder = "如 XAUUSD"
                        )
                    }
                    item {
                        DateField("开仓日期", entryTime, { entryTime = it })
                    }
                    item {
                        Column {
                            Text(
                                "方向",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Spacer(Modifier.height(6.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                FilterChip(
                                    selected = direction == "多",
                                    onClick = { direction = "多" },
                                    label = { Text("多单") }
                                )
                                FilterChip(
                                    selected = direction == "空",
                                    onClick = { direction = "空" },
                                    label = { Text("空单") }
                                )
                            }
                        }
                    }
                    item {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            NumberField("手数", lots, { lots = it }, Modifier.weight(1f))
                            NumberField(
                                "盈亏金额", returnAmount, { returnAmount = it },
                                Modifier.weight(1f), signed = true
                            )
                        }
                    }
                    item {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            NumberField(
                                "进场价", entryPrice, { entryPrice = it }, Modifier.weight(1f)
                            )
                            NumberField(
                                "出场价", exitPrice, { exitPrice = it }, Modifier.weight(1f)
                            )
                        }
                    }
                    item {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Box(Modifier.weight(1f)) {
                                OptionField(
                                    "时间级别", timeframe, options["timeframe"].orEmpty(),
                                    { timeframe = it }, placeholder = "如 5M"
                                )
                            }
                            Box(Modifier.weight(1f)) {
                                NumberField(
                                    "盈亏比", riskReward, { riskReward = it }
                                )
                            }
                        }
                    }
                    item {
                        OptionField(
                            "交易类型", tradeType, options["trade_type"].orEmpty(),
                            { tradeType = it }
                        )
                    }
                    item {
                        OptionField(
                            "市场周期", marketCycle, options["market_cycle"].orEmpty(),
                            { marketCycle = it }
                        )
                    }
                    item {
                        OptionField(
                            "离场方式", exitType, options["exit_type"].orEmpty(),
                            { exitType = it }
                        )
                    }
                    item {
                        Column {
                            val patternOptions = options["pattern"].orEmpty()
                            if (patternOptions.isNotEmpty()) {
                                Text(
                                    "形态（可多选）",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                                Spacer(Modifier.height(6.dp))
                                val chosen = patterns.split(",")
                                    .map { it.trim() }.filter { it.isNotBlank() }
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    items(patternOptions, key = { it }) { option ->
                                        FilterChip(
                                            selected = option in chosen,
                                            onClick = {
                                                val next = if (option in chosen) {
                                                    chosen - option
                                                } else {
                                                    chosen + option
                                                }
                                                patterns = next.joinToString(",")
                                            },
                                            label = { Text(option) }
                                        )
                                    }
                                }
                                Spacer(Modifier.height(10.dp))
                            }
                            OutlinedTextField(
                                value = patterns,
                                onValueChange = { patterns = it },
                                label = { Text("形态（逗号分隔）") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    item {
                        OutlinedTextField(
                            value = tradeLogic,
                            onValueChange = { tradeLogic = it },
                            label = { Text("交易逻辑") },
                            minLines = 3,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    item {
                        OutlinedTextField(
                            value = review,
                            onValueChange = { review = it },
                            label = { Text("复盘") },
                            minLines = 3,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    item { MessageText(error, isError = true) }
                }
                Row(
                    Modifier.fillMaxWidth().padding(20.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    OutlinedButton(
                        onClick = onClose,
                        enabled = !saving,
                        modifier = Modifier.weight(1f).height(50.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) { Text("取消") }
                    Button(
                        onClick = { save() },
                        enabled = !saving,
                        modifier = Modifier.weight(1f).height(50.dp),
                        shape = RoundedCornerShape(14.dp)
                    ) {
                        if (saving) {
                            CircularProgressIndicator(
                                Modifier.size(18.dp),
                                color = MaterialTheme.colorScheme.onPrimary,
                                strokeWidth = 2.dp
                            )
                            Spacer(Modifier.width(8.dp))
                        }
                        Text(if (saving) "保存中…" else "保存")
                    }
                }
            }
        }
    }
}

private fun trimNumber(value: Double): String {
    return if (value == value.toLong().toDouble()) value.toLong().toString()
    else value.toString()
}

/** 空字符串转 JSONObject.NULL，避免服务端 min(1) 校验把空串当无效值。 */
private fun jsonText(value: String): Any {
    val trimmed = value.trim()
    return if (trimmed.isEmpty()) JSONObject.NULL else trimmed
}

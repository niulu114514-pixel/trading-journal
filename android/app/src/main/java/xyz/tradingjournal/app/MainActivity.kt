package xyz.tradingjournal.app

import android.graphics.Bitmap
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val api = Api(this)
        setContent { MaterialTheme(colorScheme = darkColorScheme()) { Surface(Modifier.fillMaxSize()) { App(api) } } }
    }
}

fun JSONArray.objs(): List<JSONObject> = (0 until length()).map { optJSONObject(it) ?: JSONObject() }
fun fmt(v: Double) = if (v.isNaN()) "-" else String.format("%.2f", v)

@Composable
fun App(api: Api) {
    var loggedIn by remember { mutableStateOf(api.cookie != null) }
    if (!loggedIn) Login(api) { loggedIn = true }
    else Home(api) { loggedIn = false }
}

@Composable
fun Login(api: Api, onDone: () -> Unit) {
    var password by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 420.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("交易日志", style = MaterialTheme.typography.headlineLarge)
            Text("登录 trading.312522.xyz", color = MaterialTheme.colorScheme.onSurfaceVariant)
            OutlinedTextField(password, { password = it }, label = { Text("密码") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            Button(onClick = {
                busy = true; error = null
                scope.launch {
                    try { withContext(Dispatchers.IO) { api.login(password) }; onDone() }
                    catch (e: Exception) { error = e.message ?: "登录失败" } finally { busy = false }
                }
            }, enabled = !busy && password.isNotEmpty(), modifier = Modifier.fillMaxWidth()) {
                Text(if (busy) "登录中…" else "登录")
            }
        }
    }
}

@Composable
fun Home(api: Api, onLogout: () -> Unit) {
    var tab by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val tablet = maxWidth >= 840.dp
        Row(Modifier.fillMaxSize()) {
            if (tablet) NavigationRail {
                NavigationRailItem(tab == 0, { tab = 0 }, { Icon(Icons.Default.Dashboard, null) }, label = { Text("看板") })
                NavigationRailItem(tab == 1, { tab = 1 }, { Icon(Icons.Default.List, null) }, label = { Text("交易") })
                NavigationRailItem(tab == 2, { tab = 2 }, { Icon(Icons.Default.Image, null) }, label = { Text("图片") })
                Spacer(Modifier.weight(1f))
                IconButton(onClick = { scope.launch { withContext(Dispatchers.IO) { api.logout() }; onLogout() } }) { Icon(Icons.Default.Logout, "退出") }
            }
            Column(Modifier.weight(1f)) {
                Box(Modifier.weight(1f)) {
                    when (tab) { 0 -> Dashboard(api, tablet); 1 -> Trades(api, tablet); else -> Images(api, tablet) }
                }
                if (!tablet) NavigationBar {
                    NavigationBarItem(tab == 0, { tab = 0 }, { Icon(Icons.Default.Dashboard, null) }, label = { Text("看板") })
                    NavigationBarItem(tab == 1, { tab = 1 }, { Icon(Icons.Default.List, null) }, label = { Text("交易") })
                    NavigationBarItem(tab == 2, { tab = 2 }, { Icon(Icons.Default.Image, null) }, label = { Text("图片") })
                }
            }
        }
    }
}

@Composable
fun <T> Load(block: suspend () -> T, content: @Composable (T) -> Unit) {
    var data by remember { mutableStateOf<T?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        try { data = withContext(Dispatchers.IO) { block() } } catch (e: Exception) { error = e.message }
    }
    when {
        error != null -> Box(Modifier.fillMaxSize().padding(24.dp), Alignment.Center) { Text(error!!, color = MaterialTheme.colorScheme.error) }
        data == null -> Box(Modifier.fillMaxSize(), Alignment.Center) { CircularProgressIndicator() }
        else -> content(data!!)
    }
}

@Composable
fun Dashboard(api: Api, tablet: Boolean) = Load({
    Triple(api.request("/api/stats/overview"), api.request("/api/stats/symbols"), api.request("/api/stats/equity"))
}) { (o, s, e) ->
    val symbols = (s.optJSONArray("items") ?: JSONArray()).objs()
    val equity = (e.optJSONArray("trades") ?: JSONArray()).objs()
    LazyColumn(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item { Text("数据看板", style = MaterialTheme.typography.headlineMedium) }
        item {
            val cards = listOf(
                "总盈亏" to fmt(o.optDouble("total_return")), "交易笔数" to o.optInt("total").toString(),
                "胜/败/平" to "${o.optInt("wins")}/${o.optInt("losses")}/${o.optInt("breakevens")}",
                "盈亏比" to fmt(o.optDouble("avg_rr")), "利润因子" to fmt(o.optDouble("profit_factor")),
                "期望值" to fmt(o.optDouble("expectancy")), "最佳" to fmt(o.optDouble("best_trade")), "最差" to fmt(o.optDouble("worst_trade")))
            LazyVerticalGrid(GridCells.Fixed(if (tablet) 4 else 2), Modifier.height(if (tablet) 220.dp else 430.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp), userScrollEnabled = false) {
                items(cards) { (k, v) -> Card { Column(Modifier.padding(16.dp)) { Text(k, color = MaterialTheme.colorScheme.onSurfaceVariant); Text(v, style = MaterialTheme.typography.headlineSmall) } } }
            }
        }
        item { Text("收益曲线", style = MaterialTheme.typography.titleLarge) }
        item {
            Card { Canvas(Modifier.fillMaxWidth().height(220.dp).padding(16.dp)) {
                var cum = 0.0; val pts = equity.map { cum += it.optDouble("return_amount"); cum }
                if (pts.size > 1) {
                    val min = pts.min(); val max = pts.max(); val range = (max - min).takeIf { it > 0 } ?: 1.0
                    for (i in 1 until pts.size) drawLine(Color(0xFF4CAF50),
                        Offset(size.width * (i - 1) / (pts.size - 1), size.height - ((pts[i-1]-min)/range*size.height).toFloat()),
                        Offset(size.width * i / (pts.size - 1), size.height - ((pts[i]-min)/range*size.height).toFloat()), 3f)
                }
            } }
        }
        item { Text("品种表现", style = MaterialTheme.typography.titleLarge) }
        items(symbols) { s2 ->
            Card { Row(Modifier.fillMaxWidth().padding(16.dp), Arrangement.SpaceBetween) {
                Text(s2.optString("symbol")); Text("${s2.optInt("trades")} 笔 · ${fmt(s2.optDouble("total_return"))}")
            } }
        }
    }
}

@Composable
fun Trades(api: Api, tablet: Boolean) {
    var refresh by remember { mutableIntStateOf(0) }
    var selected by remember { mutableStateOf<JSONObject?>(null) }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var showForm by remember { mutableStateOf(false) }
    key(refresh) {
        Load({ api.request("/api/trades?page=1&limit=100") }) { data ->
            val trades = (data.optJSONArray("trades") ?: JSONArray()).objs()
            Row(Modifier.fillMaxSize()) {
                Column(Modifier.weight(1f)) {
                    Row(Modifier.fillMaxWidth().padding(16.dp), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                        Text("交易日志", style = MaterialTheme.typography.headlineMedium)
                        Button(onClick = { editing = null; showForm = true }) { Icon(Icons.Default.Add, null); Text("新增") }
                    }
                    LazyColumn(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        items(trades) { t ->
                            Card(Modifier.clickable { selected = t }) {
                                Row(Modifier.fillMaxWidth().padding(16.dp), Arrangement.SpaceBetween) {
                                    Column { Text("${t.optString("symbol")} ${t.optString("direction")}"); Text(t.optString("entry_time"), color = MaterialTheme.colorScheme.onSurfaceVariant) }
                                    Text(fmt(t.optDouble("return_amount")), color = if (t.optDouble("return_amount") >= 0) Color(0xFF4CAF50) else MaterialTheme.colorScheme.error)
                                }
                            }
                        }
                    }
                }
                if (tablet && selected != null) Box(Modifier.weight(1f).padding(16.dp)) { TradeDetail(selected!!) }
            }
            if (!tablet && selected != null) AlertDialog(onDismissRequest = { selected = null },
                confirmButton = { TextButton(onClick = { editing = selected; showForm = true; selected = null }) { Text("编辑") } },
                dismissButton = { TextButton(onClick = { selected = null }) { Text("关闭") } },
                title = { Text(selected!!.optString("symbol")) }, text = { TradeDetail(selected!!) })
            if (showForm) TradeForm(api, editing, { showForm = false }) { showForm = false; refresh++ }
        }
    }
}

@Composable fun TradeDetail(t: JSONObject) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("方向" to t.optString("direction"), "时间" to t.optString("entry_time"), "手数" to t.optString("lots"),
            "进场" to t.optString("entry_price"), "出场" to t.optString("exit_price"), "盈亏" to fmt(t.optDouble("return_amount")),
            "结果" to t.optString("result"), "形态" to t.optString("patterns"), "逻辑" to t.optString("trade_logic"), "复盘" to t.optString("review"))
            .forEach { (k, v) -> if (v.isNotBlank() && v != "null") Text("$k：$v") }
    }
}

@Composable
fun TradeForm(api: Api, existing: JSONObject?, onClose: () -> Unit, onSaved: () -> Unit) {
    var symbol by remember { mutableStateOf(existing?.optString("symbol") ?: "") }
    var direction by remember { mutableStateOf(existing?.optString("direction") ?: "多") }
    var lots by remember { mutableStateOf(existing?.optString("lots") ?: "1") }
    var entryTime by remember { mutableStateOf(existing?.optString("entry_time") ?: "") }
    var amount by remember { mutableStateOf(existing?.optString("return_amount") ?: "") }
    var review by remember { mutableStateOf(existing?.optString("review") ?: "") }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    AlertDialog(onDismissRequest = onClose, title = { Text(if (existing == null) "新增交易" else "编辑交易") },
        text = { Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(symbol, { symbol = it }, label = { Text("品种") })
            Row { FilterChip(direction == "多", { direction = "多" }, label = { Text("多") }); Spacer(Modifier.width(8.dp)); FilterChip(direction == "空", { direction = "空" }, label = { Text("空") }) }
            OutlinedTextField(entryTime, { entryTime = it }, label = { Text("时间 yyyy-MM-dd HH:mm") })
            OutlinedTextField(lots, { lots = it }, label = { Text("手数") })
            OutlinedTextField(amount, { amount = it }, label = { Text("盈亏金额") })
            OutlinedTextField(review, { review = it }, label = { Text("复盘") })
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        } },
        confirmButton = { Button(onClick = {
            scope.launch { try {
                withContext(Dispatchers.IO) {
                    val body = JSONObject().put("symbol", symbol).put("direction", direction)
                        .put("lots", lots.toDoubleOrNull() ?: 1.0).put("entry_time", entryTime)
                        .put("timeframe", existing?.optString("timeframe") ?: "M5").put("review", review)
                    amount.toDoubleOrNull()?.let { body.put("return_amount", it) }
                    if (existing == null) api.request("/api/trades", "POST", body)
                    else api.request("/api/trades/${existing.optInt("id")}", "PUT", body)
                }; onSaved()
            } catch (e: Exception) { error = e.message } }
        }) { Text("保存") } },
        dismissButton = { TextButton(onClick = onClose) { Text("取消") } })
}

@Composable
fun Images(api: Api, tablet: Boolean) = Load({ api.request("/api/images?page=1&limit=60") }) { data ->
    val images = (data.optJSONArray("images") ?: JSONArray()).objs()
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("图片库", style = MaterialTheme.typography.headlineMedium)
        Spacer(Modifier.height(12.dp))
        LazyVerticalGrid(GridCells.Fixed(if (tablet) 4 else 2), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            items(images) { img ->
                var bmp by remember { mutableStateOf<Bitmap?>(null) }
                LaunchedEffect(img.optInt("id")) { bmp = withContext(Dispatchers.IO) { api.bitmap(img.optString("url")) } }
                Card { Column {
                    if (bmp != null) Image(bmp!!.asImageBitmap(), null, Modifier.fillMaxWidth().height(160.dp), contentScale = ContentScale.Crop)
                    else Box(Modifier.fillMaxWidth().height(160.dp), Alignment.Center) { CircularProgressIndicator() }
                    Text(img.optString("caption", img.optString("filename")), Modifier.padding(8.dp), maxLines = 1)
                } }
            }
        }
    }
}

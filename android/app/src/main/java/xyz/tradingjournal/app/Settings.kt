package xyz.tradingjournal.app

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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Backup
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Logout
import androidx.compose.material.icons.filled.Password
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(api: Api, onLoggedOut: () -> Unit) {
    var confirmLogout by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("设置", fontWeight = FontWeight.Bold) },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                )
            )
        }
    ) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().padding(padding),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            // 布局分类：外观与偏好 / AI / 账号与服务器 / 数据与选项 / 开发者
            item { SectionTitle("外观与偏好") }
            item { PrefsSection(api) }
            item { SectionTitle("AI") }
            item { AiSettingsSection(api) }
            item { SectionTitle("账号与服务器") }
            item { ServerSection(api, onLoggedOut) }
            item { ChangePasswordSection(api) }
            item { SectionTitle("数据与选项") }
            item { CustomSettingsSection(api) }
            item { BackupsSection(api) }
            item { SectionTitle("开发者") }
            item { McpTokensSection(api) }
            item {
                AppCard(Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(20.dp)) {
                        Button(
                            onClick = { confirmLogout = true },
                            colors = ButtonDefaults.buttonColors(
                                containerColor = MaterialTheme.colorScheme.errorContainer,
                                contentColor = MaterialTheme.colorScheme.onErrorContainer
                            ),
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.fillMaxWidth().height(50.dp)
                        ) {
                            Icon(Icons.Default.Logout, null, Modifier.size(20.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("退出登录")
                        }
                        Spacer(Modifier.height(12.dp))
                        Text(
                            "交易日志安卓版 v1.4.0 · 服务器地址、登录会话与 AI 配置保存在本机",
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall
                        )
                    }
                }
            }
            item { Spacer(Modifier.height(8.dp)) }
        }
    }

    if (confirmLogout) {
        ConfirmDialog(
            title = "退出登录",
            message = "确定退出当前服务器的登录吗？服务器地址会保留，下次登录不用重新填写。",
            confirmText = "退出",
            onDismiss = { confirmLogout = false },
            onConfirm = {
                confirmLogout = false
                scope.launch {
                    withContext(Dispatchers.IO) { api.logout() }
                    onLoggedOut()
                }
            }
        )
    }
}

@Composable
private fun SettingsSection(
    title: String,
    icon: ImageVector,
    subtitle: String = "",
    trailing: @Composable (() -> Unit)? = null,
    content: @Composable () -> Unit
) {
    AppCard(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(40.dp).clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primaryContainer),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        icon, null, Modifier.size(21.dp),
                        tint = MaterialTheme.colorScheme.primary
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold
                    )
                    if (subtitle.isNotBlank()) {
                        Text(
                            subtitle,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall
                        )
                    }
                }
                trailing?.invoke()
            }
            content()
        }
    }
}

// ---------- 服务器地址 ----------

@Composable
private fun ServerSection(api: Api, onLoggedOut: () -> Unit) {
    var server by remember { mutableStateOf(api.serverUrl) }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmChange by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    SettingsSection("服务器地址", Icons.Default.Dns, "修改后会退出登录，用新地址重新登录") {
        OutlinedTextField(
            value = server,
            onValueChange = { server = it },
            label = { Text("服务器地址") },
            placeholder = { Text("example.com 或 https://example.com") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            supportingText = { Text("当前：${api.serverUrl.ifBlank { "未设置" }}") },
            modifier = Modifier.fillMaxWidth()
        )
        MessageText(error, isError = true)
        Button(
            onClick = {
                val normalized = Api.normalizeServer(server)
                when {
                    normalized.isBlank() -> error = "服务器地址不能为空"
                    normalized == api.serverUrl -> error = "地址没有变化"
                    else -> {
                        error = null
                        server = normalized
                        confirmChange = true
                    }
                }
            },
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth().height(48.dp)
        ) { Text("保存并退出登录") }
    }

    if (confirmChange) {
        ConfirmDialog(
            title = "更换服务器",
            message = "将服务器地址改为 $server 并退出当前登录，确定继续吗？",
            confirmText = "确定更换",
            onDismiss = { confirmChange = false },
            onConfirm = {
                confirmChange = false
                scope.launch {
                    withContext(Dispatchers.IO) {
                        api.logout()
                        api.serverUrl = server
                    }
                    onLoggedOut()
                }
            }
        )
    }
}

// ---------- 修改密码 ----------

@Composable
private fun ChangePasswordSection(api: Api) {
    var oldPassword by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var showPasswords by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var isError by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()


    SettingsSection("修改密码", Icons.Default.Password, "修改后其他设备的登录会话会失效") {
        PasswordField("原密码", oldPassword, showPasswords, { showPasswords = !showPasswords }) { oldPassword = it }
        PasswordField("新密码（至少 8 位）", newPassword, showPasswords, { showPasswords = !showPasswords }) { newPassword = it }
        PasswordField("确认新密码", confirmPassword, showPasswords, { showPasswords = !showPasswords }) { confirmPassword = it }
        MessageText(message, isError = isError)
        Button(
            onClick = {
                when {
                    oldPassword.isEmpty() -> {
                        message = "请输入原密码"; isError = true
                    }
                    newPassword.length < 8 -> {
                        message = "新密码至少 8 位"; isError = true
                    }
                    newPassword != confirmPassword -> {
                        message = "两次输入的新密码不一致"; isError = true
                    }
                    else -> {
                        busy = true
                        message = null
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) {
                                    // 兼容两种字段命名，服务端取其一即可。
                                    api.request(
                                        "/api/auth/change-password", "POST",
                                        JSONObject()
                                            .put("old_password", oldPassword)
                                            .put("current_password", oldPassword)
                                            .put("new_password", newPassword)
                                    )
                                }
                                oldPassword = ""
                                newPassword = ""
                                confirmPassword = ""
                                message = "密码已更新"
                                isError = false
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                message = e.message ?: "修改密码失败"
                                isError = true
                            } finally {
                                busy = false
                            }
                        }
                    }
                }
            },
            enabled = !busy,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth().height(48.dp)
        ) {
            if (busy) {
                CircularProgressIndicator(
                    Modifier.size(18.dp),
                    color = MaterialTheme.colorScheme.onPrimary,
                    strokeWidth = 2.dp
                )
                Spacer(Modifier.width(8.dp))
            }
            Text(if (busy) "提交中…" else "修改密码")
        }
    }
}

// ---------- 自定义设置 ----------

@Composable
private fun CustomSettingsSection(api: Api) {
    var settings by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var showAdd by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf<JSONObject?>(null) }
    val scope = rememberCoroutineScope()

    fun reload() {
        loading = true
        scope.launch {
            try {
                settings = withContext(Dispatchers.IO) { loadSettingsList(api) }
                error = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message ?: "加载设置失败"
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(Unit) { reload() }

    SettingsSection(
        "自定义设置", Icons.Default.Tune, "品种、形态、图片分类等选项",
        trailing = {
            Row {
                IconButton(onClick = { reload() }, enabled = !loading) {
                    Icon(Icons.Default.Refresh, "刷新设置")
                }
                IconButton(onClick = { showAdd = true }) {
                    Icon(Icons.Default.Add, "新增设置")
                }
            }
        }
    ) {
        when {
            loading && settings.isEmpty() -> Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.Center
            ) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 3.dp) }
            error != null && settings.isEmpty() -> Column {
                MessageText(error, isError = true)
                Spacer(Modifier.height(8.dp))
                OutlinedButton(onClick = { reload() }) { Text("重试") }
            }
            settings.isEmpty() -> Text(
                "暂无自定义设置，点右上角 + 新增",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            else -> {
                val grouped = settings.groupBy { it.text("category") }
                grouped.entries
                    .sortedBy { (category, _) ->
                        SettingCategories.indexOfFirst { it.first == category }
                            .takeIf { it >= 0 } ?: Int.MAX_VALUE
                    }
                    .forEach { (category, items) ->
                        Text(
                            categoryLabel(category),
                            style = MaterialTheme.typography.titleSmall,
                            color = TradeColors.Accent,
                            fontWeight = FontWeight.SemiBold
                        )
                        items.forEach { item ->
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        item.textOr("label", item.text("value")),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    val value = item.text("value")
                                    if (value.isNotBlank() && value != item.text("label")) {
                                        Text(
                                            value,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            style = MaterialTheme.typography.bodySmall,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                                if (!item.isActive()) {
                                    Text(
                                        "已停用",
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        style = MaterialTheme.typography.bodySmall
                                    )
                                }
                                IconButton(onClick = { deleting = item }) {
                                    Icon(
                                        Icons.Default.Delete, "删除设置",
                                        tint = MaterialTheme.colorScheme.error
                                    )
                                }
                            }
                        }
                    }
            }
        }
    }

    if (showAdd) {
        AddSettingDialog(
            api = api,
            onClose = { showAdd = false },
            onAdded = {
                showAdd = false
                reload()
            }
        )
    }

    deleting?.let { item ->
        ConfirmDialog(
            title = "删除设置",
            message = "确定删除「${item.textOr("label", item.text("value"))}」吗？",
            confirmText = "删除",
            onDismiss = { deleting = null },
            onConfirm = {
                deleting = null
                scope.launch {
                    try {
                        withContext(Dispatchers.IO) {
                            api.request("/api/settings/${item.int("id")}", "DELETE")
                        }
                        reload()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        error = e.message ?: "删除失败"
                    }
                }
            }
        )
    }
}

@Composable
private fun AddSettingDialog(api: Api, onClose: () -> Unit, onAdded: () -> Unit) {
    var category by remember { mutableStateOf("symbol") }
    var label by remember { mutableStateOf("") }
    var value by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        title = { Text("新增自定义设置") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                OptionField(
                    label = "分类",
                    value = categoryLabel(category),
                    options = SettingCategories.map { it.second },
                    onValueChange = { picked ->
                        category = SettingCategories.firstOrNull { it.second == picked }?.first
                            ?: picked
                    }
                )
                OutlinedTextField(
                    value = label,
                    onValueChange = { label = it },
                    label = { Text("名称") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = value,
                    onValueChange = { value = it },
                    label = { Text("值（留空与名称相同）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                MessageText(error, isError = true)
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (label.isBlank()) {
                        error = "请填写名称"
                        return@Button
                    }
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) {
                                api.request(
                                    "/api/settings", "POST",
                                    JSONObject()
                                        .put("category", category)
                                        .put("label", label.trim())
                                        .put("value", value.trim().ifBlank { label.trim() })
                                )
                            }
                            onAdded()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.message ?: "新增失败"
                        } finally {
                            busy = false
                        }
                    }
                },
                enabled = !busy
            ) { Text(if (busy) "保存中…" else "保存") }
        },
        dismissButton = {
            TextButton(onClick = onClose, enabled = !busy) { Text("取消") }
        }
    )
}

// ---------- 备份 ----------

@Composable
private fun BackupsSection(api: Api) {
    var backups by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var creating by remember { mutableStateOf(false) }
    var label by remember { mutableStateOf("") }
    var message by remember { mutableStateOf<String?>(null) }
    var isError by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun reload() {
        loading = true
        scope.launch {
            try {
                backups = withContext(Dispatchers.IO) {
                    api.request("/api/backups").arrayOf("items", "backups", "data")
                }
                if (isError) message = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                message = e.message ?: "加载备份失败"
                isError = true
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(Unit) { reload() }

    SettingsSection(
        "数据备份", Icons.Default.Backup, "完整备份在服务器后台运行",
        trailing = {
            IconButton(onClick = { reload() }, enabled = !loading) {
                Icon(Icons.Default.Refresh, "刷新备份")
            }
        }
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = label,
                onValueChange = { label = it },
                label = { Text("备份名称（可选）") },
                singleLine = true,
                modifier = Modifier.weight(1f)
            )
            Spacer(Modifier.width(10.dp))
            Button(
                onClick = {
                    creating = true
                    message = null
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) {
                                val body = JSONObject()
                                if (label.isNotBlank()) body.put("label", label.trim())
                                api.request("/api/backups", "POST", body)
                            }
                            label = ""
                            message = "备份任务已开始，稍后刷新查看进度"
                            isError = false
                            reload()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            message = e.message ?: "发起备份失败"
                            isError = true
                        } finally {
                            creating = false
                        }
                    }
                },
                enabled = !creating,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.height(56.dp)
            ) {
                if (creating) {
                    CircularProgressIndicator(
                        Modifier.size(18.dp),
                        color = MaterialTheme.colorScheme.onPrimary,
                        strokeWidth = 2.dp
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Text("立即备份")
            }
        }
        MessageText(message, isError = isError)
        when {
            loading && backups.isEmpty() -> Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.Center
            ) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 3.dp) }
            backups.isEmpty() -> Text(
                "暂无备份记录",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            else -> backups.take(10).forEach { backup ->
                val status = backup.text("status")
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            backup.textOr("label", backup.textOr("id", "备份")),
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            buildString {
                                append(backup.text("created_at"))
                                backup.numOrNull("total_size")?.let {
                                    append(" · ${fmtBytes(it)}")
                                }
                                val rows = backup.int("row_count", -1)
                                if (rows >= 0) append(" · $rows 行")
                            },
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        val backupError = backup.text("error")
                        if (backupError.isNotBlank()) {
                            Text(
                                backupError,
                                color = MaterialTheme.colorScheme.error,
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    Spacer(Modifier.width(10.dp))
                    Text(
                        when (status) {
                            "completed" -> "已完成"
                            "running" -> "进行中"
                            "failed" -> "失败"
                            else -> status.ifBlank { "-" }
                        },
                        color = when (status) {
                            "completed" -> TradeColors.Profit
                            "running" -> TradeColors.Amber
                            "failed" -> MaterialTheme.colorScheme.error
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }
    }
}

// ---------- MCP Token ----------

@Composable
private fun McpTokensSection(api: Api) {
    var tokens by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var showCreate by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf<JSONObject?>(null) }
    var createdToken by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current

    fun reload() {
        loading = true
        scope.launch {
            try {
                tokens = withContext(Dispatchers.IO) {
                    api.request("/api/mcp/tokens").arrayOf("items", "tokens", "data")
                }
                error = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message ?: "加载 Token 失败"
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(Unit) { reload() }

    SettingsSection(
        "MCP Token", Icons.Default.Key, "供 MCP 客户端访问交易数据",
        trailing = {
            Row {
                IconButton(onClick = { reload() }, enabled = !loading) {
                    Icon(Icons.Default.Refresh, "刷新 Token")
                }
                IconButton(onClick = { showCreate = true }) {
                    Icon(Icons.Default.Add, "新建 Token")
                }
            }
        }
    ) {
        when {
            loading && tokens.isEmpty() -> Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.Center
            ) { CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 3.dp) }
            error != null && tokens.isEmpty() -> Column {
                MessageText(error, isError = true)
                Spacer(Modifier.height(8.dp))
                OutlinedButton(onClick = { reload() }) { Text("重试") }
            }
            tokens.isEmpty() -> Text(
                "暂无 Token，点右上角 + 新建",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            else -> tokens.forEach { token ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                token.textOr("name", "Token ${token.int("id")}"),
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                token.textOr("permissions", "read"),
                                color = TradeColors.Accent,
                                style = MaterialTheme.typography.labelMedium
                            )
                        }
                        Text(
                            buildString {
                                val mask = token.text("token_mask")
                                if (mask.isNotBlank()) append(mask)
                                val created = token.text("created_at")
                                if (created.isNotBlank()) {
                                    if (isNotEmpty()) append(" · ")
                                    append(created)
                                }
                                val lastUsed = token.text("last_used_at")
                                if (lastUsed.isNotBlank()) append(" · 最近使用 $lastUsed")
                            },
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    IconButton(onClick = { deleting = token }) {
                        Icon(
                            Icons.Default.Delete, "删除 Token",
                            tint = MaterialTheme.colorScheme.error
                        )
                    }
                }
            }
        }
    }

    if (showCreate) {
        CreateTokenDialog(
            api = api,
            onClose = { showCreate = false },
            onCreated = { tokenValue ->
                showCreate = false
                if (!tokenValue.isNullOrBlank()) createdToken = tokenValue
                reload()
            }
        )
    }

    createdToken?.let { tokenValue ->
        AlertDialog(
            onDismissRequest = { createdToken = null },
            title = { Text("Token 已创建") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("请立即复制保存，关闭后将无法再次查看完整 Token。")
                    SelectionContainer {
                        Text(
                            tokenValue,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
            },
            confirmButton = {
                Button(onClick = {
                    clipboard.setText(AnnotatedString(tokenValue))
                    createdToken = null
                }) {
                    Icon(Icons.Default.ContentCopy, null, Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("复制并关闭")
                }
            },
            dismissButton = {
                TextButton(onClick = { createdToken = null }) { Text("关闭") }
            }
        )
    }

    deleting?.let { token ->
        ConfirmDialog(
            title = "删除 Token",
            message = "删除「${token.textOr("name", "该 Token")}」后，使用它的客户端会立即失去访问权限。",
            confirmText = "删除",
            onDismiss = { deleting = null },
            onConfirm = {
                deleting = null
                scope.launch {
                    try {
                        withContext(Dispatchers.IO) {
                            api.request("/api/mcp/tokens/${token.int("id")}", "DELETE")
                        }
                        reload()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        error = e.message ?: "删除失败"
                    }
                }
            }
        )
    }
}

@Composable
private fun CreateTokenDialog(
    api: Api,
    onClose: () -> Unit,
    onCreated: (String?) -> Unit
) {
    var name by remember { mutableStateOf("") }
    var permissions by remember { mutableStateOf("read") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    AlertDialog(
        onDismissRequest = { if (!busy) onClose() },
        title = { Text("新建 MCP Token") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("名称") },
                    placeholder = { Text("如 我的 AI 客户端") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Column {
                    Text(
                        "权限",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        FilterChip(
                            selected = permissions == "read",
                            onClick = { permissions = "read" },
                            label = { Text("只读 read") }
                        )
                        FilterChip(
                            selected = permissions == "write",
                            onClick = { permissions = "write" },
                            label = { Text("读写 write") }
                        )
                    }
                }
                MessageText(error, isError = true)
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (name.isBlank()) {
                        error = "请填写 Token 名称"
                        return@Button
                    }
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            val response = withContext(Dispatchers.IO) {
                                api.request(
                                    "/api/mcp/tokens", "POST",
                                    JSONObject()
                                        .put("name", name.trim())
                                        .put("permissions", permissions)
                                )
                            }
                            onCreated(response.text("token").takeIf { it.isNotBlank() })
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.message ?: "创建失败"
                        } finally {
                            busy = false
                        }
                    }
                },
                enabled = !busy
            ) { Text(if (busy) "创建中…" else "创建") }
        },
        dismissButton = {
            TextButton(onClick = onClose, enabled = !busy) { Text("取消") }
        }
    )
}

@Composable
private fun PasswordField(
    label: String,
    value: String,
    visible: Boolean,
    onToggleVisible: () -> Unit,
    onChange: (String) -> Unit
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label) },
        singleLine = true,
        visualTransformation = if (visible) VisualTransformation.None
        else PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        trailingIcon = {
            IconButton(onClick = onToggleVisible) {
                Icon(
                    if (visible) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                    if (visible) "隐藏密码" else "显示密码"
                )
            }
        },
        modifier = Modifier.fillMaxWidth()
    )
}

package xyz.tradingjournal.app

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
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

private const val IMAGE_PAGE_SIZE = 48
private const val UNCATEGORIZED = "__uncategorized__"

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ImagesScreen(api: Api, tablet: Boolean) {
    var images by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var categories by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var total by remember { mutableIntStateOf(0) }
    var page by remember { mutableIntStateOf(1) }
    var category by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var loadingMore by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var preview by remember { mutableStateOf<JSONObject?>(null) }
    var deleting by remember { mutableStateOf<JSONObject?>(null) }
    var uploadUri by remember { mutableStateOf<Uri?>(null) }
    val scope = rememberCoroutineScope()

    val picker = rememberLauncherForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri: Uri? ->
        if (uri != null) uploadUri = uri
    }

    fun load(targetPage: Int, selectedCategory: String, append: Boolean) {
        if (append) loadingMore = true else loading = true
        scope.launch {
            try {
                val query = buildString {
                    append("/api/images?page=$targetPage&limit=$IMAGE_PAGE_SIZE")
                    if (selectedCategory.isNotBlank()) {
                        append("&category=${Api.encode(selectedCategory)}")
                    }
                }
                val response = withContext(Dispatchers.IO) { api.request(query) }
                val items = response.arrayOf("images", "items", "data")
                images = if (append) images + items else items
                total = response.int("total", images.size)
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

    fun reload() = load(1, category, append = false)

    fun loadCategories() {
        scope.launch {
            try {
                val response = withContext(Dispatchers.IO) {
                    api.request("/api/images/categories")
                }
                categories = response.arrayOf("categories", "items", "data")
            } catch (_: Exception) {
                // 分类拉不到时只显示“全部”，不阻塞图片列表。
            }
        }
    }

    LaunchedEffect(Unit) {
        loadCategories()
        load(1, "", append = false)
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("图片库", fontWeight = FontWeight.Bold)
                        Text(
                            if (total > 0) "共 $total 张" else "K线截图与资料图",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                },
                actions = {
                    IconButton(
                        onClick = {
                            loadCategories()
                            reload()
                        },
                        enabled = !loading
                    ) {
                        Icon(Icons.Default.Refresh, "刷新")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                )
            )
        },
        floatingActionButton = {
            FloatingActionButton(onClick = { picker.launch("image/*") }) {
                Icon(Icons.Default.AddPhotoAlternate, "上传图片")
            }
        }
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            val categoryOptions = remember(categories) {
                val options = mutableListOf("" to "全部")
                categories.forEach { item ->
                    val value = item.text("value").ifBlank { item.text("label") }
                    if (value.isNotBlank()) {
                        val count = item.int("image_count", -1)
                        val label = item.textOr("label", value)
                        options.add(value to if (count >= 0) "$label ($count)" else label)
                    }
                }
                options.add(UNCATEGORIZED to "未分类")
                options.distinctBy { it.first }
            }
            ChipsRow(
                options = categoryOptions,
                selected = category,
                onSelect = { value ->
                    category = value
                    load(1, value, append = false)
                },
                modifier = Modifier.padding(horizontal = 16.dp)
            )
            if (!actionError.isNullOrBlank()) {
                Spacer(Modifier.height(8.dp))
                Box(Modifier.padding(horizontal = 16.dp)) {
                    MessageText(actionError, isError = true)
                }
            }
            Spacer(Modifier.height(12.dp))
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    loading && images.isEmpty() -> LoadingState("正在加载图片…")
                    error != null && images.isEmpty() -> ErrorState(error!!) { reload() }
                    images.isEmpty() -> EmptyState(
                        "暂无图片",
                        "点右下角按钮从相册上传K线截图",
                        Icons.Default.PhotoLibrary,
                        actionText = "上传图片",
                        onAction = { picker.launch("image/*") }
                    )
                    else -> {
                        // 按分类分组：组头整行展示分类名与张数，组内网格排列。
                        val categoryOrder = categories.map {
                            it.text("value").ifBlank { it.text("label") }
                        }.filter { it.isNotBlank() }
                        val grouped = images.groupBy {
                            it.text("category").ifBlank { "未分类" }
                        }.entries.sortedWith(
                            compareBy(
                                { (name, _) ->
                                    when {
                                        name == "未分类" -> Int.MAX_VALUE
                                        categoryOrder.indexOf(name) >= 0 ->
                                            categoryOrder.indexOf(name)
                                        else -> categoryOrder.size
                                    }
                                },
                                { (name, _) -> name }
                            )
                        )
                        LazyVerticalGrid(
                            columns = GridCells.Fixed(if (tablet) 4 else 2),
                            contentPadding = PaddingValues(
                                start = 16.dp, end = 16.dp, bottom = 96.dp
                            ),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier.fillMaxSize()
                        ) {
                            grouped.forEach { (groupName, groupImages) ->
                                item(
                                    key = "group-$groupName",
                                    span = { GridItemSpan(maxLineSpan) }
                                ) {
                                    Row(
                                        Modifier.fillMaxWidth().padding(top = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Text(
                                            groupName,
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.Bold,
                                            softWrap = true,
                                            maxLines = 2,
                                            modifier = Modifier.weight(1f)
                                        )
                                        Text(
                                            "${groupImages.size} 张",
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            style = MaterialTheme.typography.bodySmall
                                        )
                                    }
                                }
                                items(groupImages, key = { it.int("id") }) { image ->
                                    ImageCard(api, image) { preview = image }
                                }
                            }
                        if (images.size < total) {
                            item(span = { GridItemSpan(maxLineSpan) }) {
                                OutlinedButton(
                                    onClick = { load(page + 1, category, append = true) },
                                    enabled = !loadingMore,
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    if (loadingMore) {
                                        CircularProgressIndicator(
                                            Modifier.size(18.dp), strokeWidth = 2.dp
                                        )
                                        Spacer(Modifier.width(8.dp))
                                    }
                                    Text("加载更多（${images.size} / $total）")
                                }
                            }
                        }
                        }
                    }
                }
                if (loading && images.isNotEmpty()) {
                    LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopCenter))
                }
            }
        }
    }

    preview?.let { image ->
        ImagePreviewDialog(
            api = api,
            image = image,
            onClose = { preview = null },
            onDelete = { deleting = image }
        )
    }

    deleting?.let { image ->
        ConfirmDialog(
            title = "删除图片",
            message = "确定删除这张图片吗？数据库记录与存储对象都会清除，无法恢复。",
            confirmText = "删除",
            onDismiss = { deleting = null },
            onConfirm = {
                deleting = null
                scope.launch {
                    try {
                        withContext(Dispatchers.IO) {
                            api.request("/api/images/${image.int("id")}", "DELETE")
                        }
                        preview = null
                        loadCategories()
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

    uploadUri?.let { uri ->
        UploadDialog(
            api = api,
            uri = uri,
            categoryOptions = categories.mapNotNull { item ->
                item.text("value").ifBlank { item.text("label") }.takeIf { it.isNotBlank() }
            },
            defaultCategory = if (category == UNCATEGORIZED) "" else category,
            onClose = { uploadUri = null },
            onUploaded = {
                uploadUri = null
                loadCategories()
                category = ""
                load(1, "", append = false)
            }
        )
    }
}

@Composable
private fun ImageCard(api: Api, image: JSONObject, onClick: () -> Unit) {
    val title = image.text("display_name")
        .ifBlank { image.text("caption") }
        .ifBlank { image.text("filename") }
        .ifBlank { "图片 ${image.int("id")}" }
    AppCard(Modifier.fillMaxWidth().clickable { onClick() }) {
        Column {
            RemoteImage(
                api = api,
                url = image.text("url").ifBlank { image.text("public_url") },
                modifier = Modifier.fillMaxWidth().aspectRatio(4f / 3f),
                contentScale = ContentScale.Crop
            )
            Column(Modifier.padding(12.dp)) {
                Text(
                    title,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                val subtitle = listOf(
                    image.text("category"),
                    image.text("created_at").take(10)
                ).filter { it.isNotBlank() }.joinToString(" · ")
                if (subtitle.isNotBlank()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        subtitle,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
private fun ImagePreviewDialog(
    api: Api,
    image: JSONObject,
    onClose: () -> Unit,
    onDelete: () -> Unit
) {
    var scale by remember(image.int("id")) { mutableStateOf(1f) }
    var offset by remember(image.int("id")) { mutableStateOf(Offset.Zero) }
    val transformState = rememberTransformableState { zoomChange, panChange, _ ->
        scale = (scale * zoomChange).coerceIn(1f, 5f)
        offset = if (scale <= 1f) Offset.Zero else offset + panChange
    }
    Dialog(
        onDismissRequest = onClose,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        AppCard(Modifier.fillMaxSize().padding(16.dp)) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        image.text("display_name")
                            .ifBlank { image.text("caption") }
                            .ifBlank { image.text("filename") }
                            .ifBlank { "图片预览" },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold,
                        softWrap = true,
                        maxLines = 2,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = onDelete) {
                        Icon(
                            Icons.Default.Delete, "删除图片",
                            tint = MaterialTheme.colorScheme.error
                        )
                    }
                    IconButton(onClick = onClose) { Icon(Icons.Default.Close, "关闭") }
                }
                // 详情整页可上下滑动：大图在上，分类/标签/说明等信息在下，滑到底看全。
                Column(
                    Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 12.dp)
                ) {
                    Box(
                        Modifier.fillMaxWidth().height(460.dp)
                            .clip(RoundedCornerShape(16.dp))
                            // 双击在 1x / 2.5x 间切换；放大后可拖动平移（transformable 仅放大时启用，
                            // 不与外层上下滑动抢手势）。
                            .pointerInput(image.int("id")) {
                                detectTapGestures(onDoubleTap = {
                                    if (scale > 1f) {
                                        scale = 1f
                                        offset = Offset.Zero
                                    } else {
                                        scale = 2.5f
                                    }
                                })
                            }
                            .transformable(transformState, enabled = scale > 1f)
                    ) {
                        RemoteImage(
                            api = api,
                            url = image.text("url").ifBlank { image.text("public_url") },
                            modifier = Modifier.fillMaxSize().graphicsLayer(
                                scaleX = scale,
                                scaleY = scale,
                                translationX = offset.x,
                                translationY = offset.y
                            ),
                            contentScale = ContentScale.Fit
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    Text(
                        if (scale > 1f) "已放大，可拖动查看 · 双击还原"
                        else "上下滑动查看详情 · 双击放大图片",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall
                    )
                    Spacer(Modifier.height(12.dp))
                    val details = listOf(
                        "分类" to image.text("category").ifBlank { "未分类" },
                        "标签" to image.text("tags"),
                        "说明" to image.text("caption"),
                        "文件名" to image.text("filename"),
                        "大小" to fmtBytes(image.numOrNull("size") ?: image.numOrNull("size_bytes")),
                        "上传时间" to image.text("created_at")
                    ).filter { it.second.isNotBlank() && it.second != "-" }
                    details.forEach { (label, value) ->
                        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                            Text(
                                label,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.width(76.dp)
                            )
                            Text(value, Modifier.weight(1f), softWrap = true)
                        }
                    }
                    Spacer(Modifier.height(24.dp))
                }
            }
        }
    }
}

@Composable
private fun UploadDialog(
    api: Api,
    uri: Uri,
    categoryOptions: List<String>,
    defaultCategory: String,
    onClose: () -> Unit,
    onUploaded: () -> Unit
) {
    var caption by remember { mutableStateOf("") }
    var category by remember { mutableStateOf(defaultCategory) }
    var uploading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    AlertDialog(
        onDismissRequest = { if (!uploading) onClose() },
        title = { Text("上传图片") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                OutlinedTextField(
                    value = caption,
                    onValueChange = { caption = it },
                    label = { Text("说明（可选）") },
                    supportingText = { Text("${caption.length}/200") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OptionField(
                    label = "分类（可选）",
                    value = category,
                    options = categoryOptions,
                    onValueChange = { category = it },
                    placeholder = "未分类"
                )
                MessageText(error, isError = true)
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    uploading = true
                    error = null
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) {
                                api.uploadImage(uri, caption, category)
                            }
                            onUploaded()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = e.message ?: "上传失败"
                        } finally {
                            uploading = false
                        }
                    }
                },
                enabled = !uploading
            ) {
                if (uploading) {
                    CircularProgressIndicator(
                        Modifier.size(18.dp),
                        color = MaterialTheme.colorScheme.onPrimary,
                        strokeWidth = 2.dp
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Text(if (uploading) "上传中…" else "上传")
            }
        },
        dismissButton = {
            TextButton(onClick = onClose, enabled = !uploading) { Text("取消") }
        }
    )
}

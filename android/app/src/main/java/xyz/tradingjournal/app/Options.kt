package xyz.tradingjournal.app

import org.json.JSONObject

/** 自定义设置的分类名（与网页版 settings.category 对应）。 */
val SettingCategories: List<Pair<String, String>> = listOf(
    "symbol" to "交易品种",
    "timeframe" to "时间级别",
    "trade_type" to "交易类型",
    "market_cycle" to "市场周期",
    "pattern" to "形态",
    "exit_type" to "离场方式",
    "image_category" to "图片分类"
)

fun categoryLabel(category: String): String =
    SettingCategories.firstOrNull { it.first == category }?.second ?: category

/**
 * 拉取全部自定义设置并扁平化为列表。
 * 优先 GET /api/settings（顶层数组），失败再试 GET /api/settings/all（按分类分组的对象）。
 * 两者都失败时返回空列表，调用方退化为文本输入。
 */
fun loadSettingsList(api: Api): List<JSONObject> {
    try {
        val fromList = api.request("/api/settings").arrayOf("items", "settings", "data")
        if (fromList.isNotEmpty()) return fromList
    } catch (_: Exception) {
        // 继续尝试分组接口
    }
    return try {
        flattenGroupedSettings(api.request("/api/settings/all"))
    } catch (_: Exception) {
        emptyList()
    }
}

/** 把 {category: [setting, ...]} 形式的分组响应扁平化。 */
fun flattenGroupedSettings(root: JSONObject): List<JSONObject> {
    // 形如 {"groups": {...}} 或 {"data": {...}} 时先下钻一层
    val groups = root.optJSONObject("groups") ?: root.optJSONObject("data") ?: root
    val result = mutableListOf<JSONObject>()
    val keys = groups.keys()
    while (keys.hasNext()) {
        val category = keys.next()
        val array = groups.optJSONArray(category) ?: continue
        for (item in array.objs()) {
            if (item.text("category").isBlank()) item.put("category", category)
            result.add(item)
        }
    }
    return result
}

/**
 * 按分类整理启用的选项值：category -> [value, ...]。
 * pattern 与 patterns 两种分类名互相兼容。
 */
fun settingOptions(api: Api): Map<String, List<String>> {
    val grouped = linkedMapOf<String, MutableList<String>>()
    for (item in loadSettingsList(api)) {
        if (!item.isActive()) continue
        val category = item.text("category")
        val value = item.text("value").ifBlank { item.text("label") }
        if (category.isBlank() || value.isBlank()) continue
        val list = grouped.getOrPut(category) { mutableListOf() }
        if (value !in list) list.add(value)
    }
    // 形态分类两种命名互通
    val pattern = grouped["pattern"].orEmpty()
    val patterns = grouped["patterns"].orEmpty()
    if (pattern.isNotEmpty() || patterns.isNotEmpty()) {
        val merged = (pattern + patterns).distinct()
        grouped["pattern"] = merged.toMutableList()
        grouped["patterns"] = merged.toMutableList()
    }
    return grouped
}

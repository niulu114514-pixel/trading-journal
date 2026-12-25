package xyz.tradingjournal.app

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp

/** 交易语义色：盈利绿、亏损红、多单绿、空单红。浅色下用更深一档保证对比度。 */
object TradeColors {
    val Profit = Color(0xFF34D399)
    val Loss = Color(0xFFF87171)
    val Long = Color(0xFF34D399)
    val Short = Color(0xFFF87171)
    val Flat = Color(0xFF94A3B8)
    val Accent = Color(0xFF38BDF8)
    val Amber = Color(0xFFFBBF24)
}

/** 当前界面风格（玻璃 / 莫奈），供 AppCard 等组件调整圆角、半透明与描边。 */
val LocalUiStyle = staticCompositionLocalOf { UiStyle.GLASS }

/** 当前是否深色（已按主题模式解析），供语义色与渐变背景使用。 */
val LocalDarkTheme = staticCompositionLocalOf { true }

private val DarkScheme = darkColorScheme(
    primary = Color(0xFF34D399),
    onPrimary = Color(0xFF052E22),
    primaryContainer = Color(0xFF0B3D2E),
    onPrimaryContainer = Color(0xFFA7F3D0),
    secondary = Color(0xFF38BDF8),
    onSecondary = Color(0xFF082F49),
    secondaryContainer = Color(0xFF0C3552),
    onSecondaryContainer = Color(0xFFBAE6FD),
    tertiary = Color(0xFFFBBF24),
    onTertiary = Color(0xFF451A03),
    tertiaryContainer = Color(0xFF4A2E08),
    onTertiaryContainer = Color(0xFFFDE68A),
    background = Color(0xFF0B1220),
    onBackground = Color(0xFFE2E8F0),
    surface = Color(0xFF111C2E),
    onSurface = Color(0xFFE2E8F0),
    surfaceVariant = Color(0xFF1B2A42),
    onSurfaceVariant = Color(0xFF94A3B8),
    surfaceContainerLowest = Color(0xFF08101D),
    surfaceContainerLow = Color(0xFF0E1828),
    surfaceContainer = Color(0xFF132036),
    surfaceContainerHigh = Color(0xFF1A2A45),
    surfaceContainerHighest = Color(0xFF223453),
    outline = Color(0xFF334155),
    outlineVariant = Color(0xFF24344D),
    error = Color(0xFFF87171),
    onError = Color(0xFF450A0A),
    errorContainer = Color(0xFF4C1111),
    onErrorContainer = Color(0xFFFECACA)
)

/** 真正的浅色方案（此前只有深色，浅色偏好只落盘不生效）。 */
private val LightScheme = lightColorScheme(
    primary = Color(0xFF047857),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD1FAE5),
    onPrimaryContainer = Color(0xFF064E3B),
    secondary = Color(0xFF0369A1),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFE0F2FE),
    onSecondaryContainer = Color(0xFF0C4A6E),
    tertiary = Color(0xFFB45309),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFFEF3C7),
    onTertiaryContainer = Color(0xFF78350F),
    background = Color(0xFFF4F7FA),
    onBackground = Color(0xFF0F172A),
    surface = Color(0xFFFFFFFF),
    onSurface = Color(0xFF0F172A),
    surfaceVariant = Color(0xFFE2E8F0),
    onSurfaceVariant = Color(0xFF475569),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = Color(0xFFF8FAFC),
    surfaceContainer = Color(0xFFFFFFFF),
    surfaceContainerHigh = Color(0xFFF1F5F9),
    surfaceContainerHighest = Color(0xFFE2E8F0),
    outline = Color(0xFF94A3B8),
    outlineVariant = Color(0xFFCBD5E1),
    error = Color(0xFFDC2626),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFEE2E2),
    onErrorContainer = Color(0xFF7F1D1D)
)

/**
 * iOS 玻璃风格：大圆角 + 半透明表面（卡片透出底色形成毛玻璃感）+ 高光描边。
 * Compose 无原生 backdrop blur，半透明叠加 + 柔和底色是最接近的近似。
 */
private val GlassLightScheme = lightColorScheme(
    primary = Color(0xFF007AFF),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD6E9FF),
    onPrimaryContainer = Color(0xFF003A75),
    secondary = Color(0xFF34C759),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = Color(0xFFD9F5E0),
    onSecondaryContainer = Color(0xFF0B4D22),
    tertiary = Color(0xFFFF9500),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = Color(0xFFFFEAD1),
    onTertiaryContainer = Color(0xFF6B3A00),
    background = Color(0xFFEDF1F7),
    onBackground = Color(0xFF10141B),
    surface = Color(0xBFFFFFFF),
    onSurface = Color(0xFF10141B),
    surfaceVariant = Color(0x99E4EAF2),
    onSurfaceVariant = Color(0xFF5B6675),
    surfaceContainerLowest = Color(0xCCFFFFFF),
    surfaceContainerLow = Color(0xA6FFFFFF),
    surfaceContainer = Color(0xB3FFFFFF),
    surfaceContainerHigh = Color(0xD9FFFFFF),
    surfaceContainerHighest = Color(0xE6FFFFFF),
    outline = Color(0xFFB9C4D2),
    outlineVariant = Color(0x66FFFFFF),
    error = Color(0xFFFF3B30),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFE0DE),
    onErrorContainer = Color(0xFF7A0C07)
)

private val GlassDarkScheme = darkColorScheme(
    primary = Color(0xFF0A84FF),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFF0B3557),
    onPrimaryContainer = Color(0xFFC7E4FF),
    secondary = Color(0xFF30D158),
    onSecondary = Color(0xFF04260F),
    secondaryContainer = Color(0xFF0E3B1D),
    onSecondaryContainer = Color(0xFFC9F5D5),
    tertiary = Color(0xFFFF9F0A),
    onTertiary = Color(0xFF3A2000),
    tertiaryContainer = Color(0xFF4A2E05),
    onTertiaryContainer = Color(0xFFFFE3B3),
    background = Color(0xFF0A0E14),
    onBackground = Color(0xFFF2F5F9),
    surface = Color(0x1FFFFFFF),
    onSurface = Color(0xFFF2F5F9),
    surfaceVariant = Color(0x26FFFFFF),
    onSurfaceVariant = Color(0xFF9AA7B8),
    surfaceContainerLowest = Color(0x14000000),
    surfaceContainerLow = Color(0x14FFFFFF),
    surfaceContainer = Color(0x1AFFFFFF),
    surfaceContainerHigh = Color(0x26FFFFFF),
    surfaceContainerHighest = Color(0x33FFFFFF),
    outline = Color(0xFF3A4657),
    outlineVariant = Color(0x40FFFFFF),
    error = Color(0xFFFF453A),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFF4C1111),
    onErrorContainer = Color(0xFFFFD9D6)
)

private val GlassShapes = Shapes(
    extraSmall = RoundedCornerShape(10.dp),
    small = RoundedCornerShape(14.dp),
    medium = RoundedCornerShape(20.dp),
    large = RoundedCornerShape(26.dp),
    extraLarge = RoundedCornerShape(34.dp)
)

private val MonetShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp)
)

/**
 * 双风格主题：[style] 玻璃（iOS 毛玻璃感）/ 莫奈（Material You 动态取色，
 * Android 12 以下回落到内置浅/深方案）；[mode] 浅色 / 深色 / 跟随系统，即时生效。
 */
@Composable
fun TradingJournalTheme(
    mode: ThemeMode = ThemeMode.DARK,
    style: UiStyle = UiStyle.GLASS,
    content: @Composable () -> Unit
) {
    val dark = when (mode) {
        ThemeMode.DARK -> true
        ThemeMode.LIGHT -> false
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
    }
    val context = LocalContext.current
    val scheme: ColorScheme = when (style) {
        UiStyle.GLASS -> if (dark) GlassDarkScheme else GlassLightScheme
        UiStyle.MONET -> when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ->
                if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
            dark -> DarkScheme
            else -> LightScheme
        }
    }
    CompositionLocalProvider(LocalUiStyle provides style, LocalDarkTheme provides dark) {
        MaterialTheme(
            colorScheme = scheme,
            shapes = if (style == UiStyle.GLASS) GlassShapes else MonetShapes,
            content = content
        )
    }
}

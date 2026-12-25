package xyz.tradingjournal.app

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/** 交易语义色：盈利绿、亏损红、多单绿、空单红。 */
object TradeColors {
    val Profit = Color(0xFF34D399)
    val Loss = Color(0xFFF87171)
    val Long = Color(0xFF34D399)
    val Short = Color(0xFFF87171)
    val Flat = Color(0xFF94A3B8)
    val Accent = Color(0xFF38BDF8)
    val Amber = Color(0xFFFBBF24)
}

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

private val AppShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp)
)

@Composable
fun TradingJournalTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = DarkScheme, shapes = AppShapes, content = content)
}

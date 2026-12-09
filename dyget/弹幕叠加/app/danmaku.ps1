param(
  [int]$FontSize = 30,
  [double]$Speed = 180,
  [int]$MaxItems = 26,
  [double]$Opacity = 0.95,
  [int]$Margin = 48,
  [ValidateSet('full', 'half', 'quarter')][string]$Region = 'full',
  [switch]$Status,
  [switch]$Stats,
  [int]$DemoInterval = 900,
  [switch]$Demo
)

# 弹幕覆盖层：全屏、透明、置顶、鼠标穿透
# 数据来自 runtime/danmaku.jsonl（由 app/server.js 追加写入）

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class DW {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h, int id, uint mod, uint vk);
  [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr h, int id);
  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_TRANSPARENT = 0x00000020;
  public const int WS_EX_TOOLWINDOW = 0x00000080;
  public const int WS_EX_NOACTIVATE = 0x08000000;
  public const int WS_EX_TOPMOST = 0x00000008;
  public static IntPtr TOPMOST { get { return new IntPtr(-1); } }
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOACTIVATE = 0x0010;
}
'@

$root = Split-Path -Parent $PSScriptRoot
$feed = Join-Path $PSScriptRoot '..\runtime\danmaku.jsonl'
$feed = [IO.Path]::GetFullPath($feed)

# ---------- 窗口 ----------

$win = New-Object System.Windows.Window
$win.WindowStyle = 'None'
$win.AllowsTransparency = $true
$win.Background = [System.Windows.Media.Brushes]::Transparent
$win.Topmost = $true
$win.ShowInTaskbar = $false
$win.ShowActivated = $false
$win.ResizeMode = 'NoResize'
$win.WindowStartupLocation = 'Manual'

# 窗口只覆盖要出弹幕的那一块，且一律贴着屏幕顶部。全屏透明窗口在 WPF 里走软件渲染，
# 每帧重画的面积越小越顺：四分之一屏时面积只有全屏的 1/4。
$scrW = [System.Windows.SystemParameters]::PrimaryScreenWidth
$scrH = [System.Windows.SystemParameters]::PrimaryScreenHeight
$winTop = 0
$winH = $scrH
if ($Region -eq 'half') { $winH = [int]($scrH * 0.5) }
elseif ($Region -eq 'quarter') { $winH = [int]($scrH * 0.25) }

$win.Left = 0
$win.Top = $winTop
$win.Width = $scrW
$win.Height = $winH
$win.Opacity = $Opacity

$canvas = New-Object System.Windows.Controls.Canvas
$canvas.Background = [System.Windows.Media.Brushes]::Transparent
$win.Content = $canvas

$fontFamily = New-Object System.Windows.Media.FontFamily("Microsoft YaHei, Segoe UI")
$bold = [System.Windows.FontWeights]::SemiBold
$lineH = [Math]::Ceiling($FontSize * 1.55)
$maxW = $win.Width - 2 * $Margin

$shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
$shadow.Color = [System.Windows.Media.Colors]::Black
$shadow.BlurRadius = 7
$shadow.ShadowDepth = 0
$shadow.Opacity = 0.95

$brushUser = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(126, 226, 255))
$brushText = [System.Windows.Media.Brushes]::White
$brushGift = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(255, 208, 112))
$brushEnter = New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.Color]::FromRgb(190, 190, 200))

$items = New-Object System.Collections.ArrayList

# 弹幕轨道：一条弹幕占一行，从右边缘往左走。新弹幕上轨前先看那条轨道让没让开，
# 让开了才放进去，避免后一条追尾前一条糊成一团。
#
# 区域一律贴屏幕顶部：full 整屏 / half 上 1/2 / quarter 上 1/4
$laneH = $lineH
$laneCount = [Math]::Max(1, [Math]::Floor(($win.Height - $Margin) / $laneH))
$laneGap = 48
$laneLast = New-Object object[] $laneCount
$maxBubble = [Math]::Min($maxW, $win.Width * 0.62)

# 待上轨队列。一次可能涌进几十条（开窗时回放最近的弹幕、直播间刷屏），
# 如果同一轮全部排上去，条条都停在右边缘同一个 x，轨道判定全是"占着"、
# 保底选轨又总是选中同一条，结果全挤在一起。改成定时逐条放行，
# 放不进去就等下一轮，让每条都有时间往前挪。
$script:queue = New-Object System.Collections.ArrayList
$script:queueMax = 12

function Get-FreeLane {
  param([double]$w)
  # 空轨道优先，其次才是"上一条已经让开"的轨道。同档位里随机挑，避免总用最上面那条
  $empty = New-Object System.Collections.ArrayList
  $ready = New-Object System.Collections.ArrayList
  for ($i = 0; $i -lt $laneCount; $i++) {
    $last = $laneLast[$i]
    if (-not $last) { [void]$empty.Add($i) }
    elseif (($last.X + $last.W + $laneGap) -le $win.Width) { [void]$ready.Add($i) }
  }
  if ($empty.Count -gt 0) { return $empty[(Get-Random -Maximum $empty.Count)] }
  if ($ready.Count -gt 0) { return $ready[(Get-Random -Maximum $ready.Count)] }
  return -1
}

function Add-Bubble {
  param([string]$user, [string]$text, [string]$kind)

  $tb = New-Object System.Windows.Controls.TextBlock
  $tb.FontFamily = $fontFamily
  $tb.FontSize = $FontSize
  $tb.FontWeight = $bold
  $tb.MaxWidth = $maxBubble
  $tb.TextTrimming = 'CharacterEllipsis'
  $tb.Effect = $shadow

  # 把文字连同投影烘焙成一张位图，之后平移只是搬这张图，不用每帧重算阴影。
  # 透明底上不能用 ClearType，会出彩边。
  $cache = New-Object System.Windows.Media.BitmapCache
  $cache.EnableClearType = $false
  $tb.CacheMode = $cache

  $bText = $brushText
  if ($kind -eq 'gift') { $bText = $brushGift }
  elseif ($kind -eq 'enter') { $bText = $brushEnter }
  elseif ($kind -eq 'like') { $bText = $brushEnter }

  if ($user) {
    $r1 = New-Object System.Windows.Documents.Run($user)
    $r1.Foreground = $brushUser
    [void]$tb.Inlines.Add($r1)
    $r2 = New-Object System.Windows.Documents.Run('：')
    $r2.Foreground = $bText
    [void]$tb.Inlines.Add($r2)
  }
  $r3 = New-Object System.Windows.Documents.Run($text)
  $r3.Foreground = $bText
  [void]$tb.Inlines.Add($r3)

  # 上轨之前量一下宽度：轨道让位、出屏删除都要用
  $tb.Measure((New-Object System.Windows.Size -ArgumentList ([double]::PositiveInfinity), ([double]::PositiveInfinity)))
  $w = [Math]::Ceiling($tb.DesiredSize.Width)
  if ($w -le 0) { $w = $FontSize * 4 }

  $lane = Get-FreeLane -w $w
  if ($lane -lt 0) { return $false }   # 所有轨道都还占着，这条留着下一轮再放

  # 用 TranslateTransform 平移，不走 Canvas.Left：
  # 改附加属性会触发布局计算，改 transform 只重新合成，每帧成本低得多
  $x = [double]$win.Width
  $y = $Margin + $lane * $laneH

  $tt = New-Object System.Windows.Media.TranslateTransform($x, 0)
  $tb.RenderTransform = $tt
  [System.Windows.Controls.Canvas]::SetLeft($tb, 0)
  [System.Windows.Controls.Canvas]::SetTop($tb, $y)
  [void]$canvas.Children.Add($tb)

  $it = [pscustomobject]@{ El = $tb; X = $x; Y = $y; W = $w; Lane = $lane; Tr = $tt }
  $laneLast[$lane] = $it
  [void]$items.Add($it)

  while ($items.Count -gt $MaxItems) {
    $old = $items[0]
    $canvas.Children.Remove($old.El)
    # 轨道记录要跟着清掉，否则那条轨道会一直以为还被它占着
    if ([object]::ReferenceEquals($laneLast[$old.Lane], $old)) { $laneLast[$old.Lane] = $null }
    $items.RemoveAt(0)
  }
  return $true
}

function Add-Raw([string]$raw) {
  $u = ''
  $t = $raw
  $i = $raw.IndexOfAny([char[]]@([char]0xFF1A, [char]0x3A))
  if ($i -gt 0) {
    $u = $raw.Substring(0, $i).Trim()
    $t = $raw.Substring($i + 1).Trim()
  }
  Add-Bubble -user $u -text $t -kind 'chat'
}

# ---------- 读数据 ----------

$script:pos = 0L
$script:pending = New-Object System.Collections.ArrayList

function Read-Feed {
  if (-not (Test-Path -LiteralPath $feed)) { return }
  $len = (Get-Item -LiteralPath $feed).Length
  if ($len -lt $script:pos) { $script:pos = 0L }
  if ($len -le $script:pos) { return }

  $fs = [IO.File]::Open($feed, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try {
    [void]$fs.Seek($script:pos, [IO.SeekOrigin]::Begin)
    $buf = New-Object byte[] ($len - $script:pos)
    $read = $fs.Read($buf, 0, $buf.Length)
    $txt = [Text.Encoding]::UTF8.GetString($buf, 0, $read)
  } finally { $fs.Dispose() }

  # 只处理完整的行，半行留着下轮再读，避免 JSON 被截断
  $lastNl = $txt.LastIndexOf("`n")
  if ($lastNl -lt 0) { return }
  $ok = $txt.Substring(0, $lastNl)
  $used = [Text.Encoding]::UTF8.GetByteCount($ok) + 1
  $script:pos += $used

  foreach ($line in ($ok -split "`n")) {
    $line = $line.Trim()
    if (-not $line) { continue }
    try {
      $o = $line | ConvertFrom-Json
      [void]$script:pending.Add($o)
    } catch {}
  }
}

$sw = [Diagnostics.Stopwatch]::StartNew()
$lastAnimate = 0.0
$script:frames = 0

function Ontick {
  $nowMs = $sw.Elapsed.TotalMilliseconds
  $dt = $nowMs - $script:lastAnimate
  if ($dt -lt 1) { return }
  $script:lastAnimate = $nowMs

  $shift = $Speed * ($dt / 1000.0)
  for ($i = $items.Count - 1; $i -ge 0; $i--) {
    $it = $items[$i]
    $it.X = $it.X - $shift
    if (($it.X + $it.W) -lt 0) {
      $canvas.Children.Remove($it.El)
      if ([object]::ReferenceEquals($laneLast[$it.Lane], $it)) { $laneLast[$it.Lane] = $null }
      $items.RemoveAt($i)
    } else {
      $it.Tr.X = $it.X
    }
  }
  $script:frames++
}
$script:lastAnimate = 0.0

# ---------- 定时器 ----------

# 放行一条：能上轨就出队，上不去就等下一轮
function Admit {
  if ($script:queue.Count -eq 0) { return }
  $o = $script:queue[0]
  if (Add-Bubble -user $o.u -text $o.t -kind $o.k) { $script:queue.RemoveAt(0) }
}

$poll = New-Object System.Windows.Threading.DispatcherTimer
$poll.Interval = [TimeSpan]::FromMilliseconds(120)
$poll.Add_Tick({
  # 采集端重启、文件被换掉的那一瞬间会读不到，别让整个窗口跟着崩
  try {
    if (-not $Demo) { Read-Feed }
    while ($script:pending.Count -gt 0) {
      $o = $script:pending[0]
      $script:pending.RemoveAt(0)
      [void]$script:queue.Add($o)
    }
    # 队列太长说明进得比出得快，丢最旧的、留最新的，别让画面一直播老弹幕
    while ($script:queue.Count -gt $script:queueMax) { $script:queue.RemoveAt(0) }
  } catch {
    $script:pos = 0L
  }
})

$pump = New-Object System.Windows.Threading.DispatcherTimer
$pump.Interval = [TimeSpan]::FromMilliseconds(70)
$pump.Add_Tick({ Admit })

$anim = New-Object System.Windows.Threading.DispatcherTimer
$anim.Interval = [TimeSpan]::FromMilliseconds(8)
$anim.Add_Tick({ Ontick })

$rePin = New-Object System.Windows.Threading.DispatcherTimer
$rePin.Interval = [TimeSpan]::FromSeconds(2)
$rePin.Add_Tick({
  $h = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
  [void][DW]::SetWindowPos($h, [DW]::TOPMOST, 0, 0, 0, 0, [DW]::SWP_NOSIZE -bor [DW]::SWP_NOMOVE -bor [DW]::SWP_NOACTIVATE)
})

$demoTimer = New-Object System.Windows.Threading.DispatcherTimer
$demoTimer.Interval = [TimeSpan]::FromMilliseconds($DemoInterval)
$demoTimer.Add_Tick({
  $names = @('小林', '阿杰', '橙子', '夜行', 'K', '小明', '老王', '糖糖')
  $words = @('这波操作可以', '主播今天状态不错', '钻石点点点', '这个地图我熟', '下班了明天见', '666', '刚来，讲到哪了')
  $n = $names[(Get-Random -Minimum 0 -Maximum $names.Count)]
  $w = $words[(Get-Random -Minimum 0 -Maximum $words.Count)]
  [void]$script:queue.Add([pscustomobject]@{ u = $n; t = $w; k = 'chat' })
})

if ($Demo) { $demoTimer.Start() }

# -Stats：每 3 秒往 stdout 打一次实际渲染帧率和屏上条数，用来验证改动的效果
if ($Stats) {
  $fpsTimer = New-Object System.Windows.Threading.DispatcherTimer
  $fpsTimer.Interval = [TimeSpan]::FromSeconds(3)
  $fpsTimer.Add_Tick({
    $f = $script:frames
    $script:frames = 0
    # 顺便报一下当前占了几条轨道：全都挤在一条上时这个数会是 1
    $laneUsed = @{}
    foreach ($it in $items) { $laneUsed[$it.Lane] = 1 }
    $line = ("fps={0:N1}  onscreen={1}  lanes={2}/{3}  queued={4}" -f ($f / 3.0), $items.Count, $laneUsed.Count, $laneCount, $script:queue.Count)
    [Console]::WriteLine($line)
    try {
      $logPath = Join-Path $root 'runtime\fps.txt'
      [IO.File]::AppendAllText($logPath, $line + "`r`n")
    } catch {}
  })
  $fpsTimer.Start()
}

# ---------- 穿透与热键 ----------

$win.Add_SourceInitialized({
  $h = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
  $ex = [DW]::GetWindowLong($h, [DW]::GWL_EXSTYLE)
  $ex = $ex -bor [DW]::WS_EX_TRANSPARENT -bor [DW]::WS_EX_TOOLWINDOW -bor [DW]::WS_EX_NOACTIVATE
  [void][DW]::SetWindowLong($h, [DW]::GWL_EXSTYLE, $ex)
  [void][DW]::SetWindowPos($h, [DW]::TOPMOST, 0, 0, 0, 0, [DW]::SWP_NOSIZE -bor [DW]::SWP_NOMOVE -bor [DW]::SWP_NOACTIVATE)

  $src = [System.Windows.Interop.HwndSource]::FromHwnd($h)
  $src.AddHook({
    param($hw, $msg, $wParam, $lParam)
    if ($msg -eq 0x0312) {
      $win.Close()
    }
    return [IntPtr]::Zero
  })

  # Ctrl+Alt+D 退出
  [void][DW]::RegisterHotKey($h, 1, 0x0001 -bor 0x0002, 0x44)

  if ($Stats) {
    $msg = "win={0},{1} {2}x{3}" -f $win.Left, $win.Top, $win.Width, $win.Height
    [Console]::WriteLine($msg)
    try { [IO.File]::AppendAllText((Join-Path $root 'runtime\fps.txt'), $msg + "`r`n") } catch {}
  }
})

$win.Add_Closed({
  $h = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
  try { [void][DW]::UnregisterHotKey($h, 1) } catch {}
})

$poll.Start()
$pump.Start()
$anim.Start()
$rePin.Start()

[void]$win.ShowDialog()

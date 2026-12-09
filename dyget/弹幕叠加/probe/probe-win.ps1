<#
  probe-win.ps1 - 窗口层级探测（验证第 1 步）

  目的：看清小黄鸭补帧输出窗口的真实身份
        - 是不是 WS_EX_TOPMOST
        - 是不是覆盖整个屏幕
        - 在 z-order 里排第几，谁压在它上面
        - 窗口类名和样式（判断是不是无边框弹出窗）

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File probe-win.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File probe-win.ps1 -All
#>
param([switch]$All)

Add-Type -AssemblyName System.Windows.Forms

Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class WZ {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }

  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);

  public const uint GW_HWNDNEXT = 2;
  public const int GWL_EXSTYLE = -20;
  public const int GWL_STYLE = -16;
  public const int WS_EX_TOPMOST = 0x00000008;
  public const int WS_EX_LAYERED = 0x00080000;
  public const int WS_EX_TRANSPARENT = 0x00000020;
  public const int WS_EX_TOOLWINDOW = 0x00000080;
  public const int WS_EX_NOACTIVATE = 0x08000000;
  public const int WS_POPUP = -2147483648;

  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Txt(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
  public static RECT Rc(IntPtr h) { RECT r; GetWindowRect(h, out r); return r; }
}
'@

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$scrL = $screen.X
$scrT = $screen.Y
$scrR = $screen.X + $screen.Width
$scrB = $screen.Y + $screen.Height

"主屏 : $($screen.Width)x$($screen.Height)  左上 $scrL,$scrT"
""

$rows = @()
$h = [WZ]::GetTopWindow([IntPtr]::Zero)
$idx = 0

while ($h.ToInt64() -ne 0 -and $idx -lt 400) {
  $vis = [WZ]::IsWindowVisible($h)
  $ex = [WZ]::GetWindowLong($h, [WZ]::GWL_EXSTYLE)
  $st = [WZ]::GetWindowLong($h, [WZ]::GWL_STYLE)
  $r = [WZ]::Rc($h)
  $w = $r.Right - $r.Left
  $ht = $r.Bottom - $r.Top
  $cls = [WZ]::Cls($h)
  $txt = [WZ]::Txt($h)

  $procId = [uint32]0
  [void][WZ]::GetWindowThreadProcessId($h, [ref]$procId)
  $pname = '?'
  try { $pname = (Get-Process -Id ([int]$procId) -ErrorAction Stop).ProcessName } catch { $pname = '?' }

  $big = $vis -and $w -gt 100 -and $ht -gt 100
  if ($big -or $All) {
    $full = ($r.Left -le $scrL) -and ($r.Top -le $scrT) -and ($r.Right -ge $scrR) -and ($r.Bottom -ge $scrB)
    $isDuck = ($pname -match 'lossless') -or ($txt -match 'lossless') -or ($txt -match '小黄鸭')
    $shortTitle = $txt
    if ($shortTitle.Length -gt 24) { $shortTitle = $shortTitle.Substring(0, 24) }

    $rows += [pscustomobject]@{
      Z     = $idx
      Hwnd  = ('0x{0:X}' -f $h.ToInt64())
      Proc  = $pname
      Class = $cls
      Title = $shortTitle
      W     = $w
      H     = $ht
      Size  = "$w" + 'x' + "$ht"
      Pos   = "$($r.Left),$($r.Top)"
      Top   = [bool]($ex -band [WZ]::WS_EX_TOPMOST)
      Lay   = [bool]($ex -band [WZ]::WS_EX_LAYERED)
      Thru  = [bool]($ex -band [WZ]::WS_EX_TRANSPARENT)
      Full  = $full
      Pop   = [bool]($st -band [WZ]::WS_POPUP)
      Duck  = $isDuck
    }
  }

  $h = [WZ]::GetWindow($h, [WZ]::GW_HWNDNEXT)
  $idx++
}

if ($rows.Count -eq 0) {
  "没枚举到窗口（不太正常，先确认当前桌面有可见窗口）。"
  exit 1
}

"z-order 从 0 开始，0 是最上面的窗口。"
"T=TopMost  L=Layered  X=鼠标穿透  F=覆盖全屏。Z 会跳号，中间的小窗口被过滤了。"
""
"  Z 进程              尺寸        位置         T L X F  标题"
"  - ----------------- ----------- -----------  - - - -  ----"
foreach ($r in $rows) {
  $fl = '{0}{1}{2}{3}' -f ([int]$r.Top), ([int]$r.Lay), ([int]$r.Thru), ([int]$r.Full)
  '  {0,2} {1,-17} {2,-11} {3,-11}  {4}  {5}' -f $r.Z, $r.Proc, $r.Size, $r.Pos,
    ($fl[0] + ' ' + $fl[1] + ' ' + $fl[2] + ' ' + $fl[3]), $r.Title
}

"=================================================================="
"小黄鸭诊断"
"=================================================================="

$duck = @($rows | Where-Object { $_.Duck })
if ($duck.Count -eq 0) {
  ""
  "没有检测到小黄鸭窗口。"
  ""
  "请先：打开小黄鸭 -> 选好捕获窗口 -> 按 Ctrl+Alt+S 让补帧跑起来，再重新运行本脚本。"
  ""
  "（如果补帧已经在跑但还是找不到，可能是进程名不含 lossless，把 -All 加上再看一遍全表。）"
  exit 2
}

foreach ($d in $duck) {
  $ratio = [math]::Round(100.0 * ($d.W * $d.H) / ($screen.Width * $screen.Height), 1)
  "  窗口   : $($d.Hwnd)   类名 $($d.Class)"
  "  标题   : $($d.Title)"
  "  尺寸   : $($d.Size)   位置 $($d.Pos)   占屏 $ratio%"
  "  z-order: 第 $($d.Z) 位"
  "  标志   : TopMost=$($d.Top)  Layered=$($d.Lay)  鼠标穿透=$($d.Thru)  无边框弹出=$($d.Pop)"
  "  覆盖全屏: $($d.Full)"
  ""
}

# 补帧输出窗口的特征：覆盖大半个屏幕，且几乎一定带 TopMost。
# 如果只找到小尺寸、非 topmost 的窗口，那基本就是设置界面，说明还没按 Ctrl+Alt+S。
$d0 = $duck | Where-Object { $_.Top -or $_.Full } | Select-Object -First 1
if (-not $d0) { $d0 = $duck[0] }

$areaRatio = ($d0.W * $d0.H) / ($screen.Width * $screen.Height)
$looksLikeUi = ($areaRatio -lt 0.5) -and (-not $d0.Top)

$above = @($rows | Where-Object { $_.Z -lt $d0.Z })

"------------------------------------------------------------------"
if ($looksLikeUi) {
  "补帧还没启动。"
  ""
  "  检测到的窗口只占屏幕 $([math]::Round($areaRatio * 100, 1))%，也不是 TopMost，"
  "  这是小黄鸭的设置界面，不是补帧输出窗口。"
  ""
  "  请在直播间那个窗口上按 Ctrl+Alt+S（小黄鸭的默认热键），让它全屏输出，"
  "  然后重跑本脚本。在那之前，下面三条判断都不成立，先不做。"
} else {
  if ($d0.Top) {
    "结论 A：小黄鸭输出窗口是 TopMost。"
    "        普通窗口永远盖不住它，我们的弹幕层必须自己也设成 TopMost，"
    "        并且在小黄鸭之后抢到 topmost 组的队首。这就是路径 1 的关键争夺点。"
  } else {
    "结论 A：小黄鸭输出窗口不是 TopMost（出乎意料）。"
    "        那普通窗口按说能盖上去，路径 1 更容易成立；但要先确认它是不是独占全屏。"
  }

  if ($above.Count -gt 0) {
    "结论 B：现在压在它上面的窗口有 $($above.Count) 个："
    $above | Select-Object -First 5 | ForEach-Object { "        z=$($_.Z)  $($_.Proc)  $($_.Title)" }
    "        说明 TopMost 窗口之间是可以互相压的，队首由最近一次 SetWindowPos 决定。"
  } else {
    "结论 B：它在最顶上，目前没有任何窗口压着它。"
  }

  if ($d0.Full) {
    "结论 C：它覆盖了整个屏幕，属于全屏输出。"
  } else {
    "结论 C：它没有覆盖整个屏幕（$($d0.Size)），当前可能是窗口化输出。"
    "        测覆盖时要让它真的铺满屏幕，否则测的没意义。"
  }
}

""
"下一步：保持小黄鸭补帧运行，执行"
"  powershell -NoProfile -ExecutionPolicy Bypass -File test-overlay.ps1"
"看我们的置顶层能不能盖住它、能撑多久。"

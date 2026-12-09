<#
  test-overlay.ps1 - 覆盖测试（验证第 2 步，决定路径 1 能否成立）

  做的事：造一个 TopMost 的品红色测试层，压在小黄鸭补帧画面上，
          每 400ms 重新钉一次 topmost（真实弹幕窗就是这么干的），
          然后用截屏取样判断"到底谁在上面"，顺便比对 z-order。

  判定不靠猜：截图取屏幕正中一个像素，是品红说明测试层在上面，
  不是品红说明被小黄鸭盖住了。这是最接近肉眼看到的判法。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File test-overlay.ps1
    powershell ... -File test-overlay.ps1 -Seconds 30
#>
param(
  [int]$Seconds = 15,
  [int]$W = 640,
  [int]$H = 200,
  [switch]$NoRepin
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public class OW {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

  public const uint GW_HWNDNEXT = 2;
  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_TOPMOST = 0x00000008;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOACTIVATE = 0x0010;
  public static IntPtr TOPMOST { get { return new IntPtr(-1); } }
  public static IntPtr NOTOPMOST { get { return new IntPtr(-2); } }

  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Txt(IntPtr h) { var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
  public static RECT Rc(IntPtr h) { RECT r; GetWindowRect(h, out r); return r; }
}
'@

$procCache = @{}
function Get-ProcName([int]$id) {
  if ($procCache.ContainsKey($id)) { return $procCache[$id] }
  $n = ''
  try { $n = (Get-Process -Id $id -ErrorAction Stop).ProcessName } catch { $n = '' }
  $procCache[$id] = $n
  return $n
}

function Get-DuckWindow {
  $h = [OW]::GetTopWindow([IntPtr]::Zero)
  $i = 0
  $found = $null
  while ($h.ToInt64() -ne 0 -and $i -lt 400) {
    $ex = [OW]::GetWindowLong($h, [OW]::GWL_EXSTYLE)
    $txt = [OW]::Txt($h)
    $cls = [OW]::Cls($h)
    # 输入法、文本服务这些辅助窗口也挂在同一个进程下，必须排掉
    if ($cls -notmatch 'Cicero|MSCTF|IME|TextInputHost') {
      $procId = [uint32]0
      [void][OW]::GetWindowThreadProcessId($h, [ref]$procId)
      $pn = Get-ProcName ([int]$procId)
      if (($pn -match 'lossless') -or ($txt -match 'lossless')) {
        $r = [OW]::Rc($h)
        $cw = $r.Right - $r.Left
        $ch = $r.Bottom - $r.Top
        # 小黄鸭的 WPF 内部小窗、浮动提示都会挂在这个进程下，面积太小的直接不算
        if (($cw * $ch) -ge $minDuckArea) {
          $cand = [pscustomobject]@{
            Hwnd  = $h
            Z     = $i
            Proc  = $pn
            Title = $txt
            Top   = [bool]($ex -band [OW]::WS_EX_TOPMOST)
            W     = $cw
            Hh    = $ch
            Class = $cls
          }
          if ($found -eq $null) { $found = $cand }
          elseif (($cw * $ch) -gt ($found.W * $found.Hh)) { $found = $cand }
        }
      }
    }
    $h = [OW]::GetWindow($h, [OW]::GW_HWNDNEXT)
    $i++
  }
  return $found
}

function Get-ZIndex([IntPtr]$target) {
  $h = [OW]::GetTopWindow([IntPtr]::Zero)
  $i = 0
  while ($h.ToInt64() -ne 0 -and $i -lt 400) {
    if ($h -eq $target) { return $i }
    $h = [OW]::GetWindow($h, [OW]::GW_HWNDNEXT)
    $i++
  }
  return -1
}

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$i = $screen.Width
$sh = $screen.Height
$screenArea = $i * $sh
$minDuckArea = $screenArea * 0.01
$duck = Get-DuckWindow
$duckOk = $false
$duckPct = 0
if ($duck) {
  $duckPct = [math]::Round(100.0 * ($duck.W * $duck.Hh) / $screenArea, 1)
  # 补帧输出是全屏接管，占屏一定很大。面积不够就说明抓到的是设置界面，不是输出窗口。
  $duckOk = $duckPct -gt 60
}

"=================================================================="
"覆盖测试"
"=================================================================="
if ($duck) {
  "小黄鸭窗口 : $('0x{0:X}' -f $duck.Hwnd.ToInt64())   类名 $($duck.Class)"
  "             标题「$($duck.Title)」  z=$($duck.Z)  TopMost=$($duck.Top)  占屏 $duckPct%"
} else {
  "小黄鸭窗口 : 未检测到"
}
"屏幕        : ${i}x${sh}"
"测试层      : ${W}x${H} 品红色，TopMost$(if (-not $NoRepin) { '，每 400ms 重钉一次' })"
"时长        : ${Seconds} 秒"
""

if (-not $duckOk) {
  "!! 参照物不对，这次测了也不算数。"
  "   要么没找到小黄鸭，要么找到的是它的设置界面（$duckPct% 屏幕、TopMost=$($duck.Top)），"
  "   而不是补帧输出窗口。"
  ""
  "   正确姿势：点一下直播间那个窗口 -> 按 Ctrl+Alt+S -> 等画面变成全屏补帧 -> 再跑本脚本。"
  "   下面照常跑一遍，只用来确认测试层本身能正常显示。"
  ""
}

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = 'Manual'
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(255, 0, 255)
$form.Size = New-Object System.Drawing.Size($W, $H)
$x = [int](($screen.Width - $W) / 2) + $screen.X
$y = [int](($screen.Height - $H) / 2) + $screen.Y
$form.Location = New-Object System.Drawing.Point($x, $y)
$form.Text = 'DYGET 覆盖测试层'

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = ' DYGET 覆盖测试层 '
$lbl.Font = New-Object System.Drawing.Font('Microsoft YaHei', 18)
$lbl.ForeColor = [System.Drawing.Color]::White
$lbl.BackColor = [System.Drawing.Color]::Transparent
$lbl.AutoSize = $true
$lbl.Location = New-Object System.Drawing.Point(20, 20)
$form.Controls.Add($lbl)

$sub = New-Object System.Windows.Forms.Label
$sub.Text = "这台字能看见，就说明弹幕层能盖在补帧画面上"
$sub.Font = New-Object System.Drawing.Font('Microsoft YaHei', 10)
$sub.ForeColor = [System.Drawing.Color]::White
$sub.BackColor = [System.Drawing.Color]::Transparent
$sub.AutoSize = $true
$sub.Location = New-Object System.Drawing.Point(22, 66)
$form.Controls.Add($sub)

$form.Show()
[System.Windows.Forms.Application]::DoEvents()

$cx = $x + [int]($W / 2)
$cy = $y + [int]($H / 2)
$duckHwnd = if ($duck) { $duck.Hwnd } else { [IntPtr]::Zero }

$samples = @()
$start = Get-Date
$n = 0

try {
  while (((Get-Date) - $start).TotalSeconds -lt $Seconds) {
    [System.Windows.Forms.Application]::DoEvents()

    if (-not $NoRepin -and $form.Handle.ToInt64() -ne 0) {
      [void][OW]::SetWindowPos($form.Handle, [OW]::TOPMOST, 0, 0, 0, 0, ([OW]::SWP_NOMOVE -bor [OW]::SWP_NOSIZE -bor [OW]::SWP_NOACTIVATE))
    }

    Start-Sleep -Milliseconds 350
    [System.Windows.Forms.Application]::DoEvents()

    $px = $null
    try {
      $bmp = New-Object System.Drawing.Bitmap 1, 1
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($cx, $cy, 0, 0, (New-Object System.Drawing.Size(1, 1)))
      $px = $bmp.GetPixel(0, 0)
      $g.Dispose()
      $bmp.Dispose()
    } catch { $px = $null }

    $onTop = $false
    $rgb = '截图失败'
    if ($px -ne $null) {
      $rgb = "$($px.R),$($px.G),$($px.B)"
      $onTop = ($px.R -gt 170) -and ($px.G -lt 90) -and ($px.B -gt 170)
    }

    $myZ = Get-ZIndex $form.Handle
    $duckZ = if ($duckHwnd.ToInt64() -ne 0) { Get-ZIndex $duckHwnd } else { -1 }
    $zWin = if ($duckZ -lt 0) { '?' } elseif ($myZ -lt $duckZ) { '在上' } else { '在下' }

    $n++
    $samples += [pscustomobject]@{ N = $n; OnTop = $onTop; RGB = $rgb; MyZ = $myZ; DuckZ = $duckZ; ZOrder = $zWin }

    $tag = if ($onTop) { '[ 上层 ]' } else { '[ 被盖住 ]' }
    "{0,3}. {1}  取样={2,-12} 本层 z={3,-3} 小黄鸭 z={4,-3} z-order判定={5}" -f $n, $tag, $rgb, $myZ, $duckZ, $zWin
  }
} finally {
  try { $form.Close() } catch {}
  try { $form.Dispose() } catch {}
}

$total = $samples.Count
$ok = @($samples | Where-Object { $_.OnTop }).Count
$bad = $total - $ok
$zOk = @($samples | Where-Object { $_.ZOrder -eq '在上' }).Count
$pct = if ($total -gt 0) { [math]::Round(100.0 * $ok / $total, 1) } else { 0 }

""
"=================================================================="
"汇总"
"=================================================================="
"采样次数      : $total"
"截屏在上      : $ok 次（$pct%）"
"截屏被盖住    : $bad 次"
"z-order 在上  : $zOk 次"
""

if (-not $duckOk) {
  "结论：参照物不对，本次结果不作数。"
  if ($ok -eq $total -and $total -gt 0) {
    "      测试层自己显示是正常的（$ok/$total），置顶和绘制这套没毛病，"
    "      只等小黄鸭补帧真正跑起来，再测一次。"
  }
} elseif ($ok -eq $total) {
  "结论：全程都在小黄鸭之上。"
  "      -> 路径 1 成立：透明弹幕窗可以盖在补帧画面上，弹幕能正常显示。"
  "      -> 注意这只是 15 秒的稳定性，实际长时间看直播还要再观察。"
} elseif ($ok -eq 0) {
  "结论：一次都没盖住。"
  "      -> 小黄鸭把自己的 topmost 牢牢占住了，路径 1 走不通。"
  "      -> 改走路径 2（OBS 场景合成），弹幕进合成层就不存在层级争夺。"
} else {
  "结论：能盖住，但会被抢回去（$bad / $total 次失效）。"
  "      -> 说明小黄鸭会周期性把自己的窗口重新顶到最前。"
  "      -> 路径 1 还能救：把'重钉 topmost'放到一个高频定时器里（比如 100ms），"
  "         而不是像现在这样 400ms 一次；但要多测一轮才知道够不够。"
}

""
"提示：如果截屏结果和 z-order 判定打架（比如截图是品红但 z-order 显示在下），"
"      多半是小黄鸭走了独占全屏或者 DWM 合成特殊路径，以截图为准，因为它等于你眼睛看到的。"

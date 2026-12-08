<#
  pin.ps1 - 把任意窗口钉在最前面（TopMost），可选鼠标穿透。

  用途：mpv 全屏放直播时，把浏览器弹幕窗钉在上面，这样补帧画面和弹幕能同屏。
  小黄鸭做不到这一点，因为它的输出窗口自己就是 TopMost 的。

  用法：
    powershell -File pin.ps1 -List              列出所有窗口
    powershell -File pin.ps1 "抖音"             把标题含"抖音"的窗口钉到最前
    powershell -File pin.ps1 "抖音" -Unpin      取消钉住
    powershell -File pin.ps1 "抖音" -ClickThrough  钉住 + 鼠标穿透（点不到它）
#>
param(
  [Parameter(Position = 0)][string]$Target,
  [switch]$List,
  [switch]$Unpin,
  [switch]$ClickThrough
)

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class WinTop {
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")]
  public static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll")]
  public static extern int SetWindowLong(IntPtr h, int idx, int val);
  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_LAYERED = 0x00080000;
  public const int WS_EX_TRANSPARENT = 0x00000020;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOACTIVATE = 0x0010;
  public static IntPtr TOPMOST { get { return new IntPtr(-1); } }
  public static IntPtr NOTOPMOST { get { return new IntPtr(-2); } }
}
'@

function Get-TargetWindows {
  param([string]$Pattern)
  Get-Process |
    Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } |
    Where-Object { $_.MainWindowTitle -like "*$Pattern*" -or $_.ProcessName -like "*$Pattern*" } |
    Sort-Object ProcessName |
    ForEach-Object {
      [pscustomobject]@{
        Hwnd  = $_.MainWindowHandle
        Proc  = $_.ProcessName
        Title = $_.MainWindowTitle
      }
    }
}

if ($List -or -not $Target) {
  "可见窗口列表（标题 / 进程 / 句柄）："
  ""
  Get-Process |
    Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } |
    Sort-Object ProcessName |
    ForEach-Object {
      "{0,-28} {1,-30} {2}" -f $_.ProcessName, ($_.MainWindowTitle.Substring(0, [Math]::Min(34, $_.MainWindowTitle.Length))), $_.MainWindowHandle
    }
  ""
  "用法： pin.ps1 `"窗口标题关键词`"   取消： pin.ps1 `"关键词`" -Unpin"
  return
}

$wins = @(Get-TargetWindows -Pattern $Target)
if ($wins.Count -eq 0) {
  "没找到标题或进程名包含「$Target」的窗口。先用 -List 看看有哪些。"
  exit 2
}
if ($wins.Count -gt 3) {
  "匹配到 $($wins.Count) 个窗口，换个更精确的关键词："
  $wins | ForEach-Object { "  {0} | {1} | {2}" -f $_.Proc, $_.Title, $_.Hwnd }
  exit 3
}

foreach ($w in $wins) {
  $h = [IntPtr]$w.Hwnd
  if ($Unpin) {
    [void][WinTop]::SetWindowPos($h, [WinTop]::NOTOPMOST, 0, 0, 0, 0, [WinTop]::SWP_NOMOVE -bor [WinTop]::SWP_NOSIZE -bor [WinTop]::SWP_NOACTIVATE)
    $ex = [WinTop]::GetWindowLong($h, [WinTop]::GWL_EXSTYLE)
    $ex = $ex -band (-bnot ([WinTop]::WS_EX_TRANSPARENT))
    [void][WinTop]::SetWindowLong($h, [WinTop]::GWL_EXSTYLE, $ex)
    "已取消钉住：$($w.Title)"
  } else {
    [void][WinTop]::SetWindowPos($h, [WinTop]::TOPMOST, 0, 0, 0, 0, [WinTop]::SWP_NOMOVE -bor [WinTop]::SWP_NOSIZE -bor [WinTop]::SWP_NOACTIVATE)
    if ($ClickThrough) {
      $ex = [WinTop]::GetWindowLong($h, [WinTop]::GWL_EXSTYLE)
      $ex = $ex -bor [WinTop]::WS_EX_TRANSPARENT -bor [WinTop]::WS_EX_LAYERED
      [void][WinTop]::SetWindowLong($h, [WinTop]::GWL_EXSTYLE, $ex)
    }
    "已钉在最前：$($w.Title)$(if ($ClickThrough) { '（鼠标穿透）' })"
  }
}

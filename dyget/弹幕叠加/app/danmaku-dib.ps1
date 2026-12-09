<#
  弹幕覆盖层 —— B 方案：32 位 DIB + UpdateLayeredWindow

  跟 danmaku.ps1（WPF）并列的第二套渲染，不是替换。
  区别在于每帧要做的事：

    WPF：26 个 TextBlock 走布局 → 视觉树 → 合成，透明窗口还退回软件渲染
    这里：一张内存位图清零 → 把 N 张预先渲染好的文字图块贴上去 → 一次 UpdateLayeredWindow

  文字排版、阴影模糊都只在"上屏那一刻"算一次，之后每帧只搬像素。
  跑起来如果比 WPF 那版帧率高，再考虑要不要把它变成默认。

  数据源、队列、轨道、统计文件格式都跟 WPF 那版保持一致，
  所以控制中心读 overlay-stats.json 的那段代码不用改。
#>

param(
  [int]$FontSize = 30,
  [double]$Speed = 180,
  [int]$MaxItems = 26,
  [double]$Opacity = 0.95,
  [int]$Margin = 48,
  [ValidateSet('full', 'half', 'quarter')][string]$Region = 'full',
  [switch]$Stats,
  [int]$DemoInterval = 900,
  [switch]$Demo
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$feed = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\runtime\danmaku.jsonl'))
$statsFile = Join-Path $root 'runtime\overlay-stats.json'


# 渲染器放在 .cs 里单独编译：源码带中文字面量和省略号，走 Add-Type 的字符串通道会被
# 系统代码页搅坏（实测报"常量中有换行符"）。文件形式 + UTF-8 BOM，编译器直接认。
Add-Type -Path (Join-Path $PSScriptRoot 'DibOverlay.cs') -ReferencedAssemblies 'System.Drawing'

[DibOverlay]::Run($FontSize, $Speed, $MaxItems, $Opacity, $Margin, $Region,
  [bool]$Demo, $DemoInterval, [bool]$Stats, $feed, $statsFile)

# auto-login.ps1:用 UI Automation 在 imtree 窗口里填登录表单(服务器/用户名/口令 + 自签 CA + 登录)。
# 用途:从 WSL 自动验证 Windows 桌面端能否真正连上后端(无需人工点按)。
# 前置:imtree.exe 已启动并停在登录页。
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
# 有些 Web 按钮不暴露 InvokePattern(实测"自签 CA"就是这样):退化成鼠标点它的中心
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class M {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr extra);
}
"@

$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::NameProperty, "imtree")
$win = $null
for ($i = 0; $i -lt 20 -and -not $win; $i++) {
  $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $winCond)
  if (-not $win) { Start-Sleep -Milliseconds 500 }
}
if (-not $win) { Write-Output "ERR: 找不到 imtree 窗口"; exit 2 }
Write-Output ("window=" + $win.Current.Name)

function Find-All($parent, $type) {
  $c = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
  return $parent.FindAll([System.Windows.Automation.TreeScope]::Descendants, $c)
}

# 等网页内容出现(最长 20s)
$edits = $null
for ($i = 0; $i -lt 40; $i++) {
  $edits = Find-All $win ([System.Windows.Automation.ControlType]::Edit)
  if ($edits.Count -ge 2) { break }
  Start-Sleep -Milliseconds 500
}
Write-Output ("edits=" + $edits.Count)
if ($edits.Count -lt 2) { Write-Output "ERR: 登录表单没出现"; exit 3 }

function Click-Element($el) {
  try {
    $ip = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $ip.Invoke()
    return $true
  } catch {
    $r = $el.Current.BoundingRectangle
    if ($r.Width -le 0) { return $false }
    $x = [int]($r.X + $r.Width / 2)
    $y = [int]($r.Y + $r.Height / 2)
    [M]::SetCursorPos($x, $y) | Out-Null
    [M]::mouse_event(0x02, 0, 0, 0, [UIntPtr]::Zero)
    [M]::mouse_event(0x04, 0, 0, 0, [UIntPtr]::Zero)
    return $true
  }
}

function Set-Val($el, $text) {
  $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $vp.SetValue($text)
}

$Server = if ($env:IMTREE_TEST_SERVER) { $env:IMTREE_TEST_SERVER } else { "https://127.0.0.1:8443" }
$User = $env:IMTREE_TEST_USER
$Pass = $env:IMTREE_TEST_PASS
if (-not $User -or -not $Pass) {
  Write-Output "ERR: 请先设置环境变量 IMTREE_TEST_USER 与 IMTREE_TEST_PASS(可选 IMTREE_TEST_SERVER)"
  exit 2
}

Set-Val $edits.Item(0) $Server
Start-Sleep -Milliseconds 200

# 选"自签 CA"(按钮名里带"自签")
$buttons = Find-All $win ([System.Windows.Automation.ControlType]::Button)
$picked = $false
foreach ($b in $buttons) {
  if ($b.Current.Name -like "*自签*") {
    $picked = Click-Element $b
    break
  }
}
Write-Output ("selfSignedPicked=" + $picked)
Start-Sleep -Milliseconds 400

# 重新取一遍(点按钮后表单可能重渲染)
$edits = Find-All $win ([System.Windows.Automation.ControlType]::Edit)
Set-Val $edits.Item(1) $User
Set-Val $edits.Item(2) $Pass
Start-Sleep -Milliseconds 200

$buttons = Find-All $win ([System.Windows.Automation.ControlType]::Button)
$clicked = $false
foreach ($b in $buttons) {
  if ($b.Current.Name -eq "登录") {
    $clicked = Click-Element $b
    break
  }
}
Write-Output ("loginClicked=" + $clicked)
Start-Sleep -Seconds 6
Write-Output ("afterWindowTitle=" + (Get-Process imtree).MainWindowTitle)

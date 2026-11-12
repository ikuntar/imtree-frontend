param([string]$Code = "")
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root=[System.Windows.Automation.AutomationElement]::RootElement
$winCond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,"imtree")
$win=$root.FindFirst([System.Windows.Automation.TreeScope]::Children,$winCond)
if(-not $win){ Write-Output "ERR|no-window"; exit 2 }

function By-Type($type){ $c=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,$type); return $win.FindAll([System.Windows.Automation.TreeScope]::Descendants,$c) }
function Click-Name($name){ foreach($b in (By-Type ([System.Windows.Automation.ControlType]::Button))){ if($b.Current.Name -eq $name){ try{ $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }catch{ $r=$b.Current.BoundingRectangle; [M]::SetCursorPos([int]($r.X+$r.Width/2),[int]($r.Y+$r.Height/2))|Out-Null; [M]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero); [M]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero) }; Write-Output "clicked|$name"; return $true } }; Write-Output "miss|$name"; return $false }

Add-Type @"
using System; using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f,uint dx,uint dy,uint d,UIntPtr e); }
"@

# 进服务页
Click-Name "服务" | Out-Null
Start-Sleep -Seconds 2

# 填云端地址
foreach($e in (By-Type ([System.Windows.Automation.ControlType]::Edit))){
  if($e.Current.Name -eq "云端地址"){ $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue("127.0.0.1:8444") }
  if($e.Current.Name -eq "配对口令" -and $Code -ne ""){ $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($Code) }
}
Start-Sleep -Milliseconds 300
Click-Name "自签 CA" | Out-Null
Start-Sleep -Milliseconds 500

# 重新取一次输入框(点证书后可能重渲染)
foreach($e in (By-Type ([System.Windows.Automation.ControlType]::Edit))){
  if($e.Current.Name -eq "配对口令" -and $Code -ne ""){ $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($Code) }
}
Start-Sleep -Milliseconds 300
Click-Name "配对并启动" | Out-Null
Start-Sleep -Seconds 8

$all=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
foreach($e in $all){
  $t=$e.Current.ControlType.ProgrammaticName -replace "ControlType\.",""
  $n=$e.Current.Name
  if($t -in @("Button","Text","Edit") -and $n){ Write-Output ("$t|$n") }
}

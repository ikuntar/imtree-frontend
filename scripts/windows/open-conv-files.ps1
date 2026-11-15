[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root=[System.Windows.Automation.AutomationElement]::RootElement
$cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,"imtree")
$win=$root.FindFirst([System.Windows.Automation.TreeScope]::Children,$cond)
if(-not $win){ Write-Output "no-window"; exit 1 }
$btnCond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
$btns=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,$btnCond)
foreach($b in $btns){ if($b.Current.Name -eq "对话"){ $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); break } }
Start-Sleep -Milliseconds 1200
$btns=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,$btnCond)
foreach($b in $btns){ if($b.Current.Name -like "bob*"){ $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Write-Output ("conv=" + $b.Current.Name); break } }
Start-Sleep -Milliseconds 1500
$btns=$win.FindAll([System.Windows.Automation.TreeScope]::Descendants,$btnCond)
foreach($b in $btns){ if($b.Current.Name -like "文件 *"){ $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Write-Output ("filesBtn=" + $b.Current.Name); break } }
Start-Sleep -Milliseconds 1500
$r=$win.Current.BoundingRectangle
Write-Output ("win=" + [int]$r.X + "," + [int]$r.Y + "," + [int]$r.Width + "x" + [int]$r.Height)

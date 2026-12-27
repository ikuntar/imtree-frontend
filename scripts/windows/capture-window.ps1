Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition (Get-Content -Raw (Join-Path $env:USERPROFILE "grab2.cs")) -ReferencedAssemblies System.Drawing
$p = Get-Process imtree | Select-Object -First 1
[Grab2]::Shot($p.MainWindowHandle, (Join-Path $env:USERPROFILE "shot-window2.png"), 0, 0)

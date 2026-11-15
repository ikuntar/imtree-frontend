Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition (Get-Content -Raw "C:\Users\<user>\grab2.cs") -ReferencedAssemblies System.Drawing
$p = Get-Process imtree | Select-Object -First 1
[Grab2]::Shot($p.MainWindowHandle, "C:\Users\<user>\shot-window2.png", 0, 0)

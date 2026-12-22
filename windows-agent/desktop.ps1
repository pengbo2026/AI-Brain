$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class BrainWindow {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,int data,UIntPtr extra);
}
"@
[void][BrainWindow]::SetProcessDPIAware()
$bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
$window = [BrainWindow]::GetForegroundWindow()
$output = @{windowId=$window.ToString();width=$bounds.Width;height=$bounds.Height}
if ($request.action -eq 'ocr') {
  $image = [Drawing.Bitmap]::new($bounds.Width,$bounds.Height)
  $graphics = [Drawing.Graphics]::FromImage($image)
  $stream = [IO.MemoryStream]::new()
  try {
    $graphics.CopyFromScreen($bounds.Location,[Drawing.Point]::Empty,$bounds.Size)
    $image.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
    $result = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4175/ocr' -Headers @{'X-File-Name'='screen.png'} -ContentType 'application/octet-stream' -Body $stream.ToArray() -TimeoutSec 90
    $output.text = $result.text.Substring(0, [Math]::Min(14000,$result.text.Length))
    $output.status = $result.status
  } finally { $graphics.Dispose(); $image.Dispose(); $stream.Dispose() }
} elseif ($request.action -eq 'inspect') {
  $output.windows = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 35 @{Name='id';Expression={$_.MainWindowHandle.ToString()}},MainWindowTitle)
  if ($request.windowId) { $window = [IntPtr]::new([long]$request.windowId); $output.windowId=$window.ToString() }
  if ($window -ne [IntPtr]::Zero) {
    $root = [Windows.Automation.AutomationElement]::FromHandle($window)
    $output.title = $root.Current.Name
    $controls = $root.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Automation]::ControlViewCondition)
    $output.controls = @(foreach ($item in $controls) {
      $info = $item.Current
      if ($info.IsOffscreen -or $info.IsPassword -or !$info.Name -or $info.BoundingRectangle.IsEmpty) {continue}
      $r = $info.BoundingRectangle
      @{name=$info.Name.Substring(0,[Math]::Min(100,$info.Name.Length));x=[int]($r.Left+$r.Width/2);y=[int]($r.Top+$r.Height/2)}
    }) | Select-Object -First 120
  }
} else {
  if (!$request.windowId) {throw 'Select a window with inspect first.'}
  $window = [IntPtr]::new([long]$request.windowId)
  [void][BrainWindow]::SetForegroundWindow($window)
  Start-Sleep -Milliseconds 180
  if ([BrainWindow]::GetForegroundWindow() -ne $window) {throw 'Target window is no longer active.'}
  $root = [Windows.Automation.AutomationElement]::FromHandle($window)
  if ($request.action -in 'click','doubleClick') {
    if ($null -eq $request.x -or $null -eq $request.y -or !$root.Current.BoundingRectangle.Contains([double]$request.x,[double]$request.y)) { throw 'Outside selected window.' }
    [void][BrainWindow]::SetCursorPos($request.x,$request.y)
    $count = if ($request.action -eq 'click') {1} else {2}
    for ($i=0; $i -lt $count; $i++) { [BrainWindow]::mouse_event(6,0,0,0,[UIntPtr]::Zero) }
  } elseif ($request.action -eq 'scroll') {
    [BrainWindow]::mouse_event(2048,0,0,[int]$request.dy,[UIntPtr]::Zero)
  } elseif ($request.action -eq 'key' -and $request.key -in 'ENTER','TAB','ESC','LEFT','RIGHT','UP','DOWN','BACKSPACE','HOME','END','PGUP','PGDN') {
    [Windows.Forms.SendKeys]::SendWait('{' + $request.key.ToUpperInvariant() + '}')
  } elseif ($request.action -eq 'type') {
    if ([Windows.Automation.AutomationElement]::FocusedElement.Current.IsPassword) {throw 'Password field.'}
    $literal = [regex]::Replace([string]$request.text,'[+^%~(){}\[\]]',{'{'+$args[0].Value+'}'})
    [Windows.Forms.SendKeys]::SendWait($literal)
  } else { throw 'Unsupported key or action.' }
  $output.executed=$request.action
  $output.windowId=$window.ToString()
}
$output | ConvertTo-Json -Depth 4 -Compress

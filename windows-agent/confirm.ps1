$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
$details = [Console]::In.ReadToEnd()
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$form.Text = 'AI 智库 · 本机操作确认'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = [Drawing.Size]::new(530,363)
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
$form.TopMost = $true
$form.FormBorderStyle='FixedDialog'
$form.MaximizeBox=$false
$form.MinimizeBox=$false
$title = [Windows.Forms.Label]::new()
$title.Text = '这次操作将使用你当前的 Windows 权限。'
$title.SetBounds(16,16,495,32)
$form.Controls.Add($title)
$box = [Windows.Forms.TextBox]::new()
$box.Multiline=$true
$box.ReadOnly=$true
$box.ScrollBars='Vertical'
$box.Text=$details.Replace("`n","`r`n")
$box.SetBounds(16,50,498,246)
$form.Controls.Add($box)
$deny = [Windows.Forms.Button]::new()
$deny.Text='取消'
$deny.SetBounds(280,310,106,36)
$deny.DialogResult='Cancel'
$form.Controls.Add($deny)
$allow = [Windows.Forms.Button]::new()
$allow.Text='允许本次'
$allow.SetBounds(397,310,117,36)
$allow.DialogResult='OK'
$form.Controls.Add($allow)
$form.CancelButton=$deny
$form.ActiveControl=$deny
if ($form.ShowDialog() -eq 'OK') { [Console]::WriteLine('approved') }
$form.Dispose()

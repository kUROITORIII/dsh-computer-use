# Cursor halo: a click-through ring that follows the pointer and pulses on a click.
# Started by index.js (setting cursorHalo). Draws nothing else and never takes input.
# ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Halo52 {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int index, int value);
}
"@

# Exactly one halo at a time. A reload spawns a new process while the old one may
# still be alive (disposal does not always run), so the first one to take the PID
# lock wins and every later one exits immediately. The lock is removed on close.
$lockPath = Join-Path $env:TEMP 'dsh-cursor-halo.pid'
if (Test-Path $lockPath) {
    $oldPid = 0
    $raw = (Get-Content $lockPath -Raw -ErrorAction SilentlyContinue)
    if ($raw) { [void][int]::TryParse($raw.Trim(), [ref]$oldPid) }
    if ($oldPid -gt 0) {
        $alive = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
        if ($alive -and $alive.ProcessName -eq 'powershell') { exit }
    }
}
[System.IO.File]::WriteAllText($lockPath, [string]$PID, (New-Object System.Text.UTF8Encoding($false)))

# Belt and braces: clear any stray instances that slipped past the lock.
$self = $PID
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*cursor-halo.ps1*' -and $_.ProcessId -ne $self } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$pulseFile = Join-Path $env:TEMP 'dsh-click-log.jsonl'
$size = 160
$half = [int]($size / 2)

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::Fuchsia
$form.TransparencyKey = [System.Drawing.Color]::Fuchsia
$form.Size = New-Object System.Drawing.Size($size, $size)

$script:pulseStart = $null
$script:lastStamp = [DateTime]::MinValue

$form.Add_Paint({
    $g = $_.Graphics
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $c = New-Object System.Drawing.Point($half, $half)
    # Resting halo: two thin rings, brighter inside.
    $outer = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(60, 90, 200), 2)
    $inner = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(120, 170, 255), 2)
    $g.DrawEllipse($outer, ($half - 22), ($half - 22), 44, 44)
    $g.DrawEllipse($inner, ($half - 16), ($half - 16), 32, 32)
    if ($null -ne $script:pulseStart) {
        $age = ([DateTime]::Now - $script:pulseStart).TotalMilliseconds
        if ($age -le 420) {
            $r = 16 + ($age / 420) * 52
            $alpha = [int](200 * (1 - $age / 420))
            if ($alpha -lt 0) { $alpha = 0 }
            $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb($alpha, 140, 190, 255), 3)
            $g.DrawEllipse($pen, ($half - $r), ($half - $r), (2 * $r), (2 * $r))
            $pen.Dispose()
        } else {
            $script:pulseStart = $null
        }
    }
    $outer.Dispose(); $inner.Dispose(); $g.Dispose()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 33
$timer.Add_Tick({
    $p = New-Object Halo52+POINT
    if ([Halo52]::GetCursorPos([ref]$p)) {
        $form.Location = New-Object System.Drawing.Point(($p.x - $half), ($p.y - $half))
    }
    if (Test-Path $pulseFile) {
        $stamp = (Get-Item $pulseFile).LastWriteTime
        if ($stamp -gt $script:lastStamp) {
            $script:lastStamp = $stamp
            $script:pulseStart = [DateTime]::Now
        }
    }
    $form.Invalidate()
})

$form.Add_Shown({
    $ex = [Halo52]::GetWindowLong($form.Handle, -20)
    # LAYERED | TRANSPARENT (click-through) | TOOLWINDOW (no alt-tab)
    [void][Halo52]::SetWindowLong($form.Handle, -20, ($ex -bor 0x20 -bor 0x80000 -bor 0x80))
    $timer.Start()
})

$form.Add_FormClosed({
    try {
        if ((Get-Content $lockPath -Raw -ErrorAction SilentlyContinue).Trim() -eq [string]$PID) {
            Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
        }
    } catch { }
})

[System.Windows.Forms.Application]::Run($form)

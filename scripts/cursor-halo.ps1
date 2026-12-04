# Cursor halo: a soft blue glow that follows the pointer while the agent works, and
# a water ripple on every press. Started by index.js (setting cursorHalo).
#
# Design parameters come from Claude's offline preview (2026-12-04): one curve, one
# hue, zero slope at the centre and at the rim, dithered tail; ripples that get
# wider and fainter as they travel instead of staying equally strong.
#
#  * one radial falloff f = (1 - t*t)^3 over R = 72 logical px, no separate hot core:
#    two curves with different widths read as "core + haze", which is what the user
#    called "still looks layered";
#  * the window is a per-pixel alpha layered window (UpdateLayeredWindow), so the blue
#    blends with whatever is underneath instead of being keyed against a colour;
#  * it only shows while the agent is acting: index.js stamps a file before each
#    action, the glow holds 1.8 s, fades in 160 ms and out over 500 ms; a pointer that
#    moves while nothing is happening means the person is using the mouse, so the glow
#    gets out of the way in 200 ms.
#
# ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
# Windows PowerShell 5.1 compiles against a minimal reference set, so the two
# assemblies the C# below uses have to be named explicitly.
Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class DshHaloForm : Form {
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            // LAYERED | TRANSPARENT (click-through) | TOOLWINDOW (no alt-tab entry)
            cp.ExStyle |= 0x00080000 | 0x00000020 | 0x00000080;
            return cp;
        }
    }
}

public static class DshHalo {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }
    [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx; public int cy; }
    [StructLayout(LayoutKind.Sequential)] public struct BLENDFUNCTION { public byte BlendOp; public byte BlendFlags; public byte SourceConstantAlpha; public byte AlphaFormat; }

    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);

    const int BaseCanvas = 200;        // logical px; scaled by the monitor DPI
    const int UlwAlpha = 0x02;
    const double RippleMs = 620.0;
    const double RippleGap = 130.0;
    const double IdleHoldMs = 1800.0;  // stay at full strength this long after the last action
    const double FadeOutMs = 500.0;
    const double FadeInMs = 160.0;
    const double UserMovePx = 6.0;     // moving this much while idle means the person is steering
    const double RadiusLogical = 72.0;

    static DshHaloForm form;
    static Timer timer;
    static Bitmap canvasBmp;
    static Graphics gfx;
    static Bitmap glow;                // built for the current DPI scale
    static ImageAttributes glowAttrs;
    static ColorMatrix glowMatrix;
    static string clickLog;
    static string activityFile;
    static long logReadPos = 0;        // bytes of the click log already scanned
    static DateTime lastActivity = DateTime.MinValue;
    static DateTime pulseAt = DateTime.Now;
    static DateTime lastTick = DateTime.Now;
    static bool hasPulse = false;
    static double visible = 0.0;
    static bool blanked = false;
    static int canvasSize = BaseCanvas;
    static int half = BaseCanvas / 2;
    static double dpiScale = 1.0;
    static POINT lastCursor = new POINT();
    static bool hasLastCursor = false;

    public static void Run(string logPath, string activityPath) {
        clickLog = logPath;
        activityFile = activityPath;
        // Skip what is already in the log: the plugin reloads often, and a press from the
        // previous session must not ripple when this process starts.
        try { logReadPos = new FileInfo(clickLog).Length; } catch { logReadPos = 0; }
        // Per-monitor v2 before any window exists, otherwise Windows bitmap-stretches the
        // window on a scaled display and the circle turns into a blurred oval.
        // powershell.exe has already fixed the *process* awareness by the time this runs,
        // so the process call usually fails; the thread context is what actually decides
        // how windows created on this thread are sized, and that one can still be set.
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { }
        BuildGlow(1.0);

        form = new DshHaloForm();
        form.FormBorderStyle = FormBorderStyle.None;
        form.ShowInTaskbar = false;
        form.TopMost = true;
        form.StartPosition = FormStartPosition.Manual;
        form.BackColor = Color.Black;
        form.Size = new Size(canvasSize, canvasSize);

        lastTick = DateTime.Now;
        timer = new Timer();
        timer.Interval = 33;
        timer.Tick += OnTick;
        timer.Start();

        Application.Run(form);
    }

    // f = (1 - t*t)^3: value 1 and slope 0 at the centre, value 0 and slope 0 at the rim,
    // so there is no bright core to read as a second layer. The 0-1 LSB hash noise keeps
    // the faint tail from banding on dark backgrounds.
    static void BuildGlow(double s) {
        int size = (int)Math.Round(BaseCanvas * s);
        if (size < 120) size = 120;
        canvasSize = size;
        half = size / 2;
        dpiScale = s;
        double R = RadiusLogical * s;
        // A DPI change (or a monitor switch) rebuilds the canvas; the old bitmaps have
        // GDI handles behind them and must not be left to the GC.
        if (glow != null) { glow.Dispose(); glow = null; }
        if (gfx != null) { gfx.Dispose(); gfx = null; }
        if (canvasBmp != null) { canvasBmp.Dispose(); canvasBmp = null; }
        glow = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        BitmapData data = glow.LockBits(new Rectangle(0, 0, size, size), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        int stride = data.Stride;
        byte[] buf = new byte[stride * size];
        for (int y = 0; y < size; y++) {
            for (int x = 0; x < size; x++) {
                double dx = x - half;
                double dy = y - half;
                double d = Math.Sqrt(dx * dx + dy * dy);
                double t = d / R;
                if (t >= 1.0) continue;
                double f = Math.Pow(1.0 - t * t, 3.0);
                double a = 0.62 * f;
                uint h = (uint)(x * 73856093) ^ (uint)(y * 19349663);
                h ^= h >> 13; h *= 0x5bd1e995; h ^= h >> 15;
                double noise = (h & 0xFFFF) / 65536.0;
                int alpha = (int)Math.Floor(255.0 * a + noise);
                if (alpha < 0) alpha = 0;
                if (alpha > 255) alpha = 255;
                int r = (int)(22.0 + (44.0 - 22.0) * f);
                int g = (int)(72.0 + (112.0 - 72.0) * f);
                int b = (int)(222.0 + (255.0 - 222.0) * f);
                int i = y * stride + x * 4;
                buf[i + 0] = (byte)b;
                buf[i + 1] = (byte)g;
                buf[i + 2] = (byte)r;
                buf[i + 3] = (byte)alpha;
            }
        }
        Marshal.Copy(buf, 0, data.Scan0, buf.Length);
        glow.UnlockBits(data);

        canvasBmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        gfx = Graphics.FromImage(canvasBmp);
        gfx.SmoothingMode = SmoothingMode.AntiAlias;
        if (glowAttrs == null) {
            glowAttrs = new ImageAttributes();
            glowMatrix = new ColorMatrix();
        }
        if (form != null) form.Size = new Size(size, size);
    }

    static void OnTick(object sender, EventArgs e) {
        DateTime now = DateTime.Now;
        double dt = (now - lastTick).TotalMilliseconds;
        if (dt < 0 || dt > 200) dt = 33;
        lastTick = now;

        POINT p;
        if (!GetCursorPos(out p)) return;

        // The window follows the pointer, so it lives on the pointer's monitor; its DPI is
        // the scale the glow should be drawn at.
        if (form != null && form.Handle != IntPtr.Zero) {
            uint dpi = 0;
            try { dpi = GetDpiForWindow(form.Handle); } catch { }
            if (dpi > 0) {
                double s = dpi / 96.0;
                if (Math.Abs(s - dpiScale) > 0.02) BuildGlow(s);
            }
        }

        bool pulsed = false;
        // The log also carries result records and refusals (pressed:0); only a press line
        // should ripple. LogPulse() consumes whole lines and returns whether any of the
        // new ones was a press, so two presses inside one 33 ms tick still pulse.
        if (LogPulse()) {
            pulseAt = now;
            hasPulse = true;
            pulsed = true;
        }

        if (File.Exists(activityFile)) {
            DateTime a = File.GetLastWriteTime(activityFile);
            if (a > lastActivity) lastActivity = a;
        }
        double idle = (now - lastActivity).TotalMilliseconds;

        double moved = 0;
        if (hasLastCursor) {
            double mx = p.x - lastCursor.x;
            double my = p.y - lastCursor.y;
            moved = Math.Sqrt(mx * mx + my * my);
        }
        lastCursor = p;
        hasLastCursor = true;

        // The person moving the pointer while nothing is happening means they took over.
        // This branch has to win over the fade-in: when both run in the same tick they
        // cancel out (+dt/160 and -dt/200) and the glow never gets out of the way.
        bool steering = idle > 300.0 && moved > UserMovePx * dpiScale;
        if (pulsed) visible = 1.0;
        else if (steering) visible = Math.Max(0.0, visible - dt / 200.0);
        else if (idle <= IdleHoldMs) visible = Math.Min(1.0, visible + dt / FadeInMs);
        else {
            double t = Math.Min(1.0, (idle - IdleHoldMs) / FadeOutMs);
            double s = t * t * (3.0 - 2.0 * t);
            visible = Math.Min(visible, 1.0 - s);
        }
        if (visible < 0.004) visible = 0.0;

        double age = hasPulse ? (now - pulseAt).TotalMilliseconds : 99999.0;
        bool rippleAlive = hasPulse && age <= RippleMs;
        if (visible == 0.0 && !rippleAlive && blanked) return;

        Render(age, rippleAlive);
        Apply(p.x - half, p.y - half);
        blanked = visible == 0.0 && !rippleAlive;
    }

    static void Render(double age, bool rippleAlive) {
        gfx.Clear(Color.Transparent);

        bool boosting = hasPulse && age < 180.0;
        double boost = boosting ? 1.0 + 0.30 * Math.Pow(1.0 - age / 180.0, 2.0) : 1.0;

        if (visible > 0.0) {
            glowMatrix.Matrix00 = 1f;
            glowMatrix.Matrix11 = 1f;
            glowMatrix.Matrix22 = 1f;
            glowMatrix.Matrix33 = (float)(visible * boost);
            glowMatrix.Matrix44 = 1f;
            glowAttrs.SetColorMatrix(glowMatrix, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
            gfx.DrawImage(glow, new Rectangle(0, 0, canvasSize, canvasSize), 0, 0, canvasSize, canvasSize, GraphicsUnit.Pixel, glowAttrs);
        }

        if (!rippleAlive) return;
        double[] amp = { 1.0, 0.60, 0.35 };
        int baseAlpha = (int)(Math.Min(1.0, visible) * 255.0);
        for (int i = 0; i < 3; i++) {
            double a = age - i * RippleGap;
            if (a < 0 || a > RippleMs) continue;
            double t = a / RippleMs;
            double e = 1.0 - Math.Pow(1.0 - t, 3.0);
            float r = (float)((10.0 + 74.0 * e) * dpiScale);
            float w = (float)((2.4 + 3.0 * t) * dpiScale);
            double al = 0.72 * amp[i] * Math.Pow(1.0 - t, 1.6) * visible;
            int core = (int)(255.0 * al);
            if (core <= 0) continue;
            int soft = (int)(core * 0.35);
            using (Pen pen = new Pen(Color.FromArgb(soft, 70, 138, 255), w * 2.2f)) {
                gfx.DrawEllipse(pen, half - r, half - r, 2 * r, 2 * r);
            }
            using (Pen pen = new Pen(Color.FromArgb(core, 70, 138, 255), w)) {
                gfx.DrawEllipse(pen, half - r, half - r, 2 * r, 2 * r);
            }
        }
    }

    // The click log gets one line per event: presses, refusals (pressed:0) and result
    // observations (kind:result). Only a press should make the ring ripple.
    static bool IsPressRecord(string line) {
        if (string.IsNullOrEmpty(line)) return false;
        if (line.IndexOf("\"kind\":\"result\"", StringComparison.Ordinal) >= 0) return false;
        if (line.IndexOf("\"pressed\":0", StringComparison.Ordinal) >= 0) return false;
        return line.IndexOf("pressId", StringComparison.Ordinal) >= 0;
    }

    // Advances through whatever the log gained since the last tick and answers whether any
    // of the new records is a press. Records end with a newline, so only whole lines are
    // consumed: a half-written append is left for the next tick instead of being matched
    // against a truncated line. Two presses inside the same 33 ms tick are both seen.
    static bool LogPulse() {
        long length;
        try { length = new FileInfo(clickLog).Length; } catch { return false; }
        if (length < logReadPos) logReadPos = 0;          // truncated or replaced
        if (length == logReadPos) return false;
        // Fell far behind (a stall): replaying the backlog would ripple for old presses,
        // so keep only the newest few KB, and start after the next LF so a line or a UTF-8
        // character is never entered in the middle (LF is ASCII, it cannot occur inside one).
        bool midLine = false;
        if (length - logReadPos > 65536L) { logReadPos = length - 4096L; midLine = true; }
        try {
            using (FileStream fs = new FileStream(clickLog, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
                fs.Seek(logReadPos, SeekOrigin.Begin);
                int take = (int)Math.Min(65536L, fs.Length - logReadPos);
                if (take <= 0) return false;
                byte[] buffer = new byte[take];
                int read = fs.Read(buffer, 0, take);
                if (read <= 0) return false;
                int start = 0;
                if (midLine) {
                    int lf = Array.IndexOf(buffer, (byte)10, 0, read);
                    if (lf < 0) { logReadPos += read; return false; }
                    start = lf + 1;
                    logReadPos += start;
                }
                int count = read - start;
                if (count <= 0) return false;
                string text = Encoding.UTF8.GetString(buffer, start, count);
                int cut = text.LastIndexOf('\n');
                if (cut < 0) return false;                 // no whole line yet
                string whole = text.Substring(0, cut + 1);
                logReadPos += Encoding.UTF8.GetByteCount(whole);
                foreach (string line in whole.Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries)) {
                    if (IsPressRecord(line.TrimEnd('\r'))) return true;
                }
                return false;
            }
        } catch { return false; }
    }

    static void Apply(int x, int y) {
        IntPtr screenDc = GetDC(IntPtr.Zero);
        IntPtr memDc = CreateCompatibleDC(screenDc);
        IntPtr hBitmap = canvasBmp.GetHbitmap(Color.FromArgb(0));
        IntPtr old = SelectObject(memDc, hBitmap);
        POINT src = new POINT();
        SIZE size = new SIZE();
        size.cx = canvasSize;
        size.cy = canvasSize;
        POINT dst = new POINT();
        dst.x = x;
        dst.y = y;
        BLENDFUNCTION blend = new BLENDFUNCTION();
        blend.BlendOp = 0;
        blend.BlendFlags = 0;
        blend.SourceConstantAlpha = 255;
        blend.AlphaFormat = 1;
        UpdateLayeredWindow(form.Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, UlwAlpha);
        SelectObject(memDc, old);
        DeleteObject(hBitmap);
        DeleteDC(memDc);
        ReleaseDC(IntPtr.Zero, screenDc);
    }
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

# Belt and braces: clear any stray instance that slipped past the lock. Only a
# command line whose -File argument *is* this script counts, otherwise a shell
# that merely mentions the path would be killed too.
$self = $PID
$pattern = '-File\s+"?[^"]*cursor-halo\.ps1"?\s*$'
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessId -ne $self -and [string]$_.CommandLine -match $pattern } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$pulseFile = Join-Path $env:TEMP 'dsh-click-log.jsonl'
$activityFile = Join-Path $env:TEMP 'dsh-cursor-halo-activity'

try {
    [DshHalo]::Run($pulseFile, $activityFile)
} finally {
    try {
        if ((Get-Content $lockPath -Raw -ErrorAction SilentlyContinue).Trim() -eq [string]$PID) {
            Remove-Item $lockPath -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

# Cursor halo: a soft blue glow that follows the pointer while the agent works, and
# a water-ripple pulse on every press. Started by index.js (setting cursorHalo).
#
# Three things matter here:
#  * the glow is a per-pixel falloff, not stacked radial brushes - stacking leaves
#    visible steps where the layers meet;
#  * the window is a per-pixel alpha layered window (UpdateLayeredWindow), so the blue
#    blends with whatever is underneath instead of being keyed against a colour;
#  * it only shows while the agent is acting: index.js stamps a file before each
#    action and the glow fades out a couple of seconds after the last one.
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

    const int Canvas = 200;            // ripple reaches r=88, so 200x200 has room
    const int Half = Canvas / 2;
    const int UlwAlpha = 0x02;
    const double RippleMs = 560.0;
    const double RippleGap = 120.0;    // three rings, staggered
    const double IdleMs = 2500.0;      // stay visible this long after the last action

    static DshHaloForm form;
    static Timer timer;
    static Bitmap canvas;
    static Graphics gfx;
    static Bitmap glow;                // built once: smooth radial falloff
    static ImageAttributes glowAttrs;
    static ColorMatrix glowMatrix;
    static string clickLog;
    static string activityFile;
    static DateTime lastStamp = DateTime.MinValue;
    static DateTime lastActivity = DateTime.MinValue;
    static DateTime pulseAt = DateTime.Now;
    static bool hasPulse = false;
    static double visible = 0.0;
    static bool blanked = false;

    public static void Run(string logPath, string activityPath) {
        clickLog = logPath;
        activityFile = activityPath;
        canvas = new Bitmap(Canvas, Canvas, PixelFormat.Format32bppArgb);
        gfx = Graphics.FromImage(canvas);
        gfx.SmoothingMode = SmoothingMode.AntiAlias;
        BuildGlow();
        glowAttrs = new ImageAttributes();
        glowMatrix = new ColorMatrix();

        form = new DshHaloForm();
        form.FormBorderStyle = FormBorderStyle.None;
        form.ShowInTaskbar = false;
        form.TopMost = true;
        form.StartPosition = FormStartPosition.Manual;
        form.Size = new Size(Canvas, Canvas);
        form.BackColor = Color.Black;

        timer = new Timer();
        timer.Interval = 33;
        timer.Tick += OnTick;
        timer.Start();

        Application.Run(form);
    }

    // One radial falloff written per pixel. A single (1-t)^2.2 curve plus a small
    // gaussian core reads as a soft field with no edge and no banding.
    static void BuildGlow() {
        glow = new Bitmap(Canvas, Canvas, PixelFormat.Format32bppArgb);
        BitmapData data = glow.LockBits(new Rectangle(0, 0, Canvas, Canvas), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        int stride = data.Stride;
        byte[] buf = new byte[stride * Canvas];
        const double Radius = 86.0;
        for (int y = 0; y < Canvas; y++) {
            for (int x = 0; x < Canvas; x++) {
                double dx = x - Half;
                double dy = y - Half;
                double d = Math.Sqrt(dx * dx + dy * dy);
                double t = d / Radius;
                if (t >= 1.0) continue;
                double fall = Math.Pow(1.0 - t, 2.2);
                double hot = Math.Exp(-(d * d) / (2.0 * 15.0 * 15.0));
                double a = Math.Min(1.0, 0.62 * fall + 0.38 * hot);
                int alpha = (int)(255.0 * a * 0.80);
                int r = (int)(16.0 + (120.0 - 16.0) * hot);
                int g = (int)(58.0 + (182.0 - 58.0) * hot);
                int b = (int)(196.0 + (255.0 - 196.0) * hot);
                int i = y * stride + x * 4;
                buf[i + 0] = (byte)b;
                buf[i + 1] = (byte)g;
                buf[i + 2] = (byte)r;
                buf[i + 3] = (byte)alpha;
            }
        }
        Marshal.Copy(buf, 0, data.Scan0, buf.Length);
        glow.UnlockBits(data);
    }

    static void OnTick(object sender, EventArgs e) {
        POINT p;
        if (!GetCursorPos(out p)) return;

        bool pulsed = false;
        if (File.Exists(clickLog)) {
            DateTime stamp = File.GetLastWriteTime(clickLog);
            if (stamp > lastStamp) {
                lastStamp = stamp;
                pulseAt = DateTime.Now;
                hasPulse = true;
                pulsed = true;
            }
        }

        bool active = false;
        if (File.Exists(activityFile)) {
            DateTime a = File.GetLastWriteTime(activityFile);
            if (a > lastActivity) lastActivity = a;
            active = (DateTime.Now - lastActivity).TotalMilliseconds < IdleMs;
        }

        if (pulsed) visible = 1.0;
        else visible += ((active ? 1.0 : 0.0) - visible) * (active ? 0.35 : 0.10);
        if (visible < 0.004) visible = 0.0;
        if (visible > 1.0) visible = 1.0;

        double age = hasPulse ? (DateTime.Now - pulseAt).TotalMilliseconds : 99999.0;
        bool rippleAlive = hasPulse && age <= RippleMs;
        if (visible == 0.0 && !rippleAlive && blanked) return;

        Render(age, rippleAlive);
        Apply(p.x - Half, p.y - Half);
        blanked = visible == 0.0 && !rippleAlive;
    }

    static void Render(double age, bool rippleAlive) {
        gfx.Clear(Color.Transparent);

        if (visible > 0.0) {
            glowMatrix.Matrix00 = 1f;
            glowMatrix.Matrix11 = 1f;
            glowMatrix.Matrix22 = 1f;
            glowMatrix.Matrix33 = (float)visible;
            glowMatrix.Matrix44 = 1f;
            glowAttrs.SetColorMatrix(glowMatrix, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
            gfx.DrawImage(glow, new Rectangle(0, 0, Canvas, Canvas), 0, 0, Canvas, Canvas, GraphicsUnit.Pixel, glowAttrs);
        }

        if (!rippleAlive) return;
        for (int i = 0; i < 3; i++) {
            double a = age - i * RippleGap;
            if (a < 0 || a > RippleMs) continue;
            double t = a / RippleMs;
            float r = (float)(14.0 + t * 74.0);
            int alpha = (int)(170.0 * (1.0 - t) * (1.0 - t) * visible);
            if (alpha <= 0) continue;
            float width = (float)(3.2 - 2.0 * t);
            using (Pen pen = new Pen(Color.FromArgb(alpha, 82, 152, 252), width)) {
                gfx.DrawEllipse(pen, Half - r, Half - r, 2 * r, 2 * r);
            }
        }
    }

    static void Apply(int x, int y) {
        IntPtr screenDc = GetDC(IntPtr.Zero);
        IntPtr memDc = CreateCompatibleDC(screenDc);
        IntPtr hBitmap = canvas.GetHbitmap(Color.FromArgb(0));
        IntPtr old = SelectObject(memDc, hBitmap);
        POINT src = new POINT();
        SIZE size = new SIZE();
        size.cx = Canvas;
        size.cy = Canvas;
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

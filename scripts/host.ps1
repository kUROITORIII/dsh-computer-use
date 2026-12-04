$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# The protocol is UTF-8 in both directions regardless of the console code page:
# Node writes UTF-8, and window titles or typed text may be non-ASCII.
$utf8 = [System.Text.UTF8Encoding]::new($false)
$script:stdinReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$script:stdoutWriter = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$script:stdoutWriter.AutoFlush = $true

# The user's pause switch. It lives here, next to the code that actually sends
# the input, because "stop touching my computer" has to hold even if the caller
# forgets to ask: every acting operation checks it and refuses before it moves
# anything. Only the pause operation itself and the read-only operations pass.
$script:paused = $false

# 会真动鼠标 / 键盘 / 前台 / 控件的操作。暂停要拦它们；D1 也靠这张表决定「超时之后才轮到
# 的那条请求」不许执行——读类操作（截图、树、窗口）过期执行无害，不拦。
$script:actingOps = @('click', 'drag', 'scroll', 'type', 'key', 'uiact', 'focus', 'dock')

# 当前这条请求的截止时刻（调用方写的 notAfter），0 表示没带。第一级比较在 Invoke-Request，
# 第二级在真正发输入之前（Assert-RequestFresh）：卡住的地方几乎都在「等到元素 / 等到窗口激活」
# 这些步骤里，等到之后再比一次，才能拦住「迟到的动作」（Q3-2）。
$script:requestNotAfter = 0

function Assert-RequestFresh([string]$stage) {
    if ($null -eq $script:requestNotAfter -or $script:requestNotAfter -le 0) { return }
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -gt $script:requestNotAfter) {
        throw "EXPIRED: 这条请求在$stage 之前已经超过调用方的超时（它已按失败处理），这一下没有发出去。"
    }
}

$script:dshSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class DshWin
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int left; public int top; public int right; public int bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int x; public int y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }

    public class WindowInfo
    {
        public long handle { get; set; }
        public string title { get; set; }
        public uint pid { get; set; }
        public string process { get; set; }
        public int x { get; set; }
        public int y { get; set; }
        public int width { get; set; }
        public int height { get; set; }
        public bool active { get; set; }
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    // 剪贴板序号：每次剪贴板内容被写就加一。用它判断「还是我们放的那段」比读回文字比更准，
    // 用户自己复制了同一段字也能分出来（S3）。
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool join);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScan(char ch);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll", SetLastError = true)] public static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll", SetLastError = true)] public static extern int SetWindowLong(IntPtr hWnd, int index, int value);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT value, int size);

    /// <summary>
    /// Push the docked panel behind everything (or bring it back on top) for the
    /// moment a click has to reach the window underneath it.
    /// WS_EX_TRANSPARENT only affects hit testing on layered windows, and an
    /// Electron main window is not layered, so z-order is what actually works.
    /// </summary>
    public static bool SetPanelAway(long handle, bool away)
    {
        IntPtr h = new IntPtr(handle);
        if (!IsWindow(h)) return false;
        IntPtr after = away ? new IntPtr(1) : new IntPtr(-1); // HWND_BOTTOM : HWND_TOPMOST
        return SetWindowPos(h, after, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
    }

    /// <summary>
    /// Top-level window that owns one screen point, so the caller can tell whether
    /// the docked panel is what lies under the pointer.
    /// </summary>
    public static long RootAt(int x, int y)
    {
        POINT point = new POINT();
        point.x = x;
        point.y = y;
        IntPtr window = WindowFromPoint(point);
        if (window == IntPtr.Zero) return 0;
        IntPtr root = GetAncestor(window, 2); // GA_ROOT
        return (root == IntPtr.Zero ? window : root).ToInt64();
    }

    public static int[] VisibleRectOf(long handle)
    {
        RECT rect;
        try
        {
            // DWMWA_EXTENDED_FRAME_BOUNDS ignores the invisible resize border that
            // GetWindowRect includes, so an overlay drawn from this rect hugs the
            // pixels the user actually sees.
            int status = DwmGetWindowAttribute(new IntPtr(handle), 9, out rect, Marshal.SizeOf(typeof(RECT)));
            if (status == 0 && rect.right - rect.left > 4 && rect.bottom - rect.top > 4)
            {
                return new int[] { rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top };
            }
        }
        catch (Exception)
        {
        }
        return WindowRectOf(handle);
    }

    public static int[] WindowRectOf(long handle)
    {
        RECT rect;
        if (!GetWindowRect(new IntPtr(handle), out rect)) return null;
        return new int[] { rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top };
    }

    public static string InitDpi()
    {
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return "per-monitor-v2";
        }
        catch (Exception) { }
        try
        {
            if (SetProcessDPIAware()) return "system";
        }
        catch (Exception) { }
        return "none";
    }

    public static bool MoveAbs(int x, int y)
    {
        int vx = GetSystemMetrics(76);
        int vy = GetSystemMetrics(77);
        int vw = GetSystemMetrics(78);
        int vh = GetSystemMetrics(79);
        if (vw <= 0 || vh <= 0) { vx = 0; vy = 0; vw = GetSystemMetrics(0); vh = GetSystemMetrics(1); }
        double nx = (x - vx) * 65535.0 / Math.Max(1, vw - 1);
        double ny = (y - vy) * 65535.0 / Math.Max(1, vh - 1);
        INPUT input = new INPUT();
        input.type = 0;
        input.u.mi.dx = (int)Math.Round(nx);
        input.u.mi.dy = (int)Math.Round(ny);
        input.u.mi.mouseData = 0;
        input.u.mi.dwFlags = 0x0001 | 0x8000 | 0x4000;
        input.u.mi.time = 0;
        input.u.mi.dwExtraInfo = IntPtr.Zero;
        uint sent = SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 1) SetCursorPos(x, y);
        return true;
    }

    public static void Button(uint flags)
    {
        mouse_event(flags, 0, 0, 0, IntPtr.Zero);
    }

    public static void Wheel(int delta)
    {
        mouse_event(0x0800, 0, 0, unchecked((uint)delta), IntPtr.Zero);
    }

    public static void HScroll(int delta)
    {
        mouse_event(0x1000, 0, 0, unchecked((uint)delta), IntPtr.Zero);
    }

    public static void Key(ushort vk, bool up, bool extended)
    {
        // Send by scan code whenever one is known. A pure virtual-key event carries
        // wScan = 0, and applications that translate events themselves (Blender and
        // other OpenGL apps) then lose the modifier: Shift+A arrived as plain A,
        // which made every modified shortcut act like its unmodified twin.
        INPUT input = new INPUT();
        input.type = 1;
        uint scan = MapVirtualKey(vk, 0);
        if (scan != 0)
        {
            input.u.ki.wVk = 0;
            input.u.ki.wScan = (ushort)scan;
            input.u.ki.dwFlags = (uint)(0x0008 | (up ? 0x0002 : 0) | (extended ? 0x0001 : 0));
        }
        else
        {
            input.u.ki.wVk = vk;
            input.u.ki.wScan = 0;
            input.u.ki.dwFlags = (uint)((up ? 0x0002 : 0) | (extended ? 0x0001 : 0));
        }
        input.u.ki.time = 0;
        input.u.ki.dwExtraInfo = IntPtr.Zero;
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    // 兼容旧调用点（截图结果、滚动、cursor op 用）：失败时和以前一样返回 0。
    // 需要「真的测到没有」的地方请用 Cursor(out x, out y)。
    public static int CursorX() { POINT p; GetCursorPos(out p); return p.x; }
    public static int CursorY() { POINT p; GetCursorPos(out p); return p.y; }

    // 一次读全 (x,y) 并**返回是否成功**。分两次调用会把两次采样拼成一个不存在的点；
    // 而 GetCursorPos 失败时 out 参数是 (0,0)，调用方若只看数字就会把失败当成
    // 「光标在屏幕左上角」——0.30.46 之前就是这样。
    public static bool Cursor(out int x, out int y) {
        POINT p;
        bool ok = GetCursorPos(out p);
        x = p.x;
        y = p.y;
        return ok;
    }

    public static long Foreground() { return GetForegroundWindow().ToInt64(); }

    public static string WindowTitle(long handle)
    {
        IntPtr h = new IntPtr(handle);
        int len = GetWindowTextLength(h);
        if (len <= 0) return "";
        StringBuilder sb = new StringBuilder(len + 2);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString();
    }

    public static string WindowProcess(long handle)
    {
        uint pid;
        GetWindowThreadProcessId(new IntPtr(handle), out pid);
        try { return Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { return ""; }
    }

    public static uint WindowPid(long handle)
    {
        uint pid;
        GetWindowThreadProcessId(new IntPtr(handle), out pid);
        return pid;
    }

    public static bool Focus(long handle)
    {
        IntPtr h = new IntPtr(handle);
        if (!IsWindow(h)) return false;
        if (IsIconic(h)) ShowWindow(h, 9);

        IntPtr foreground = GetForegroundWindow();
        if (foreground == h) return true;

        // Windows refuses SetForegroundWindow from a process that is not in front
        // and has no recent input. A synthetic Alt press relaxes that lock.
        PressAlt();
        if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;

        // Attach to the foreground thread so this thread is allowed to switch.
        uint targetPid;
        uint targetThread = GetWindowThreadProcessId(foreground, out targetPid);
        uint ownThread = GetCurrentThreadId();
        if (targetThread != 0 && targetThread != ownThread)
        {
            if (AttachThreadInput(ownThread, targetThread, true))
            {
                try
                {
                    BringWindowToTop(h);
                    SetActiveWindow(h);
                    SetForegroundWindow(h);
                }
                finally
                {
                    AttachThreadInput(ownThread, targetThread, false);
                }
            }
        }
        if (GetForegroundWindow() == h) return true;

        // Last resort: raise the window without clicking it. Clicking the title
        // bar used to activate the window, but two actions in a row turned that
        // into a double click, which toggles maximise and leaves the user's
        // window resized behind their back.
        BringWindowToTop(h);
        if (GetForegroundWindow() == h) return true;
        SetForegroundWindow(h);
        return GetForegroundWindow() == h;
    }

    private static void PressAlt()
    {
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        System.Threading.Thread.Sleep(20);
    }

    /** Largest visible top-level window owned by one process. */
    public static long MainWindowOf(int pid)
    {
        long best = 0;
        long bestArea = 0;
        EnumWindows(delegate(IntPtr h, IntPtr lparam)
        {
            if (!IsWindowVisible(h)) return true;
            uint owner;
            GetWindowThreadProcessId(h, out owner);
            if ((int)owner != pid) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            long area = (long)(r.right - r.left) * (r.bottom - r.top);
            if (area > bestArea && (r.right - r.left) > 240 && (r.bottom - r.top) > 160)
            {
                bestArea = area;
                best = h.ToInt64();
            }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    /** Window bounds as x, y, width, height. */
    public static int[] RectOf(long handle)
    {
        RECT r;
        if (!GetWindowRect(new IntPtr(handle), out r)) return null;
        int[] box = new int[] { r.left, r.top, r.right - r.left, r.bottom - r.top };
        return box;
    }

    public static List<WindowInfo> ListWindows()
    {
        List<WindowInfo> list = new List<WindowInfo>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows(delegate(IntPtr h, IntPtr lparam)
        {
            if (!IsWindowVisible(h)) return true;
            int len = GetWindowTextLength(h);
            if (len <= 0) return true;
            StringBuilder sb = new StringBuilder(len + 2);
            GetWindowText(h, sb, sb.Capacity);
            string title = sb.ToString();
            if (title.Length == 0) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            int w = r.right - r.left;
            int ht = r.bottom - r.top;
            if (w <= 0 || ht <= 0) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            string proc = "";
            try { proc = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
            WindowInfo info = new WindowInfo();
            info.handle = h.ToInt64();
            info.title = title;
            info.pid = pid;
            info.process = proc;
            info.x = r.left;
            info.y = r.top;
            info.width = w;
            info.height = ht;
            info.active = (h == fg);
            list.Add(info);
            return true;
        }, IntPtr.Zero);
        return list;
    }
}

// patchdiff: per-pixel compare of two 32bpp ARGB buffers (B,G,R,A byte order).
// In C# because a PowerShell loop over 240x160 pixels takes hundreds of ms.
public static class DshPatch
{
    public static int[] Compare(byte[] a, int strideA, byte[] b, int strideB, int width, int height, int threshold)
    {
        int changed = 0;
        int maxDelta = 0;
        for (int y = 0; y < height; y++)
        {
            int rowA = y * strideA;
            int rowB = y * strideB;
            for (int x = 0; x < width; x++)
            {
                int ia = rowA + x * 4;
                int ib = rowB + x * 4;
                int d = Math.Abs(a[ia] - b[ib]);
                int d1 = Math.Abs(a[ia + 1] - b[ib + 1]);
                int d2 = Math.Abs(a[ia + 2] - b[ib + 2]);
                if (d1 > d) d = d1;
                if (d2 > d) d = d2;
                if (d > maxDelta) maxDelta = d;
                if (d > threshold) changed++;
            }
        }
        return new int[] { changed, maxDelta };
    }

    // The same compare, but it also says where the change is:
    // { changed, minX, minY, maxX, maxY }. A capture uses it to hand back only the part
    // of the frame that actually moved, instead of the whole picture again.
    // `border` skips a ring of pixels around the frame: a whole-screen capture includes
    // this plugin's own edge glow, which animates, and one sweeping band along the edge
    // would otherwise stretch the box across the whole picture.
    public static int[] Box(byte[] a, int strideA, byte[] b, int strideB, int width, int height, int threshold, int border)
    {
        int changed = 0;
        int minX = int.MaxValue;
        int minY = int.MaxValue;
        int maxX = -1;
        int maxY = -1;
        int left = border < 0 ? 0 : border;
        int top = border < 0 ? 0 : border;
        int right = width - (border < 0 ? 0 : border);
        int bottom = height - (border < 0 ? 0 : border);
        for (int y = top; y < bottom; y++)
        {
            int rowA = y * strideA;
            int rowB = y * strideB;
            for (int x = left; x < right; x++)
            {
                int ia = rowA + x * 4;
                int ib = rowB + x * 4;
                int d = Math.Abs(a[ia] - b[ib]);
                int d1 = Math.Abs(a[ia + 1] - b[ib + 1]);
                int d2 = Math.Abs(a[ia + 2] - b[ib + 2]);
                if (d1 > d) d = d1;
                if (d2 > d) d = d2;
                if (d > threshold)
                {
                    changed++;
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
        if (maxX < 0) return new int[] { 0, 0, 0, 0, 0 };
        return new int[] { changed, minX, minY, maxX, maxY };
    }

    // Exact equality of the colour channels of two frames, stopping at the first
    // difference. This is the "nothing changed at all" test: no threshold, no border.
    public static bool Same(byte[] a, int strideA, byte[] b, int strideB, int width, int height)
    {
        for (int y = 0; y < height; y++)
        {
            int rowA = y * strideA;
            int rowB = y * strideB;
            for (int x = 0; x < width; x++)
            {
                int ia = rowA + x * 4;
                int ib = rowB + x * 4;
                if (a[ia] != b[ib] || a[ia + 1] != b[ib + 1] || a[ia + 2] != b[ib + 2]) return false;
            }
        }
        return true;
    }
}
'@

Add-Type -TypeDefinition $script:dshSource -Language CSharp | Out-Null

$dpiMode = [DshWin]::InitDpi()
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms | Out-Null

$script:extendedKeys = @(33, 34, 35, 36, 37, 38, 39, 40, 45, 46)

$script:vkMap = @{
    'backspace' = 8; 'tab' = 9; 'enter' = 13; 'return' = 13; 'shift' = 16; 'ctrl' = 17; 'control' = 17;
    'alt' = 18; 'menu' = 18; 'pause' = 19; 'break' = 19; 'capslock' = 20; 'esc' = 27; 'escape' = 27;
    'space' = 32; 'pageup' = 33; 'pgup' = 33; 'pagedown' = 34; 'pgdn' = 34; 'end' = 35; 'home' = 36;
    'left' = 37; 'up' = 38; 'right' = 39; 'down' = 40; 'insert' = 45; 'ins' = 45; 'delete' = 46; 'del' = 46;
    'lwin' = 91; 'win' = 91; 'rwin' = 92; 'apps' = 93; 'sleep' = 95; 'numlock' = 144; 'scrolllock' = 145;
    'prtsc' = 44; 'printscreen' = 44; 'semicolon' = 186; 'equals' = 187; 'comma' = 188; 'minus' = 189;
    'period' = 190; 'slash' = 191; 'grave' = 192; 'backslash' = 220; 'lbracket' = 219; 'rbracket' = 221; 'quote' = 222;
}
for ($i = 1; $i -le 24; $i++) { $script:vkMap["f$i"] = 111 + $i }
for ($c = 97; $c -le 122; $c++) { $script:vkMap[[string][char]$c] = $c - 32 }
for ($c = 48; $c -le 57; $c++) { $script:vkMap[[string][char]$c] = $c }

function Resolve-Key([string]$name) {
    $key = $name.Trim().ToLowerInvariant()
    if ($key.Length -eq 0) { throw "empty key name" }
    if ($script:vkMap.ContainsKey($key)) { return @{ vk = [int]$script:vkMap[$key]; shift = $false } }
    if ($key.Length -eq 1) {
        $ch = [char]$key
        $scanValue = [DshWin]::VkKeyScan($ch)
        if ($scanValue -lt 0) { throw "cannot map character '$key' to a virtual key" }
        $vk = $scanValue -band 0xFF
        return @{ vk = [int]$vk; shift = (($scanValue -shr 8) -band 1) -eq 1 }
    }
    throw "unknown key name '$name'"
}

function Send-KeyPress([string]$spec, [int]$repeat = 1) {
    if ($repeat -lt 1) { $repeat = 1 }
    if ($repeat -gt 20) { $repeat = 20 }
    $parts = $spec -split '\+'
    $mods = @()
    $target = $null
    for ($i = 0; $i -lt $parts.Length; $i++) {
        $piece = $parts[$i].Trim()
        if ($piece.Length -eq 0) { continue }
        if ($i -lt ($parts.Length - 1)) {
            $lower = $piece.ToLowerInvariant()
            if (@('ctrl', 'control', 'shift', 'alt', 'win', 'lwin', 'rwin') -contains $lower) {
                $mods += (Resolve-Key $piece)
                continue
            }
        }
        if ($null -ne $target) { throw "key specification '$spec' names more than one key" }
        $target = Resolve-Key $piece
    }
    if ($null -eq $target) { throw "key specification '$spec' names no key" }

    $modVks = @($mods | ForEach-Object { [int]$_.vk })
    $shiftInMods = $false
    foreach ($m in $mods) { if ([int]$m.vk -eq 16) { $shiftInMods = $true } }

    for ($r = 0; $r -lt $repeat; $r++) {
        foreach ($vk in $modVks) { [DshWin]::Key([uint16]$vk, $false, $false); Start-Sleep -Milliseconds 8 }
        $needShift = $target.shift -and -not $shiftInMods
        if ($needShift) { [DshWin]::Key([uint16]16, $false, $false); Start-Sleep -Milliseconds 8 }
        $targetVk = [int]$target.vk
        $isExtended = $script:extendedKeys -contains $targetVk
        [DshWin]::Key([uint16]$targetVk, $false, $isExtended)
        Start-Sleep -Milliseconds 12
        [DshWin]::Key([uint16]$targetVk, $true, $isExtended)
        if ($needShift) { [DshWin]::Key([uint16]16, $true, $false); Start-Sleep -Milliseconds 8 }
        for ($m = $modVks.Count - 1; $m -ge 0; $m--) { [DshWin]::Key([uint16]$modVks[$m], $true, $false); Start-Sleep -Milliseconds 8 }
        if ($r -lt ($repeat - 1)) { Start-Sleep -Milliseconds 40 }
    }
}

function Set-ClipboardText([string]$text, [switch]$KeepOutOfHistory) {
    $attempt = 0
    while ($attempt -lt 6) {
        try {
            if (-not $KeepOutOfHistory) {
                [System.Windows.Forms.Clipboard]::SetText($text)
                return
            }
            # 机器打进去的字不该占用户的历史：Win10 1809+ 认这三个格式（密码管理器用的就是
            # 它们），老系统不认也无害，只是那段字照样会进 Win+V。E5 的「打字留在历史里」
            # 有一半靠这里：进剪贴板的那一刻就声明别记，而不是等 1.2 秒后还原。
            $data = New-Object System.Windows.Forms.DataObject
            $data.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $false, $text)
            # 约定是「放一个 DWORD 0」，不是「放一个 0」。装箱的 Int32 会被 WinForms 当成未知格式
            # 走 BinaryFormatter，剪贴板上落的是 70 字节序列化块（按 DWORD 读成 4255033238，等于
            # 「没说不许」）——M1。只有 4 字节 0 的 MemoryStream 才渲染成 00 00 00 00。
            $zeroBytes = [BitConverter]::GetBytes([int]0)
            foreach ($fmt in @('CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard', 'ExcludeClipboardContentFromMonitorProcessing')) {
                try { $data.SetData($fmt, $false, (New-Object System.IO.MemoryStream (,$zeroBytes))) } catch { }
            }
            [System.Windows.Forms.Clipboard]::SetDataObject($data, $true)
            return
        } catch {
            $attempt++
            Start-Sleep -Milliseconds 60
        }
    }
    throw "could not write text to the Windows clipboard"
}

function Get-ClipboardTextSafe() {
    try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) { return [System.Windows.Forms.Clipboard]::GetText() }
    } catch { }
    return $null
}

# 剪贴板当前内容的快照：原内容是图片 / 文件 / 富文本时，靠它还原；原来只是文字就只记文字。
# 以前只看文字 —— 原内容不是文字时当作「没有原内容」，打完字什么都不还，那段字就留在
# 剪贴板里（E5）。
# 有文字就**不再**逐格式复制（S1）：还原时本来也只还文字，而延迟渲染的来源（Excel 一大片、
# Word、截图工具的 4K 位图）每读一种格式都要让源程序现场渲染，几十毫秒到几秒，源程序没响应
# 时整个 helper 会卡在每次 type 之前。
function Get-ClipboardSnapshot() {
    $empty = @{ text = $null; data = $null; formats = 0 }
    try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
            $textOnly = [string][System.Windows.Forms.Clipboard]::GetText()
            if (-not [string]::IsNullOrEmpty($textOnly)) { return @{ text = $textOnly; data = $null; formats = 0 } }
        }
        $source = [System.Windows.Forms.Clipboard]::GetDataObject()
        if ($null -eq $source) { return $empty }
        $formats = @($source.GetFormats($false))
        if ($formats.Count -eq 0) { return $empty }
        $text = $null
        try {
            if ($source.GetDataPresent([System.Windows.Forms.DataFormats]::UnicodeText, $false)) {
                $text = [string]$source.GetData([System.Windows.Forms.DataFormats]::UnicodeText, $false)
            }
        } catch { }
        $copy = New-Object System.Windows.Forms.DataObject
        $kept = 0
        foreach ($fmt in $formats) {
            try {
                $value = $source.GetData($fmt, $false)
                if ($null -ne $value) { $copy.SetData($fmt, $false, $value); $kept = $kept + 1 }
            } catch { }
        }
        if ($kept -gt 0) { return @{ text = $text; data = $copy; formats = $kept } }
        return @{ text = $text; data = $null; formats = 0 }
    } catch { return $empty }
}

# 把快照还回去：有文字就还文字；只有别的格式就整份 SetDataObject；原来就是空的就清空，
# 别把那句「打进去的字」当成用户的新剪贴板内容留下。
function Restore-ClipboardSnapshot($snapshot) {
    try {
        if ($null -ne $snapshot.text) { Set-ClipboardText ([string]$snapshot.text); return }
        if ($null -ne $snapshot.data) { [System.Windows.Forms.Clipboard]::SetDataObject($snapshot.data, $true); return }
        [System.Windows.Forms.Clipboard]::Clear()
    } catch { }
}

function Get-Monitors {
    $list = @()
    $screens = [System.Windows.Forms.Screen]::AllScreens
    for ($i = 0; $i -lt $screens.Count; $i++) {
        $s = $screens[$i]
        $list += [ordered]@{
            index = $i + 1
            primary = [bool]$s.Primary
            deviceName = $s.DeviceName
            x = $s.Bounds.X
            y = $s.Bounds.Y
            width = $s.Bounds.Width
            height = $s.Bounds.Height
        }
    }
    return , $list
}

function Get-ProcessNameForWindow([long]$handle) {
    try {
        $pidValue = [DshWin]::WindowPid($handle)
        if ($pidValue -le 0) { return '' }
        return (Get-Process -Id ([int]$pidValue) -ErrorAction Stop).ProcessName
    } catch {
        return ''
    }
}

# ---------------------------------------------------------------------------
# Region capture
#
# Both computer_zoom and computer_ocr need one thing the whole-screen capture
# never did: a piece of the screen at native resolution. They share the source
# grab below so a zoomed window is still read through PrintWindow (an occluded
# window must zoom correctly too) and a zoomed monitor still has our own panel
# painted out of it.
# ---------------------------------------------------------------------------

# 一个窗口的画面，位图的 (0,0) 就是它**可见矩形**的左上角。
#
# PrintWindow 是从 GetWindowRect 的原点开始画的，而 GetWindowRect 比用户看得见的
# 那一块（DWM 的可见矩形）多出一圈隐形的缩放边框：普通窗口左/右/下各 7 px，最大化
# 窗口四边各 8 px。0.30.32 及以前直接往「可见矩形大小」的位图里打印，于是整张图
# 向右（最大化时还向下）错开一圈边框——实测 dx=7（普通）/ dx=8,dy=8（最大化），
# 所有从窗口图量出来的坐标都跟着偏。现在按 GetWindowRect 的尺寸打印，再把可见矩形
# 裁出来。windowshot、zoom/OCR 的窗口来源、patchdiff 的重拍都走这一个函数，三处
# 才不会各偏各的。
#   -> @{ bitmap; x; y; width; height; printed }，x/y/width/height 是可见矩形（屏幕物理像素）
#   -> $null：窗口不存在
function Get-WindowBitmap([long]$handle) {
    $box = [DshWin]::VisibleRectOf($handle)
    if ($null -eq $box) { return $null }
    $windowX = [int]$box[0]
    $windowY = [int]$box[1]
    $width = [int]$box[2]
    $height = [int]$box[3]
    if ($width -lt 8 -or $height -lt 8) { throw "window $handle is minimized or has no drawable area" }

    # 可见矩形在整窗位图里的位置；取不到 GetWindowRect 时当作没有隐形边框。
    $full = [DshWin]::WindowRectOf($handle)
    $fullWidth = $width
    $fullHeight = $height
    $offsetX = 0
    $offsetY = 0
    if ($null -ne $full -and [int]$full[2] -ge $width -and [int]$full[3] -ge $height) {
        $offsetX = $windowX - [int]$full[0]
        $offsetY = $windowY - [int]$full[1]
        # 可见矩形必须整个落在窗口矩形里，否则这两个矩形不是一回事，按老办法处理。
        if ($offsetX -ge 0 -and $offsetY -ge 0 -and ($offsetX + $width) -le [int]$full[2] -and ($offsetY + $height) -le [int]$full[3]) {
            $fullWidth = [int]$full[2]
            $fullHeight = [int]$full[3]
        } else {
            $offsetX = 0
            $offsetY = 0
        }
    }

    $printed = $false
    $whole = New-Object System.Drawing.Bitmap $fullWidth, $fullHeight
    $bitmap = $null
    try {
        $graphics = [System.Drawing.Graphics]::FromImage($whole)
        $hdc = $graphics.GetHdc()
        try {
            $printed = [DshWin]::PrintWindow([IntPtr]$handle, $hdc, 2)
        } finally {
            $graphics.ReleaseHdc($hdc)
            $graphics.Dispose()
        }
        if ($printed) {
            if ($offsetX -eq 0 -and $offsetY -eq 0 -and $fullWidth -eq $width -and $fullHeight -eq $height) {
                $bitmap = $whole
                $whole = $null
            } else {
                $visible = New-Object System.Drawing.Rectangle $offsetX, $offsetY, $width, $height
                $bitmap = $whole.Clone($visible, $whole.PixelFormat)
            }
        }
    } finally {
        if ($null -ne $whole) { $whole.Dispose() }
    }
    if (-not $printed) {
        # 有的窗口拒绝 PrintWindow：只要它真的露在屏幕上，拷同一块可见矩形就行。
        $bitmap = New-Object System.Drawing.Bitmap $width, $height
        $copy = [System.Drawing.Graphics]::FromImage($bitmap)
        try {
            $copy.CopyFromScreen($windowX, $windowY, 0, 0, $bitmap.Size)
        } finally {
            $copy.Dispose()
        }
    }
    return [ordered]@{
        bitmap  = $bitmap
        x       = $windowX
        y       = $windowY
        width   = $width
        height  = $height
        printed = [bool]$printed
    }
}

function Get-SourceBitmap($argsIn) {
    $handle = 0
    if ($null -ne $argsIn.handle) { $handle = [long]$argsIn.handle }
    if ($handle -ne 0) {
        $shot = Get-WindowBitmap $handle
        if ($null -eq $shot) { throw "window $handle no longer exists" }
        return [ordered]@{
            bitmap  = $shot.bitmap
            x       = $shot.x
            y       = $shot.y
            width   = $shot.width
            height  = $shot.height
            kind    = 'window'
            handle  = $handle
            title   = [DshWin]::WindowTitle($handle)
            process = (Get-ProcessNameForWindow $handle)
            printed = [bool]$shot.printed
        }
    }

    $monitor = 1
    if ($null -ne $argsIn.monitor) { $monitor = [int]$argsIn.monitor }
    $screens = [System.Windows.Forms.Screen]::AllScreens
    if ($monitor -lt 1 -or $monitor -gt $screens.Count) { throw "monitor $monitor is outside 1..$($screens.Count)" }
    $bounds = $screens[$monitor - 1].Bounds
    $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bitmap.Size)
    } finally {
        $graphics.Dispose()
    }
    $maskList = @()
    if ($null -ne $argsIn.masks) { $maskList = @($argsIn.masks) }
    if ($maskList.Count -gt 0) {
        $fill = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 26, 30))
        $maskGraphics = [System.Drawing.Graphics]::FromImage($bitmap)
        try {
            foreach ($mask in $maskList) {
                if ($null -eq $mask) { continue }
                $maskWidth = [int]$mask.width
                $maskHeight = [int]$mask.height
                if ($maskWidth -le 0 -or $maskHeight -le 0) { continue }
                $maskGraphics.FillRectangle($fill, ([int]$mask.x - $bounds.X), ([int]$mask.y - $bounds.Y), $maskWidth, $maskHeight)
            }
        } finally {
            $maskGraphics.Dispose()
            $fill.Dispose()
        }
    }
    return [ordered]@{
        bitmap  = $bitmap
        x       = $bounds.X
        y       = $bounds.Y
        width   = $bounds.Width
        height  = $bounds.Height
        kind    = 'screen'
        monitor = $monitor
    }
}

# Cut one rectangle out of a source grab. The rectangle is given in physical
# screen pixels, which is the only space both a monitor and a window share, and
# the result keeps the absolute origin so callers can report screen coordinates.
function Get-CroppedBitmap($source, [int]$screenX, [int]$screenY, [int]$regionWidth, [int]$regionHeight) {
    $localX = $screenX - [int]$source.x
    $localY = $screenY - [int]$source.y
    if ($localX -lt 0) { $regionWidth = $regionWidth + $localX; $localX = 0 }
    if ($localY -lt 0) { $regionHeight = $regionHeight + $localY; $localY = 0 }
    $sourceWidth = [int]$source.width
    $sourceHeight = [int]$source.height
    if (($localX + $regionWidth) -gt $sourceWidth) { $regionWidth = $sourceWidth - $localX }
    if (($localY + $regionHeight) -gt $sourceHeight) { $regionHeight = $sourceHeight - $localY }
    if ($regionWidth -lt 8 -or $regionHeight -lt 8) {
        throw "the region does not overlap the captured area"
    }
    $rect = New-Object System.Drawing.Rectangle $localX, $localY, $regionWidth, $regionHeight
    $cropped = $source.bitmap.Clone($rect, $source.bitmap.PixelFormat)
    return [ordered]@{
        bitmap  = $cropped
        x       = ([int]$source.x + $localX)
        y       = ([int]$source.y + $localY)
        width   = $regionWidth
        height  = $regionHeight
    }
}

function Save-BitmapPng($bitmap, [string]$outPath) {
    $directory = [System.IO.Path]::GetDirectoryName($outPath)
    if ($directory -and -not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
}

# ---- 截图缓存 + patchdiff ----------------------------------------------------
# allow_stale 要回答「目标附近和截图时还一样吗」。点采样的指纹打不中 1–2 px 的
# 选中框，所以截图时把**下采样之前**的全分辨率位图留在常驻进程里（只留最近一张），
# 点旧坐标前只重拍那一小块逐像素比。坐标一律是屏幕物理像素、截图当时的坐标系。
$script:captureCache = $null
$script:captureSerial = 0
$script:captureCacheMaxPixels = 30000000

# $window = 截图当时整个窗口的 @(x, y, width, height)，只在 PrintWindow 来源时需要：
# zoomshot 从窗口里裁一块时，缓存的是那一块，但 patchdiff 重拍的是整窗，
# 要靠它核对窗口尺寸、并把屏幕坐标换成窗口内坐标。不给就当缓存就是整窗。
function Set-CaptureCache($bitmap, [int]$x, [int]$y, [int]$width, [int]$height, [string]$kind, [long]$handle, [bool]$printed, $masks, $window = $null) {
    $script:captureSerial = $script:captureSerial + 1
    $id = 'c{0}-{1}' -f $script:captureSerial, [DateTime]::UtcNow.Ticks
    if ($null -ne $script:captureCache) {
        try { $script:captureCache.bitmap.Dispose() } catch { }
        $script:captureCache = $null
    }
    if (([long]$width * [long]$height) -gt $script:captureCacheMaxPixels) { return $id }
    try {
        $copy = $bitmap.Clone((New-Object System.Drawing.Rectangle 0, 0, $width, $height), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        if ($null -eq $window) { $window = @($x, $y, $width, $height) }
        $script:captureCache = [ordered]@{
            id = $id; bitmap = $copy; x = $x; y = $y; width = $width; height = $height
            kind = $kind; handle = $handle; printed = $printed; masks = @($masks)
            windowX = [int]$window[0]; windowY = [int]$window[1]; windowWidth = [int]$window[2]; windowHeight = [int]$window[3]
        }
    } catch { $script:captureCache = $null }
    return $id
}

function Get-BitmapBytes($bitmap, $rect) {
    $data = $bitmap.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $stride = [Math]::Abs($data.Stride)
        $bytes = New-Object 'System.Byte[]' ($stride * $rect.Height)
        [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
    } finally {
        $bitmap.UnlockBits($data)
    }
    return @{ bytes = $bytes; stride = $stride }
}

# patchdiff {captureId, x, y, width, height}
#   -> {ok:true, captureId, x, y, width, height, ratio, maxDelta, changedPixels, tookMs}
#   -> {ok:false, reason:'no-cache'|'id-mismatch'|'out-of-rect'}
# 判据沿用 signatureChanged：任一通道差 >12 算这个像素变了。矩形被缓存范围裁过时，
# 回的 x/y/width/height 是实际比对的那块。
function Invoke-PatchDiff($argsIn) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $cache = $script:captureCache
    $wantId = [string]$argsIn.captureId
    if ($null -eq $cache) { return [ordered]@{ ok = $false; reason = 'no-cache'; captureId = $wantId } }
    if ($wantId -ne $cache.id) { return [ordered]@{ ok = $false; reason = 'id-mismatch'; captureId = $wantId; cachedId = $cache.id } }
    $left = [Math]::Max([int]$argsIn.x, [int]$cache.x)
    $top = [Math]::Max([int]$argsIn.y, [int]$cache.y)
    $right = [Math]::Min([int]$argsIn.x + [int]$argsIn.width, [int]$cache.x + [int]$cache.width)
    $bottom = [Math]::Min([int]$argsIn.y + [int]$argsIn.height, [int]$cache.y + [int]$cache.height)
    $w = $right - $left
    $h = $bottom - $top
    if ($w -le 0 -or $h -le 0) { return [ordered]@{ ok = $false; reason = 'out-of-rect'; captureId = $wantId } }
    $local = New-Object System.Drawing.Rectangle ($left - [int]$cache.x), ($top - [int]$cache.y), $w, $h

    # 重拍方式跟截图时一致：PrintWindow 截的窗口还用 PrintWindow（被遮住时屏幕上
    # 看到的不是它），其余直接从屏幕拷这一小块。
    $fresh = $null
    $freshRect = $null
    try {
        if ($cache.kind -eq 'window' -and $cache.printed -and $cache.handle -ne 0) {
            $box = [DshWin]::VisibleRectOf($cache.handle)
            # 比的是整窗尺寸（windowWidth/Height），不是缓存块的尺寸：zoomshot 从窗口
            # 里裁出的一块，缓存只有那一块，PrintWindow 重拍出来的却是整窗。
            if ($null -eq $box -or [int]$box[2] -ne [int]$cache.windowWidth -or [int]$box[3] -ne [int]$cache.windowHeight) {
                # 窗口没了或尺寸变了：缓存的局部坐标不再对得上。
                return [ordered]@{ ok = $false; reason = 'out-of-rect'; captureId = $wantId }
            }
            # 和截图时同一个函数：位图原点是可见矩形左上角（见 Get-WindowBitmap）。
            $reshot = Get-WindowBitmap ([long]$cache.handle)
            if ($null -eq $reshot) { return [ordered]@{ ok = $false; reason = 'out-of-rect'; captureId = $wantId } }
            $fresh = $reshot.bitmap
            # 重拍位图的原点是截图当时的窗口左上角，不是缓存块的左上角。
            $freshRect = New-Object System.Drawing.Rectangle ($left - [int]$cache.windowX), ($top - [int]$cache.windowY), $w, $h
        } else {
            $fresh = New-Object System.Drawing.Bitmap $w, $h
            $graphics = [System.Drawing.Graphics]::FromImage($fresh)
            try {
                $graphics.CopyFromScreen($left, $top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
                # 截图时涂平的自家浮层，重拍时同样涂平，否则它的重绘会被算成「变了」。
                if (@($cache.masks).Count -gt 0) {
                    $fill = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 26, 30))
                    try {
                        foreach ($mask in @($cache.masks)) {
                            if ($null -eq $mask -or [int]$mask.width -le 0 -or [int]$mask.height -le 0) { continue }
                            $graphics.FillRectangle($fill, ([int]$mask.x - $left), ([int]$mask.y - $top), [int]$mask.width, [int]$mask.height)
                        }
                    } finally { $fill.Dispose() }
                }
            } finally { $graphics.Dispose() }
            $freshRect = New-Object System.Drawing.Rectangle 0, 0, $w, $h
        }
        $a = Get-BitmapBytes $cache.bitmap $local
        $b = Get-BitmapBytes $fresh $freshRect
        $result = [DshPatch]::Compare($a.bytes, $a.stride, $b.bytes, $b.stride, $w, $h, 12)
    } finally {
        if ($null -ne $fresh) { $fresh.Dispose() }
    }
    $total = $w * $h
    return [ordered]@{
        ok            = $true
        captureId     = $wantId
        x             = $left
        y             = $top
        width         = $w
        height        = $h
        ratio         = [Math]::Round($result[0] / $total, 5)
        maxDelta      = $result[1]
        changedPixels = $result[0]
        tookMs        = [int]$watch.ElapsedMilliseconds
    }
}

# computer_zoom: one rectangle of the screen (or of a window) at native
# resolution. Only a region wider than maxWidth is scaled, and by then it is
# usually a narrow strip, so the text inside it stays legible.
function Invoke-ZoomShot($argsIn) {
    if ([string]::IsNullOrWhiteSpace([string]$argsIn.outPath)) { throw "zoom needs an output path" }
    $maxWidth = 1600
    if ($null -ne $argsIn.maxWidth) { $maxWidth = [int]$argsIn.maxWidth }
    $source = Get-SourceBitmap $argsIn
    $cropped = $null
    $output = $null
    try {
        $cropped = Get-CroppedBitmap $source ([int]$argsIn.x) ([int]$argsIn.y) ([int]$argsIn.width) ([int]$argsIn.height)
        $zoomMasks = @()
        if ($source.kind -eq 'screen') {
            if ($null -ne $argsIn.masks) { $zoomMasks = @($argsIn.masks) } elseif ($null -ne $argsIn.mask) { $zoomMasks = @($argsIn.mask) }
        }
        $zoomHandle = 0
        if ($null -ne $source.handle) { $zoomHandle = [long]$source.handle }
        $zoomWindow = @([int]$source.x, [int]$source.y, [int]$source.width, [int]$source.height)
        $captureId = Set-CaptureCache $cropped.bitmap ([int]$cropped.x) ([int]$cropped.y) ([int]$cropped.width) ([int]$cropped.height) ([string]$source.kind) $zoomHandle ($source.printed -eq $true) $zoomMasks $zoomWindow
        $output = $cropped.bitmap
        $imageWidth = [int]$cropped.width
        $imageHeight = [int]$cropped.height
        if ($maxWidth -gt 0 -and $imageWidth -gt $maxWidth) {
            $scale = $maxWidth / $imageWidth
            $imageWidth = [int][Math]::Round($cropped.width * $scale)
            $imageHeight = [int][Math]::Round($cropped.height * $scale)
            $resized = New-Object System.Drawing.Bitmap $imageWidth, $imageHeight
            $resizeGraphics = [System.Drawing.Graphics]::FromImage($resized)
            try {
                $resizeGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $resizeGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                $resizeGraphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
                $resizeGraphics.DrawImage($cropped.bitmap, 0, 0, $imageWidth, $imageHeight)
            } finally {
                $resizeGraphics.Dispose()
            }
            $output = $resized
        }
        Save-BitmapPng $output ([string]$argsIn.outPath)
    } finally {
        if ($null -ne $cropped -and $null -ne $cropped.bitmap -and $cropped.bitmap -ne $output) { $cropped.bitmap.Dispose() }
        if ($null -ne $output) { $output.Dispose() }
        $source.bitmap.Dispose()
    }
    return [ordered]@{
        path        = [string]$argsIn.outPath
        captureId   = $captureId
        kind        = $source.kind
        handle      = $(if ($null -ne $source.handle) { $source.handle } else { 0 })
        title       = $(if ($null -ne $source.title) { $source.title } else { '' })
        process     = $(if ($null -ne $source.process) { $source.process } else { '' })
        monitor     = $(if ($null -ne $source.monitor) { $source.monitor } else { 0 })
        x           = $cropped.x
        y           = $cropped.y
        width       = $cropped.width
        height      = $cropped.height
        imageWidth  = $imageWidth
        imageHeight = $imageHeight
        sourceX     = $source.x
        sourceY     = $source.y
        sourceWidth = $source.width
        sourceHeight = $source.height
        # A zoom is still a look at the desktop, so the pointer and the foreground
        # window belong in its answer: the model decides what to do next from them.
        cursor      = [ordered]@{ x = [DshWin]::CursorX(); y = [DshWin]::CursorY() }
        activeWindow = [ordered]@{
            handle  = [DshWin]::Foreground()
            title   = [DshWin]::WindowTitle([DshWin]::Foreground())
            process = (Get-ProcessNameForWindow ([DshWin]::Foreground()))
        }
        capturedAt  = [DateTime]::UtcNow.ToString('o')
    }
}

# ---------------------------------------------------------------------------
# OCR (Windows.Media.Ocr)
#
# UIA tells us nothing for a canvas, a game, or a GPU-rendered editor, and a
# screenshot there costs ~1.8k tokens to say "some text". The OS OCR engine
# reads the same pixels for a few hundred tokens, but it is only ever a
# fallback: it returns text, not roles, so nothing here may be preferred over a
# control tree.
# ---------------------------------------------------------------------------

$script:OcrAsTask = $null
$script:OcrEngine = $null
$script:OcrEngineTag = ''

function Get-OcrAsTaskMethod {
    if ($null -ne $script:OcrAsTask) { return $script:OcrAsTask }
    Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
    $script:OcrAsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        })[0]
    if ($null -eq $script:OcrAsTask) { throw 'this PowerShell cannot await WinRT operations' }
    return $script:OcrAsTask
}

function Wait-WinRt($operation, $resultType) {
    $method = Get-OcrAsTaskMethod
    $task = $method.MakeGenericMethod($resultType).Invoke($null, @($operation))
    try {
        $finished = $task.Wait(20000)
    } catch {
        throw ("WinRT 调用失败：" + $_.Exception.GetBaseException().Message)
    }
    if (-not $finished) { throw 'the OCR engine did not answer within 20 s' }
    return $task.Result
}

function Get-OcrEngine([string]$tag) {
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    if ([string]::IsNullOrWhiteSpace($tag)) {
        if ($null -ne $script:OcrEngine -and $script:OcrEngineTag -eq '') { return $script:OcrEngine }
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    } else {
        if ($null -ne $script:OcrEngine -and $script:OcrEngineTag -eq $tag) { return $script:OcrEngine }
        $null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
        $language = New-Object Windows.Globalization.Language $tag
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    }
    if ($null -eq $engine) {
        $installed = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
        if ($installed.Count -eq 0) { throw 'no OCR language pack is installed on this machine' }
        throw ("no OCR engine for language '" + $tag + "'; installed: " + ($installed -join ', '))
    }
    $script:OcrEngine = $engine
    $script:OcrEngineTag = $tag
    return $engine
}

# Chinese and Japanese OCR emits one word per glyph, and Line.Text joins those
# words with spaces. Left alone, 「打开文件」 comes back as 「打 开 文 件」, which
# is four times the tokens and unreadable.
function Join-OcrLineText([string]$text) {
    $cjk = '[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]'
    return [regex]::Replace($text, "(?<=$cjk) (?=$cjk)", '')
}

# 小字号工具栏在 1:1 下认不出来（11px 中文就是边界），所以先按整数倍放大再识别。
# 放大用 HighQualityBicubic：邻近插值会把笔画糊成块，反而更认不出。放大后的坐标
# 由调用方除回原比例，对外仍然是物理屏幕像素。引擎对单边像素有上限，超了就抛，
# 让上层干净地退回原尺寸，而不是交给引擎抛一个难懂的错误。
function New-OcrScaledBitmap($bitmap, [int]$scale) {
    $maxDimension = 10000
    try { $maxDimension = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension } catch { $maxDimension = 10000 }
    if ($maxDimension -le 0) { $maxDimension = 10000 }
    $width = [int]$bitmap.Width
    $height = [int]$bitmap.Height
    if ($width -lt 1 -or $height -lt 1) { throw '这张图没有可放大的像素' }
    if (($width * $scale) -gt $maxDimension -or ($height * $scale) -gt $maxDimension) {
        throw ("放大到 x$scale 会超过 OCR 引擎的单边上限 $maxDimension")
    }
    $scaled = New-Object System.Drawing.Bitmap ($width * $scale), ($height * $scale)
    $graphics = $null
    try {
        $graphics = [System.Drawing.Graphics]::FromImage($scaled)
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $graphics.DrawImage($bitmap, 0, 0, ($width * $scale), ($height * $scale))
    } catch {
        if ($null -ne $graphics) { $graphics.Dispose(); $graphics = $null }
        $scaled.Dispose()
        throw
    } finally {
        if ($null -ne $graphics) { $graphics.Dispose() }
    }
    return $scaled
}

function Invoke-OcrFile([string]$imagePath, $engine) {
    $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
    $file = Wait-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imagePath)) ([Windows.Storage.StorageFile])
    $stream = Wait-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
        $decoder = Wait-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $lines = New-Object System.Collections.ArrayList
        foreach ($line in $result.Lines) {
            $left = [double]::MaxValue
            $top = [double]::MaxValue
            $right = 0.0
            $bottom = 0.0
            foreach ($word in $line.Words) {
                $box = $word.BoundingRect
                if ($box.X -lt $left) { $left = $box.X }
                if ($box.Y -lt $top) { $top = $box.Y }
                if (($box.X + $box.Width) -gt $right) { $right = $box.X + $box.Width }
                if (($box.Y + $box.Height) -gt $bottom) { $bottom = $box.Y + $box.Height }
            }
            if ($right -le $left -or $bottom -le $top) { continue }
            $text = Join-OcrLineText ([string]$line.Text).Trim()
            if ($text.Length -eq 0) { continue }
            $null = $lines.Add([ordered]@{
                    text   = $text
                    x      = [int][Math]::Round($left)
                    y      = [int][Math]::Round($top)
                    width  = [int][Math]::Round($right - $left)
                    height = [int][Math]::Round($bottom - $top)
                })
        }
        return $lines
    } finally {
        $stream.Dispose()
    }
}

# computer_ocr: read the text of a rectangle and report where each line sits in
# physical screen pixels. The crop is saved at native resolution — the OCR
# engine is the one consumer that must never see a downscaled image.
# `scale` (1..3) 先放大再识别，用于小字号工具栏：识别完把坐标除回原比例，
# 对外仍然是物理屏幕像素。放大失败就退回 1，并在结果里如实说明。
function Invoke-OcrShot($argsIn) {
    if ([string]::IsNullOrWhiteSpace([string]$argsIn.outPath)) { throw "ocr needs a work image path" }
    $scale = 1
    if ($null -ne $argsIn.scale) { $scale = [int]$argsIn.scale }
    if ($scale -lt 1) { $scale = 1 }
    if ($scale -gt 3) { $scale = 3 }
    $source = Get-SourceBitmap $argsIn
    $cropped = $null
    $work = $null
    $applied = 1
    $scaleFailed = $false
    try {
        if ($null -ne $argsIn.x -and $null -ne $argsIn.y -and $null -ne $argsIn.width -and $null -ne $argsIn.height) {
            $cropped = Get-CroppedBitmap $source ([int]$argsIn.x) ([int]$argsIn.y) ([int]$argsIn.width) ([int]$argsIn.height)
        } else {
            $rect = New-Object System.Drawing.Rectangle 0, 0, ([int]$source.width), ([int]$source.height)
            $cropped = [ordered]@{
                bitmap = $source.bitmap.Clone($rect, $source.bitmap.PixelFormat)
                x      = $source.x
                y      = $source.y
                width  = $source.width
                height = $source.height
            }
        }
        $engine = Get-OcrEngine ([string]$argsIn.lang)
        $lines = $null
        $work = $cropped.bitmap
        if ($scale -gt 1) {
            try {
                $work = New-OcrScaledBitmap $cropped.bitmap $scale
                Save-BitmapPng $work ([string]$argsIn.outPath)
                $lines = Invoke-OcrFile ([string]$argsIn.outPath) $engine
                $applied = $scale
            } catch {
                # 放大或放大后的识别失败都不算错误：退回原尺寸再认一次，
                # 并在结果里如实说明，调用方不该因为「想放大」而失去这次识别。
                $lines = $null
                $applied = 1
                $scaleFailed = $true
            }
        }
        if ($null -eq $lines) {
            if ($null -ne $work -and -not [object]::ReferenceEquals($work, $cropped.bitmap)) {
                $work.Dispose()
            }
            $work = $cropped.bitmap
            Save-BitmapPng $work ([string]$argsIn.outPath)
            $lines = Invoke-OcrFile ([string]$argsIn.outPath) $engine
        }
        # 放大后的坐标先除回原比例（左右、上下分别取整，避免宽高各差 1 px），
        # 再整体平移到屏幕原点：调用方拿到的永远是物理屏幕像素。
        if ($applied -gt 1) {
            foreach ($line in $lines) {
                $left = [int][Math]::Round($line.x / $applied)
                $top = [int][Math]::Round($line.y / $applied)
                $right = [int][Math]::Round(($line.x + $line.width) / $applied)
                $bottom = [int][Math]::Round(($line.y + $line.height) / $applied)
                $line.x = $left
                $line.y = $top
                $line.width = [int][Math]::Max(1, ($right - $left))
                $line.height = [int][Math]::Max(1, ($bottom - $top))
            }
        }
        # Rebase the boxes onto the screen so callers never have to add an
        # origin: these coordinates go straight into computer_click space:screen.
        foreach ($line in $lines) {
            $line.x = [int]$line.x + [int]$cropped.x
            $line.y = [int]$line.y + [int]$cropped.y
        }
        return [ordered]@{
            kind       = $source.kind
            handle     = $(if ($null -ne $source.handle) { $source.handle } else { 0 })
            title      = $(if ($null -ne $source.title) { $source.title } else { '' })
            monitor    = $(if ($null -ne $source.monitor) { $source.monitor } else { 0 })
            x          = $cropped.x
            y          = $cropped.y
            width      = $cropped.width
            height     = $cropped.height
            language   = [string]$engine.RecognizerLanguage.LanguageTag
            printed    = $(if ($null -ne $source.printed) { [bool]$source.printed } else { $false })
            scale      = $applied
            scaleAsked = $scale
            scaleFailed = [bool]$scaleFailed
            lines      = $lines
            lineCount  = $lines.Count
            capturedAt = [DateTime]::UtcNow.ToString('o')
        }
    } finally {
        if ($null -ne $work -and $null -ne $cropped -and -not [object]::ReferenceEquals($work, $cropped.bitmap)) {
            $work.Dispose()
        }
        if ($null -ne $cropped -and $null -ne $cropped.bitmap) { $cropped.bitmap.Dispose() }
        $source.bitmap.Dispose()
    }
}

# 「画面一点没变」放在这边判（要调用方传 skipUnchanged:true 才启用，不传就和以前一样）。
# 和上一次同一目标的缓存位图逐像素全等时，回那张缓存的 captureId；调用方据此直接
# 回 { unchanged:true, captureId, … }：不编码 PNG、不写 outPath、不换缓存。
#   -> captureId 字符串：没变；$null：变了，或没有可比的缓存。
# 注意：这时 outPath 上**没有文件**，所以必须是调用方主动要的。可选 cropBase 同 Get-ChangedCrop。
function Test-FrameUnchanged($bitmap, [int]$x, [int]$y, [int]$width, [int]$height, [string]$kind, [long]$handle, $argsIn) {
    if ($null -eq $argsIn -or $argsIn.skipUnchanged -ne $true) { return $null }
    $cache = $script:captureCache
    if ($null -eq $cache) { return $null }
    if ($cache.kind -ne $kind -or $cache.handle -ne $handle) { return $null }
    if ($cache.width -ne $width -or $cache.height -ne $height -or $cache.x -ne $x -or $cache.y -ne $y) { return $null }
    if (-not [string]::IsNullOrEmpty([string]$argsIn.cropBase) -and [string]$argsIn.cropBase -ne [string]$cache.id) { return $null }
    try {
        $now = Get-BitmapBytes $bitmap (New-Object System.Drawing.Rectangle 0, 0, $width, $height)
        $was = Get-BitmapBytes $cache.bitmap (New-Object System.Drawing.Rectangle 0, 0, $width, $height)
        if ([DshPatch]::Same($was.bytes, $was.stride, $now.bytes, $now.stride, $width, $height)) { return [string]$cache.id }
    } catch { }
    return $null
}

# 只回「变了的那一块」：和上一次同一目标的缓存位图逐像素比，变化面积够小就把变化框
# （外扩 $pad 像素）裁出来当回图，并带上它在整帧里的原点。
#   -> $null 表示照旧回整帧（像素全同也走这条，交给 index.js 的 dedupe 分支）。
# 逐像素比在 C# 里做：同样一帧 PowerShell 循环实测 2.9 秒，C# 十几毫秒。
function Get-ChangedCrop($bitmap, [int]$x, [int]$y, [int]$width, [int]$height, [string]$kind, [long]$handle, [int]$border, $argsIn) {
    if ($null -eq $argsIn -or $argsIn.cropChanged -ne $true) { return $null }
    $cache = $script:captureCache
    if ($null -eq $cache) { return $null }
    if ($cache.kind -ne $kind) { return $null }
    if ($cache.handle -ne $handle) { return $null }
    if ($cache.width -ne $width -or $cache.height -ne $height) { return $null }
    if ($cache.x -ne $x -or $cache.y -ne $y) { return $null }
    # 可选的 cropBase：调用方手里那张图的 captureId。缓存是全进程唯一的一张，别的会话
    # 截过同一目标就会把它换掉；底图不是调用方见过的那张时，回碎片等于让它看一块没头没尾的图。
    if (-not [string]::IsNullOrEmpty([string]$argsIn.cropBase) -and [string]$argsIn.cropBase -ne [string]$cache.id) { return $null }

    $maxArea = 0.35
    if ($null -ne $argsIn.cropMaxArea) { $maxArea = [double]$argsIn.cropMaxArea }
    # 整帧回给模型时会缩到 maxWidth 宽，所以「省不省」要跟缩过之后的整帧比，而且裁剪图
    # 是 1:1 发出去的，自己不能比 maxWidth 还宽（上游会再缩一次，「加原点」就不成立了）。
    $frameMaxWidth = 0
    if ($null -ne $argsIn.maxWidth) { $frameMaxWidth = [int]$argsIn.maxWidth }
    $frameScale = 1.0
    if ($frameMaxWidth -gt 0 -and $width -gt $frameMaxWidth) { $frameScale = $frameMaxWidth / $width }
    $pad = 24
    if ($null -ne $argsIn.cropPad) { $pad = [int]$argsIn.cropPad }

    $now = Get-BitmapBytes $bitmap (New-Object System.Drawing.Rectangle 0, 0, $width, $height)
    $was = Get-BitmapBytes $cache.bitmap (New-Object System.Drawing.Rectangle 0, 0, $cache.width, $cache.height)
    $stat = [DshPatch]::Box($was.bytes, $was.stride, $now.bytes, $now.stride, $width, $height, 12, $border)
    $changed = [int]$stat[0]
    if ($changed -le 0) { return $null }

    $left = [Math]::Max(0, ([int]$stat[1]) - $pad)
    $top = [Math]::Max(0, ([int]$stat[2]) - $pad)
    $right = [Math]::Min($width - 1, ([int]$stat[3]) + $pad)
    $bottom = [Math]::Min($height - 1, ([int]$stat[4]) + $pad)
    $cropWidth = $right - $left + 1
    $cropHeight = $bottom - $top + 1
    $frameArea = [double]$width * [double]$height
    if ($frameMaxWidth -gt 0 -and $cropWidth -gt $frameMaxWidth) { return $null }
    # 变化框本身也要够小，否则裁出来和整帧差不多，白折腾还多一次换算。门槛按「缩过之后
    # 的整帧像素数」算：2560 宽的屏缩到 1596 后只剩 39% 的像素，原来按全分辨率面积的 35%
    # 放行的裁剪图，token 约等于整帧的 90%；3840 宽的屏上甚至比整帧还贵。
    $sentFramePixels = $frameArea * $frameScale * $frameScale
    if (([double]$cropWidth * [double]$cropHeight) -gt ($sentFramePixels * $maxArea)) { return $null }

    return [ordered]@{
        x            = $x + $left
        y            = $y + $top
        width        = $cropWidth
        height       = $cropHeight
        localX       = $left
        localY       = $top
        frameX       = $x
        frameY       = $y
        frameWidth   = $width
        frameHeight  = $height
        changed      = $changed
        changedRatio = [Math]::Round(([double]$changed) / $frameArea, 4)
    }
}

function Invoke-Screenshot($argsIn) {
    $monitor = 1
    if ($null -ne $argsIn.monitor) { $monitor = [int]$argsIn.monitor }
    $maxWidth = 1600
    if ($null -ne $argsIn.maxWidth) { $maxWidth = [int]$argsIn.maxWidth }
    if ([string]::IsNullOrWhiteSpace([string]$argsIn.outPath)) { throw "screenshot needs an output path" }

    $screens = [System.Windows.Forms.Screen]::AllScreens
    if ($monitor -lt 1 -or $monitor -gt $screens.Count) { throw "monitor $monitor is outside 1..$($screens.Count)" }
    $screen = $screens[$monitor - 1]
    $bounds = $screen.Bounds

    $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bitmap.Size)
    } finally {
        $graphics.Dispose()
    }

    # Our own floating windows (the docked panel, the capture preview) sit on top and
    # repaint constantly, which made two captures of a still screen differ byte for
    # byte. They hide whatever is behind them anyway, so painting them flat costs no
    # information the model could otherwise have had. `masks` is a list; `mask` is
    # accepted as the single-rectangle form.
    $maskList = @()
    if ($null -ne $argsIn.masks) { $maskList = @($argsIn.masks) }
    elseif ($null -ne $argsIn.mask) { $maskList = @($argsIn.mask) }
    if ($maskList.Count -gt 0) {
        $fill = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 24, 26, 30))
        $maskGraphics = [System.Drawing.Graphics]::FromImage($bitmap)
        try {
            foreach ($mask in $maskList) {
                if ($null -eq $mask) { continue }
                $maskWidth = [int]$mask.width
                $maskHeight = [int]$mask.height
                if ($maskWidth -le 0 -or $maskHeight -le 0) { continue }
                $maskX = [int]$mask.x - $bounds.X
                $maskY = [int]$mask.y - $bounds.Y
                $maskGraphics.FillRectangle($fill, $maskX, $maskY, $maskWidth, $maskHeight)
            }
        } finally {
            $maskGraphics.Dispose()
            $fill.Dispose()
        }
    }

    # 像素和上一张完全一样、调用方又说了不要重复的图：什么都不编码、不落盘。
    $same = Test-FrameUnchanged $bitmap $bounds.X $bounds.Y $bounds.Width $bounds.Height 'screen' 0 $argsIn
    if ($null -ne $same) {
        $bitmap.Dispose()
        $sameScale = 1.0
        if ($maxWidth -gt 0 -and $bounds.Width -gt $maxWidth) { $sameScale = $maxWidth / $bounds.Width }
        $sameForeground = [DshWin]::Foreground()
        return [ordered]@{
            unchanged = $true
            captureId = $same
            monitor = $monitor
            screenX = $bounds.X
            screenY = $bounds.Y
            screenWidth = $bounds.Width
            screenHeight = $bounds.Height
            imageWidth = [int][Math]::Round($bounds.Width * $sameScale)
            imageHeight = [int][Math]::Round($bounds.Height * $sameScale)
            monitors = Get-Monitors
            cursor = [ordered]@{ x = [DshWin]::CursorX(); y = [DshWin]::CursorY() }
            activeWindow = [ordered]@{
                handle = $sameForeground
                title = [DshWin]::WindowTitle($sameForeground)
                process = (Get-ProcessNameForWindow $sameForeground)
            }
            capturedAt = [DateTime]::UtcNow.ToString('o')
        }
    }

    # 变化框必须在 Set-CaptureCache 之前算：它会把上一张缓存位图 Dispose 掉。
    $changeCrop = Get-ChangedCrop $bitmap $bounds.X $bounds.Y $bounds.Width $bounds.Height 'screen' 0 64 $argsIn

    # 下采样之前留一份全分辨率给 patchdiff（涂平之后，浮层两边都一样是平的）。
    $captureId = Set-CaptureCache $bitmap $bounds.X $bounds.Y $bounds.Width $bounds.Height 'screen' 0 $false $maskList

    $scale = 1.0
    if ($maxWidth -gt 0 -and $bounds.Width -gt $maxWidth) { $scale = $maxWidth / $bounds.Width }
    $imageWidth = [int][Math]::Round($bounds.Width * $scale)
    $imageHeight = [int][Math]::Round($bounds.Height * $scale)

    if ($null -ne $changeCrop) {
        # 裁出来的是 1:1 的屏幕像素：模型把量到的点加上原点就能用，不必再乘缩放。
        # 只有一条换算，才不会在"局部图 + 缩放"两层之间点偏。
        $cropRect = New-Object System.Drawing.Rectangle ([int]$changeCrop.localX), ([int]$changeCrop.localY), ([int]$changeCrop.width), ([int]$changeCrop.height)
        $cropped = $bitmap.Clone($cropRect, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $bitmap.Dispose()
        $bitmap = $cropped
        $imageWidth = [int]$changeCrop.width
        $imageHeight = [int]$changeCrop.height
    } elseif ($imageWidth -ne $bounds.Width -or $imageHeight -ne $bounds.Height) {
        $resized = New-Object System.Drawing.Bitmap $imageWidth, $imageHeight
        $resizeGraphics = [System.Drawing.Graphics]::FromImage($resized)
        try {
            $resizeGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $resizeGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $resizeGraphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
            $resizeGraphics.DrawImage($bitmap, 0, 0, $imageWidth, $imageHeight)
        } finally {
            $resizeGraphics.Dispose()
            $bitmap.Dispose()
        }
        $bitmap = $resized
    }

    $directory = [System.IO.Path]::GetDirectoryName([string]$argsIn.outPath)
    if ($directory -and -not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $bitmap.Save([string]$argsIn.outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()

    $cursorPoint = Get-CursorPoint
    $foreground = [DshWin]::Foreground()

    $result = [ordered]@{
        path = [string]$argsIn.outPath
        captureId = $captureId
        monitor = $monitor
        screenX = $bounds.X
        screenY = $bounds.Y
        screenWidth = $bounds.Width
        screenHeight = $bounds.Height
        imageWidth = $imageWidth
        imageHeight = $imageHeight
        monitors = Get-Monitors
        cursor = $cursorPoint
        activeWindow = [ordered]@{
            handle = $foreground
            title = [DshWin]::WindowTitle($foreground)
            process = (Get-ProcessNameForWindow $foreground)
        }
        capturedAt = [DateTime]::UtcNow.ToString('o')
    }
    if ($null -ne $changeCrop) { $result.crop = $changeCrop }
    return $result
}

# 光标一次读全；取不到时返回 $null——调用方据此报「未知」，而不是当成 (0,0)。
function Get-CursorPoint {
    $cx = 0
    $cy = 0
    if (-not [DshWin]::Cursor([ref]$cx, [ref]$cy)) { return $null }
    return [ordered]@{ x = [int]$cx; y = [int]$cy }
}

# 0.30.54：平滑移动。以前是一步跳过去（SetCursorPos），观感像「瞬移」；
# 现在按 ease-out 分步走完，再用一次精确落点收尾。$ms<=0 时退回旧行为，
# 这样 glideMs 可以随时关掉，且不影响 guardAt（它核的是走完之后的实测点）。
function Move-GlideTo([int]$x, [int]$y, [int]$ms) {
    if ($ms -le 0) {
        [DshWin]::MoveAbs($x, $y) | Out-Null
        return
    }
    $from = Get-CursorPoint
    if ($null -eq $from) {
        [DshWin]::MoveAbs($x, $y) | Out-Null
        return
    }
    # 指针已经在那儿（例如悬停复核刚把它滑过去）：别再走一遍动画，省 180 ms。
    if ([Math]::Abs($from.x - $x) -le 3 -and [Math]::Abs($from.y - $y) -le 3) {
        [DshWin]::MoveAbs($x, $y) | Out-Null
        return
    }
    # 按墙钟计时推进：Start-Sleep 的粒度约 15.6 ms，固定步长睡会把 180 ms 拖成约 330 ms（实测）。
    # 每帧按已过去的比例取位置，剩余时间平均分给剩余帧；某一次睡过头，下一帧自然变短。
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $frames = [Math]::Max(2, [int]($ms / 16))
    $guard = 0
    while ($true) {
        $t = [Math]::Min(1.0, $watch.Elapsed.TotalMilliseconds / $ms)
        $eased = 1 - [Math]::Pow(1 - $t, 3)
        $cx = [int][Math]::Round($from.x + ($x - $from.x) * $eased)
        $cy = [int][Math]::Round($from.y + ($y - $from.y) * $eased)
        [DshWin]::MoveAbs($cx, $cy) | Out-Null
        if ($t -ge 1) { break }
        $remain = $ms - $watch.Elapsed.TotalMilliseconds
        if ($remain -le 0) { break }
        if (($guard += 1) -gt (4 * $frames + 8)) { break }
        $left = [Math]::Max(1, $frames - [int]($t * $frames))
        Start-Sleep -Milliseconds ([Math]::Max(1, [int]($remain / $left)))
    }
    [DshWin]::MoveAbs($x, $y) | Out-Null
}

function Invoke-Click($argsIn) {
    $started = [DateTime]::UtcNow
    $x = [int]$argsIn.x
    $y = [int]$argsIn.y
    $button = 'left'
    if ($argsIn.button) { $button = ([string]$argsIn.button).ToLowerInvariant() }
    $clicks = 1
    if ($null -ne $argsIn.clicks) { $clicks = [int]$argsIn.clicks }
    if ($clicks -lt 1) { $clicks = 1 }
    if ($clicks -gt 3) { $clicks = 3 }
    $holdMs = 0
    if ($null -ne $argsIn.holdMs) { $holdMs = [int]$argsIn.holdMs }
    if ($holdMs -lt 0) { $holdMs = 0 }

    Assert-RequestFresh '按下鼠标'
    $glideMs = 0
    if ($null -ne $argsIn.glideMs) { $glideMs = [int]$argsIn.glideMs }
    Move-GlideTo $x $y $glideMs
    Start-Sleep -Milliseconds 25
    # 按下前的最后一次测量（0.30.46）：它离 down 只有几微秒，比上层任何复核都贴近真相。
    # 上层「悬停 → 核对 → 再按」之间隔着这次 MoveAbs + 25 ms，指针被抢走就白核了。
    $before = Get-CursorPoint
    if ($button -eq 'move') {
        return [ordered]@{
            acted = 'move'; x = $x; y = $y
            cursor = $before
            tookMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
        }
    }

    # guardAt：指针没停在目标上就不按。
    if ($null -ne $argsIn.guardAt) {
        $gx = [int]$argsIn.guardAt.x
        $gy = [int]$argsIn.guardAt.y
        $tol = 2
        if ($null -ne $argsIn.guardAt.tolerance) { $tol = [int]$argsIn.guardAt.tolerance }
        if ($null -eq $before) {
            return [ordered]@{
                acted = 'none'; aborted = 'cursor-unknown'; x = $x; y = $y
                tookMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
            }
        }
        if ([Math]::Abs($before.x - $gx) -gt $tol -or [Math]::Abs($before.y - $gy) -gt $tol) {
            return [ordered]@{
                acted = 'none'; aborted = 'cursor-moved'; x = $x; y = $y
                cursor = $before
                guardAt = [ordered]@{ x = $gx; y = $gy; tolerance = $tol }
                tookMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
            }
        }
    }

    $down = 0x0002
    $up = 0x0004
    if ($button -eq 'right') { $down = 0x0008; $up = 0x0010 }
    elseif ($button -eq 'middle') { $down = 0x0020; $up = 0x0040 }

    # 连击的每一下都单独记：同一次请求里按下 2/3 下，上层要给每一下一个编号，
    # 不然「第二下落在哪」在日志里根本不存在（复核点名的 A1）。
    # 每一下按下之前再核一次指针：两下之间被抢针时，不能拿旧点接着按；停在中途就
    # 如实回报「已经发出几下」，上层保留前 k−1 下、把被拒的那下记成 pressed:0，不重放整组。
    $presses = New-Object System.Collections.ArrayList
    $abortedAtPress = -1
    $abortCursor = $null
    $abortReason = 'cursor-moved'
    # expectHit：按下前在这一点上再问一次「压着的是谁」，和 guardAt 并列。
    # guardAt 回答「指针还在不在」，这一条回答「指针底下还是不是那个控件」——
    # 同框换按钮、列表原地换行都是指针没动而身份变了。只有判成 different 才拒；
    # 看不清（unknown）照常按，由上层决定要不要提示。
    $expectName = ''
    $expectType = ''
    $expectDepth = 4
    if ($null -ne $argsIn.expectHit) {
        if ($null -ne $argsIn.expectHit.name) { $expectName = ([string]$argsIn.expectHit.name).Trim() }
        if ($null -ne $argsIn.expectHit.type) { $expectType = [string]$argsIn.expectHit.type }
        if ($null -ne $argsIn.expectHit.ancestors) {
            $expectDepth = Get-AncestorDepth $argsIn.expectHit.ancestors
            if ($expectDepth -lt 1) { $expectDepth = 4 }
        }
    }
    $expectCheck = $null
    $expectTookMs = 0
    for ($i = 0; $i -lt $clicks; $i++) {
        $beforePress = $null
        if ($expectName.Length -gt 0) {
            # 先核身份、再核指针：指针那次采样要离 down 最近，不能被 UIA 调用隔开。
            $expectCheck = Test-ExpectedHit $x $y $expectName $expectDepth
            $expectTookMs = $expectTookMs + [int]$expectCheck.tookMs
            if ($expectCheck.verdict -eq 'different') {
                $abortedAtPress = $i; $abortCursor = Get-CursorPoint; $abortReason = 'hit-mismatch'; break
            }
        }
        if ($null -ne $argsIn.guardAt) {
            # 一次采样同时用于核对和回报：核对通过后再读一次，读到的是核对之后才发生的位置，
            # 那一下可能已经偏离，回报里却看不出来。
            $gp = Get-CursorPoint
            if ($null -eq $gp) {
                # 读不到光标不等于「指针离开了」：原因要分开，上层才知道该说哪句话。
                $abortedAtPress = $i; $abortCursor = $null; $abortReason = 'cursor-unknown'; break
            }
            $ok = ([Math]::Abs($gp.x - $gx) -le $tol) -and ([Math]::Abs($gp.y - $gy) -le $tol)
            if (-not $ok) { $abortedAtPress = $i; $abortCursor = $gp; break }
            $beforePress = $gp
        } else {
            $beforePress = Get-CursorPoint
        }
        $entry = [ordered]@{
            atMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
            atUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fff') + 'Z'
        }
        if ($null -ne $beforePress) { $entry.cursorBeforeDown = $beforePress }
        if ($null -ne $expectCheck) { $entry.expect = $expectCheck.verdict }
        [DshWin]::Button($down)
        if ($holdMs -gt 0) { Start-Sleep -Milliseconds $holdMs } else { Start-Sleep -Milliseconds 20 }
        [DshWin]::Button($up)
        $pressPoint = Get-CursorPoint
        if ($null -ne $pressPoint) { $entry.cursor = $pressPoint }
        [void]$presses.Add($entry)
        if ($i -lt ($clicks - 1)) { Start-Sleep -Milliseconds 70 }
    }
    if ($abortedAtPress -ge 0) {
        # 已经发出的那几下照实回报；被拒的那一下由上层记成 pressed:0。
        $partial = [ordered]@{
            acted = $(if ($presses.Count -gt 0) { 'click' } else { 'none' })
            aborted = $abortReason
            abortedAtPress = $abortedAtPress
            abortedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fff') + 'Z'
            x = $x; y = $y; button = $button; clicks = $clicks
            tookMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
        }
        if ($null -ne $argsIn.guardAt) { $partial.guardAt = [ordered]@{ x = $gx; y = $gy; tolerance = $tol } }
        if ($abortReason -eq 'hit-mismatch') {
            # 期望的是谁、实际压着谁、是哪个具名可操作控件让它判成「换人了」。
            $partial.expected = [ordered]@{ type = $expectType; name = $expectName }
            if ($null -ne $expectCheck.hit) { $partial.hitBeforeDown = $expectCheck.hit }
            if ($null -ne $expectCheck.foreign) { $partial.foreign = $expectCheck.foreign }
            $partial.expectTookMs = $expectTookMs
        }
        # 读不到光标就不给这个字段：给 null 会让上层把「没测到」当成一个坐标。
        if ($null -ne $abortCursor) { $partial.cursor = $abortCursor }
        if ($presses.Count -gt 0) { $partial.presses = $presses }
        return $partial
    }
    # 光标实测位置：请求值不等于落点（被别的窗口拒绝、系统吸边、显示器边界）时，
    # 只有这个数字能说明真相。取不到就不给字段——上层会报「未知」，不再拿请求点顶替。
    $after = Get-CursorPoint
    $result = [ordered]@{
        acted = 'click'; x = $x; y = $y; button = $button; clicks = $clicks
        cursorBeforeDown = $before
        tookMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
    }
    if ($null -ne $after) {
        $result.cursor = $after
        $result.cursorX = $after.x
        $result.cursorY = $after.y
    }
    if ($presses.Count -ge 1) { $result.presses = $presses }
    if ($null -ne $expectCheck) {
        # 最后一下的结论；看不清时把读到的东西带回去，上层才说得出「没确认的是什么」。
        $result.expectHit = [ordered]@{ verdict = $expectCheck.verdict; tookMs = $expectTookMs }
        if ($expectCheck.verdict -ne 'ok') {
            if ($null -ne $expectCheck.hit) { $result.expectHit.hit = $expectCheck.hit }
            if ($null -ne $expectCheck.error) { $result.expectHit.error = $expectCheck.error }
        }
    }
    return $result
}

function Invoke-Drag($argsIn) {
    $fromX = [int]$argsIn.fromX
    $fromY = [int]$argsIn.fromY
    $toX = [int]$argsIn.toX
    $toY = [int]$argsIn.toY
    $button = 'left'
    if ($argsIn.button) { $button = ([string]$argsIn.button).ToLowerInvariant() }
    $down = 0x0002
    $up = 0x0004
    if ($button -eq 'right') { $down = 0x0008; $up = 0x0010 }
    elseif ($button -eq 'middle') { $down = 0x0020; $up = 0x0040 }

    Assert-RequestFresh '拖动'
    [DshWin]::MoveAbs($fromX, $fromY) | Out-Null
    Start-Sleep -Milliseconds 60
    [DshWin]::Button($down)
    Start-Sleep -Milliseconds 80
    $steps = 18
    for ($s = 1; $s -le $steps; $s++) {
        $ratio = $s / $steps
        $cx = [int][Math]::Round($fromX + ($toX - $fromX) * $ratio)
        $cy = [int][Math]::Round($fromY + ($toY - $fromY) * $ratio)
        [DshWin]::MoveAbs($cx, $cy) | Out-Null
        Start-Sleep -Milliseconds 12
    }
    Start-Sleep -Milliseconds 80
    [DshWin]::Button($up)
    return [ordered]@{ acted = 'drag'; fromX = $fromX; fromY = $fromY; toX = $toX; toY = $toY; button = $button }
}

function Invoke-Scroll($argsIn) {
    $direction = 'down'
    if ($argsIn.direction) { $direction = ([string]$argsIn.direction).ToLowerInvariant() }
    $amount = 3
    if ($null -ne $argsIn.amount) { $amount = [int]$argsIn.amount }
    if ($amount -lt 1) { $amount = 1 }
    if ($amount -gt 30) { $amount = 30 }
    if ($null -ne $argsIn.x -and $null -ne $argsIn.y) {
        [DshWin]::MoveAbs([int]$argsIn.x, [int]$argsIn.y) | Out-Null
        Start-Sleep -Milliseconds 40
    }
    Assert-RequestFresh '滚动'
    $unit = 120 * $amount
    switch ($direction) {
        'up' { [DshWin]::Wheel($unit) }
        'down' { [DshWin]::Wheel(-$unit) }
        'left' { [DshWin]::HScroll($unit) }
        'right' { [DshWin]::HScroll(-$unit) }
        default { throw "scroll direction must be up, down, left, or right" }
    }
    Start-Sleep -Milliseconds 90
    return [ordered]@{ acted = 'scroll'; direction = $direction; amount = $amount }
}

function Invoke-Type($argsIn) {
    $text = [string]$argsIn.text
    if ([string]::IsNullOrEmpty($text)) { throw "text must be a non-empty string" }
    # 上一次输入的恢复还挂着时，剪贴板里是我们自己上次打的字，不是用户的东西：
    # 用户原来的内容接着往下带，否则连打两次就把它弄丢了。
    if ($null -ne $script:clipRestore) {
        $snapshot = $script:clipRestore.snapshot
        $script:clipRestore = $null
    } else {
        $snapshot = Get-ClipboardSnapshot
    }
    Assert-RequestFresh '输入文字'
    Set-ClipboardText $text -KeepOutOfHistory
    # 序号要**紧接**着写剪贴板取：以前放在 1.2 秒后记状态那一行（粘贴之后 0.45s），
    # 这中间别人（包括用户）改一次剪贴板，改动就被算进基线，还原时序号仍然相等 → 误还。
    $seqAfterWrite = [uint32][DshWin]::GetClipboardSequenceNumber()
    Start-Sleep -Milliseconds 200
    # 取快照 / 写剪贴板也可能花掉几秒（原内容是大图），按下 Ctrl+V 之前再比一次。
    Assert-RequestFresh '粘贴'
    [DshWin]::Key([uint16]17, $false, $false)
    Start-Sleep -Milliseconds 12
    [DshWin]::Key([uint16]86, $false, $false)
    Start-Sleep -Milliseconds 30
    [DshWin]::Key([uint16]86, $true, $false)
    Start-Sleep -Milliseconds 12
    [DshWin]::Key([uint16]17, $true, $false)
    Start-Sleep -Milliseconds 160
    if ($argsIn.submit -eq $true) {
        Start-Sleep -Milliseconds 120
        [DshWin]::Key([uint16]13, $false, $false)
        Start-Sleep -Milliseconds 20
        [DshWin]::Key([uint16]13, $true, $false)
        Start-Sleep -Milliseconds 120
    }
    # Restore late and only if nobody replaced our text: a target that processes
    # Ctrl+V slowly would otherwise paste the restored (stale) clipboard.
    # 「晚一点」不再是在这里睡 1200 ms（那期间整个 helper 什么都干不了）：记下一笔，
    # 到点由主循环在空闲时恢复；下一条请求先到的话，见 Complete-ClipboardRestore。
    # 原内容就是同一段字时不用还（剪贴板里已经是我们打的那段，内容相同）。其余都要记一笔：
    # 原内容是空的、或不是文字（图片 / 文件 / 富文本），正是以前被漏掉的两支。
    $needsRestore = $true
    if ($null -ne $snapshot.text -and $snapshot.text -ceq $text) { $needsRestore = $false }
    if ($needsRestore) {
        $script:clipRestore = @{ text = $text; snapshot = $snapshot; due = [DateTime]::UtcNow.AddMilliseconds(1200); seq = $seqAfterWrite }
    }
    return [ordered]@{ acted = 'type'; characters = $text.Length; submitted = ($argsIn.submit -eq $true) }
}

# 把 type 借用的剪贴板还给用户。$waitForDue：还没到点就等到点再还（下一条请求要读写
# 剪贴板、或要按键——可能就是 Ctrl+V——时用）；否则没到点就先不动。
# 只有剪贴板里仍是我们放的那段字才还，别人已经换过内容就不碰。
$script:clipRestore = $null
$script:waitResume = $null
function Complete-ClipboardRestore([bool]$waitForDue) {
    $pending = $script:clipRestore
    if ($null -eq $pending) { return }
    $remaining = [int]($pending.due - [DateTime]::UtcNow).TotalMilliseconds
    if ($remaining -gt 0) {
        if (-not $waitForDue) { return }
        Start-Sleep -Milliseconds $remaining
    }
    $script:clipRestore = $null
    try {
        # 剪贴板序号（S3）：写下文字之后记一次，还原前再读一次——相等就说明没人动过，连
        # 「用户自己复制了同一段字」也能分出来（以前是读回文字比，那种情况会被误还）。
        # 序号取不到（返回 0，极老系统或 API 失败）时退回读回文字比较。
        $seqBefore = [uint32]$pending.seq
        $seqNow = [uint32][DshWin]::GetClipboardSequenceNumber()
        $ours = $false
        if ($seqBefore -gt 0 -and $seqNow -gt 0) {
            $ours = ($seqNow -eq $seqBefore)
        } else {
            $current = Get-ClipboardTextSafe
            $ours = ($null -ne $current -and $current -ceq $pending.text)
        }
        if ($ours) { Restore-ClipboardSnapshot $pending.snapshot }
    } catch { }
}

function Invoke-WindowRect($argsIn) {
    $handle = [long]$argsIn.handle
    $box = [DshWin]::VisibleRectOf($handle)
    if ($null -eq $box) { throw "window $handle no longer exists" }
    $foreground = [DshWin]::Foreground()
    # 目标窗口被别的窗口压住时，浮层画在它上面的边框会"穿透"到最上层，
    # 看起来像被压住的窗口反而在上面。这里采几个点判断有没有被盖住——
    # 自己的浮层不算（卡片本来就该压在目标上面）。
    $covered = $false
    $coveredBy = ''
    $minimized = [bool][DshWin]::IsIconic([IntPtr]$handle)
    if (-not $minimized -and $box[2] -gt 12 -and $box[3] -gt 12) {
        $left = [int]$box[0]
        $top = [int]$box[1]
        $right = [int]($box[0] + $box[2] - 1)
        $bottom = [int]($box[1] + $box[3] - 1)
        $inset = 6
        $samples = @(
            @([int](($left + $right) / 2), [int](($top + $bottom) / 2)),
            @(($left + $inset), ($top + $inset)),
            @(($right - $inset), ($top + $inset)),
            @(($left + $inset), ($bottom - $inset)),
            @(($right - $inset), ($bottom - $inset))
        )
        foreach ($sample in $samples) {
            try {
                $root = [DshWin]::RootAt([int]$sample[0], [int]$sample[1])
                if ($root -eq 0 -or $root -eq $handle) { continue }
                $rootTitle = [DshWin]::WindowTitle($root)
                if ($rootTitle -like 'DSH computer use*') { continue }
                $covered = $true
                if ([string]::IsNullOrEmpty($coveredBy)) { $coveredBy = $rootTitle }
            } catch { }
        }
    }
    # 最小化的窗口根本没有"可见的边框"，画出来只会是一块奇怪的方框。
    if ($minimized) { $covered = $true }
    return [ordered]@{
        handle      = $handle
        x           = [int]$box[0]
        y           = [int]$box[1]
        width       = [int]$box[2]
        height      = [int]$box[3]
        title       = [DshWin]::WindowTitle($handle)
        active      = ($foreground -eq $handle)
        minimized   = $minimized
        covered     = $covered
        coveredBy   = $coveredBy
    }
}

function Invoke-WindowShot($argsIn) {
    $handle = [long]$argsIn.handle
    $maxWidth = 1600
    if ($null -ne $argsIn.maxWidth) { $maxWidth = [int]$argsIn.maxWidth }
    if ([string]::IsNullOrWhiteSpace([string]$argsIn.outPath)) { throw "window capture needs an output path" }

    # 位图原点 = 可见矩形左上角，隐形边框已经裁掉（见 Get-WindowBitmap）。
    $shot = Get-WindowBitmap $handle
    if ($null -eq $shot) { throw "window $handle no longer exists" }
    $bitmap = $shot.bitmap
    $windowX = [int]$shot.x
    $windowY = [int]$shot.y
    $width = [int]$shot.width
    $height = [int]$shot.height
    $printOk = [bool]$shot.printed

    $scale = 1.0
    if ($maxWidth -gt 0 -and $width -gt $maxWidth) { $scale = $maxWidth / $width }
    $imageWidth = [int][Math]::Round($width * $scale)
    $imageHeight = [int][Math]::Round($height * $scale)

    # 像素和上一张完全一样、调用方又说了不要重复的图：什么都不编码、不落盘。
    $same = Test-FrameUnchanged $bitmap $windowX $windowY $width $height 'window' $handle $argsIn
    if ($null -ne $same) {
        $bitmap.Dispose()
        return [ordered]@{
            unchanged   = $true
            captureId   = $same
            handle      = $handle
            x           = $windowX
            y           = $windowY
            width       = $width
            height      = $height
            imageWidth  = $imageWidth
            imageHeight = $imageHeight
            title       = [DshWin]::WindowTitle($handle)
            process     = (Get-ProcessNameForWindow $handle)
            printed     = [bool]$printOk
            capturedAt  = [DateTime]::UtcNow.ToString('o')
        }
    }

    # 变化框先算：Set-CaptureCache 之后上一张位图就没了。
    $changeCrop = Get-ChangedCrop $bitmap $windowX $windowY $width $height 'window' $handle 0 $argsIn

    $captureId = Set-CaptureCache $bitmap $windowX $windowY $width $height 'window' $handle ([bool]$printOk) @()

    $scale = 1.0
    if ($maxWidth -gt 0 -and $width -gt $maxWidth) { $scale = $maxWidth / $width }
    $imageWidth = [int][Math]::Round($width * $scale)
    $imageHeight = [int][Math]::Round($height * $scale)
    if ($null -ne $changeCrop) {
        # 1:1 的窗口像素：点图上量的坐标 + 原点即可，不需要再乘缩放。
        $cropRect = New-Object System.Drawing.Rectangle ([int]$changeCrop.localX), ([int]$changeCrop.localY), ([int]$changeCrop.width), ([int]$changeCrop.height)
        $cropped = $bitmap.Clone($cropRect, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $bitmap.Dispose()
        $bitmap = $cropped
        $imageWidth = [int]$changeCrop.width
        $imageHeight = [int]$changeCrop.height
    } elseif ($imageWidth -ne $width -or $imageHeight -ne $height) {
        $resized = New-Object System.Drawing.Bitmap $imageWidth, $imageHeight
        $resizeGraphics = [System.Drawing.Graphics]::FromImage($resized)
        try {
            $resizeGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $resizeGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $resizeGraphics.DrawImage($bitmap, 0, 0, $imageWidth, $imageHeight)
        } finally {
            $resizeGraphics.Dispose()
            $bitmap.Dispose()
        }
        $bitmap = $resized
    }

    $directory = [System.IO.Path]::GetDirectoryName([string]$argsIn.outPath)
    if ($directory -and -not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $bitmap.Save([string]$argsIn.outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()

    $result = [ordered]@{
        path        = [string]$argsIn.outPath
        captureId   = $captureId
        handle      = $handle
        x           = $windowX
        y           = $windowY
        width       = $width
        height      = $height
        imageWidth  = $imageWidth
        imageHeight = $imageHeight
        title       = [DshWin]::WindowTitle($handle)
        process     = (Get-ProcessNameForWindow $handle)
        printed     = [bool]$printOk
        capturedAt  = [DateTime]::UtcNow.ToString('o')
    }
    if ($null -ne $changeCrop) { $result.crop = $changeCrop }
    return $result
}
function Invoke-Focus($argsIn) {
    $handle = [long]$argsIn.handle
    $before = [DshWin]::Foreground()
    $ok = [DshWin]::Focus($handle)
    Start-Sleep -Milliseconds 120
    $foreground = [DshWin]::Foreground()
    return [ordered]@{
        requested = $handle
        foreground = $foreground
        focused = ($foreground -eq $handle)
        accepted = [bool]$ok
        wasForeground = ($before -eq $handle)
        title = [DshWin]::WindowTitle($foreground)
    }
}

# ── UI Automation: name controls instead of guessing pixels ────────────────
function Get-UiElementPatterns($element) {
    $names = @()
    $target = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$target)) { $names += 'invoke' }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$target)) { $names += 'select' }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$target)) { $names += 'toggle' }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$target)) { $names += 'expand' }
    if ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$target)) { $names += 'value' }
    return $names
}

# A virtualized or half-realized element reports an empty rectangle whose members
# are infinities. Casting one to Int32 aborts the entire walk, which used to look
# like "this window has no control tree" for apps that do expose one.
function ConvertTo-UiInt([double]$value) {
    if ([double]::IsNaN($value) -or [double]::IsInfinity($value)) { return 0 }
    if ($value -gt 2147483647) { return 2147483647 }
    if ($value -lt -2147483648) { return -2147483648 }
    return [int][math]::Round($value)
}

function Get-UiTree([long]$handle, [int]$depth, [int]$limit) {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$handle)
    if ($null -eq $root) { throw "窗口 $handle 没有可访问的元素树" }
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $results = New-Object System.Collections.ArrayList

    $walk = $null
    $walk = {
        param($element, [string]$path, [int]$level)
        if ($results.Count -ge $limit) { return }
        try {
            $current = $element.Current
        } catch {
            return
        }
        $rect = $null
        try { $rect = $current.BoundingRectangle } catch { $rect = $null }
        $rx = 0; $ry = 0; $rw = 0; $rh = 0
        if ($null -ne $rect) {
            $rx = ConvertTo-UiInt $rect.X
            $ry = ConvertTo-UiInt $rect.Y
            $rw = ConvertTo-UiInt $rect.Width
            $rh = ConvertTo-UiInt $rect.Height
        }
        $kind = ([string]$current.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
        $patterns = @()
        try { $patterns = @(Get-UiElementPatterns $element) } catch { $patterns = @() }
        $null = $results.Add([ordered]@{
                index = $results.Count
                path = $path
                name = [string]$current.Name
                type = $kind
                id = [string]$current.AutomationId
                x = $rx
                y = $ry
                width = $rw
                height = $rh
                enabled = [bool]$current.IsEnabled
                offscreen = [bool]$current.IsOffscreen
                patterns = $patterns
            })
        if ($level -ge $depth) { return }
        try {
            $child = $walker.GetFirstChild($element)
        } catch {
            return
        }
        $position = 0
        while ($null -ne $child -and $results.Count -lt $limit) {
            & $walk $child ("$path/$position") ($level + 1)
            try {
                $child = $walker.GetNextSibling($child)
            } catch {
                break
            }
            $position = $position + 1
        }
    }

    & $walk $root '0' 0
    $visible = @($results | Where-Object { $_.offscreen -eq $false -and $_.width -gt 0 -and $_.height -gt 0 })
    return [ordered]@{ handle = $handle; count = $results.Count; visible = $visible.Count; elements = $results }
}

# find {handle, text, role?, exact?:false, limit?:20, includeOffscreen?:false}
#   -> {ok:true, handle, matches:[{type,name,rect,offscreen,enabled,depth}], truncated, skippedOffscreen, scanned, tookMs}
#   name 超过 160 字截断加「…」。
#   -> {ok:false, reason:'window-gone'}
# Chromium 系窗口要套 6–8 层 Group/Pane 才到侧栏的 TreeItem，按 depth 递归的
# uitree 走不到；FindAll(Descendants) 一次跨进程调用把整棵控件视图拿回来，再在
# 这边按名字/类型过滤。只读，不动鼠标。给了 role 时把类型条件交给 UIA 去筛，少拿很多元素。
function Invoke-Find($argsIn) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    Initialize-Uia
    $handle = [long]$argsIn.handle
    $text = [string]$argsIn.text
    $role = [string]$argsIn.role
    $exact = $argsIn.exact -eq $true
    # 默认不要屏幕外的元素：聊天窗口里滚出去的整段消息也是 Text，名字就是全文，
    # 一个「插件」能匹配出几十条上千字的历史消息。要它们时传 includeOffscreen:true。
    $includeOffscreen = $argsIn.includeOffscreen -eq $true
    $limit = 20
    if ($null -ne $argsIn.limit) { $limit = [Math]::Min([Math]::Max([int]$argsIn.limit, 1), 200) }
    if ([string]::IsNullOrWhiteSpace($text) -and [string]::IsNullOrWhiteSpace($role)) { throw 'find needs text or role' }

    $window = $null
    try {
        if ($null -ne [DshWin]::VisibleRectOf($handle)) { $window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$handle) }
    } catch { $window = $null }
    if ($null -eq $window) { return [ordered]@{ ok = $false; reason = 'window-gone'; handle = $handle } }

    $condition = [System.Windows.Automation.Condition]::TrueCondition
    if (-not [string]::IsNullOrWhiteSpace($role)) {
        $wanted = $null
        foreach ($field in [System.Windows.Automation.ControlType].GetFields([System.Reflection.BindingFlags]'Public,Static')) {
            if ($field.Name -ieq $role) { $wanted = $field.GetValue($null); break }
        }
        if ($null -eq $wanted) { throw "find: unknown role '$role' (use a UIA ControlType name such as TreeItem, Button, ListItem)" }
        $condition = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ControlTypeProperty), $wanted
    }
    # 属性随 FindAll 那一次跨进程调用一起带回来（CacheRequest）。原来是先拿元素、再对
    # 每个元素逐项读 Name / IsOffscreen / BoundingRectangle / ControlType / IsEnabled，
    # 每读一项一次跨进程往返，元素上千时时间全花在这上面。缓存建不起来就退回逐项读。
    $all = $null
    $cached = $false
    try {
        $request = New-Object System.Windows.Automation.CacheRequest
        $request.Add([System.Windows.Automation.AutomationElement]::NameProperty)
        $request.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
        $request.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
        $request.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
        $request.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
        $request.TreeScope = [System.Windows.Automation.TreeScope]::Element
        # Full：元素仍是活引用，下面算 depth 时还要拿它去问父节点。
        $request.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::Full
        $activation = $request.Activate()
        try {
            $all = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
        } finally {
            $activation.Dispose()
        }
        $cached = $true
    } catch {
        $all = $null
        $cached = $false
    }
    if ($null -eq $all) { $all = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) }

    # depth 只用于诊断「uitree 为什么走不到」，每个命中要往上问十几次父节点。
    # 默认照旧算（返回形状不变）；调用方不需要时传 depth:false，那一项就回 0。
    $wantDepth = $argsIn.depth -ne $false
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $found = New-Object System.Collections.ArrayList
    $truncated = $false
    $skippedOffscreen = 0
    $needle = $text.Trim()
    foreach ($element in $all) {
        $info = $null
        if ($cached) { try { $info = $element.Cached } catch { $info = $null } }
        if ($null -eq $info) { try { $info = $element.Current } catch { continue } }
        $name = [string]$info.Name
        if ($needle.Length -gt 0) {
            if ($exact) { if ($name.Trim() -ne $needle) { continue } }
            elseif ($name.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        }
        $offscreen = $false
        try { $offscreen = [bool]$info.IsOffscreen } catch { }
        if ($offscreen -and -not $includeOffscreen) { $skippedOffscreen = $skippedOffscreen + 1; continue }
        if ($found.Count -ge $limit) { $truncated = $true; break }
        if ($name.Length -gt 160) { $name = $name.Substring(0, 160) + '…' }
        $rx = 0; $ry = 0; $rw = 0; $rh = 0
        try {
            $box = $info.BoundingRectangle
            $rx = ConvertTo-UiInt $box.X; $ry = ConvertTo-UiInt $box.Y
            $rw = ConvertTo-UiInt $box.Width; $rh = ConvertTo-UiInt $box.Height
        } catch { }
        # 深度只为诊断「uitree 为什么走不到」：往上数到窗口为止，封顶 32。
        $depth = 0
        if ($wantDepth) { try {
            $node = $element
            while ($depth -lt 32) {
                $node = $walker.GetParent($node)
                $depth = $depth + 1
                if ($null -eq $node -or [System.Windows.Automation.Automation]::Compare($node, $window)) { break }
            }
        } catch { } }
        # 先建好再 Add：写在方法参数里时，-replace 的逗号会被当成参数分隔符。
        $entry = [ordered]@{
            type      = ([string]$info.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
            name      = $name
            rect      = [ordered]@{ x = $rx; y = $ry; width = $rw; height = $rh }
            offscreen = $offscreen
            enabled   = [bool]$info.IsEnabled
            depth     = $depth
        }
        $null = $found.Add($entry)
    }
    return [ordered]@{
        ok        = $true
        handle    = $handle
        matches   = $found
        truncated = $truncated
        skippedOffscreen = $skippedOffscreen
        scanned   = $all.Count
        tookMs    = [int]$watch.ElapsedMilliseconds
    }
}

# ── 命中探测：某个屏幕点上真正压着的是什么 ─────────────────────────────────
# 点击工具过去只说「打到了哪个像素」，模型没法判断自己点中的是拖拽热区、浮层
# 还是别的窗口，于是一遍遍试。UI Automation 的 ElementFromPoint 能直接回答这个
# 问题；它必须在动作**之后**调用（点开菜单/弹出浮层之后元素才存在），并且这里
# 的任何异常都只代表「取不到」，不许连累已经完成的动作。
$script:uiaLoaded = $false

function Initialize-Uia {
    if ($script:uiaLoaded) { return }
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    # System.Windows.Point 在 WindowsBase 里；缺了它就做不出 FromPoint 的参数。
    Add-Type -AssemblyName WindowsBase -ErrorAction Stop
    $script:uiaLoaded = $true
}

function Get-HitAncestors($element, [int]$limit) {
    # 最近的在前，最多 $limit 层；只给「这块属于谁」用，取不到就少给几层，不抛。
    # 每层一次跨进程 UIA 调用，所以只在调用方明确要时才走（ancestors:true）。
    $list = New-Object System.Collections.ArrayList
    try {
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $node = $element
        while ($list.Count -lt $limit) {
            $node = $walker.GetParent($node)
            if ($null -eq $node -or [System.Windows.Automation.Automation]::Compare($node, $root)) { break }
            $info = $node.Current
            $entry = [ordered]@{
                type = ([string]$info.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
                name = [string]$info.Name
            }
            $null = $list.Add($entry)
        }
    } catch { }
    return , $list.ToArray()
}

# Chromium 系窗口（DSH 自己就是）的命中测试偶尔「失手」：某次 FromPoint 只回一个
# 盖满整个窗口的容器，同一点紧接着再问一次就是真控件。实测（DSH 刚重启和平时都有）：
# 失手是间歇性的，同一个客户端里热了之后空闲 5 秒又会失手一次；预热（FromHandle、
# 启动时 FromPoint）都治不了。能治的只有就地重问：间隔 20 ms、60 ms、250 ms 的
# 第二次都拿到了真控件。所以：命中矩形 ≥ 所在顶层窗口可见面积的 90% 时，隔 20 ms
# 重问，最多 2 次。真的点在空白处时多花约 40 ms；吸附的环形探测（多点）不走这条，
# 失手的大容器本来就会被吸附的尺寸上限滤掉。
function Test-HitCoversWindow($element, [int]$x, [int]$y) {
    try {
        $box = $element.Current.BoundingRectangle
        if ($null -eq $box -or [double]::IsNaN($box.Width) -or $box.Width -le 0) { return $false }
        $root = [DshWin]::RootAt($x, $y)
        if ($root -eq 0) { return $false }
        $win = [DshWin]::VisibleRectOf($root)
        if ($null -eq $win -or [int]$win[2] -le 0 -or [int]$win[3] -le 0) { return $false }
        return ($box.Width * $box.Height) -ge (0.9 * [double]$win[2] * [double]$win[3])
    } catch { return $false }
}

# `ancestors` 参数：true = 2 层（老口径），数字 = 那么多层（封顶 8），其它 = 不带。
function Get-AncestorDepth($value) {
    if ($null -eq $value) { return 0 }
    if ($value -is [bool]) { if ($value) { return 2 } else { return 0 } }
    $n = 0
    try { $n = [int]$value } catch { return 0 }
    if ($n -lt 0) { return 0 }
    if ($n -gt 8) { return 8 }
    return $n
}

# 名字容差比较，和 index.js 的 sameNameTolerant 同口径：去掉截断尾巴后相等，
# 或一个是另一个的前缀（find 把名字截到 160 字，命中给的是全名）。
function Test-SameUiName([string]$a, [string]$b) {
    $tail = [char[]]@([char]0x2026, ' ')
    $l = ([string]$a).Trim().TrimEnd($tail)
    $r = ([string]$b).Trim().TrimEnd($tail)
    if ($l.EndsWith('...')) { $l = $l.Substring(0, $l.Length - 3) }
    if ($r.EndsWith('...')) { $r = $r.Substring(0, $r.Length - 3) }
    if ($l -ceq $r) { return $true }
    if ($l.Length -eq 0 -or $r.Length -eq 0) { return $false }
    return $l.StartsWith($r, [System.StringComparison]::Ordinal) -or $r.StartsWith($l, [System.StringComparison]::Ordinal)
}

# 能「被按」的类型：index.js 的 CONTROL_HIT_TYPES 与 IDEMPOTENT_HIT_TYPES 的并集。
$script:InteractiveHitTypes = @(
    'Button', 'MenuItem', 'Hyperlink', 'CheckBox', 'RadioButton', 'TabItem', 'ComboBox', 'Edit',
    'TreeItem', 'ListItem', 'SplitButton'
)

# 纯判定（不碰 UIA，方便离线核）：命中链 = 命中自己 + 祖先（近的在前）。
# - ok：链上有人叫期望的名字——命中的是目标自己或它的子孙。
# - different：链上没有目标，却有一个**具名的可操作控件**——指针底下换人了。
# - unknown：整窗容器（冷树）、无名容器、纯文本——看不清，不拦。
function Get-ExpectVerdict($hit, [string]$expectName) {
    $out = [ordered]@{ verdict = 'unknown' }
    if ($null -eq $hit) { return $out }
    if ($hit.coldStill -eq $true) { return $out }
    $chain = New-Object System.Collections.ArrayList
    $self = [ordered]@{ type = [string]$hit.controlType; name = [string]$hit.name }
    $null = $chain.Add($self)
    foreach ($entry in @($hit.ancestors)) { if ($null -ne $entry) { $null = $chain.Add($entry) } }
    foreach ($entry in $chain) {
        $entryName = ([string]$entry.name).Trim()
        if ($entryName.Length -gt 0 -and (Test-SameUiName $entryName $expectName)) { $out.verdict = 'ok'; return $out }
    }
    foreach ($entry in $chain) {
        $entryName = ([string]$entry.name).Trim()
        if ($entryName.Length -gt 0 -and ($script:InteractiveHitTypes -contains [string]$entry.type)) {
            $out.verdict = 'different'
            $out.foreign = [ordered]@{ type = [string]$entry.type; name = $entryName }
            return $out
        }
    }
    return $out
}

# 按下前的身份核对。任何异常都只算「看不清」：这一步不许把一次正常点击变成报错。
function Test-ExpectedHit([int]$x, [int]$y, [string]$expectName, [int]$depth) {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $hit = $null
    $problem = $null
    try { $hit = Get-HitAt $x $y $depth $true } catch { $problem = [string]$_.Exception.Message }
    $out = Get-ExpectVerdict $hit $expectName
    # 0.30.71：判成 different 时把链再往上看（最多 8 层）。目标在深层结构里时，
    # 4 层以内常常只看到「命中自己」那个具名控件，会把「点到目标的子孙」误判成换人。
    # 只有准备拒绝才多付这一次探测，正常按下不多花时间。
    if ($out.verdict -eq 'different' -and $depth -lt 8 -and $null -ne $hit) {
        $deepHit = $null
        try { $deepHit = Get-HitAt $x $y 8 $false } catch { }
        if ($null -ne $deepHit) {
            $deepOut = Get-ExpectVerdict $deepHit $expectName
            if ($deepOut.verdict -ne 'different') {
                $out = $deepOut
                $out.deepRetry = $true
                $hit = $deepHit
            }
        }
    }
    if ($null -ne $hit) {
        $out.hit = [ordered]@{
            controlType = $hit.controlType
            name        = $hit.name
            rect        = $hit.rect
            ancestors   = $hit.ancestors
        }
    }
    if ($null -ne $problem) { $out.error = $problem }
    $out.tookMs = [int]$watch.ElapsedMilliseconds
    return $out
}

function Get-HitAt([int]$x, [int]$y, [int]$ancestorDepth = 0, [bool]$retryCold = $false) {
    Initialize-Uia
    $point = New-Object System.Windows.Point ([double]$x), ([double]$y)
    # 辅助进程是 STA 启动的（host.js 传了 -Sta），UIA 客户端要求这个线程模型。
    $element = [System.Windows.Automation.AutomationElement]::FromPoint($point)
    if ($null -eq $element) { throw "屏幕点 ($x, $y) 上取不到 UI 自动化元素" }
    $coldRetries = 0
    $coldStill = $false
    if ($retryCold -and (Test-HitCoversWindow $element $x $y)) {
        $coldStill = $true
        while ($coldRetries -lt 2) {
            Start-Sleep -Milliseconds 20
            $coldRetries = $coldRetries + 1
            $again = $null
            try { $again = [System.Windows.Automation.AutomationElement]::FromPoint($point) } catch { }
            if ($null -ne $again) { $element = $again }
            if (-not (Test-HitCoversWindow $element $x $y)) { $coldStill = $false; break }
        }
    }
    $current = $element.Current
    $kind = ([string]$current.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
    # 元素矩形与所在窗口：调用方靠它把「点在哪」变成「点到了哪个控件的哪个位置」，
    # 吸附、落点核对、自家浮层遮挡判断都建立在这两个字段上。
    $rx = 0; $ry = 0; $rw = 0; $rh = 0
    try {
        $box = $current.BoundingRectangle
        if ($null -ne $box -and -not [double]::IsNaN($box.Width) -and $box.Width -gt 0 -and $box.Height -gt 0) {
            $rx = [int][Math]::Round($box.X)
            $ry = [int][Math]::Round($box.Y)
            $rw = [int][Math]::Round($box.Width)
            $rh = [int][Math]::Round($box.Height)
        }
    } catch { }
    $root = 0
    $windowTitle = ''
    try {
        $root = [DshWin]::RootAt($x, $y)
        if ($root -ne 0) { $windowTitle = [DshWin]::WindowTitle($root) }
    } catch { }
    $hit = [ordered]@{
        x           = $x
        y           = $y
        controlType = $kind
        name        = [string]$current.Name
        class       = [string]$current.ClassName
        processId   = [int]$current.ProcessId
        rect        = [ordered]@{ x = $rx; y = $ry; width = $rw; height = $rh }
        hwnd        = $root
        window      = $windowTitle
    }
    if ($ancestorDepth -gt 0) { $hit.ancestors = Get-HitAncestors $element $ancestorDepth }
    # 总是带这两个字段：coldRetries=重问了几次，coldStill=问完仍是整窗容器。
    # 0 / false 也必须带——调用方靠「字段在不在」区分新老 host。不带的话它会把
    # 「这次没重问」当成老 host，再拿裁剪后的截图面积自己重探：实测每次白花约 180 ms，
    # 而且裁剪图比按钮还小，会把正确的按钮误判成「整窗容器」。
    $hit.coldRetries = $coldRetries
    $hit.coldStill = $coldStill
    return $hit
}

# 单点：{x, y} -> {controlType, name, class, processId}
# 多点：{points: [{x, y}, ...]} -> {hits: [...]}，一个请求问完所有候选行，
# 省掉 anchor 解析时每个候选一次的往返；单点失败只让那一项 ok=false。
function Invoke-Hit($argsIn) {
    # ancestors:true 时每个命中多带最多 2 层祖先 [{type,name}]，给数字就带那么多层（封顶 8）；
    # 默认不带（吸附探测高频调用）。
    $withAncestors = Get-AncestorDepth $argsIn.ancestors
    if ($null -ne $argsIn.points) {
        $hits = New-Object System.Collections.ArrayList
        foreach ($point in @($argsIn.points)) {
            if ($hits.Count -ge 32) { break }
            if ($null -eq $point) { continue }
            $px = [int]$point.x
            $py = [int]$point.y
            try {
                $hit = Get-HitAt $px $py $withAncestors
                $hit.ok = $true
                $null = $hits.Add($hit)
            } catch {
                $null = $hits.Add([ordered]@{
                        x     = $px
                        y     = $py
                        ok    = $false
                        error = [string]$_.Exception.Message
                    })
            }
        }
        return [ordered]@{ count = $hits.Count; hits = $hits }
    }
    # 单点命中（落点核对、瞄准点、结果行）失手的代价最高，这里重问；多点（吸附环形探测）不重问。
    $single = Get-HitAt ([int]$argsIn.x) ([int]$argsIn.y) $withAncestors $true
    $single.ok = $true
    return $single
}

# 一小块画面的指纹：默认 8×6 个采样点的 RGB。只回答「这一下有没有让画面变」，
# 不是哈希也不需要精确——同一块像素重复取必须完全一致，这点由采样点固定保证。
function Invoke-Signature($argsIn) {
    $x = [int]$argsIn.x
    $y = [int]$argsIn.y
    $width = [int]$argsIn.width
    $height = [int]$argsIn.height
    if ($width -lt 4 -or $height -lt 4) { throw 'signature region is too small' }
    $cols = 8
    $rows = 6
    if ($null -ne $argsIn.cols) { $cols = [Math]::Min([Math]::Max([int]$argsIn.cols, 2), 64) }
    if ($null -ne $argsIn.rows) { $rows = [Math]::Min([Math]::Max([int]$argsIn.rows, 2), 64) }
    $values = Get-FrameSignature $x $y $width $height $cols $rows
    return [ordered]@{
        x = $x; y = $y; width = $width; height = $height
        cols = $cols; rows = $rows
        samples = @($values)
    }
}

# 插件自己的浮层（卡片、提示、状态条、预览）也是真实窗口，会吃掉点击。
# 点刚好落在它们上面时，临时让它穿透，点完立刻恢复——否则用户看到的是
# 「点了没反应」，而实际上点到了自己的卡片。
function Get-OwnWindowAt([int]$x, [int]$y) {
    try {
        $handle = [DshWin]::RootAt($x, $y)
        if ($handle -eq 0) { return 0 }
        $title = [DshWin]::WindowTitle($handle)
        if ($title -like 'DSH computer use*') { return $handle }
    } catch { }
    return 0
}

function Invoke-UiAct($argsIn) {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    $handle = [long]$argsIn.handle
    $path = [string]$argsIn.path
    $action = [string]$argsIn.action
    # 路径就是「从窗口根开始，每层第几个孩子」（uitree 用 ControlViewWalker 这么编的），
    # 所以照着它一层层走下去即可：第一个孩子，再往右数 N 个兄弟。0.30.32 及以前先
    # Get-UiTree 12 400 把整棵树（每个元素还要问 5 个模式）读一遍确认路径存在，再整树
    # 递归一遍找到它——两遍全树只为了走一条已知的路。
    $gone = "这个元素不在当前窗口里（可能界面已经变了），请重新列出元素树"
    if ($path -notmatch '^0(/\d+)*$') { throw $gone }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$handle)
    if ($null -eq $root) { throw $gone }
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $node = $root
    $segments = @($path.Split('/'))
    for ($s = 1; $s -lt $segments.Count -and $null -ne $node; $s++) {
        $wanted = [int]$segments[$s]
        $child = $null
        try { $child = $walker.GetFirstChild($node) } catch { $child = $null }
        for ($i = 0; $i -lt $wanted -and $null -ne $child; $i++) {
            try { $child = $walker.GetNextSibling($child) } catch { $child = $null }
        }
        $node = $child
    }
    if ($null -eq $node) { throw $gone }
    # 结果里的 name / type、以及「不支持这个动作」时列出的可用动作，原来取自那遍全树；
    # 现在直接问这一个元素，字段照旧。
    $target = [ordered]@{ name = ''; type = ''; patterns = @() }
    try {
        $target.name = [string]$node.Current.Name
        $target.type = ([string]$node.Current.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
    } catch { throw $gone }

    # A path is a position in the tree, not an identity: when the UI shifts, the
    # same path can land on a different control, and activating it silently does
    # the wrong thing. The caller sends what it actually saw at that path, so a
    # mismatch is refused instead of guessed at. This runs on the node we are
    # about to act on, before any action, so there is no window to race.
    $expectType = [string]$argsIn.expectType
    $expectName = [string]$argsIn.expectName
    if ($expectType.Length -gt 0 -or $expectName.Length -gt 0) {
        $nowType = ([string]$node.Current.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
        $nowName = [string]$node.Current.Name
        if ($expectType.Length -gt 0 -and $nowType -ne $expectType) {
            throw ("STALE_REF: 路径 $path 现在是 $nowType「$nowName」，你读到的是 $expectType「$expectName」。界面已经变了，动作已取消——请重新读取元素树再操作。")
        }
        if ($expectName.Length -gt 0 -and $nowName -ne $expectName) {
            throw ("STALE_REF: 路径 $path 现在叫「$nowName」，你读到的是「$expectName」。界面已经变了，动作已取消——请重新读取元素树再操作。")
        }
    }

    $pattern = $null
    $acted = 'none'
    # 查到元素、核对过快照类型/名字之后，真正下手之前再比一次（Q3-2）：前面这几步可能已经
    # 花掉几秒（UIA 慢、树大），过了调用方的超时就不该再把动作发出去。
    Assert-RequestFresh '执行控件操作'
    switch ($action) {
        'invoke' {
            if ($node.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
                $pattern.Invoke()
                $acted = 'invoke'
            }
        }
        'select' {
            if ($node.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
                $pattern.Select()
                $acted = 'select'
            }
        }
        'toggle' {
            if ($node.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
                $pattern.Toggle()
                $acted = 'toggle'
            }
        }
        'expand' {
            if ($node.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
                $pattern.Expand()
                $acted = 'expand'
            }
        }
        'value' {
            if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                $pattern.SetValue([string]$argsIn.value)
                $acted = 'value'
            }
        }
        'type' {
            # Writing through the Value pattern reaches a window that is neither
            # focused nor in front: no cursor movement, no clipboard, no stolen
            # keystrokes. That is the whole point of this action — computer_type
            # falls back to pasting only when an element refuses it.
            $valuePattern = $null
            if (-not $node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valuePattern)) {
                throw '这个元素没有 Value 模式，无法在后台写入'
            }
            if ($valuePattern.Current.IsReadOnly) { throw '这个元素是只读的，无法写入' }
            $previous = [string]$valuePattern.Current.Value
            $addition = [string]$argsIn.value
            if ([string]$argsIn.mode -eq 'replace') { $next = $addition } else { $next = $previous + $addition }
            # Some providers realize (and therefore focus) the control to apply the
            # change. That is the one side effect this path can have, so it is
            # measured rather than assumed.
            $previousForeground = [DshWin]::Foreground()
            $valuePattern.SetValue($next)
            Start-Sleep -Milliseconds 80
            $script:uiTypedForeground = [DshWin]::Foreground()
            $script:uiTypedPreviousForeground = $previousForeground
            $acted = 'type'
            $script:uiTypedBefore = $previous.Length
            $script:uiTypedAfter = $next.Length
        }
        'focus' {
            $node.SetFocus()
            $acted = 'focus'
        }
        'click' {
            $rect = $node.Current.BoundingRectangle
            $x = ConvertTo-UiInt ($rect.X + $rect.Width / 2)
            $y = ConvertTo-UiInt ($rect.Y + $rect.Height / 2)
            if ($x -eq 0 -and $y -eq 0) { throw '这个元素没有可用的屏幕坐标（可能是虚拟化或屏外的元素）' }
            [DshWin]::MoveAbs($x, $y) | Out-Null
            [DshWin]::Button(0x0002)
            [DshWin]::Button(0x0004)
            $acted = 'click'
        }
    }
    if ($acted -eq 'none') {
        try { $target.patterns = @(Get-UiElementPatterns $node) } catch { $target.patterns = @() }
        throw "这个元素不支持所要执行的动作（可用：$([string]::Join(', ', $target.patterns))）"
    }
    Start-Sleep -Milliseconds 150
    $result = [ordered]@{ acted = $acted; handle = $handle; path = $path; name = $target.name; type = $target.type }
    if ($acted -eq 'type') {
        # Report the size change so the caller can say exactly what landed,
        # since nothing about this path touches the screen or the clipboard.
        $result.beforeLength = $script:uiTypedBefore
        $result.afterLength = $script:uiTypedAfter
        $result.foreground = $script:uiTypedForeground
        $result.previousForeground = $script:uiTypedPreviousForeground
        $script:uiTypedBefore = 0
        $script:uiTypedAfter = 0
        $script:uiTypedForeground = 0
        $script:uiTypedPreviousForeground = 0
    }
    return $result
}
# ── waiting: stop burning screenshots just to pass time ────────────────────
function Get-FrameSignature([int]$x, [int]$y, [int]$width, [int]$height, [int]$cols = 40, [int]$rows = 24) {
    if ($width -lt 4 -or $height -lt 4) { throw 'region is too small to sample' }
    $bitmap = New-Object System.Drawing.Bitmap $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($width, $height)), [System.Drawing.CopyPixelOperation]::SourceCopy)
    } finally {
        $graphics.Dispose()
    }
    $values = New-Object 'System.Int32[]' ($cols * $rows * 3)
    $index = 0
    try {
        for ($row = 0; $row -lt $rows; $row++) {
            $py = [int](($row + 0.5) * $height / $rows)
            if ($py -ge $height) { $py = $height - 1 }
            for ($col = 0; $col -lt $cols; $col++) {
                $px = [int](($col + 0.5) * $width / $cols)
                if ($px -ge $width) { $px = $width - 1 }
                $color = $bitmap.GetPixel($px, $py)
                $values[$index] = [int]$color.R
                $values[$index + 1] = [int]$color.G
                $values[$index + 2] = [int]$color.B
                $index = $index + 3
            }
        }
    } finally {
        $bitmap.Dispose()
    }
    return $values
}

function Compare-Signature($left, $right, [int]$tolerance) {
    if ($null -eq $left -or $null -eq $right) { return 1.0 }
    if ($left.Length -ne $right.Length) { return 1.0 }
    $changed = 0
    $samples = [int]($left.Length / 3)
    for ($index = 0; $index -lt $left.Length; $index += 3) {
        $delta = [Math]::Abs($left[$index] - $right[$index])
        $green = [Math]::Abs($left[$index + 1] - $right[$index + 1])
        $blue = [Math]::Abs($left[$index + 2] - $right[$index + 2])
        if ($delta -gt $green) { $green = $delta }
        if ($green -lt $blue) { $green = $blue }
        if ($green -gt $tolerance) { $changed = $changed + 1 }
    }
    return [double]$changed / [Math]::Max(1, $samples)
}

function Resolve-WaitRegion($argsIn) {
    if ($null -ne $argsIn.handle -and [long]$argsIn.handle -gt 0) {
        $box = [DshWin]::VisibleRectOf([long]$argsIn.handle)
        if ($null -eq $box) { throw "window $($argsIn.handle) no longer exists" }
        return @{ x = [int]$box[0]; y = [int]$box[1]; width = [int]$box[2]; height = [int]$box[3] }
    }
    if ($null -ne $argsIn.x -and $null -ne $argsIn.y -and $null -ne $argsIn.width -and $null -ne $argsIn.height) {
        return @{ x = [int]$argsIn.x; y = [int]$argsIn.y; width = [int]$argsIn.width; height = [int]$argsIn.height }
    }
    $box = [DshWin]::VisibleRectOf([DshWin]::Foreground())
    return @{ x = [int]$box[0]; y = [int]$box[1]; width = [int]$box[2]; height = [int]$box[3] }
}

function Invoke-Wait($argsIn) {
    $region = Resolve-WaitRegion $argsIn
    $mode = [string]$argsIn.mode
    if ([string]::IsNullOrWhiteSpace($mode)) { $mode = 'stable' }
    $timeoutMs = 15000
    if ($null -ne $argsIn.timeoutMs) { $timeoutMs = [Math]::Min([Math]::Max([int]$argsIn.timeoutMs, 500), 120000) }
    $intervalMs = 350
    if ($null -ne $argsIn.intervalMs) { $intervalMs = [Math]::Min([Math]::Max([int]$argsIn.intervalMs, 100), 2000) }
    $tolerance = 12
    if ($null -ne $argsIn.tolerance) { $tolerance = [Math]::Min([Math]::Max([int]$argsIn.tolerance, 0), 80) }
    $threshold = 0.01
    if ($null -ne $argsIn.threshold) { $threshold = [Math]::Min([Math]::Max([double]$argsIn.threshold, 0.0001), 1.0) }

    # D5：helper 单线程逐条处理，一次 wait 挂满 120 秒会把队列堵死（下一回合第一张截图会超时）。
    # 调用方按 ≤800 ms 分片，每片带同一个 `waitId` + `resume:true`；这里把上一片的最后一帧、
    # stable 连续命中数、**以及上一帧的采样时刻**带过来。采样节奏必须跨片保持 intervalMs：
    # 否则片尾与片头两次比较会挤到几十毫秒内，intervalMs=2000 也会 0.87 秒就判「稳定」（M2）。
    $previous = $null
    $stableHits = 0
    $lastSampleAt = $null
    $waitId = [string]$argsIn.waitId
    if ($argsIn.resume -eq $true -and $null -ne $script:waitResume) {
        $saved = $script:waitResume
        $sameRegion = ($saved.mode -eq $mode) -and ($saved.x -eq $region.x) -and ($saved.y -eq $region.y) -and ($saved.width -eq $region.width) -and ($saved.height -eq $region.height)
        # 归属：两个会话在相近时刻等同一块区域时，不能接对方的帧（S4）。没带 waitId 的旧调用照旧按区域接。
        $sameWait = [string]::IsNullOrEmpty($waitId) -or ([string]$saved.waitId -eq $waitId)
        if ($sameRegion -and $sameWait) {
            $previous = $saved.previous
            $stableHits = [int]$saved.stableHits
            $lastSampleAt = $saved.at
        }
    }
    # 「这一片是不是接着上一片比的」：出结果时带回去，验收时一眼能看出 resume 真的接上了。
    $resumedFromPrevious = ($null -ne $previous)

    $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
    $started = [DateTime]::UtcNow
    $lastDiff = 1.0
    $result = $null
    while ($true) {
        # 采样节奏（M2）：距上一帧不足 intervalMs 就先睡够；这一片剩余时间不够睡满一个间隔，
        # 就不采那一帧、按超时收尾——宁可少采一次，也不能把两次比较挤在几十毫秒内。
        if ($null -ne $lastSampleAt) {
            $dueMs = $intervalMs - ([DateTime]::UtcNow - [DateTime]$lastSampleAt).TotalMilliseconds
            if ($dueMs -gt 0) {
                $leftMs = ($deadline - [DateTime]::UtcNow).TotalMilliseconds
                # 这一片剩下的时间连「接近一个完整间隔」（≥90%）都放不下，就不采这一帧，
                # 按超时收尾——这是防 M2 的关键：分片边界不能把两次比较挤到几十毫秒内。
                # 放得下 90% 的那种情况是「最后一次采样正好落在截止点」，和拆片前一致。
                if ($leftMs -lt ($dueMs * 0.9)) {
                    $result = [ordered]@{ stable = $false; changed = ($lastDiff -ge $threshold); timedOut = $true; diff = [Math]::Round($lastDiff, 4); elapsedMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds; region = $region }
                    break
                }
                Start-Sleep -Milliseconds ([int][Math]::Ceiling([Math]::Min($dueMs, $leftMs)))
            }
        }
        $signature = Get-FrameSignature $region.x $region.y $region.width $region.height
        $lastSampleAt = [DateTime]::UtcNow
        if ($null -ne $previous) {
            $lastDiff = Compare-Signature $previous $signature $tolerance
            if ($mode -eq 'change') {
                if ($lastDiff -ge $threshold) {
                    $result = [ordered]@{ stable = $false; changed = $true; diff = [Math]::Round($lastDiff, 4); elapsedMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds; region = $region }
                    break
                }
            } elseif ($mode -eq 'same') {
                if ($lastDiff -le $threshold) {
                    $result = [ordered]@{ stable = $true; changed = $false; diff = [Math]::Round($lastDiff, 4); elapsedMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds; region = $region }
                    break
                }
            } else {
                if ($lastDiff -le $threshold) { $stableHits = $stableHits + 1 } else { $stableHits = 0 }
                if ($stableHits -ge 2) {
                    $result = [ordered]@{ stable = $true; changed = $false; diff = [Math]::Round($lastDiff, 4); elapsedMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds; region = $region }
                    break
                }
            }
        }
        $previous = $signature
        if ([DateTime]::UtcNow -gt $deadline) {
            $result = [ordered]@{ stable = $false; changed = ($lastDiff -ge $threshold); timedOut = $true; diff = [Math]::Round($lastDiff, 4); elapsedMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds; region = $region }
            break
        }
    }
    $result['resumed'] = $resumedFromPrevious
    $script:waitResume = [ordered]@{
        waitId = $waitId
        mode = $mode; x = $region.x; y = $region.y; width = $region.width; height = $region.height
        previous = $previous; stableHits = $stableHits; at = $lastSampleAt
    }
    return $result
}

function Invoke-Dock($argsIn) {
    $handle = 0L
    if ($null -ne $argsIn.handle) { $handle = [long]$argsIn.handle }
    if ($handle -eq 0 -and $null -ne $argsIn.pid) { $handle = [DshWin]::MainWindowOf([int]$argsIn.pid) }
    if ($handle -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$argsIn.process)) {
        $wanted = [string]$argsIn.process
        $bestArea = 0
        foreach ($candidate in [DshWin]::ListWindows()) {
            $name = Get-ProcessNameForWindow $candidate.handle
            # A minimised window reports a 160x28 rect at -32000, so the width test
            # used to skip it entirely and docking failed with "no window to dock".
            # Accept it, but always prefer a visible window when there is one.
            $isMinimized = [DshWin]::IsIconic([IntPtr]$candidate.handle)
            if ($name -like "*$wanted*" -and ($candidate.width -gt 240 -or $isMinimized)) {
                $area = 1
                if (-not $isMinimized) { $area = $candidate.width * $candidate.height }
                if ($area -gt $bestArea) { $bestArea = $area; $handle = $candidate.handle }
            }
        }
    }
    if ($handle -eq 0) { throw 'no window to dock (pass handle or pid)' }

    $wasMinimized = [DshWin]::IsIconic([IntPtr]$handle)

    if ($argsIn.restore -eq $true) {
        $saved = [string]$argsIn.saved
        $parts = $saved -split ','
        if ($parts.Count -ne 4) { throw "saved rect is not x,y,w,h: $saved" }
        [DshWin]::ShowWindow([IntPtr]$handle, 9) | Out-Null
        [DshWin]::SetWindowPos([IntPtr]$handle, [IntPtr]::Zero, [int]$parts[0], [int]$parts[1], [int]$parts[2], [int]$parts[3], 0x0010 -bor 0x0040) | Out-Null
        try { Remove-Item -LiteralPath (Join-Path $env:TEMP 'dsh-dock-rect.txt') -Force -ErrorAction SilentlyContinue } catch { }
        try { Remove-Item -LiteralPath (Join-Path $env:TEMP 'dsh-dock-slot.txt') -Force -ErrorAction SilentlyContinue } catch { }
        Start-Sleep -Milliseconds 140
        $now = [DshWin]::RectOf($handle)
        # Give the window back the way it was found: if the user had minimised it,
        # minimise it again instead of leaving a full-size window on their screen.
        if ($argsIn.minimize -eq $true) {
            [DshWin]::ShowWindow([IntPtr]$handle, 6) | Out-Null
            Start-Sleep -Milliseconds 80
        }
        return [ordered]@{ action = 'restore'; handle = $handle; rect = @{ x = $now[0]; y = $now[1]; width = $now[2]; height = $now[3] } }
    }

    $stateFile = Join-Path $env:TEMP 'dsh-dock-rect.txt'
    $slotFile = Join-Path $env:TEMP 'dsh-dock-slot.txt'
    if ([DshWin]::IsIconic([IntPtr]$handle)) { [DshWin]::ShowWindow([IntPtr]$handle, 9) | Out-Null }
    $before = [DshWin]::RectOf($handle)
    if ($null -eq $before) { throw "window $handle no longer exists" }
    if ($before[2] -ge [DshWin]::GetSystemMetrics(0) - 40) {
        # A maximised window cannot be resized, so restore it first.
        [DshWin]::ShowWindow([IntPtr]$handle, 9) | Out-Null
        Start-Sleep -Milliseconds 120
        $before = [DshWin]::RectOf($handle)
    }

    $margin = 0
    if ($null -ne $argsIn.margin) { $margin = [Math]::Min([Math]::Max([int]$argsIn.margin, 0), 200) }
    $width = 520
    if ($null -ne $argsIn.width) { $width = [Math]::Min([Math]::Max([int]$argsIn.width, 360), 1200) }
    $height = 720
    if ($null -ne $argsIn.height) { $height = [Math]::Min([Math]::Max([int]$argsIn.height, 320), 1400) }
    $screenWidth = [DshWin]::GetSystemMetrics(0)
    $screenHeight = [DshWin]::GetSystemMetrics(1)
    if ($screenWidth -lt 800) { $screenWidth = 1920 }
    if ($screenHeight -lt 600) { $screenHeight = 1080 }
    if ($height -gt $screenHeight - 40) { $height = $screenHeight - 40 }

    $x = $screenWidth - $width - $margin
    $y = $margin
    # The corner is the user's choice now: 左上/右上/左下/右下, or "custom" which
    # reuses the exact spot the panel had last time (so a dragged panel is
    # remembered instead of being snapped back to a corner).
    $corner = 'topright'
    if ($null -ne $argsIn.corner) { $corner = ([string]$argsIn.corner).ToLowerInvariant() }
    switch ($corner) {
        'topleft' { $x = $margin; $y = $margin }
        'bottomleft' { $x = $margin; $y = $screenHeight - $height - $margin }
        'bottomright' { $x = $screenWidth - $width - $margin; $y = $screenHeight - $height - $margin }
        'custom' {
            if ($null -ne $argsIn.x -and $null -ne $argsIn.y) {
                # Custom may sit on a secondary monitor, whose coordinates can be
                # negative; clamp to the virtual desktop, not to the primary one.
                $virtual = [System.Windows.Forms.SystemInformation]::VirtualScreen
                $maxX = [Math]::Max($virtual.Left, $virtual.Right - $width)
                $maxY = [Math]::Max($virtual.Top, $virtual.Bottom - $height)
                $x = [Math]::Min([Math]::Max([int]$argsIn.x, $virtual.Left), $maxX)
                $y = [Math]::Min([Math]::Max([int]$argsIn.y, $virtual.Top), $maxY)
            }
        }
        default { $x = $screenWidth - $width - $margin; $y = $margin }
    }

    # Keep the pre-dock geometry on disk: after a plugin reload the window is
    # still docked, and re-reading its current rect would make "restore" a no-op.
    #
    # "Already docked" must be judged against the rect the window actually had
    # after the last dock, not against the requested one: Windows adds frame
    # pixels, so the measured window is ~16 px wider and sits ~16 px further
    # left. Comparing the request made every redock look like a fresh window and
    # overwrote the remembered geometry with the docked rect, which is why the
    # window never came back to its old size.
    $alreadyDocked = $false
    if (Test-Path -LiteralPath $slotFile) {
        $slotParts = ((Get-Content -LiteralPath $slotFile -Raw) -replace '\s', '') -split ','
        if ($slotParts.Count -eq 4) {
            $alreadyDocked = ([Math]::Abs($before[0] - [int]$slotParts[0]) -le 4) -and
                             ([Math]::Abs($before[1] - [int]$slotParts[1]) -le 4) -and
                             ([Math]::Abs($before[2] - [int]$slotParts[2]) -le 10) -and
                             ([Math]::Abs($before[3] - [int]$slotParts[3]) -le 10)
        }
    }
    if (-not $alreadyDocked) {
        # No slot on record (fresh install while docked): a narrow window glued to
        # one of the four corners is the dock shape. This used to test the top-right
        # only, so a panel in any other corner was mistaken for the user's geometry
        # and its real size was overwritten.
        $nearTop = $before[1] -le 40
        $nearBottom = ($before[1] + $before[3]) -ge ($screenHeight - 40)
        $nearLeft = $before[0] -le 40
        $nearRight = ($before[0] + $before[2]) -ge ($screenWidth - 40)
        $alreadyDocked = ($before[2] -le 700) -and ($before[2] -ge 300) -and
                         (($nearTop -or $nearBottom) -and ($nearLeft -or $nearRight))
    }
    $saved = ('{0},{1},{2},{3}' -f $before[0], $before[1], $before[2], $before[3])
    if ($alreadyDocked -and -not (Test-Path -LiteralPath $stateFile)) {
        # Docked with no remembered geometry: pick a centred window so restore
        # still visibly puts it back instead of doing nothing.
        $fallbackWidth = [Math]::Min(1200, $screenWidth - 80)
        $fallbackHeight = [Math]::Min(800, $screenHeight - 80)
        $saved = ('{0},{1},{2},{3}' -f [int](($screenWidth - $fallbackWidth) / 2), [int](($screenHeight - $fallbackHeight) / 2), $fallbackWidth, $fallbackHeight)
        try { Set-Content -LiteralPath $stateFile -Value $saved -Encoding ASCII } catch { }
    }
    if ($alreadyDocked -and (Test-Path -LiteralPath $stateFile)) {
        $previousSaved = ((Get-Content -LiteralPath $stateFile -Raw) -replace '\s', '')
        if ($previousSaved -match '^-?\d+,-?\d+,\d+,\d+$') {
            $previousParts = $previousSaved -split ','
            # A record that equals the docked slot itself is a broken record from
            # an older build; restoring to it looks like nothing happened.
            $sameAsDock = ([Math]::Abs([int]$previousParts[0] - $before[0]) -le 4) -and
                          ([Math]::Abs([int]$previousParts[2] - $before[2]) -le 10)
            if (-not $sameAsDock) {
                $saved = $previousSaved
            } else {
                $fallbackWidth = [Math]::Min(1200, $screenWidth - 80)
                $fallbackHeight = [Math]::Min(800, $screenHeight - 80)
                $saved = ('{0},{1},{2},{3}' -f [int](($screenWidth - $fallbackWidth) / 2), [int](($screenHeight - $fallbackHeight) / 2), $fallbackWidth, $fallbackHeight)
                try { Set-Content -LiteralPath $stateFile -Value $saved -Encoding ASCII } catch { }
            }
        }
    } elseif (-not $alreadyDocked) {
        try { Set-Content -LiteralPath $stateFile -Value $saved -Encoding ASCII } catch { }
    }
    # Align the *visible* frame to the chosen corner. Windows wraps a window in an
    # invisible resize border, so positioning by the frame always leaves a gap;
    # measure the DWM frame once and offset by it. `$x`/`$y` above are the target
    # VISIBLE top-left for the selected corner, so the same correction works for
    # every corner and for a custom spot.
    $targetVisibleX = $x
    $targetVisibleY = $y
    [DshWin]::SetWindowPos([IntPtr]$handle, [IntPtr]::Zero, $targetVisibleX, $targetVisibleY, $width, $height, 0x0010 -bor 0x0040) | Out-Null
    Start-Sleep -Milliseconds 160
    $now = [DshWin]::RectOf($handle)
    $visible = [DshWin]::VisibleRectOf($handle)
    if ($null -ne $visible -and $now[2] -gt $visible[2] -and $visible[2] -gt 8) {
        $frameLeft = $visible[0] - $now[0]
        $frameTop = $visible[1] - $now[1]
        $frameWidth = $now[2] - $visible[2]
        $frameHeight = $now[3] - $visible[3]
        $x = $targetVisibleX - $frameLeft
        $y = $targetVisibleY - $frameTop
        $targetWidth = $width + $frameWidth
        $targetHeight = $height + $frameHeight
        [DshWin]::SetWindowPos([IntPtr]$handle, [IntPtr]::Zero, $x, $y, $targetWidth, $targetHeight, 0x0010 -bor 0x0040) | Out-Null
        Start-Sleep -Milliseconds 140
        $now = [DshWin]::RectOf($handle)
    }
    # Remember the slot the window really occupies, so the next dock recognises
    # it as "already docked" instead of mistaking it for the user's geometry.
    try { Set-Content -LiteralPath $slotFile -Value ('{0},{1},{2},{3}' -f $now[0], $now[1], $now[2], $now[3]) -Encoding ASCII } catch { }
    return [ordered]@{
        action = 'dock'
        handle = $handle
        saved = $saved
        wasMinimized = $wasMinimized
        rect = @{ x = $now[0]; y = $now[1]; width = $now[2]; height = $now[3] }
    }
}

function Invoke-Windows($nullArgs) {
    $windows = [DshWin]::ListWindows()
    $active = [DshWin]::Foreground()
    $list = @()
    foreach ($w in $windows) {
        $list += [ordered]@{
            handle = $w.handle
            title = $w.title
            process = (Get-ProcessNameForWindow $w.handle)
            pid = $w.pid
            x = $w.x
            y = $w.y
            width = $w.width
            height = $w.height
            active = ($w.handle -eq $active)
        }
    }
    return [ordered]@{ windows = $list; count = $list.Count }
}

function Invoke-Request($request) {
    $op = [string]$request.op
    $argsIn = $request.args
    # type 留下的剪贴板恢复：要碰剪贴板或按键的请求必须先看到用户原来的内容，所以等到点
    # 还完再做；type 自己会接着带（见 Invoke-Type）；其余请求只在已经到点时顺手还掉。
    if ($null -ne $script:clipRestore -and $op -ne 'type') {
        Complete-ClipboardRestore ($op -eq 'clipboard' -or $op -eq 'key')
    }
    # Everything that moves the pointer, presses a key, takes the foreground, or
    # acts on a control is input. Reading (screenshots, trees, windows) is not.
    if ($script:paused -and $script:actingOps -contains $op) {
        throw 'PAUSED: 主人按了暂停键，所有输入都被拒绝。等他放开再继续。'
    }
    # D1：调用方按超时报了失败、这条请求却还排在 helper 的管道里 —— 轮到它时别再执行。
    # 典型现场：上一条输入卡在 UIA 里，Node 20 秒后报失败并派下一条点击；那条点击要等卡住
    # 的那条结束才被读到，模型可能早已换了计划，落地就成了「报失败的动作几十秒后自己发生」。
    # 第一级：真执行前比一次，**留 400 ms 余量**——贴着截止时间开始的动作仍会在调用方报失败
    # 之后落地（Q3-1）。第二级在真正发输入前再比一次，见 Assert-RequestFresh。
    $script:requestNotAfter = 0
    if ($null -ne $request.notAfter) { $script:requestNotAfter = [long]$request.notAfter }
    # `clipboard set` 不是输入，但会改用户的剪贴板，迟到的执行和 D1 要防的是同一类事（S9）。
    $isActing = ($script:actingOps -contains $op) -or ($op -eq 'clipboard' -and [string]$argsIn.mode -eq 'set')
    if ($script:requestNotAfter -gt 0 -and $isActing) {
        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($nowMs -gt ($script:requestNotAfter - 400)) {
            $script:requestNotAfter = 0
            throw "EXPIRED: 这条 $op 请求已经贴着（或在队列里等到）调用方的超时，所以没有执行。"
        }
    }
    switch ($op) {
        'pause' {
            $script:paused = $argsIn.on -ne $false
            return [ordered]@{ paused = $script:paused }
        }
        'ping' { return [ordered]@{ platform = 'win32'; psVersion = $PSVersionTable.PSVersion.ToString(); dpi = $dpiMode; monitors = Get-Monitors } }
        'screenshot' { return Invoke-Screenshot $argsIn }
        'monitors' {
            $list = Get-Monitors
            return [ordered]@{ monitors = $list; count = $list.Count }
        }
        'clipboard' {
            $mode = [string]$argsIn.mode
            if ($mode -eq 'set') {
                $value = [string]$argsIn.text
                Set-ClipboardText $value
                return [ordered]@{ acted = 'set'; length = $value.Length }
            }
            $current = Get-ClipboardTextSafe
            if ($null -eq $current) { return [ordered]@{ acted = 'get'; length = 0; text = ''; hasText = $false } }
            return [ordered]@{ acted = 'get'; length = $current.Length; text = $current; hasText = $true }
        }
        'windows' { return Invoke-Windows $argsIn }
        'wait' { return Invoke-Wait $argsIn }
        'dock' { return Invoke-Dock $argsIn }
        'raise' {
            $handle = [long]$argsIn.handle
            if ($handle -eq 0) { throw 'raise needs a window handle' }
            if ($argsIn.topmost -eq $false) {
                [DshWin]::SetWindowPos([IntPtr]$handle, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010) | Out-Null
            } else {
                [DshWin]::SetWindowPos([IntPtr]$handle, [IntPtr](-1), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010) | Out-Null
            }
            return [ordered]@{ raised = $handle; topmost = ($argsIn.topmost -ne $false) }
        }
        'clickthrough' {
            $handle = [long]$argsIn.handle
            if ($handle -eq 0) { throw 'clickthrough needs a window handle' }
            $enabled = $argsIn.on -ne $false
            $ok = [DshWin]::SetPanelAway($handle, [bool]$enabled)
            return [ordered]@{ handle = $handle; away = [bool]$enabled; ok = $ok }
        }
        'uitree' { return Get-UiTree ([long]$argsIn.handle) ([int]$argsIn.depth) ([int]$argsIn.limit) }
        'uiact' { return Invoke-UiAct $argsIn }
        'hit' { return Invoke-Hit $argsIn }
        'patchdiff' { return Invoke-PatchDiff $argsIn }
        'find' { return Invoke-Find $argsIn }
        'signature' { return Invoke-Signature $argsIn }
        'zoomshot' { return Invoke-ZoomShot $argsIn }
        'ocr' { return Invoke-OcrShot $argsIn }
        'windowrect' { return Invoke-WindowRect $argsIn }
        'windowshot' { return Invoke-WindowShot $argsIn }
        'focus' { return Invoke-Focus $argsIn }
        'click' {
            $panel = 0
            if ($null -ne $argsIn.panel) { $panel = [long]$argsIn.panel }
            # The panel is only slipped behind everything when the pointer really
            # lands on it, and it is restored immediately after the click.
            $away = ($panel -ne 0) -and ([DshWin]::RootAt([int]$argsIn.x, [int]$argsIn.y) -eq $panel)
            $own = Get-OwnWindowAt ([int]$argsIn.x) ([int]$argsIn.y)
            $slip = @()
            if ($away) { $slip += $panel }
            if ($own -ne 0 -and $own -ne $panel) { $slip += $own }
            if ($slip.Count -eq 0) { return Invoke-Click $argsIn }
            # 谁压在上面（通常就是插件自己的卡片），先记下来：穿透之后就读不到了。
            $hitBefore = $null
            try { $hitBefore = Get-HitAt ([int]$argsIn.x) ([int]$argsIn.y) } catch { }
            foreach ($h in $slip) { [void][DshWin]::SetPanelAway($h, $true) }
            Start-Sleep -Milliseconds 15
            try {
                $result = Invoke-Click $argsIn
                # 还回来之前再读一次命中。还回来以后读到的就是插件自己，
                # 那会把「点到了下面的按钮」错报成「点到了自己的卡片」——
                # 模型据此以为没点中，会再点一次，重复触发动作。
                $hitAfter = $null
                # 穿透状态下只有这一次机会读到下面是谁，所以 click 也认 ancestors:true。
                try { $hitAfter = Get-HitAt ([int]$argsIn.x) ([int]$argsIn.y) (Get-AncestorDepth $argsIn.ancestors) $true } catch { }
                if ($result -is [System.Collections.IDictionary]) {
                    $result['slipped'] = $true
                    if ($null -ne $hitBefore) { $result['hitBefore'] = $hitBefore }
                    if ($null -ne $hitAfter) { $result['hitAfter'] = $hitAfter }
                }
                return $result
            } finally { foreach ($h in $slip) { [void][DshWin]::SetPanelAway($h, $false) } }
        }
        'drag' {
            $panel = 0
            if ($null -ne $argsIn.panel) { $panel = [long]$argsIn.panel }
            $away = $false
            if ($panel -ne 0) {
                $away = ([DshWin]::RootAt([int]$argsIn.fromX, [int]$argsIn.fromY) -eq $panel) -or
                        ([DshWin]::RootAt([int]$argsIn.toX, [int]$argsIn.toY) -eq $panel)
            }
            $slip = @()
            if ($away) { $slip += $panel }
            foreach ($point in @(@([int]$argsIn.fromX, [int]$argsIn.fromY), @([int]$argsIn.toX, [int]$argsIn.toY))) {
                $own = Get-OwnWindowAt $point[0] $point[1]
                if ($own -ne 0 -and $slip -notcontains $own) { $slip += $own }
            }
            foreach ($h in $slip) { [void][DshWin]::SetPanelAway($h, $true) }
            if ($slip.Count -gt 0) { Start-Sleep -Milliseconds 15 }
            try { return Invoke-Drag $argsIn } finally { foreach ($h in $slip) { [void][DshWin]::SetPanelAway($h, $false) } }
        }
        'scroll' {
            $panel = 0
            if ($null -ne $argsIn.panel) { $panel = [long]$argsIn.panel }
            # Without an explicit point the wheel acts under the pointer, so that
            # is where the panel test has to look.
            $scrollX = [DshWin]::CursorX()
            $scrollY = [DshWin]::CursorY()
            $explicitPoint = ($null -ne $argsIn.x -and $null -ne $argsIn.y)
            if ($explicitPoint) {
                $scrollX = [int]$argsIn.x
                $scrollY = [int]$argsIn.y
                # Put the pointer there first: the wheel is resolved against the
                # window under it, and that must happen after the move.
                [DshWin]::MoveAbs($scrollX, $scrollY) | Out-Null
                Start-Sleep -Milliseconds 30
            }
            $away = ($panel -ne 0) -and ([DshWin]::RootAt($scrollX, $scrollY) -eq $panel)
            if ($away) {
                [void][DshWin]::SetPanelAway($panel, $true)
                Start-Sleep -Milliseconds 20
                # The wheel is routed by focus, so hand the focus to whatever the
                # panel was covering before the wheel goes out.
                $under = [DshWin]::RootAt($scrollX, $scrollY)
                if ($under -ne 0 -and $under -ne $panel) { [void][DshWin]::Focus($under) }
                Start-Sleep -Milliseconds 30
            }
            $ownScroll = Get-OwnWindowAt $scrollX $scrollY
            if ($ownScroll -ne 0 -and -not $away) {
                # 滚轮按指针下的窗口路由；压在自家卡片上时先让它穿透，滚到的就是应用。
                [void][DshWin]::SetPanelAway($ownScroll, $true)
                Start-Sleep -Milliseconds 20
            }
            try { return Invoke-Scroll $argsIn } finally {
                if ($away) { [void][DshWin]::SetPanelAway($panel, $false) }
                if ($ownScroll -ne 0 -and -not $away) { [void][DshWin]::SetPanelAway($ownScroll, $false) }
            }
        }
        'type' {
            $typed = Invoke-Type $argsIn
            $typedForeground = [DshWin]::Foreground()
            $typed.foreground = $typedForeground
            $typed.title = [DshWin]::WindowTitle($typedForeground)
            return $typed
        }
        'key' {
            $spec = [string]$argsIn.spec
            $repeat = 1
            if ($null -ne $argsIn.repeat) { $repeat = [int]$argsIn.repeat }
            Assert-RequestFresh '按键'
            Send-KeyPress $spec $repeat
            # Say where the keystroke actually landed: a key that goes to the wrong
            # window otherwise looks like the application ignoring it.
            $foreground = [DshWin]::Foreground()
            return [ordered]@{
                acted = 'key'
                spec = $spec
                repeat = $repeat
                foreground = $foreground
                title = [DshWin]::WindowTitle($foreground)
            }
        }
        'cursor' { return [ordered]@{ x = [DshWin]::CursorX(); y = [DshWin]::CursorY() } }
        # 前台窗口是谁：只读一次 GetForegroundWindow，比枚举整个窗口表便宜（sequence 收尾用它
        # 判断「上一张那个窗口还在前台吗」，不在就退回整屏，S7）。
        'foreground' {
            $front = [DshWin]::Foreground()
            return [ordered]@{ handle = $front; title = [DshWin]::WindowTitle($front); process = (Get-ProcessNameForWindow $front) }
        }
        default { throw "unknown operation '$op'" }
    }
}

function Write-Response($payload) {
    $script:stdoutWriter.WriteLine((ConvertTo-Json -InputObject $payload -Compress -Depth 12))
}

# 版本与能力位随 ready 一起报（优化 9）：调用方不用再靠「某个字段缺席」去猜 helper 的新旧。
# 版本取自插件目录的 package.json，读不到就报空串，不影响启动。
$script:helperVersion = ''
try {
    $packageJson = Join-Path (Split-Path -Parent $PSScriptRoot) 'package.json'
    $script:helperVersion = [string](ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($packageJson))).version
} catch { $script:helperVersion = '' }
Write-Response ([ordered]@{
    ready = $true; platform = 'win32'; dpi = $dpiMode; pid = $PID
    version = $script:helperVersion
    features = @('skipUnchanged', 'cropChanged', 'notAfter', 'waitResume', 'guardAt', 'cursorBeforeDown')
})

# （0.30.22 起这里有过一次启动预热：对前台窗口中心 FromPoint 一次。实测无效——
#  Chromium 的命中失手是间歇性的，不是「建一次树就好」，已删。治法见 Get-HitAt 的就地重问。）

$script:pendingLine = $null
while ($true) {
    # 读下一行请求。有剪贴板恢复挂着时不能一直堵在读上：等到它到点还没有请求来，
    # 就先把剪贴板还了再继续等（同一个线程做，剪贴板要求 STA）。
    if ($null -eq $script:pendingLine) { $script:pendingLine = $script:stdinReader.ReadLineAsync() }
    if ($null -ne $script:clipRestore) {
        $idleMs = [int]($script:clipRestore.due - [DateTime]::UtcNow).TotalMilliseconds
        if ($idleMs -lt 0) { $idleMs = 0 }
        $arrived = $false
        try { $arrived = $script:pendingLine.Wait($idleMs) } catch { $arrived = $true }
        if (-not $arrived) { Complete-ClipboardRestore $true }
    }
    $line = $script:pendingLine.GetAwaiter().GetResult()
    $script:pendingLine = $null
    if ($null -eq $line) { Complete-ClipboardRestore $true; break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $id = $null
    try {
        $request = ConvertFrom-Json -InputObject $line
        $id = $request.id
        $result = Invoke-Request $request
        Write-Response ([ordered]@{ id = $id; ok = $true; result = $result })
    } catch {
        $message = $_.Exception.Message
        try { Write-Response ([ordered]@{ id = $id; ok = $false; error = [ordered]@{ message = $message; code = 'HELPER_ERROR' } }) } catch { }
    }
}

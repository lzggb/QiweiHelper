using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

class WeComWatcher
{
    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    static extern int GetWindowTextLength(IntPtr hWnd);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
    static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")]
    static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", EntryPoint = "GetWindowLong")]
    static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLong")]
    static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    const int GWLP_HWNDPARENT = -8;

    static IntPtr GetOwner(IntPtr hwnd)
    {
        if (IntPtr.Size == 8)
            return GetWindowLongPtr64(hwnd, GWLP_HWNDPARENT);
        else
            return new IntPtr(GetWindowLong32(hwnd, GWLP_HWNDPARENT));
    }

    static void SetOwner(IntPtr child, IntPtr owner)
    {
        if (IntPtr.Size == 8)
            SetWindowLongPtr64(child, GWLP_HWNDPARENT, owner);
        else
            SetWindowLong32(child, GWLP_HWNDPARENT, owner.ToInt32());
    }

    [StructLayout(LayoutKind.Sequential)]
    struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    struct WeComWindow
    {
        public IntPtr Hwnd;
        public uint Pid;
        public bool Minimized;
    }

    static readonly string[] WeComProcessNames = { "WXWork", "WeCom" };
    static IntPtr currentHwnd = IntPtr.Zero;
    static IntPtr sidebarHwnd = IntPtr.Zero;

    const int FAST_INTERVAL = 5;    // ms — lightweight rect + foreground check
    const int SLOW_EVERY = 200;      // do full window enumeration every N fast ticks (~1s)

    static void Main(string[] args)
    {
        if (args.Length > 0)
        {
            long hwndVal;
            if (long.TryParse(args[0], out hwndVal))
                sidebarHwnd = new IntPtr(hwndVal);
        }

        string lastOutput = "";
        List<WeComWindow> allWindows = new List<WeComWindow>();
        int tickCount = SLOW_EVERY; // force full enumeration on first iteration

        while (true)
        {
            try
            {
                tickCount++;
                // Force full scan when no window is tracked (e.g. WeCom just reopened)
                bool fullScan = tickCount >= SLOW_EVERY || currentHwnd == IntPtr.Zero;

                // Full scan: re-enumerate processes and windows
                if (fullScan)
                {
                    tickCount = 0;
                    allWindows = FindAllWeComWindows();
                }

                IntPtr fg = GetForegroundWindow();
                IntPtr bestHwnd = IntPtr.Zero;

                uint fgPid = 0;
                if (fg != IntPtr.Zero)
                    GetWindowThreadProcessId(fg, out fgPid);

                if (fullScan)
                {
                    // Full priority matching (same logic as before)

                    // Priority 1: foreground window IS a WeCom main window
                    foreach (WeComWindow w in allWindows)
                    {
                        if (w.Hwnd == fg) { bestHwnd = fg; break; }
                    }

                    // Priority 2: foreground belongs to a WeCom PID
                    if (bestHwnd == IntPtr.Zero && fgPid != 0)
                    {
                        foreach (WeComWindow w in allWindows)
                        {
                            if (w.Pid == fgPid && !w.Minimized)
                            {
                                bestHwnd = w.Hwnd;
                                break;
                            }
                        }
                    }

                    // Priority 3: keep current if still valid
                    if (bestHwnd == IntPtr.Zero && currentHwnd != IntPtr.Zero)
                    {
                        foreach (WeComWindow w in allWindows)
                        {
                            if (w.Hwnd == currentHwnd && !w.Minimized)
                            {
                                bestHwnd = currentHwnd;
                                break;
                            }
                        }
                    }

                    // Priority 4: any visible non-minimized WeCom window
                    if (bestHwnd == IntPtr.Zero)
                    {
                        foreach (WeComWindow w in allWindows)
                        {
                            if (!w.Minimized)
                            {
                                bestHwnd = w.Hwnd;
                                break;
                            }
                        }
                    }
                }
                else
                {
                    // Fast path: check if foreground switched to a different known WeCom window
                    if (fg != IntPtr.Zero && fg != currentHwnd && fg != sidebarHwnd)
                    {
                        foreach (WeComWindow w in allWindows)
                        {
                            if (w.Hwnd == fg) { bestHwnd = fg; break; }
                        }
                        // Also check if foreground belongs to a known WeCom PID
                        if (bestHwnd == IntPtr.Zero && fgPid != 0)
                        {
                            foreach (WeComWindow w in allWindows)
                            {
                                if (w.Pid == fgPid && !w.Minimized)
                                {
                                    bestHwnd = w.Hwnd;
                                    break;
                                }
                            }
                        }
                    }
                    // Otherwise reuse currentHwnd if still valid and visible
                    if (bestHwnd == IntPtr.Zero && currentHwnd != IntPtr.Zero
                        && IsWindow(currentHwnd) && IsWindowVisible(currentHwnd))
                        bestHwnd = currentHwnd;
                }

                if (bestHwnd != IntPtr.Zero)
                {
                    currentHwnd = bestHwnd;

                    // Keep owner relationship fresh every cycle
                    if (sidebarHwnd != IntPtr.Zero)
                    {
                        IntPtr curOwner = GetOwner(sidebarHwnd);
                        if (curOwner != bestHwnd)
                            SetOwner(sidebarHwnd, bestHwnd);
                    }

                    bool minimized = IsIconic(bestHwnd);
                    bool isForeground = (fg == bestHwnd || fgPid == GetPidForHwnd(bestHwnd, allWindows));

                    // Also treat sidebar being foreground as "foreground"
                    if (!isForeground && sidebarHwnd != IntPtr.Zero && fg == sidebarHwnd)
                        isForeground = true;

                    int x = 0, y = 0, width = 0, height = 0;
                    if (!minimized)
                    {
                        RECT rect;
                        if (GetWindowRect(bestHwnd, out rect))
                        {
                            x = rect.Left;
                            y = rect.Top;
                            width = rect.Right - rect.Left;
                            height = rect.Bottom - rect.Top;
                        }
                    }

                    string output = string.Format("{0},{1},{2},{3},{4},{5}",
                        x, y, width, height,
                        minimized ? "1" : "0",
                        isForeground ? "1" : "0");

                    if (output != lastOutput)
                    {
                        Console.WriteLine(output);
                        Console.Out.Flush();
                        lastOutput = output;
                    }
                }
                else
                {
                    currentHwnd = IntPtr.Zero;
                    if (lastOutput != "HIDDEN")
                    {
                        Console.WriteLine("HIDDEN");
                        Console.Out.Flush();
                        lastOutput = "HIDDEN";
                    }
                }
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex.Message);
                currentHwnd = IntPtr.Zero;
            }

            // When no window tracked, sleep longer to avoid busy-looping full scans
            Thread.Sleep(currentHwnd == IntPtr.Zero ? 200 : FAST_INTERVAL);
        }
    }

    static uint GetPidForHwnd(IntPtr hwnd, List<WeComWindow> windows)
    {
        foreach (WeComWindow w in windows)
        {
            if (w.Hwnd == hwnd) return w.Pid;
        }
        return 0;
    }

    static List<WeComWindow> FindAllWeComWindows()
    {
        HashSet<uint> wecomPids = new HashSet<uint>();
        HashSet<IntPtr> mainHandles = new HashSet<IntPtr>();
        foreach (var name in WeComProcessNames)
        {
            Process[] processes = Process.GetProcessesByName(name);
            try
            {
                foreach (Process p in processes)
                {
                    wecomPids.Add((uint)p.Id);
                    if (p.MainWindowHandle != IntPtr.Zero)
                        mainHandles.Add(p.MainWindowHandle);
                }
            }
            finally
            {
                foreach (Process p in processes)
                    p.Dispose();
            }
        }

        List<WeComWindow> result = new List<WeComWindow>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (!wecomPids.Contains(pid)) return true;
            if (!IsWindowVisible(hWnd)) return true;

            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            if (w < 400 || h < 400) return true;

            int tlen = GetWindowTextLength(hWnd);
            if (tlen <= 0) return true;

            WeComWindow win;
            win.Hwnd = hWnd;
            win.Pid = pid;
            win.Minimized = IsIconic(hWnd);
            result.Add(win);

            return true;
        }, IntPtr.Zero);

        foreach (IntPtr mh in mainHandles)
        {
            bool alreadyAdded = false;
            foreach (WeComWindow w in result)
            {
                if (w.Hwnd == mh) { alreadyAdded = true; break; }
            }
            if (!alreadyAdded && IsWindow(mh))
            {
                bool isMinimized = IsIconic(mh);
                if (!isMinimized)
                {
                    RECT rect;
                    if (GetWindowRect(mh, out rect))
                    {
                        int mw = rect.Right - rect.Left;
                        int mh2 = rect.Bottom - rect.Top;
                        if (mw < 400 || mh2 < 400) continue;
                    }
                }
                uint pid;
                GetWindowThreadProcessId(mh, out pid);
                WeComWindow win;
                win.Hwnd = mh;
                win.Pid = pid;
                win.Minimized = isMinimized;
                result.Add(win);
            }
        }

        return result;
    }
}

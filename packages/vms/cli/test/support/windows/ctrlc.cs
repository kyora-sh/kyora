// presses Ctrl-C in the console of a process
using System; using System.Runtime.InteropServices; using System.Threading;
static class CtrlC {
  [DllImport("kernel32")] static extern bool FreeConsole();
  [DllImport("kernel32", SetLastError = true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint what, uint group);
  static int Main(string[] args) {
    FreeConsole();
    if (!AttachConsole(uint.Parse(args[0]))) return Marshal.GetLastWin32Error();
    SetConsoleCtrlHandler(IntPtr.Zero, true);
    if (!GenerateConsoleCtrlEvent(0, 0)) return Marshal.GetLastWin32Error();
    Thread.Sleep(100); return 0;
  }
}

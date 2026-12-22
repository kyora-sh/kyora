// stands for a shell script on Windows: name.exe runs the script `name` beside it
using System; using System.Diagnostics; using System.IO; using System.Text;
static class Shim {
  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '\n', '"' }) < 0) return a;
    var s = new StringBuilder("\""); int slashes = 0;
    foreach (char c in a) {
      if (c == '\\') { slashes++; continue; }
      s.Append('\\', c == '"' ? slashes * 2 + 1 : slashes); slashes = 0; s.Append(c);
    }
    return s.Append('\\', slashes * 2).Append('"').ToString();
  }
  static int Main(string[] args) {
    string self = Process.GetCurrentProcess().MainModule.FileName, script = self.Substring(0, self.Length - 4), first;
    using (var r = new StreamReader(script)) first = r.ReadLine() ?? "";
    string line = Quote(script); foreach (string a in args) line += " " + Quote(a);
    var start = new ProcessStartInfo(@"C:\Program Files\Git\usr\bin\" + (first.Contains("bash") ? "bash.exe" : "sh.exe"), line) { UseShellExecute = false };
    using (var p = Process.Start(start)) { p.WaitForExit(); return p.ExitCode; }
  }
}

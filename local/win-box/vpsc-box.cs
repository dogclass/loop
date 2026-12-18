// vpsc-box：以低权限账户 vpsc-runner 拉起一个程序，输入输出接回调用方；
// 放进 Job Object（本程序一退出整棵树结束）；在 WinSta0 下使用独立桌面。
// 用法：vpsc-box.exe [--cwd DIR] [--env K=V]... [--cmd] -- 程序 参数...
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

static class Box {
  const string User = "vpsc-runner";

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
  [StructLayout(LayoutKind.Sequential)]
  struct BASIC_LIMIT {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern bool CreateProcessWithLogonW(string user, string domain, string password, int logonFlags, string app,
    StringBuilder cmd, int flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, int flags,
    IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out SafeFileHandle r, out SafeFileHandle w, ref SECURITY_ATTRIBUTES sa, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(SafeHandle h, int mask, int flags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr sa, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXT_LIMIT info, int len);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int cls, ref uint info, int len);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr proc, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr mode, int flags, uint access, ref SECURITY_ATTRIBUTES sa);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, int rev, out IntPtr sd, IntPtr size);

  [DllImport("user32.dll", SetLastError = true)]
  static extern bool GetUserObjectSecurity(IntPtr h, ref int si, byte[] sd, int len, out int need);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool SetUserObjectSecurity(IntPtr h, ref int si, byte[] sd);
  static void GrantWinsta(IntPtr h, SecurityIdentifier who, int mask) {
    int si = 4 /* DACL_SECURITY_INFORMATION */, need;
    GetUserObjectSecurity(h, ref si, null, 0, out need);
    var buf = new byte[need];
    if (!GetUserObjectSecurity(h, ref si, buf, need, out need)) Fail("读窗口站权限失败 " + Err());
    var sd = new System.Security.AccessControl.RawSecurityDescriptor(buf, 0);
    for (int k = sd.DiscretionaryAcl.Count - 1; k >= 0; k--) {
      var ace = sd.DiscretionaryAcl[k] as System.Security.AccessControl.CommonAce;
      if (ace == null || ace.SecurityIdentifier != who) continue;
      if (ace.AccessMask == mask) return;
      sd.DiscretionaryAcl.RemoveAce(k);
    }
    sd.DiscretionaryAcl.InsertAce(sd.DiscretionaryAcl.Count,
      new System.Security.AccessControl.CommonAce(System.Security.AccessControl.AceFlags.None, System.Security.AccessControl.AceQualifier.AccessAllowed, mask, who, false, null));
    var outb = new byte[sd.BinaryLength]; sd.GetBinaryForm(outb, 0);
    if (!SetUserObjectSecurity(h, ref si, outb)) Fail("改窗口站权限失败 " + Err());
  }
  static void Fail(string msg) { Console.Error.WriteLine("vpsc-box: " + msg); Environment.Exit(126); }
  static string Err() { int code = Marshal.GetLastWin32Error(); return new Win32Exception(code).Message + " (" + code + ")"; }

  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
    var sb = new StringBuilder("\"");
    for (int i = 0; i < a.Length; i++) {
      int bs = 0;
      while (i < a.Length && a[i] == '\\') { bs++; i++; }
      if (i == a.Length) { sb.Append('\\', bs * 2); break; }
      if (a[i] == '"') sb.Append('\\', bs * 2 + 1).Append('"');
      else sb.Append('\\', bs).Append(a[i]);
    }
    return sb.Append('"').ToString();
  }

  static SECURITY_ATTRIBUTES Sa(string sddl, bool inherit) {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = inherit };
    if (sddl != null && !ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sa.lpSecurityDescriptor, IntPtr.Zero)) Fail("安全描述无效 " + Err());
    return sa;
  }

  static void Pump(Stream from, Stream to, bool closeTo) {
    var t = new Thread(delegate() {
      var buf = new byte[65536]; int n;
      try { while ((n = from.Read(buf, 0, buf.Length)) > 0) { to.Write(buf, 0, n); to.Flush(); } } catch { }
      if (closeTo) try { to.Close(); } catch { }
    }) { IsBackground = true };
    t.Start();
    if (!closeTo) pumps.Add(t);
  }
  static readonly List<Thread> pumps = new List<Thread>();

  // CreateProcessWithLogonW 的命令行上限 1024 字符（12-02 实测 Claude 单报 87），执行者参数里带整段提示词。
  // 所以分两段：以新账户先起本程序的副本（命令行只有 --inner），完整命令经环境变量交给它，由它用 CreateProcessW（上限 32767）
  // 起执行者。副本和执行者都在同一作业对象、同一独立桌面里。副本放在 box-bin，新账户只可读和执行，不能改。
  static string EnsureInner(string sid) {
    string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
    byte[] bytes = File.ReadAllBytes(self);
    string hash;
    using (var sha = SHA256.Create()) hash = BitConverter.ToString(sha.ComputeHash(bytes), 0, 8).Replace("-", "").ToLowerInvariant();
    string dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "box-bin");
    string path = Path.Combine(dir, "vpsc-box-" + hash + ".exe");
    if (File.Exists(path)) return path;
    Directory.CreateDirectory(dir);
    var acl = Directory.GetAccessControl(dir);
    acl.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(new SecurityIdentifier(sid),
      System.Security.AccessControl.FileSystemRights.ReadAndExecute,
      System.Security.AccessControl.InheritanceFlags.ContainerInherit | System.Security.AccessControl.InheritanceFlags.ObjectInherit,
      System.Security.AccessControl.PropagationFlags.None, System.Security.AccessControl.AccessControlType.Allow));
    Directory.SetAccessControl(dir, acl);
    string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
    File.WriteAllBytes(tmp, bytes);
    try { File.Move(tmp, path); }
    catch { File.Delete(tmp); if (!File.Exists(path)) throw; }
    return path;
  }
  // 单独发布的插件：在 vpsc-runner 身份之上再建一次性 AppContainer。
  // 不授予互联网或局域网能力。只给本次副本 RX，出网请求交给控制面检查。
  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFOEX { public STARTUPINFO Info; public IntPtr Attributes; }
  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_CAPABILITIES { public IntPtr Sid, Capabilities; public uint Count, Reserved; }
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr caps, uint count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern int DeleteAppContainerProfile(string name);
  [DllImport("advapi32.dll")]
  static extern IntPtr FreeSid(IntPtr sid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr prev, IntPtr saved);
  [DllImport("kernel32.dll")]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, int flags,
    IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);

  static string GrantPlugin(string dir, string runner) {
    string root = Path.GetFullPath(dir);
    if (!string.Equals(Path.GetDirectoryName(root), AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
        !Path.GetFileName(root).StartsWith(".plugin-", StringComparison.Ordinal) || (File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
      Fail("插件副本目录不对");
    string name = "Vpsc.Plugin." + Guid.NewGuid().ToString("N");
    IntPtr sid;
    if (DeriveAppContainerSidFromAppContainerName(name, out sid) != 0) Fail("无法获取插件隔离身份");
    try {
      var acl = Directory.GetAccessControl(root);
      foreach (var who in new[] { new SecurityIdentifier(runner), new SecurityIdentifier(sid) })
        acl.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(who,
          System.Security.AccessControl.FileSystemRights.ReadAndExecute,
          System.Security.AccessControl.InheritanceFlags.ContainerInherit | System.Security.AccessControl.InheritanceFlags.ObjectInherit,
          System.Security.AccessControl.PropagationFlags.None, System.Security.AccessControl.AccessControlType.Allow));
      Directory.SetAccessControl(root, acl);
    } finally { FreeSid(sid); }
    return name;
  }

  static int Plugin(string name, string app, StringBuilder line, STARTUPINFO si, uint timeoutMs) {
    IntPtr sid;
    if (CreateAppContainerProfile(name, name, name, IntPtr.Zero, 0, out sid) != 0) return 126;
    IntPtr size = IntPtr.Zero, list = IntPtr.Zero, caps = IntPtr.Zero;
    bool initialized = false;
    try {
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      if (size == IntPtr.Zero) return 126;
      list = Marshal.AllocHGlobal(size);
      initialized = InitializeProcThreadAttributeList(list, 1, 0, ref size);
      if (!initialized) return 126;
      int n = Marshal.SizeOf(typeof(SECURITY_CAPABILITIES));
      caps = Marshal.AllocHGlobal(n);
      Marshal.StructureToPtr(new SECURITY_CAPABILITIES { Sid = sid }, caps, false);
      if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x20009), caps, new IntPtr(n), IntPtr.Zero, IntPtr.Zero)) return 126;
      si.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      var ex = new STARTUPINFOEX { Info = si, Attributes = list };
      PROCESS_INFORMATION pi;
      // 与 Linux 一致，插件可按相对路径读取包内资源。
      if (!CreateProcessW(app, line, IntPtr.Zero, IntPtr.Zero, true, 0x80000 /* EXTENDED_STARTUPINFO_PRESENT */,
          IntPtr.Zero, Path.Combine(Environment.CurrentDirectory, "code"), ref ex, out pi)) return 126;
      try {
        // 先在低权限账户内结束插件，再清理该账户下的一次性配置。外层仍有整棵树的硬时限。
        uint code, wait = WaitForSingleObject(pi.hProcess, timeoutMs);
        if (wait == 258 /* WAIT_TIMEOUT */) {
          TerminateProcess(pi.hProcess, 124);
          WaitForSingleObject(pi.hProcess, 3000);
          return 124;
        }
        if (wait != 0 || !GetExitCodeProcess(pi.hProcess, out code)) return 126;
        return (int)code;
      } finally { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
    } finally {
      if (initialized) DeleteProcThreadAttributeList(list);
      Marshal.FreeHGlobal(list); Marshal.FreeHGlobal(caps);
      FreeSid(sid);
      DeleteAppContainerProfile(name);
    }
  }

  static int Inner(string plugin = null, uint timeoutMs = 0) {
    string app = Environment.GetEnvironmentVariable("VPSC_BOX_APP"), line = Environment.GetEnvironmentVariable("VPSC_BOX_CMD");
    Environment.SetEnvironmentVariable("VPSC_BOX_APP", null);
    Environment.SetEnvironmentVariable("VPSC_BOX_CMD", null);
    if (string.IsNullOrEmpty(app) || string.IsNullOrEmpty(line)) Fail("缺少要运行的程序");
    var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), dwFlags = 0x101 /* USESTDHANDLES|USESHOWWINDOW */, wShowWindow = 0,
      hStdInput = GetStdHandle(-10), hStdOutput = GetStdHandle(-11), hStdError = GetStdHandle(-12) };
    if (plugin != null) return Plugin(plugin, app, new StringBuilder(line, line.Length + 1), si, timeoutMs);
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(app, new StringBuilder(line, line.Length + 1), IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref si, out pi))
      Fail("启动执行者失败 " + Err());
    if (WaitForSingleObject(pi.hProcess, 0xFFFFFFFF) != 0) Fail("等待执行者失败 " + Err());
    uint code; if (!GetExitCodeProcess(pi.hProcess, out code)) Fail("读取执行者退出码失败 " + Err());
    return (int)code;
  }

  // 只交接反重力这一项 Generic 凭据。保留已有条目的持久性、用户名等元数据。
  [StructLayout(LayoutKind.Sequential)]
  struct Credential {
    public uint Flags, Type;
    public IntPtr TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes, TargetAlias, UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  static extern bool CredReadW(string target, uint type, uint flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  static extern bool CredWriteW(ref Credential cred, uint flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr ptr);
  static int Antigravity(bool write) {
    IntPtr ptr;
    if (!CredReadW("gemini:antigravity", 1, 0, out ptr)) {
      // 以低权限账户读它自己的凭据库时，没有条目（ERROR_NOT_FOUND）是正常情况，交给调用方改读令牌文件。
      if (!write && Marshal.GetLastWin32Error() == 1168) return 3;
      Fail("反重力凭据不可读");
    }
    try {
      var cred = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
      if (!write) {
        var bytes = new byte[cred.CredentialBlobSize];
        Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
        Console.OpenStandardOutput().Write(bytes, 0, bytes.Length);
      } else {
        using (var input = Console.OpenStandardInput())
        using (var data = new MemoryStream()) {
          var block = new byte[2560]; int count;
          while ((count = input.Read(block, 0, block.Length)) > 0) {
            if (data.Length + count > 2560) Fail("凭据过长");
            data.Write(block, 0, count);
          }
          if (data.Length == 0) Fail("凭据为空");
          var bytes = data.ToArray();
          var handle = GCHandle.Alloc(bytes, GCHandleType.Pinned);
          try {
            cred.CredentialBlob = handle.AddrOfPinnedObject();
            cred.CredentialBlobSize = (uint)bytes.Length;
            if (!CredWriteW(ref cred, 0)) Fail("反重力凭据写回失败");
          } finally { handle.Free(); Array.Clear(bytes, 0, bytes.Length); }
        }
      }
    } finally { CredFree(ptr); }
    return 0;
  }
  // 本人身份的执行者也可能先退出、留下孙进程。先把助手自己放进作业，再启动执行者，
  // 消除启动与纳入作业之间的窗口。句柄不可继承，助手退出会终止作业中的其余进程。
  static int OwnerJob(string app, StringBuilder cmd, string cwd) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    var lim = new EXT_LIMIT();
    lim.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(typeof(EXT_LIMIT)))
        || !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
      Fail("无法建立执行者作业 " + Err());
    var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), dwFlags = 0x101,
      hStdInput = GetStdHandle(-10), hStdOutput = GetStdHandle(-11), hStdError = GetStdHandle(-12) };
    PROCESS_INFORMATION pi;
    if (!CreateProcessW(app, cmd, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, cwd, ref si, out pi)) Fail("启动执行者失败 " + Err());
    if (WaitForSingleObject(pi.hProcess, 0xFFFFFFFF) != 0) Fail("等待执行者失败 " + Err());
    uint code; if (!GetExitCodeProcess(pi.hProcess, out code)) Fail("读取退出码失败 " + Err());
    return (int)code;
  }
  static int Main(string[] argv) {
    try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
    // 节点进程崩溃也应关闭助手的作业句柄，下一次启动才能清扫临时家目录。
    string parentId = Environment.GetEnvironmentVariable("VPSC_BOX_PARENT");
    Environment.SetEnvironmentVariable("VPSC_BOX_PARENT", null);
    if (parentId != null) {
      var parent = System.Diagnostics.Process.GetProcessById(int.Parse(parentId));
      var watcher = new Thread(delegate() { parent.WaitForExit(); Environment.Exit(125); });
      watcher.IsBackground = true;
      watcher.Start();
    }
    if (argv.Length == 1 && argv[0] == "--inner") return Inner();
    if (argv.Length == 3 && argv[0] == "--inner-plugin") return Inner(argv[1], uint.Parse(argv[2]));
    if (argv.Length == 1 && argv[0] == "agy-read") return Antigravity(false);
    if (argv.Length == 1 && argv[0] == "agy-write") return Antigravity(true);
    string cwd = Environment.CurrentDirectory;
    bool rawCmd = false, ownerJob = false;
    uint pluginMs = 0;
    var envSet = new List<string>(); int i = 0;
    for (; i < argv.Length && argv[i] != "--"; i++) {
      if (argv[i] == "--cwd") cwd = argv[++i];
      else if (argv[i] == "--env") envSet.Add(argv[++i]);
      else if (argv[i] == "--owner-job") ownerJob = true;
      else if (argv[i] == "--plugin") {
        if (!uint.TryParse(argv[++i], out pluginMs) || pluginMs == 0) Fail("插件时限无效");
      }
      else if (argv[i] == "--cmd") rawCmd = true;
      else Fail("未知助手参数");
    }
    if (++i >= argv.Length) Fail("缺少要运行的程序");
    var cmd = new StringBuilder();
    for (int k = i; k < argv.Length; k++) {
      // cmd.exe /d /s /c 的最后一项由平台层按 cmd 规则包好引号。
      cmd.Append(k > i ? " " : "").Append(rawCmd && k == argv.Length - 1 ? argv[k] : Quote(argv[k]));
    }
    if (cmd.Length > 32000) Fail("命令行过长");

    if (pluginMs > 0 && (ownerJob || rawCmd || envSet.Count != 0)) Fail("插件隔离参数不对");
    if (ownerJob) return OwnerJob(argv[i], cmd, cwd);

    // 密码：设置脚本用 DPAPI（本人账户）加密存放
    string keyFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runner.key");
    string password;
    try { password = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(keyFile), null, DataProtectionScope.CurrentUser)); }
    catch (Exception e) { Fail("读不到低权限账户密码（先运行设置）：" + e.Message); return 126; }

    string sid = ((SecurityIdentifier)new NTAccount(Environment.MachineName, User).Translate(typeof(SecurityIdentifier))).Value;
    string profile = Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + sid, "ProfileImagePath", null) as string;
    if (string.IsNullOrEmpty(profile)) Fail("低权限账户还没有用户目录（先运行设置）");
    string me = WindowsIdentity.GetCurrent().User.Value;

    // 环境：调用方的变量，用户目录相关的换成低权限账户的，再叠加 --env
    var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables()) env[(string)e.Key] = (string)e.Value;
    env["USERPROFILE"] = env["HOME"] = profile; env["USERNAME"] = User; env["HOMEDRIVE"] = profile.Substring(0, 2); env["HOMEPATH"] = profile.Substring(2);
    env["APPDATA"] = Path.Combine(profile, @"AppData\Roaming"); env["LOCALAPPDATA"] = Path.Combine(profile, @"AppData\Local");
    env["TEMP"] = env["TMP"] = Path.Combine(profile, @"AppData\Local\Temp");
    foreach (var kv in envSet) { int eq = kv.IndexOf('='); if (eq <= 0) Fail("--env 格式应为 K=V"); env[kv.Substring(0, eq)] = kv.Substring(eq + 1); }
    string inner;
    try { inner = EnsureInner(sid); } catch (Exception e) { Fail("准备助手副本失败：" + e.Message); return 126; }
    env["VPSC_BOX_APP"] = argv[i]; env["VPSC_BOX_CMD"] = cmd.ToString();
    var block = new StringBuilder();
    foreach (var kv in env) block.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
    block.Append('\0');
    IntPtr envPtr = Marshal.StringToHGlobalUni(block.ToString());

    // 独立桌面：同一桌面上别的账户的进程能给本人窗口发按键。普通用户建不了窗口站（12-01 实测拒绝访问），
    // 剪贴板靠作业对象的界面限制挡（见下）
    string desktop;
    {
      string sddl = "D:(A;;0xf01ff;;;" + sid + ")(A;;0xf01ff;;;" + me + ")(A;;0xf01ff;;;SY)"; // 桌面要写具体权限，GA 不映射（12-01 实测）
      string name = "vpsc-box-" + System.Diagnostics.Process.GetCurrentProcess().Id;
      var sa = Sa(sddl, false);
      IntPtr hd = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000 /* GENERIC_ALL */, ref sa);
      if (hd == IntPtr.Zero) Fail("建桌面失败 " + Err());
      desktop = @"WinSta0\" + name;
      // 新账户要能进 WinSta0，否则 user32 初始化失败（0xC0000142）。给枚举桌面 / 读属性 / 全局原子 / EXITWINDOWS（缺它 user32 初始化失败，真注销被作业界面限制挡），不给剪贴板、截屏、建桌面（12-01 逐位试出 0x20063）。
      // WinSta0 随登录会话重建，ACE 不删（多个单并发时删了会打断别的单）
      GrantWinsta(GetProcessWindowStation(), new SecurityIdentifier(sid), 0x20063);
    }

    var psa = Sa(null, true);
    SafeFileHandle inR, inW, outR, outW, errR, errW;
    bool ok = CreatePipe(out inR, out inW, ref psa, 0);
    ok &= CreatePipe(out outR, out outW, ref psa, 0);
    ok &= CreatePipe(out errR, out errW, ref psa, 0);
    if (!ok) Fail("建管道失败 " + Err());
    if (!SetHandleInformation(inW, 1, 0) || !SetHandleInformation(outR, 1, 0) || !SetHandleInformation(errR, 1, 0))
      Fail("设置管道继承失败 " + Err());

    var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), lpDesktop = desktop, dwFlags = 0x101 /* USESTDHANDLES|USESHOWWINDOW */,
      wShowWindow = 0, hStdInput = inR.DangerousGetHandle(), hStdOutput = outW.DangerousGetHandle(), hStdError = errW.DangerousGetHandle() };
    PROCESS_INFORMATION pi;
    // LOGON_WITH_PROFILE=1；CREATE_SUSPENDED=4 | CREATE_UNICODE_ENVIRONMENT=0x400
    var innerCmd = new StringBuilder(Quote(inner) + (pluginMs > 0 ? " --inner-plugin " + GrantPlugin(cwd, sid) + " " + pluginMs : " --inner"));
    if (!CreateProcessWithLogonW(User, ".", password, 1, inner, innerCmd, 0x4 | 0x400, envPtr, cwd, ref si, out pi)) Fail("以低权限账户启动失败 " + Err());

    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    var lim = new EXT_LIMIT(); lim.Basic.LimitFlags = 0x2000 | 0x400; // KILL_ON_JOB_CLOSE | DIE_ON_UNHANDLED_EXCEPTION
    // 界面限制：作业外的窗口句柄、读写剪贴板、系统参数、显示设置、全局原子、切换桌面、注销关机，全部不许
    uint ui = 0xFF;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(typeof(EXT_LIMIT)))
        || !SetInformationJobObject(job, 4, ref ui, 4) || !AssignProcessToJobObject(job, pi.hProcess)) {
      string why = Err(); TerminateProcess(pi.hProcess, 1); Fail("放进作业对象失败 " + why);
    }
    if (ResumeThread(pi.hThread) == uint.MaxValue) Fail("恢复子进程失败 " + Err());
    inR.Close(); outW.Close(); errW.Close();

    Pump(Console.OpenStandardInput(), new FileStream(inW, FileAccess.Write, 1, false), true);
    Pump(new FileStream(outR, FileAccess.Read, 1, false), Console.OpenStandardOutput(), false);
    Pump(new FileStream(errR, FileAccess.Read, 1, false), Console.OpenStandardError(), false);

    if (WaitForSingleObject(pi.hProcess, 0xFFFFFFFF) != 0) Fail("等待子进程失败 " + Err());
    uint code; if (!GetExitCodeProcess(pi.hProcess, out code)) Fail("读取退出码失败 " + Err());
    // 主进程退出后结束它留下的子孙进程，管道才会关
    if (!TerminateJobObject(job, 1)) Fail("结束作业失败 " + Err());
    foreach (var t in pumps) t.Join();
    return (int)code;
  }
}

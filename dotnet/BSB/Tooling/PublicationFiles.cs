using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace BSB.Tooling;

internal static class PublicationFiles
{
    internal const int Limit = 1_000_000;

    internal static SafeFileHandle Open(string cwd, string path)
    {
        var root = Path.GetFullPath(cwd);
        if (Path.IsPathRooted(path) || path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Contains(".."))
            throw new ArgumentException("Documentation must stay within the project");
        var fullPath = Path.GetFullPath(path, root);
        var relative = Path.GetRelativePath(root, fullPath);
        CheckContainment(relative);
        if (!File.Exists(fullPath)) throw new ArgumentException($"Public Registry publishing requires documentation; missing {path}");

        SafeFileHandle handle;
        if (OperatingSystem.IsLinux() && RuntimeInformation.ProcessArchitecture is Architecture.X64 or Architecture.X86)
        {
            // Linux x86 UAPI constants; other architectures use the checked-handle
            // fallback below rather than assuming these ABI values are portable.
            const int noFollow = 0x20000, directory = 0x10000, closeOnExec = 0x80000, nonBlock = 0x800;
            using var rootHandle = NativeHandle(NativeOpen(root, noFollow | directory | closeOnExec));
            SafeFileHandle parent = rootHandle;
            try
            {
                var parts = relative.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
                for (var index = 0; index < parts.Length; index++)
                {
                    var next = NativeHandle(OpenAt(parent, parts[index], noFollow | closeOnExec | nonBlock | (index + 1 < parts.Length ? directory : 0)));
                    if (!ReferenceEquals(parent, rootHandle)) parent.Dispose();
                    parent = next;
                }
                if (ReferenceEquals(parent, rootHandle)) throw new ArgumentException("Documentation must be a regular file");
                handle = parent;
            }
            catch
            {
                if (!ReferenceEquals(parent, rootHandle)) parent.Dispose();
                throw;
            }
        }
        else
        {
            CheckComponents(root, relative);
            handle = OperatingSystem.IsWindows()
                ? CreateFile(fullPath, 0x80000000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)
                : File.OpenHandle(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            try
            {
                if (handle.IsInvalid) throw new IOException("Cannot open documentation", new Win32Exception(Marshal.GetLastPInvokeError()));
                CheckComponents(root, relative);
                // Verify the actual opened handle's path where the OS exposes it.
                if (OperatingSystem.IsWindows())
                {
                    var buffer = new StringBuilder(32768);
                    var size = FinalPath(handle, buffer, (uint)buffer.Capacity, 0);
                    if (size == 0 || size >= buffer.Capacity) throw new IOException("Cannot resolve documentation handle");
                    var openedPath = buffer.ToString();
                    if (openedPath.StartsWith(@"\\?\UNC\", StringComparison.Ordinal)) openedPath = @"\\" + openedPath[8..];
                    else if (openedPath.StartsWith(@"\\?\", StringComparison.Ordinal)) openedPath = openedPath[4..];
                    CheckContainment(Path.GetRelativePath(root, openedPath));
                }
                else if (OperatingSystem.IsLinux())
                {
                    var target = File.ResolveLinkTarget($"/proc/self/fd/{handle.DangerousGetHandle().ToInt64()}", true)
                        ?? throw new IOException("Cannot resolve documentation handle");
                    CheckContainment(Path.GetRelativePath(root, target.FullName));
                }
                // Other OSes only have component revalidation and a pinned handle;
                // these do not completely exclude concurrent ancestor/ABA races.
            }
            catch { handle.Dispose(); throw; }
        }
        try
        {
            if ((File.GetAttributes(handle) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                throw new ArgumentException("Documentation must be a regular file without links");
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }

    internal static async Task<string> Read(SafeFileHandle handle)
    {
        // Read directly from the validated handle without stream read-ahead or
        // a length stat. The sentinel byte detects concurrent growth.
        var bytes = new byte[Limit + 1];
        var total = 0;
        while (total < bytes.Length)
        {
            var count = await RandomAccess.ReadAsync(handle, bytes.AsMemory(total), total);
            if (count == 0) break;
            total += count;
        }
        if (total > Limit) throw new ArgumentException("Documentation exceeds 1,000,000 UTF-8 bytes");
        var content = new UTF8Encoding(false, true).GetString(bytes, 0, total);
        if (string.IsNullOrWhiteSpace(content)) throw new ArgumentException("Documentation must not be empty");
        return content;
    }

    private static void CheckContainment(string relative)
    {
        if (relative == ".." || relative.StartsWith(".." + Path.DirectorySeparatorChar) || Path.IsPathRooted(relative))
            throw new ArgumentException("Documentation must stay within the project");
    }

    private static void CheckComponents(string root, string relative)
    {
        var component = root;
        foreach (var segment in relative.Split(Path.DirectorySeparatorChar))
        {
            component = Path.Combine(component, segment);
            if ((File.GetAttributes(component) & FileAttributes.ReparsePoint) != 0)
                throw new ArgumentException("Documentation links are not allowed");
        }
    }

    private static SafeFileHandle NativeHandle(int fd) => fd < 0
        ? throw new ArgumentException("Cannot open documentation without following links", new Win32Exception(Marshal.GetLastPInvokeError()))
        : new SafeFileHandle((IntPtr)fd, true);

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int NativeOpen([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
    [DllImport("libc", EntryPoint = "openat", SetLastError = true)]
    private static extern int OpenAt(SafeFileHandle parent, [MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);
    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint FinalPath(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
}

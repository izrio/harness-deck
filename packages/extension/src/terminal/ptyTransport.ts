/**
 * 跨平台真 PTY 传输层（参考 Kettu `terminal-host` 的 `pty-loader` + `shell` + `windows-kill` 架构）：
 * 1. 优先加载宿主环境 / VS Code 自带的高性能原生 `node-pty`（Windows ConPTY / Unix forkpty，ABI 完全匹配）；
 * 2. Windows 无 `node-pty` 时（如 JetBrains Sidecar / Electron 桌面端），使用系统内置 .NET `csc.exe` 一次性编译并缓存
 *    零外部依赖的原生 Windows ConPTY 桥接程序（调用 `kernel32.dll` `CreatePseudoConsole` / `ResizePseudoConsole`）；
 * 3. Linux / WSL2 / macOS 无 `node-pty` 时，使用增强版 Python3 PTY 桥接（开启 `IUTF8` 与 `VERASE=\x7f`，确保中英文退格准确）；
 * 4. 极端环境退化到纯管道模式时，内置行编辑缓冲（退格 `\x7f`/`\x08`、Ctrl+U、Ctrl+W、Ctrl+C 与 `\r\n` 规范化），
 *    杜绝任何环境下出现「输入后按退格键无法删除字符」的问题。
 */
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { access, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { HaloDaemonClient } from '../daemon/DaemonClient.ts';

const execFileAsync = promisify(execFile);

export type PtyProviderKind = 'halo-daemon' | 'node-pty' | 'conpty-bridge' | 'python-pty' | 'pipe-fallback';

let activeDaemonPtyClient: HaloDaemonClient | undefined;

/** Register or clear the persistent Rust `halo-daemon` client for native PTY allocation. */
export function registerDaemonPtyClient(client: HaloDaemonClient | undefined): void {
  activeDaemonPtyClient = client;
}

export interface PtyHandle {
  readonly pid: number;
  readonly usesPty: boolean;
  readonly provider: PtyProviderKind;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (exitCode: number) => void): void;
  onError(listener: (error: Error) => void): void;
}

export interface ShellSpec {
  readonly file: string;
  readonly args: readonly string[];
}

export interface SpawnPtyOptions {
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly env: NodeJS.ProcessEnv;
  readonly appRoot?: string;
  readonly storageRoot?: string;
  readonly log?: (line: string) => void;
  /** 仅测试用：强制指定传输层（如测试 pipe-fallback 行编辑行为）。 */
  readonly forceProvider?: PtyProviderKind;
}

interface NodePtyDisposable {
  dispose(): void;
}

interface NodePtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): NodePtyDisposable;
  onExit(listener: (event: { readonly exitCode: number; readonly signal?: number }) => void): NodePtyDisposable;
  _agent?: { _getConsoleProcessList?: () => Promise<number[]> };
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      readonly name: string;
      readonly cols: number;
      readonly rows: number;
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly useConpty?: boolean;
    },
  ): NodePtyProcess;
}

/**
 * 增强版 Python3 PTY 桥接脚本：
 * - 显式设置 `VERASE = 0x7f` 与 `IUTF8`，确保英文与中文 UTF-8 字符退格精确删除；
 * - 写操作全部循环写完（避免大块粘贴或高频输出发生短写丢失字节）；
 * - 子进程退出后排空 PTY 缓冲尾包再退出，不吞掉最后一行输出；
 * - FD 3 作为独立尺寸控制通道（`cols,rows\n` -> `TIOCSWINSZ`）。
 */
const PYTHON_PTY_BRIDGE = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios
shell = sys.argv[1]
cols = int(sys.argv[2])
rows = int(sys.argv[3])
shell_args = sys.argv[4:]
def write_all(fd, data):
    view = memoryview(data)
    total = 0
    length = len(view)
    while total < length:
        try:
            n = os.write(fd, view[total:])
            if n <= 0:
                break
            total += n
        except OSError as e:
            if e.errno == errno.EINTR:
                continue
            raise
pid, master = pty.fork()
if pid == 0:
    os.environ.setdefault("TERM", "xterm-256color")
    os.environ.setdefault("COLORTERM", "truecolor")
    try:
        attrs = termios.tcgetattr(0)
        if hasattr(termios, "IUTF8"):
            attrs[0] |= termios.IUTF8
        attrs[6][termios.VERASE] = b"\\x7f"
        termios.tcsetattr(0, termios.TCSANOW, attrs)
    except Exception:
        pass
    argv = [shell] + shell_args
    os.execvp(shell, argv)
def set_size(c, r):
    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except Exception:
        pass
set_size(cols, rows)
def on_term(_signum, _frame):
    try:
        os.kill(pid, signal.SIGHUP)
    except OSError:
        pass
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGHUP, on_term)
ctrl_fd = 3
fds = [master, 0]
try:
    os.fstat(ctrl_fd)
    fds.append(ctrl_fd)
except OSError:
    ctrl_fd = -1
ctrl_buf = b""
while True:
    try:
        rlist, _, _ = select.select(fds, [], [], 0.2)
    except InterruptedError:
        continue
    except (OSError, ValueError):
        break
    if master in rlist:
        try:
            data = os.read(master, 8192)
            if not data:
                break
            write_all(1, data)
        except OSError:
            break
    if 0 in rlist:
        try:
            data = os.read(0, 4096)
            if not data:
                break
            write_all(master, data)
        except OSError:
            break
    if ctrl_fd != -1 and ctrl_fd in rlist:
        try:
            chunk = os.read(ctrl_fd, 1024)
            if not chunk:
                fds.remove(ctrl_fd)
                ctrl_fd = -1
            else:
                ctrl_buf += chunk
                while b"\\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                    parts = line.decode("ascii", "ignore").strip().split(",")
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        set_size(int(parts[0]), int(parts[1]))
        except OSError:
            if ctrl_fd in fds:
                fds.remove(ctrl_fd)
            ctrl_fd = -1
try:
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
except Exception:
    code = 0
sys.exit(code if isinstance(code, int) else 0)
`.trim();

/**
 * Windows 原生 ConPTY 桥接 C# 5 源码（兼容所有 Windows 10 1809+ / Windows 11 自带的 .NET Framework 4.x `csc.exe`）：
 * - 调用 `kernel32.dll` `CreatePseudoConsole` / `ResizePseudoConsole` / `ClosePseudoConsole`；
 * - 设置 `STARTF_USESTDHANDLES` + 空标准句柄，防止子进程继承父进程重定向管道；
 * - stdin 采用极简二进制帧：`0x00 + uint32LE(len) + payload`（输入数据）与 `0x01 + uint16LE(cols) + uint16LE(rows)`（缩放）；
 * - stderr 首行输出 `HALO_CONPTY_PID=<pid>` 供宿主 `taskkill /PID /T /F` 精确清理进程树。
 */
const WINDOWS_CONPTY_BRIDGE_CS = `
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace HaloConPty
{
    internal static class Program
    {
        private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        private const int STARTF_USESTDHANDLES = 0x00000100;
        private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
        private const uint INFINITE = 0xFFFFFFFF;
        private const int HANDLE_FLAG_INHERIT = 1;

        [StructLayout(LayoutKind.Sequential)]
        private struct COORD
        {
            public short X;
            public short Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct STARTUPINFOEX
        {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr hObject, int dwMask, int dwFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern void ClosePseudoConsole(IntPtr hPC);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        private static bool ReadExact(Stream stream, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int n = stream.Read(buffer, offset, count - offset);
                if (n <= 0) return false;
                offset += n;
            }
            return true;
        }

        private static void WriteAllHandle(IntPtr handle, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                byte[] slice;
                if (offset == 0 && count == buffer.Length)
                {
                    slice = buffer;
                }
                else
                {
                    slice = new byte[count - offset];
                    Buffer.BlockCopy(buffer, offset, slice, 0, slice.Length);
                }
                uint written;
                if (!WriteFile(handle, slice, (uint)slice.Length, out written, IntPtr.Zero) || written == 0)
                {
                    break;
                }
                offset += (int)written;
            }
        }

        public static int Main(string[] args)
        {
            if (args.Length < 3)
            {
                Console.Error.WriteLine("Usage: halo-conpty <cols> <rows> <commandLine> [cwd]");
                return 2;
            }

            short cols = (short)Math.Max(20, Math.Min(400, int.Parse(args[0])));
            short rows = (short)Math.Max(5, Math.Min(200, int.Parse(args[1])));
            string commandLine = args[2];
            string cwd = args.Length >= 4 && !string.IsNullOrEmpty(args[3]) ? args[3] : Environment.CurrentDirectory;

            SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
            sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            sa.bInheritHandle = 0;

            IntPtr ptyInRead, ptyInWrite;
            IntPtr ptyOutRead, ptyOutWrite;
            if (!CreatePipe(out ptyInRead, out ptyInWrite, ref sa, 0) ||
                !CreatePipe(out ptyOutRead, out ptyOutWrite, ref sa, 0))
            {
                Console.Error.WriteLine("CreatePipe failed: " + Marshal.GetLastWin32Error());
                return 1;
            }

            SetHandleInformation(ptyInWrite, HANDLE_FLAG_INHERIT, 0);
            SetHandleInformation(ptyOutRead, HANDLE_FLAG_INHERIT, 0);

            COORD size = new COORD { X = cols, Y = rows };
            IntPtr hPC;
            int hr = CreatePseudoConsole(size, ptyInRead, ptyOutWrite, 0, out hPC);
            CloseHandle(ptyInRead);
            CloseHandle(ptyOutWrite);
            if (hr != 0)
            {
                Console.Error.WriteLine("CreatePseudoConsole failed: 0x" + hr.ToString("X"));
                CloseHandle(ptyInWrite);
                CloseHandle(ptyOutRead);
                return 1;
            }

            IntPtr attrSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
            IntPtr attrList = Marshal.AllocHGlobal(attrSize);
            if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize))
            {
                Console.Error.WriteLine("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
                Marshal.FreeHGlobal(attrList);
                ClosePseudoConsole(hPC);
                CloseHandle(ptyInWrite);
                CloseHandle(ptyOutRead);
                return 1;
            }

            if (!UpdateProcThreadAttribute(
                attrList,
                0,
                (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                hPC,
                (IntPtr)IntPtr.Size,
                IntPtr.Zero,
                IntPtr.Zero))
            {
                Console.Error.WriteLine("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
                DeleteProcThreadAttributeList(attrList);
                Marshal.FreeHGlobal(attrList);
                ClosePseudoConsole(hPC);
                CloseHandle(ptyInWrite);
                CloseHandle(ptyOutRead);
                return 1;
            }

            STARTUPINFOEX si = new STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si.StartupInfo.hStdInput = IntPtr.Zero;
            si.StartupInfo.hStdOutput = IntPtr.Zero;
            si.StartupInfo.hStdError = IntPtr.Zero;
            si.lpAttributeList = attrList;

            PROCESS_INFORMATION pi;
            StringBuilder cmd = new StringBuilder(commandLine);
            bool created = CreateProcessW(
                null,
                cmd,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                EXTENDED_STARTUPINFO_PRESENT,
                IntPtr.Zero,
                cwd,
                ref si,
                out pi);

            DeleteProcThreadAttributeList(attrList);
            Marshal.FreeHGlobal(attrList);

            if (!created)
            {
                Console.Error.WriteLine("CreateProcessW failed: " + Marshal.GetLastWin32Error());
                ClosePseudoConsole(hPC);
                CloseHandle(ptyInWrite);
                CloseHandle(ptyOutRead);
                return 1;
            }

            object ptyLock = new object();
            bool closed = false;

            Console.Error.WriteLine("HALO_CONPTY_PID=" + pi.dwProcessId);
            Console.Error.Flush();

            Stream stdout = Console.OpenStandardOutput();
            Thread outThread = new Thread(delegate()
            {
                byte[] buf = new byte[8192];
                uint read;
                while (ReadFile(ptyOutRead, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0)
                {
                    try
                    {
                        stdout.Write(buf, 0, (int)read);
                        stdout.Flush();
                    }
                    catch
                    {
                        break;
                    }
                }
            });
            outThread.IsBackground = true;
            outThread.Start();

            Stream stdin = Console.OpenStandardInput();
            Thread inThread = new Thread(delegate()
            {
                byte[] header = new byte[4];
                while (true)
                {
                    int tag = stdin.ReadByte();
                    if (tag < 0)
                    {
                        TerminateProcess(pi.hProcess, 1);
                        break;
                    }
                    if (tag == 0)
                    {
                        if (!ReadExact(stdin, header, 4)) break;
                        int len = header[0] | (header[1] << 8) | (header[2] << 16) | (header[3] << 24);
                        if (len <= 0 || len > 1048576) continue;
                        byte[] payload = new byte[len];
                        if (!ReadExact(stdin, payload, len)) break;
                        lock (ptyLock)
                        {
                            if (!closed) WriteAllHandle(ptyInWrite, payload, len);
                        }
                    }
                    else if (tag == 1)
                    {
                        if (!ReadExact(stdin, header, 4)) break;
                        short nextCols = (short)Math.Max(20, Math.Min(400, header[0] | (header[1] << 8)));
                        short nextRows = (short)Math.Max(5, Math.Min(200, header[2] | (header[3] << 8)));
                        lock (ptyLock)
                        {
                            if (!closed) ResizePseudoConsole(hPC, new COORD { X = nextCols, Y = nextRows });
                        }
                    }
                }
            });
            inThread.IsBackground = true;
            inThread.Start();

            WaitForSingleObject(pi.hProcess, INFINITE);
            uint exitCode = 0;
            GetExitCodeProcess(pi.hProcess, out exitCode);

            lock (ptyLock)
            {
                closed = true;
                ClosePseudoConsole(hPC);
            }
            outThread.Join(1500);
            CloseHandle(ptyInWrite);
            CloseHandle(ptyOutRead);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            return (int)exitCode;
        }
    }
}
`.trim();

let cachedPython3Available: boolean | undefined;
let python3ProbeInFlight: Promise<boolean> | undefined;
let cachedNodePtyResolved = false;
let cachedNodePtyModule: NodePtyModule | undefined;
let cachedConPtyExeResolved = false;
let cachedConPtyExePath: string | undefined;
let conPtyCompileInFlight: Promise<string | undefined> | undefined;

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (process.platform !== 'win32') return env[key];
  const upper = key.toUpperCase();
  const found = Object.keys(env).find((k) => k.toUpperCase() === upper);
  return found ? env[found] : undefined;
}

function findRunnableOnWindowsPath(program: string, env: NodeJS.ProcessEnv): string | undefined {
  const rawPath = readEnvCaseInsensitive(env, 'PATH') ?? '';
  for (const rawEntry of rawPath.split(';')) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/u, '$1');
    if (!entry) continue;
    const candidate = win32.join(entry, program);
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      // 跳过 WindowsApps 0 字节 Store 重定向占位符（与 Kettu shell.ts 一致）
      if (st.size === 0 && /\\windowsapps(?:\\|$)/iu.test(candidate)) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * 解析当前平台默认交互式 Shell（对齐 Kettu `shell.ts`）：
 * - Windows：优先 `pwsh.exe`，其次系统自带 Windows PowerShell 5.1（`-NoLogo`），兜底 `cmd.exe`；
 * - macOS：`$SHELL`（默认 `/bin/zsh`）配合 `-l` 登录 Shell 以加载 Homebrew/PATH；
 * - Linux / WSL2：`$SHELL`（默认 `/bin/bash`）配合 `-i`。
 */
export function resolveDefaultShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellSpec {
  if (platform === 'win32') {
    const pwsh = findRunnableOnWindowsPath('pwsh.exe', env);
    if (pwsh) return { file: pwsh, args: ['-NoLogo'] };
    const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot') ?? readEnvCaseInsensitive(env, 'windir') ?? 'C:\\Windows';
    const winPs = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (existsSync(winPs)) return { file: winPs, args: ['-NoLogo'] };
    const comSpec = readEnvCaseInsensitive(env, 'ComSpec');
    if (comSpec) return { file: comSpec, args: [] };
    return { file: 'powershell.exe', args: ['-NoLogo'] };
  }
  if (platform === 'darwin') {
    const sh = env.SHELL && env.SHELL.startsWith('/') ? env.SHELL : '/bin/zsh';
    return { file: sh, args: ['-l'] };
  }
  const sh = env.SHELL && env.SHELL.startsWith('/') ? env.SHELL : '/bin/bash';
  return { file: sh, args: ['-i'] };
}

/** 以 `taskkill.exe /PID <pid> /T /F` 清理 Windows 整个进程树（与 Kettu `windows-kill.ts` 一致）。 */
export function killWindowsProcessTree(pid: number, env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return;
  try {
    const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot') ?? readEnvCaseInsensitive(env, 'windir') ?? 'C:\\Windows';
    const taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe');
    const killer = spawn(existsSync(taskkill) ? taskkill : 'taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try {
        killer.kill();
      } catch {
        // ignore
      }
    }, 5_000);
    timer.unref?.();
    killer.once('exit', () => clearTimeout(timer));
    killer.once('error', () => clearTimeout(timer));
  } catch {
    // ignore
  }
}

function resolveRuntimeRequire(): NodeRequire | undefined {
  try {
    const base = typeof __filename === 'string' && __filename ? __filename : import.meta.url;
    return createRequire(base);
  } catch {
    return undefined;
  }
}

function tryLoadNodePty(appRoot?: string, log?: (line: string) => void): NodePtyModule | undefined {
  if (cachedNodePtyResolved) return cachedNodePtyModule;
  cachedNodePtyResolved = true;

  const req = resolveRuntimeRequire();
  if (!req) return undefined;

  const candidates: string[] = [];
  if (appRoot) {
    candidates.push(
      join(appRoot, 'node_modules.asar.unpacked', 'node-pty'),
      join(appRoot, 'node_modules', 'node-pty'),
    );
  }
  // 同时探测 VS Code / Electron 宿主目录相邻的 node_modules（覆盖 Remote-WSL / Remote-SSH）
  if (process.execPath) {
    const execDir = dirname(process.execPath);
    candidates.push(
      join(execDir, 'resources', 'app', 'node_modules.asar.unpacked', 'node-pty'),
      join(execDir, 'resources', 'app', 'node_modules', 'node-pty'),
      join(execDir, 'node_modules', 'node-pty'),
    );
  }
  candidates.push('node-pty');

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (candidate !== 'node-pty' && !existsSync(candidate)) continue;
    try {
      const mod = req(candidate) as Partial<NodePtyModule>;
      if (typeof mod?.spawn === 'function') {
        cachedNodePtyModule = mod as NodePtyModule;
        log?.(`terminal: loaded node-pty from ${candidate}`);
        return cachedNodePtyModule;
      }
    } catch {
      // ABI 不匹配或未安装时静默回退到下一级 PTY 桥接
    }
  }
  return undefined;
}

/** Async non-blocking python3 availability probe with timeout and caching. */
export async function probePython3Async(): Promise<boolean> {
  if (process.platform === 'win32') return false;
  if (cachedPython3Available !== undefined) return cachedPython3Available;
  if (python3ProbeInFlight) return python3ProbeInFlight;
  python3ProbeInFlight = execFileAsync('python3', ['--version'], {
    timeout: 2_000,
    windowsHide: true,
  })
    .then(() => {
      cachedPython3Available = true;
      return true;
    })
    .catch(() => {
      cachedPython3Available = false;
      return false;
    })
    .finally(() => {
      python3ProbeInFlight = undefined;
    });
  return python3ProbeInFlight;
}

function hasPython3(): boolean {
  if (process.platform === 'win32') return false;
  if (cachedPython3Available !== undefined) return cachedPython3Available;
  try {
    const res = spawnSync('python3', ['--version'], { timeout: 2_000, stdio: 'ignore', windowsHide: true });
    cachedPython3Available = res.status === 0;
  } catch {
    cachedPython3Available = false;
  }
  return cachedPython3Available;
}

async function fileExistsAsync(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Async non-blocking Windows ConPTY bridge compilation with timeout and caching. */
export async function ensureWindowsConPtyExeAsync(
  storageRoot?: string,
  log?: (line: string) => void,
): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined;
  if (cachedConPtyExeResolved && cachedConPtyExePath && (await fileExistsAsync(cachedConPtyExePath))) {
    return cachedConPtyExePath;
  }
  if (conPtyCompileInFlight) return conPtyCompileInFlight;
  conPtyCompileInFlight = (async () => {
    cachedConPtyExeResolved = true;
    const systemRoot =
      readEnvCaseInsensitive(process.env, 'SystemRoot') ?? readEnvCaseInsensitive(process.env, 'windir') ?? 'C:\\Windows';
    const cscCandidates = [
      win32.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      win32.join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ];
    let cscPath: string | undefined;
    for (const p of cscCandidates) {
      if (await fileExistsAsync(p)) {
        cscPath = p;
        break;
      }
    }
    if (!cscPath) {
      log?.('terminal: Windows csc.exe not found; ConPTY bridge unavailable');
      return undefined;
    }

    const hash = createHash('sha256').update(WINDOWS_CONPTY_BRIDGE_CS).digest('hex').slice(0, 12);
    const binDir = storageRoot ? join(storageRoot, 'bin') : join(tmpdir(), 'halo-conpty');
    const exePath = join(binDir, `halo-conpty-${hash}.exe`);
    if (await fileExistsAsync(exePath)) {
      cachedConPtyExePath = exePath;
      return exePath;
    }

    try {
      await mkdir(binDir, { recursive: true });
      const suffix = `${process.pid}-${Date.now()}`;
      const srcPath = join(binDir, `halo-conpty-${hash}-${suffix}.cs`);
      const tmpExePath = join(binDir, `halo-conpty-${hash}-${suffix}.exe`);
      await writeFile(srcPath, WINDOWS_CONPTY_BRIDGE_CS, 'utf8');
      try {
        await execFileAsync(cscPath, ['/nologo', '/optimize+', `/out:${tmpExePath}`, srcPath], {
          timeout: 15_000,
          windowsHide: true,
        });
        if (!(await fileExistsAsync(tmpExePath))) {
          return undefined;
        }
        try {
          await rename(tmpExePath, exePath);
        } catch {
          if (!(await fileExistsAsync(exePath))) return undefined;
        }
        cachedConPtyExePath = exePath;
        log?.(`terminal: compiled Windows ConPTY bridge at ${exePath}`);
        return exePath;
      } catch (error) {
        log?.(`terminal: failed to compile Windows ConPTY bridge: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      } finally {
        await unlink(srcPath).catch(() => undefined);
        await unlink(tmpExePath).catch(() => undefined);
      }
    } catch (error) {
      log?.(`terminal: ConPTY bridge setup failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  })().finally(() => {
    conPtyCompileInFlight = undefined;
  });
  return conPtyCompileInFlight;
}

function quoteWindowsCommandLine(file: string, args: readonly string[]): string {
  const quote = (part: string): string => {
    if (part.length > 0 && !/[\s"]/u.test(part)) return part;
    return `"${part.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, '$1$1')}"`;
  };
  return [quote(file), ...args.map(quote)].join(' ');
}

function ensureWindowsConPtyExe(storageRoot?: string, log?: (line: string) => void): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (cachedConPtyExeResolved && cachedConPtyExePath && existsSync(cachedConPtyExePath)) {
    return cachedConPtyExePath;
  }
  cachedConPtyExeResolved = true;

  const systemRoot = readEnvCaseInsensitive(process.env, 'SystemRoot') ?? readEnvCaseInsensitive(process.env, 'windir') ?? 'C:\\Windows';
  const cscCandidates = [
    win32.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    win32.join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const cscPath = cscCandidates.find((p) => existsSync(p));
  if (!cscPath) {
    log?.('terminal: Windows csc.exe not found; ConPTY bridge unavailable');
    return undefined;
  }

  const hash = createHash('sha256').update(WINDOWS_CONPTY_BRIDGE_CS).digest('hex').slice(0, 12);
  const binDir = storageRoot ? join(storageRoot, 'bin') : join(tmpdir(), 'halo-conpty');
  const exePath = join(binDir, `halo-conpty-${hash}.exe`);
  if (existsSync(exePath)) {
    cachedConPtyExePath = exePath;
    return exePath;
  }

  try {
    mkdirSync(binDir, { recursive: true });
    const suffix = `${process.pid}-${Date.now()}`;
    const srcPath = join(binDir, `halo-conpty-${hash}-${suffix}.cs`);
    const tmpExePath = join(binDir, `halo-conpty-${hash}-${suffix}.exe`);
    writeFileSync(srcPath, WINDOWS_CONPTY_BRIDGE_CS, 'utf8');
    try {
      const res = spawnSync(cscPath, ['/nologo', '/optimize+', `/out:${tmpExePath}`, srcPath], {
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      if (res.status !== 0 || !existsSync(tmpExePath)) {
        const stderr = res.stderr?.toString('utf8').trim() || res.stdout?.toString('utf8').trim() || `exit ${res.status}`;
        log?.(`terminal: failed to compile Windows ConPTY bridge: ${stderr}`);
        return undefined;
      }
      try {
        renameSync(tmpExePath, exePath);
      } catch {
        // 并发编译已由另一进程落地目标文件时直接复用
        if (!existsSync(exePath)) return undefined;
      }
      cachedConPtyExePath = exePath;
      log?.(`terminal: compiled Windows ConPTY bridge at ${exePath}`);
      return exePath;
    } finally {
      try {
        unlinkSync(srcPath);
      } catch {
        // ignore
      }
      try {
        if (existsSync(tmpExePath)) unlinkSync(tmpExePath);
      } catch {
        // ignore
      }
    }
  } catch (error) {
    log?.(`terminal: ConPTY bridge setup failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function spawnNodePtyHandle(mod: NodePtyModule, shell: ShellSpec, opts: SpawnPtyOptions): PtyHandle {
  const pty = mod.spawn(shell.file, [...shell.args], {
    name: 'xterm-256color',
    cols: opts.cols,
    rows: opts.rows,
    cwd: opts.cwd,
    env: toStringEnv(opts.env),
    ...(process.platform === 'win32' ? { useConpty: true } : {}),
  });
  // 对齐 Kettu windows-kill.ts：禁用 node-pty 有缺陷的 conpty_console_list_agent，避免关闭时 AttachConsole 崩溃
  if (process.platform === 'win32' && pty._agent && typeof pty._agent._getConsoleProcessList === 'function') {
    pty._agent._getConsoleProcessList = () => Promise.resolve([]);
  }
  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  let killed = false;

  const dataDisp = pty.onData((chunk) => {
    for (const cb of dataListeners) cb(chunk);
  });
  const exitDisp = pty.onExit(({ exitCode }) => {
    dataDisp.dispose();
    exitDisp.dispose();
    for (const cb of exitListeners) cb(exitCode ?? 0);
  });

  return {
    pid: pty.pid,
    usesPty: true,
    provider: 'node-pty',
    write(data) {
      if (killed) return;
      try {
        pty.write(data);
      } catch {
        // ignore closed pty
      }
    },
    resize(cols, rows) {
      if (killed) return;
      try {
        pty.resize(cols, rows);
      } catch {
        // ignore
      }
    },
    kill() {
      if (killed) return;
      killed = true;
      if (process.platform === 'win32') {
        killWindowsProcessTree(pty.pid, opts.env);
      }
      try {
        pty.kill();
      } catch {
        // ignore
      }
    },
    onData(listener) {
      dataListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    onError() {
      // node-pty spawn errors throw synchronously and are caught by caller
    },
  };
}

function spawnWindowsConPtyHandle(exePath: string, shell: ShellSpec, opts: SpawnPtyOptions): PtyHandle {
  const commandLine = quoteWindowsCommandLine(shell.file, shell.args);
  const child = spawn(exePath, [String(opts.cols), String(opts.rows), commandLine, opts.cwd], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let innerPid = child.pid ?? 0;
  let stderrBuf = '';
  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const cb of dataListeners) cb(text);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
    let nl = stderrBuf.indexOf('\n');
    while (nl >= 0) {
      const line = stderrBuf.slice(0, nl).trim();
      stderrBuf = stderrBuf.slice(nl + 1);
      const m = /^HALO_CONPTY_PID=(\d+)$/u.exec(line);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isInteger(parsed) && parsed > 0) innerPid = parsed;
      } else if (line) {
        opts.log?.(`terminal conpty stderr: ${line}`);
      }
      nl = stderrBuf.indexOf('\n');
    }
  });
  child.once('exit', (code) => {
    for (const cb of exitListeners) cb(code ?? 0);
  });
  child.once('error', (error) => {
    for (const cb of errorListeners) cb(error);
  });

  return {
    get pid() {
      return innerPid || child.pid || 0;
    },
    usesPty: true,
    provider: 'conpty-bridge',
    write(data) {
      if (!data || !child.stdin || child.stdin.destroyed) return;
      try {
        const payload = Buffer.from(data, 'utf8');
        const header = Buffer.allocUnsafe(5);
        header[0] = 0;
        header.writeUInt32LE(payload.length, 1);
        child.stdin.write(Buffer.concat([header, payload]));
      } catch {
        // ignore broken pipe
      }
    },
    resize(cols, rows) {
      if (!child.stdin || child.stdin.destroyed) return;
      try {
        const packet = Buffer.allocUnsafe(5);
        packet[0] = 1;
        packet.writeUInt16LE(cols, 1);
        packet.writeUInt16LE(rows, 3);
        child.stdin.write(packet);
      } catch {
        // ignore
      }
    },
    kill() {
      if (innerPid > 0) killWindowsProcessTree(innerPid, opts.env);
      if (child.pid && child.pid !== innerPid) killWindowsProcessTree(child.pid, opts.env);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    },
    onData(listener) {
      dataListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    onError(listener) {
      errorListeners.push(listener);
    },
  };
}

function spawnPythonPtyHandle(shell: ShellSpec, opts: SpawnPtyOptions): PtyHandle {
  const child = spawn(
    'python3',
    ['-u', '-c', PYTHON_PTY_BRIDGE, shell.file, String(opts.cols), String(opts.rows), ...shell.args],
    {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const resizePipe = (child.stdio[3] as Writable | null | undefined) ?? undefined;
  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const cb of dataListeners) cb(text);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const cb of dataListeners) cb(text);
  });
  child.once('exit', (code) => {
    for (const cb of exitListeners) cb(code ?? 0);
  });
  child.once('error', (error) => {
    for (const cb of errorListeners) cb(error);
  });

  return {
    pid: child.pid ?? 0,
    usesPty: true,
    provider: 'python-pty',
    write(data) {
      if (!child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(data);
      } catch {
        // ignore broken pipe
      }
    },
    resize(cols, rows) {
      if (!resizePipe || resizePipe.destroyed) return;
      try {
        resizePipe.write(`${cols},${rows}\n`);
      } catch {
        // ignore
      }
    },
    kill() {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    },
    onData(listener) {
      dataListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    onError(listener) {
      errorListeners.push(listener);
    },
  };
}

/** 估算单个 Unicode 字符在等宽终端中的显示列宽（东亚宽字符/Emoji 按 2 列擦除）。 */
function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f300
  ) {
    return 2;
  }
  return 1;
}

/**
 * 纯管道降级模式行编辑器（仅在无 node-pty / 无 ConPTY / 无 python3 的极端环境下启用）：
 * 在本地维护当前输入行缓冲，正确处理 Backspace（`\x7f`/`\x08`）、Ctrl+U、Ctrl+W、Ctrl+C 与回车提交，
 * 并输出标准 `\b \b` 擦除序列与 `\r\n` 换行。
 */
export class PipeLineEditor {
  private chars: string[] = [];

  processInput(
    data: string,
    callbacks: {
      readonly emitEcho: (text: string) => void;
      readonly sendLine: (line: string) => void;
      readonly sendInterrupt: () => void;
      readonly sendEof: () => void;
    },
  ): void {
    let i = 0;
    while (i < data.length) {
      const code = data.charCodeAt(i);

      // 跳过未支持的 ANSI 转义控制序列（例如方向键），避免把原始转义字节当普通字符写进管道
      if (code === 0x1b) {
        if (i + 1 < data.length && data.charCodeAt(i + 1) === 0x5b) {
          let j = i + 2;
          while (j < data.length) {
            const c = data.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) {
              j += 1;
              break;
            }
            j += 1;
          }
          i = j;
          continue;
        }
        i += 1;
        continue;
      }

      // Ctrl+C
      if (code === 0x03) {
        this.chars = [];
        callbacks.emitEcho('^C\r\n');
        callbacks.sendInterrupt();
        i += 1;
        continue;
      }

      // Ctrl+D
      if (code === 0x04) {
        if (this.chars.length === 0) {
          callbacks.sendEof();
        }
        i += 1;
        continue;
      }

      // Backspace (\x7f DEL 或 \x08 BS)
      if (code === 0x7f || code === 0x08) {
        const removed = this.chars.pop();
        if (removed !== undefined) {
          const w = charDisplayWidth(removed);
          callbacks.emitEcho('\b'.repeat(w) + ' '.repeat(w) + '\b'.repeat(w));
        }
        i += 1;
        continue;
      }

      // Ctrl+U：清空整行
      if (code === 0x15) {
        if (this.chars.length > 0) {
          const totalWidth = this.chars.reduce((acc, ch) => acc + charDisplayWidth(ch), 0);
          this.chars = [];
          callbacks.emitEcho('\b'.repeat(totalWidth) + ' '.repeat(totalWidth) + '\b'.repeat(totalWidth));
        }
        i += 1;
        continue;
      }

      // Ctrl+W：删除前一个词
      if (code === 0x17) {
        let erasedWidth = 0;
        while (this.chars.length > 0 && /\s/u.test(this.chars[this.chars.length - 1]!)) {
          erasedWidth += charDisplayWidth(this.chars.pop()!);
        }
        while (this.chars.length > 0 && !/\s/u.test(this.chars[this.chars.length - 1]!)) {
          erasedWidth += charDisplayWidth(this.chars.pop()!);
        }
        if (erasedWidth > 0) {
          callbacks.emitEcho('\b'.repeat(erasedWidth) + ' '.repeat(erasedWidth) + '\b'.repeat(erasedWidth));
        }
        i += 1;
        continue;
      }

      // Enter (\r 或 \n，吞掉紧跟的 \r\n 配对)
      if (code === 0x0d || code === 0x0a) {
        if (code === 0x0d && i + 1 < data.length && data.charCodeAt(i + 1) === 0x0a) {
          i += 1;
        }
        const line = this.chars.join('');
        this.chars = [];
        callbacks.emitEcho('\r\n');
        callbacks.sendLine(`${line}\n`);
        i += 1;
        continue;
      }

      // 忽略其他不可打印控制字符（保留 Tab）
      if (code < 0x20 && code !== 0x09) {
        i += 1;
        continue;
      }

      const cp = data.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      this.chars.push(ch);
      callbacks.emitEcho(ch);
      i += ch.length;
    }
  }
}

function normalizePipeOutput(text: string): string {
  return text.replace(/(?<!\r)\n/gu, '\r\n');
}

function spawnPipeFallbackHandle(shell: ShellSpec, opts: SpawnPtyOptions): PtyHandle {
  const child: ChildProcess = spawn(shell.file, [...shell.args], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const editor = new PipeLineEditor();
  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];

  const emit = (text: string) => {
    for (const cb of dataListeners) cb(text);
  };

  child.stdout?.on('data', (chunk: Buffer) => emit(normalizePipeOutput(chunk.toString('utf8'))));
  child.stderr?.on('data', (chunk: Buffer) => emit(normalizePipeOutput(chunk.toString('utf8'))));
  child.once('exit', (code) => {
    for (const cb of exitListeners) cb(code ?? 0);
  });
  child.once('error', (error) => {
    for (const cb of errorListeners) cb(error);
  });

  return {
    pid: child.pid ?? 0,
    usesPty: false,
    provider: 'pipe-fallback',
    write(data) {
      if (!child.stdin || child.stdin.destroyed) return;
      editor.processInput(data, {
        emitEcho: (text) => emit(text),
        sendLine: (line) => {
          try {
            child.stdin?.write(line);
          } catch {
            // ignore broken pipe
          }
        },
        sendInterrupt: () => {
          try {
            child.kill('SIGINT');
          } catch {
            // ignore
          }
        },
        sendEof: () => {
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
        },
      });
    },
    resize() {
      // 纯管道不支持 TIOCSWINSZ / ResizePseudoConsole
    },
    kill() {
      if (process.platform === 'win32' && child.pid) {
        killWindowsProcessTree(child.pid, opts.env);
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    },
    onData(listener) {
      dataListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    onError(listener) {
      errorListeners.push(listener);
    },
  };
}

function spawnDaemonPtyHandle(client: HaloDaemonClient, shell: ShellSpec, opts: SpawnPtyOptions): PtyHandle {
  const ptyId = `pty-${randomUUID()}`;
  let livePid = 0;
  let ready = false;
  let killed = false;
  let exitEmitted = false;
  let bufferedExitCode: number | undefined;
  const pendingWrites: string[] = [];
  let pendingResize: { cols: number; rows: number } | undefined;
  const bufferedData: string[] = [];
  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(code: number) => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];

  const emitData = (chunk: string) => {
    if (dataListeners.length === 0) {
      bufferedData.push(chunk);
    } else {
      for (const cb of dataListeners) cb(chunk);
    }
  };
  const emitExit = (code: number) => {
    if (exitEmitted) return;
    exitEmitted = true;
    bufferedExitCode = code;
    for (const cb of exitListeners) cb(code);
  };

  void (async () => {
    try {
      const info = await client.spawnPty({
        ptyId,
        command: shell.file,
        args: [...shell.args],
        cwd: opts.cwd,
        env: toStringEnv(opts.env),
        cols: opts.cols,
        rows: opts.rows,
      });
      livePid = info.pid;
      await client.attachPty(ptyId, 0, {
        onOutput: (_chunk, buf) => emitData(buf.toString('utf8')),
        onExit: (ev) => emitExit(ev.exitCode ?? 0),
      });
      ready = true;
      if (killed) {
        await client.killPty(ptyId).catch(() => undefined);
        return;
      }
      if (pendingResize) {
        const { cols, rows } = pendingResize;
        pendingResize = undefined;
        await client.resizePty(ptyId, cols, rows).catch(() => undefined);
      }
      while (pendingWrites.length > 0) {
        const next = pendingWrites.shift()!;
        await client.writePty(ptyId, next).catch(() => undefined);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      opts.log?.(`terminal: halo-daemon PTY failed: ${err.message}`);
      for (const cb of errorListeners) cb(err);
      emitExit(1);
    }
  })();

  return {
    get pid() {
      return livePid;
    },
    usesPty: true,
    provider: 'halo-daemon',
    write(data) {
      if (killed) return;
      if (!ready) {
        pendingWrites.push(data);
        return;
      }
      void client.writePty(ptyId, data).catch(() => undefined);
    },
    resize(cols, rows) {
      if (killed) return;
      if (!ready) {
        pendingResize = { cols, rows };
        return;
      }
      void client.resizePty(ptyId, cols, rows).catch(() => undefined);
    },
    kill() {
      if (killed) return;
      killed = true;
      if (ready) {
        void client.killPty(ptyId).catch(() => undefined);
      }
    },
    onData(listener) {
      dataListeners.push(listener);
      while (bufferedData.length > 0) {
        listener(bufferedData.shift()!);
      }
    },
    onExit(listener) {
      exitListeners.push(listener);
      if (bufferedExitCode !== undefined) {
        listener(bufferedExitCode);
      }
    },
    onError(listener) {
      errorListeners.push(listener);
    },
  };
}

/** 按优先级启动最可靠的真 PTY 进程（`halo-daemon` -> `node-pty` -> Windows ConPTY / Unix Python PTY -> 带行编辑的管道兜底）。 */
export function spawnPtyProcess(opts: SpawnPtyOptions): PtyHandle {
  const shell = resolveDefaultShell(process.platform, opts.env);

  if (opts.forceProvider === 'pipe-fallback') {
    return spawnPipeFallbackHandle(shell, opts);
  }

  // 0. 优先使用常驻 Rust `halo-daemon` 原生 PTY（portable-pty，零 Node ABI 依赖且支持跨重载保活）
  if (
    (!opts.forceProvider || opts.forceProvider === 'halo-daemon') &&
    activeDaemonPtyClient?.isConnected
  ) {
    return spawnDaemonPtyHandle(activeDaemonPtyClient, shell, opts);
  }

  // 1. 优先尝试原生 node-pty（VS Code 自带或桌面端安装，全平台最佳性能）
  if (!opts.forceProvider || opts.forceProvider === 'node-pty') {
    const nodePty = tryLoadNodePty(opts.appRoot, opts.log);
    if (nodePty) {
      try {
        return spawnNodePtyHandle(nodePty, shell, opts);
      } catch (error) {
        opts.log?.(
          `terminal: node-pty spawn failed, falling back: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // 2. Windows 原生 ConPTY 桥接（零外部依赖，支持完整退格/方向键/Tab/缩放/色彩）
  if (process.platform === 'win32' && (!opts.forceProvider || opts.forceProvider === 'conpty-bridge')) {
    const exePath = ensureWindowsConPtyExe(opts.storageRoot, opts.log);
    if (exePath) {
      try {
        return spawnWindowsConPtyHandle(exePath, shell, opts);
      } catch (error) {
        opts.log?.(
          `terminal: ConPTY bridge spawn failed, falling back: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // 3. Unix（Linux / WSL2 / macOS）Python3 真 PTY 桥接（含 IUTF8 与 VERASE=\x7f）
  if (process.platform !== 'win32' && (!opts.forceProvider || opts.forceProvider === 'python-pty') && hasPython3()) {
    try {
      return spawnPythonPtyHandle(shell, opts);
    } catch (error) {
      opts.log?.(
        `terminal: python3 PTY bridge spawn failed, falling back: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 4. 兜底纯管道 + 本地规范行编辑缓冲
  opts.log?.('terminal: using pipe-fallback with local line editing');
  return spawnPipeFallbackHandle(shell, opts);
}

/**
 * Windows: a job object for each run of a `chat-serve` command (Node only).
 *
 * A process id says little about a tree of processes: a parent that has exited leaves no
 * trace in its children, and Windows hands its number out again. What does hold a tree
 * together is a job object: Windows itself puts every process that a member of the job
 * starts into the job, at any depth, whether or not its parent is still there, and ends all
 * of them at once when asked. Node has no call that makes one, and this package has no
 * native part. So one small helper does it: Windows PowerShell, started once, compiles the
 * few lines of C# below (`Add-Type`, with the .NET Framework that is part of Windows) and
 * then answers requests on its standard input, one line each:
 *
 *   hold <id> <pid> <parent> <from> <until>   put that process into a new job: `ok <n>`, or `no <why>`
 *   end <id> <0|1>                            end everything in the job: `ended <total> <left> <still>`
 *                                             (1: the command has exited, so first give what is on its way out a moment)
 *   sweep <pid> <from> <until>                without a job: end what that process started and
 *                                             left, found by parent and creation time: `swept <found> <ended>`
 *   born <pid>                                when the process that holds that id was created: `born <ms>`
 *
 * The job allows no breakaway of either kind, so no member can start a process outside it,
 * and it ends its members when its last handle closes: when the helper goes, which it does
 * when the runner goes.
 *
 * The helper is started by its full path under the Windows folder, with an environment of
 * its own: the Windows folder, a temporary folder, a `PATH` and a `PSModulePath` of that
 * folder alone, and the source text. Nothing else of the runner's environment reaches it.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

/** The C# the helper compiles: C# 5, which is what the compiler in Windows speaks. */
export const JOBS_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class ReinsJobs {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct Accounting { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }
  [StructLayout(LayoutKind.Sequential)] struct BasicInfo { public IntPtr ExitStatus; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Entry { public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit info, uint size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, uint size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)] static extern bool QueryJobList(IntPtr job, int kind, IntPtr list, uint size, IntPtr returned);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, System.Text.StringBuilder name, ref uint size);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, out BasicInfo info, int size, out int returned);

  const uint QUERY = 0x1000, TERMINATE = 0x0001, SET_QUOTA = 0x0100;
  static readonly IntPtr INVALID = new IntPtr(-1);
  static readonly Dictionary<string, IntPtr> jobs = new Dictionary<string, IntPtr>();
  static uint runner;

  // When the process behind this handle was created, in milliseconds since 1970, or -1.
  static long Created(IntPtr process) {
    long c, e, k, u;
    return GetProcessTimes(process, out c, out e, out k, out u) ? (c - 116444736000000000L) / 10000L : -1;
  }

  // The id of the process that started the one behind this handle, or 0.
  static uint Parent(IntPtr process) {
    BasicInfo info;
    int returned;
    return NtQueryInformationProcess(process, 0, out info, Marshal.SizeOf(typeof(BasicInfo)), out returned) == 0 ? (uint)info.Parent.ToInt64() : 0;
  }

  // Every process there is now: its id, and the id it names as its parent.
  static Dictionary<uint, uint> Parents() {
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == INVALID) return null;
    Dictionary<uint, uint> map = new Dictionary<uint, uint>();
    try {
      Entry e = new Entry();
      e.dwSize = (uint)Marshal.SizeOf(typeof(Entry));
      if (Process32FirstW(snapshot, ref e)) {
        do { map[e.th32ProcessID] = e.th32ParentProcessID; } while (Process32NextW(snapshot, ref e));
      }
    } finally { CloseHandle(snapshot); }
    return map;
  }

  // What a process started and what those started, as far as each can be traced to a parent
  // that is still there: a process belongs when it names a member as its parent and was
  // created inside that member's window. Below the first level the window opens when the
  // parent was created: whoever held the parent's id before it started nothing in it.
  static Dictionary<uint, long> Below(uint root, long from, long until) {
    Dictionary<uint, uint> parents = Parents();
    if (parents == null) return null;
    uint self = GetCurrentProcessId();
    Dictionary<uint, long> found = new Dictionary<uint, long>();
    List<long[]> frontier = new List<long[]>();
    frontier.Add(new long[] { root, from, until });
    while (frontier.Count > 0) {
      List<long[]> next = new List<long[]>();
      foreach (long[] f in frontier) {
        foreach (KeyValuePair<uint, uint> e in parents) {
          uint pid = e.Key;
          if (e.Value != (uint)f[0] || pid == 0 || pid == self || pid == runner || pid == root || found.ContainsKey(pid)) continue;
          IntPtr h = OpenProcess(QUERY, false, pid);
          if (h == IntPtr.Zero) continue;
          long created = Created(h);
          CloseHandle(h);
          if (created < f[1] || created > f[2]) continue;
          found[pid] = created;
          next.Add(new long[] { pid, created, long.MaxValue });
        }
      }
      frontier = next;
    }
    return found;
  }

  static uint Active(IntPtr job, out uint total) {
    Accounting a;
    total = 0;
    if (!QueryInformationJobObject(job, 1, out a, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) return uint.MaxValue;
    total = a.TotalProcesses;
    return a.ActiveProcesses;
  }

  // How many members of the job are running that somebody started: not counting the console
  // hosts of Windows (conhost.exe in the system folder), which serve a console program and go
  // when it does. When the members cannot be listed, all that are active count.
  static uint Running(IntPtr job) {
    uint total;
    uint active = Active(job, out total);
    if (active == 0 || active == uint.MaxValue) return active;
    const int MOST = 1024;
    IntPtr list = Marshal.AllocHGlobal(8 + MOST * IntPtr.Size);
    try {
      if (!QueryJobList(job, 3, list, (uint)(8 + MOST * IntPtr.Size), IntPtr.Zero)) return active;
      int n = Marshal.ReadInt32(list, 4);
      if (n < 0 || n > MOST) return active;
      string host = System.IO.Path.Combine(Environment.SystemDirectory, "conhost.exe");
      uint running = 0;
      for (int i = 0; i < n; i++) {
        uint pid = (uint)Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size).ToInt64();
        IntPtr h = OpenProcess(QUERY, false, pid);
        if (h == IntPtr.Zero) { running++; continue; }
        System.Text.StringBuilder name = new System.Text.StringBuilder(1024);
        uint size = 1024;
        bool named = QueryFullProcessImageNameW(h, 0, name, ref size);
        CloseHandle(h);
        if (!named || !string.Equals(name.ToString(), host, StringComparison.OrdinalIgnoreCase)) running++;
      }
      return running;
    } finally { Marshal.FreeHGlobal(list); }
  }

  // hold: put the process into a job of its own, with what it started before the job held it.
  static string Hold(string id, uint pid, uint parent, long from, long until) {
    if (jobs.ContainsKey(id)) return "no taken";
    IntPtr process = OpenProcess(QUERY | TERMINATE | SET_QUOTA, false, pid);
    if (process == IntPtr.Zero) return "no gone";
    try {
      // The process the caller started is its child, created while it started it. Anything else holds that id now.
      long created = Created(process);
      if (Parent(process) != parent || created < from || created > until) return "no gone";
      IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) return "no create-" + Marshal.GetLastWin32Error();
      ExtendedLimit limit = new ExtendedLimit();
      // Its members end when its last handle closes. No breakaway, asked for or silent: what a member starts is a member.
      limit.Basic.LimitFlags = 0x2000;
      if (!SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf(typeof(ExtendedLimit)))) { int e = Marshal.GetLastWin32Error(); CloseHandle(job); return "no limit-" + e; }
      if (!AssignProcessToJobObject(job, process)) { int e = Marshal.GetLastWin32Error(); CloseHandle(job); return "no assign-" + e; }
      jobs[id] = job;
      // What it started in the moment before: those are not members by birth. The handle above keeps its id its own meanwhile.
      int adopted = 0;
      Dictionary<uint, long> early = Below(pid, created, long.MaxValue);
      if (early != null) {
        foreach (KeyValuePair<uint, long> f in early) {
          IntPtr h = OpenProcess(QUERY | TERMINATE | SET_QUOTA, false, f.Key);
          if (h == IntPtr.Zero) continue;
          bool inside;
          if (Created(h) == f.Value && IsProcessInJob(h, job, out inside) && !inside && AssignProcessToJobObject(job, h)) adopted++;
          CloseHandle(h);
        }
      }
      return "ok " + adopted;
    } finally { CloseHandle(process); }
  }

  // end: end everything in the job. Says how many processes it held in all, how many were
  // still running when asked, and how many still are after it ended them. With settle, the
  // command has exited by itself: a process that is on its way out with it still counts for
  // a moment, and gets one before it is called left.
  static string End(string id, bool settle) {
    IntPtr job;
    if (!jobs.TryGetValue(id, out job)) return "no unknown";
    jobs.Remove(id);
    uint total;
    uint left = Running(job);
    for (int i = 0; settle && left != 0 && left != uint.MaxValue && i < 10; i++) { Thread.Sleep(10); left = Running(job); }
    // Ended, and counted as still there, is every member, a console host too.
    uint still = Active(job, out total);
    for (int i = 0; still != 0 && still != uint.MaxValue && i < 100; i++) {
      TerminateJobObject(job, 1);
      Thread.Sleep(i < 10 ? 10 : 50);
      still = Active(job, out total);
    }
    CloseHandle(job);
    if (left == uint.MaxValue || still == uint.MaxValue) return "no query";
    return "ended " + total + " " + left + " " + still;
  }

  // sweep: without a job. End what the process started between from and until and left, and everything below that.
  static string Sweep(uint root, long from, long until) {
    Dictionary<uint, long> found = Below(root, from, until);
    if (found == null) return "no list";
    int ended = 0;
    foreach (KeyValuePair<uint, long> f in found) {
      IntPtr h = OpenProcess(QUERY | TERMINATE, false, f.Key);
      if (h == IntPtr.Zero) continue;
      // Only the process the list was about: an id says nothing once its process has gone.
      if (Created(h) == f.Value && TerminateProcess(h, 1)) ended++;
      CloseHandle(h);
    }
    return "swept " + found.Count + " " + ended;
  }

  // born: when the process that holds this id now was created.
  static string Born(uint pid) {
    IntPtr h = OpenProcess(QUERY, false, pid);
    if (h == IntPtr.Zero) return "no gone";
    long created = Created(h);
    CloseHandle(h);
    return created < 0 ? "no time" : "born " + created;
  }

  // One request a line on standard input, one answer a line on standard output: "<n> <answer>".
  public static void Serve(uint caller) {
    runner = caller;
    Console.Out.WriteLine("ready");
    Console.Out.Flush();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      string[] w = line.Split(' ');
      string answer = "no bad";
      try {
        if (w.Length == 7 && w[1] == "hold") answer = Hold(w[2], uint.Parse(w[3]), uint.Parse(w[4]), long.Parse(w[5]), long.Parse(w[6]));
        else if (w.Length == 4 && w[1] == "end") answer = End(w[2], w[3] == "1");
        else if (w.Length == 5 && w[1] == "sweep") answer = Sweep(uint.Parse(w[2]), long.Parse(w[3]), long.Parse(w[4]));
        else if (w.Length == 3 && w[1] == "born") answer = Born(uint.Parse(w[2]));
      } catch (Exception) { answer = "no failed"; }
      Console.Out.WriteLine(w[0] + " " + answer);
      Console.Out.Flush();
    }
  }
}
`;

/** The helper, as the runner talks to it. */
export interface JobsHelper {
  /** One request, one answer. Undefined when the helper did not answer: it has gone, or took too long. */
  ask(words: string, timeoutMs?: number): Promise<string | undefined>;
}

/** The Windows folder, taken once when this module loads: an absolute path, or the usual one. */
const WINDOWS_ROOT = ((): string => {
  const named = process.env['SystemRoot'] ?? process.env['windir'];
  return typeof named === 'string' && isAbsolute(named) ? named : 'C:\\Windows';
})();

/** Windows PowerShell by its full path: never whatever `PATH` or the working directory holds under that name. */
export const POWERSHELL = join(WINDOWS_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** How long the helper has to come up: PowerShell starts, and compiles the source. */
const START_MS = 45_000;
const ASK_MS = 20_000;

/** One helper for each PowerShell named (tests name one that is not there). A string says why there is none. */
const helpers = new Map<string, Promise<JobsHelper | string>>();
const running = new Set<ChildProcess>();

function start(powershell: string): Promise<JobsHelper | string> {
  return new Promise((resolve) => {
    const tmp = tmpdir();
    // An environment of its own: nothing of the runner's decides which modules or programs PowerShell finds.
    const env: NodeJS.ProcessEnv = {
      SystemRoot: WINDOWS_ROOT,
      windir: WINDOWS_ROOT,
      PATH: `${join(WINDOWS_ROOT, 'System32')};${WINDOWS_ROOT}`,
      PATHEXT: '.COM;.EXE',
      PSModulePath: join(WINDOWS_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      TEMP: tmp,
      TMP: tmp,
      REINS_JOBS_SOURCE: JOBS_SOURCE,
    };
    const boot = `$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition $env:REINS_JOBS_SOURCE; [ReinsJobs]::Serve(${process.pid})`;
    let child: ChildProcess;
    try {
      child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', boot], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (e) {
      return resolve(`cannot start ${powershell}: ${(e as Error).message}`);
    }
    running.add(child);
    const waiting = new Map<string, (answer: string | undefined) => void>();
    let seq = 0;
    let up = false;
    let gone = false;
    let complaint = '';
    const fail = (why: string): void => {
      if (gone) return;
      gone = true;
      running.delete(child);
      for (const answer of waiting.values()) answer(undefined);
      waiting.clear();
      // A helper that has gone is not asked again: the next run starts another.
      if (up) helpers.delete(powershell);
      else resolve(why);
      try {
        child.kill();
      } catch {
        // gone already
      }
    };
    const timer = setTimeout(() => fail(`${powershell} did not answer within ${START_MS / 1000} s`), START_MS);
    child.stderr?.on('data', (c: Buffer) => {
      if (complaint.length < 2_000) complaint += c.toString('utf8');
    });
    child.stdin?.on('error', () => undefined);
    child.on('error', (e) => {
      clearTimeout(timer);
      fail(`cannot start ${powershell}: ${e.message}`);
    });
    child.on('exit', () => {
      clearTimeout(timer);
      const said = complaint.replace(/\s+/g, ' ').trim().slice(0, 300);
      fail(`${powershell} could not make job objects${said ? `: ${said}` : ''}`);
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      if (!up) {
        if (line.trim() !== 'ready') return;
        up = true;
        clearTimeout(timer);
        // It lives as long as the runner and never keeps it alive.
        child.unref();
        for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as { unref?: () => void } | null)?.unref?.();
        return resolve({
          ask: (words, timeoutMs = ASK_MS) =>
            new Promise<string | undefined>((answer) => {
              if (gone) return answer(undefined);
              const n = String(++seq);
              const late = setTimeout(() => {
                waiting.delete(n);
                answer(undefined);
              }, timeoutMs);
              waiting.set(n, (a) => {
                clearTimeout(late);
                answer(a);
              });
              child.stdin?.write(`${n} ${words}\n`);
            }),
        });
      }
      const at = line.indexOf(' ');
      const n = at < 0 ? line : line.slice(0, at);
      const answer = waiting.get(n);
      if (answer === undefined) return;
      waiting.delete(n);
      answer(at < 0 ? '' : line.slice(at + 1).trim());
    });
  });
}

/**
 * The helper that holds the job objects, started when first asked for and kept. Resolves
 * with a text that says why when there is none on this machine: PowerShell is not there, or
 * may not compile (a policy that restricts its language), or did not answer.
 */
export function jobsHelper(powershell: string = POWERSHELL): Promise<JobsHelper | string> {
  let h = helpers.get(powershell);
  if (h === undefined) {
    h = start(powershell);
    helpers.set(powershell, h);
  }
  return h;
}

/**
 * When the process that holds this id now was created, in milliseconds since 1970, on any
 * system; undefined when that cannot be told here. An id alone does not say which process
 * is meant: the system hands a number out again once its process has gone, and the time of
 * creation tells the old holder from the new.
 */
export async function processBorn(pid: number): Promise<number | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'win32') {
      const h = await jobsHelper();
      if (typeof h === 'string') return undefined;
      const m = /^born (\d+)$/.exec((await h.ask(`born ${pid}`, 5_000)) ?? '');
      return m === null ? undefined : Number(m[1]);
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The second field is the program's name in parentheses and may hold anything: count from the last ")".
      // Field 22 is the start, in clock ticks (100 a second) since the system came up; `btime` is when that was.
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      const up = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'));
      return Number.isFinite(ticks) && up !== null ? Number(up[1]) * 1000 + ticks * 10 : undefined;
    }
    const said = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const at = Date.parse(said.trim());
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** End every helper: each job it still holds ends its members. For a runner that is done. */
export function closeJobs(): void {
  helpers.clear();
  for (const child of running) {
    try {
      child.stdin?.end();
      child.kill();
    } catch {
      // gone already
    }
  }
  running.clear();
}

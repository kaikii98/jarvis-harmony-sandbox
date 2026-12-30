import { Directory } from 'expo-file-system';
import { execBusybox } from './busyboxProbe';
import {
  getHarmonyWorkspaceRootSync,
  resolveHarmonySandboxRelPath,
} from './harmonyJsSandbox';
import { execHarmonyGitCommand, isGitCommand } from './harmonyGit';
import { execHarmonyPythonCommand, isPythonCommand } from './harmonyPython';
import type { SandboxExecResult } from './sandboxBridge';

/**
 * Harmony 本地 busybox 后端：进程内 dlopen libbusybox_lib.so 调
 * busybox_lib_run（见 busyboxProbe / BusyboxProbeModule），工作区与
 * linux_file_ops / JS 沙盒共用 document/jarvis-sandbox/workspace。
 *
 * 边界（如实）：
 * - busybox applet（ls/cat/grep/sh 等）+ git 本地子集（libgit2，
 *   见 harmonyGit）+ Python 3.12 嵌入式（libjarvis_python，无 ssl/pip，
 *   见 harmonyPython）；无 Node；
 * - 命令在 App 进程内跑，崩溃可能带崩 App，超时后 worker 线程无法
 *   安全杀掉（原生侧 g_busy 会拒绝后续调用直到它自己结束，exit -4）；
 * - cwd 与命令里的 /workspace 前缀映射到工作区真实路径；cwd 本身
 *   拒绝绝对路径（/workspace 前缀除外）与 ".."，但命令内容不做
 *   路径沙箱（busybox 能读 App 有权读的任意路径），高危命令拦截
 *   在 sandboxTools 层。
 */
export const HARMONY_BUSYBOX_PACKAGE = 'harmony-busybox';
export const HARMONY_BUSYBOX_MAX_OUTPUT_CHARS = 4_000;
export const HARMONY_BUSYBOX_DEFAULT_TIMEOUT_MS = 30_000;

/** 原生不可用（dlopen/dlsym 失败或模块缺失）的退出码，调用方可远程兜底。 */
export function isHarmonyBusyboxUnavailable(exitCode: number): boolean {
  return exitCode === -10 || exitCode === -11;
}

export interface HarmonyBusyboxExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** 长任务流式输出：执行中周期回调已收到的 stdout/stderr 全文。 */
  onChunk?: (partial: { stdout: string; stderr: string }) => void;
  /** 取消信号：abort 后立即返回 -5（标记放弃，进程内 worker 无法安全杀掉）。 */
  signal?: AbortSignal;
}

function getWorkspaceRoot(): Directory {
  // 与 JS 沙盒 / linux_file_ops 同一根（含旧目录迁移），三方同目录。
  return getHarmonyWorkspaceRootSync();
}

/** 工作区真实路径（无 file://、无尾斜杠），供原生 chdir 与路径替换。 */
export function getHarmonyWorkspaceRealPath(): string {
  return getWorkspaceRoot()
    .uri.replace(/^file:\/\//, '')
    .replace(/\/+$/, '');
}

/**
 * 把 cwd 归一为工作区相对路径：'' / '/workspace' -> ''，
 * '/workspace/sub' / 'sub' -> 'sub'。其余绝对路径与 ".." 抛错
 * （复用 harmonyJsSandbox 的 resolveHarmonySandboxRelPath 校验）。
 */
export function resolveHarmonyBusyboxCwd(cwd?: string): string {
  const trimmed = (cwd ?? '').trim();
  if (!trimmed || trimmed === '/workspace' || trimmed === '/workspace/') {
    return '';
  }
  if (trimmed.startsWith('/workspace/')) {
    return resolveHarmonySandboxRelPath(trimmed.slice('/workspace/'.length));
  }
  if (trimmed.startsWith('/')) {
    throw new Error('cwd 必须是 /workspace 下的相对路径，禁止其它绝对路径。');
  }
  return resolveHarmonySandboxRelPath(trimmed);
}

/** 命令里的 /workspace 前缀替换为工作区真实路径。 */
export function replaceWorkspacePrefix(command: string, realRoot: string): string {
  return command.replace(
    /(^|[\s'"=:(])\/workspace(?=\/|\s|$|['")\];|&])/g,
    `$1${realRoot}`,
  );
}

// 含 shell 元字符（管道/重定向/变量/通配/引号/命令替换等）才走 sh -c；
// 纯简单命令切词直调 applet，避免 sh 解析差异与多余一层。
const SHELL_META_RE = /[|&;<>()$`\\"'*?~#\n\r]/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function buildBusyboxArgv(command: string): string[] {
  const trimmed = command.trim();
  if (SHELL_META_RE.test(trimmed) || ENV_ASSIGN_RE.test(trimmed)) {
    return ['sh', '-c', trimmed];
  }
  const argv = trimmed.split(/\s+/).filter(Boolean);
  // musl 静态 passwd 解析不了鸿蒙 /etc/passwd，ls -l 查用户名会冒
  // `ls: /etc/passwd: bad record`。长格式自动加 -n 显示数字 uid/gid，
  // 不查 passwd；sh -c 等其它形态靠 stripPasswdNoise 兜底过滤。
  if (argv[0] === 'ls') {
    const flags = argv.slice(1).filter((a) => /^-[a-zA-Z]+$/.test(a));
    const hasLong = flags.some((f) => f.includes('l'));
    const hasNumeric = flags.some((f) => f.includes('n'));
    if (hasLong && !hasNumeric) {
      argv.splice(1, 0, '-n');
    }
  }
  return argv;
}

// 只过滤鸿蒙 passwd/group 格式导致的精确噪音行，不吞其它 stderr。
const PASSWD_NOISE_RE =
  /^[a-zA-Z0-9_-]+: \/etc\/(passwd|group): bad record\r?$/;

export function stripPasswdNoise(stderr: string): string {
  if (!stderr.includes('bad record')) {
    return stderr;
  }
  return stderr
    .split('\n')
    .filter((line) => !PASSWD_NOISE_RE.test(line.trim()))
    .join('\n');
}

function truncateOutput(text: string, nativeTruncated?: boolean): string {
  let out = text;
  if (out.length > HARMONY_BUSYBOX_MAX_OUTPUT_CHARS) {
    out = `${out.slice(0, HARMONY_BUSYBOX_MAX_OUTPUT_CHARS)}\n... [已截断 ${out.length - HARMONY_BUSYBOX_MAX_OUTPUT_CHARS} 字符]`;
  } else if (nativeTruncated) {
    out = `${out}\n... [原生输出超过 64KB，已截断]`;
  }
  return out;
}

function errorResult(
  exitCode: number,
  stderr: string,
  cwd: string,
): SandboxExecResult {
  return {
    status: 'error',
    exitCode,
    stdout: '',
    stderr,
    pluginPackage: HARMONY_BUSYBOX_PACKAGE,
    primaryAbi: 'harmony',
    cwd,
  };
}

export async function execHarmonyBusybox(
  command: string,
  options: HarmonyBusyboxExecOptions = {},
): Promise<SandboxExecResult> {
  const trimmed = String(command ?? '').trim();
  let safeCwd = '';
  try {
    safeCwd = resolveHarmonyBusyboxCwd(options.cwd);
  } catch (error) {
    return errorResult(
      1,
      error instanceof Error ? error.message : 'cwd 不合法。',
      options.cwd ?? '',
    );
  }
  const cwdLabel = safeCwd ? `/workspace/${safeCwd}` : '/workspace';
  if (!trimmed) {
    return errorResult(1, 'busybox 命令不能为空。', cwdLabel);
  }

  // git 命令走 libgit2 本地子集（busybox 无 git applet）。
  if (isGitCommand(trimmed)) {
    const gitResult = await execHarmonyGitCommand(trimmed, safeCwd);
    if (gitResult) return gitResult;
  }
  // python3/python 走嵌入式 CPython（-c/脚本/heredoc）。
  if (isPythonCommand(trimmed)) {
    const pyResult = await execHarmonyPythonCommand(
      trimmed,
      safeCwd,
      options.timeoutMs,
    );
    if (pyResult) return pyResult;
  }

  const root = getWorkspaceRoot();
  const realRoot = root.uri.replace(/^file:\/\//, '').replace(/\/+$/, '');
  if (safeCwd) {
    const dir = new Directory(root, ...safeCwd.split('/'));
    if (!dir.exists) {
      return errorResult(1, `目录不存在：${cwdLabel}`, cwdLabel);
    }
  }
  const realCwd = safeCwd ? `${realRoot}/${safeCwd}` : realRoot;
  const argv = buildBusyboxArgv(replaceWorkspacePrefix(trimmed, realRoot));

  try {
    const streamPath = options.onChunk
      ? `${realRoot}/.jarvis-snapshots/stream-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
      : undefined;
    if (streamPath) {
      try {
        const snapDir = new Directory(root, '.jarvis-snapshots');
        if (!snapDir.exists) snapDir.create({ intermediates: true });
      } catch { /* 流式文件建不了则退化为无流式 */ }
    }
    const res = await execBusybox(argv, {
      cwd: realCwd,
      timeoutMs: options.timeoutMs ?? HARMONY_BUSYBOX_DEFAULT_TIMEOUT_MS,
      streamPath,
      onChunk: options.onChunk
        ? (partial) => options.onChunk?.({
            stdout: truncateOutput(partial.stdout, false),
            stderr: truncateOutput(stripPasswdNoise(partial.stderr), false),
          })
        : undefined,
      signal: options.signal,
    });
    return {
      status: res.exitCode === 0 ? 'ok' : 'error',
      exitCode: res.exitCode,
      stdout: truncateOutput(res.stdout ?? '', res.truncatedStdout ?? res.truncated),
      stderr: truncateOutput(
        stripPasswdNoise(res.stderr ?? '') +
          (res.exitCode === -3
            ? '\n[超时] 命令超过时限已返回；进程内 worker 无法安全杀掉，仍在后台跑至结束，期间新命令可能被拒（-4）。'
            : res.exitCode === -5
              ? '\n[已取消] 已标记放弃并返回；进程内 worker 无法安全杀掉，仍在后台跑至结束/超时，期间新命令可能被拒（-4）。'
              : ''),
        res.truncatedStderr,
      ),
      pluginPackage: HARMONY_BUSYBOX_PACKAGE,
      primaryAbi: 'harmony',
      cwd: cwdLabel,
    };
  } catch (error) {
    // 原生模块缺失/调用抛错按 dlopen 失败同级处理（-10），供上层远程兜底。
    return errorResult(
      -10,
      `busybox 原生模块不可用：${error instanceof Error ? error.message : String(error)}`,
      cwdLabel,
    );
  }
}

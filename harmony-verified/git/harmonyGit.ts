import { Platform } from 'react-native';
import { Directory } from 'expo-file-system';
import { requireNativeModule } from 'expo-modules-core';
import {
  getHarmonyWorkspaceRootSync,
  resolveHarmonySandboxRelPath,
} from './harmonyJsSandbox';
import type { SandboxExecResult } from './sandboxBridge';

/**
 * Harmony 本地 git（libgit2 子集）：进程内 dlopen libjarvis_git.so
 * （musl 静态 libgit2，同 busybox 路线），经 JarvisGit ArkTS 模块调用。
 * 只支持本地命令 init/status/add/commit/log/diff 与 --version；
 * clone/fetch/pull/push 等网络命令未接（下一批 HTTPS+PAT），如实报错，
 * 不冒充完整 git。无子进程、无钩子、无 .gitignore 全局配置。
 */

export const HARMONY_GIT_PACKAGE = 'harmony-libgit2';
export const HARMONY_GIT_SUPPORTED = [
  'init',
  'status',
  'add',
  'commit',
  'log',
  'diff',
] as const;

export interface HarmonyGitEntry {
  path: string;
  index: string;
  worktree: string;
}

export interface HarmonyGitCommit {
  oid: string;
  short: string;
  message: string;
  author: string;
  time: number;
}

export interface HarmonyGitResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  data?: {
    branch?: string | null;
    entries?: HarmonyGitEntry[];
    commits?: HarmonyGitCommit[];
    oid?: string;
    patch?: string;
    [key: string]: unknown;
  };
}

interface NativeJarvisGit {
  gitRunAsync(requestJson: string): Promise<string>;
}

function workspaceRealRoot(): string {
  return getHarmonyWorkspaceRootSync()
    .uri.replace(/^file:\/\//, '')
    .replace(/\/+$/, '');
}

/** 工作区相对目录的真实路径（'' 为根）。 */
export function harmonyGitRepoRealPath(repoRel: string): string {
  const safe = repoRel ? resolveHarmonySandboxRelPath(repoRel) : '';
  const root = workspaceRealRoot();
  return safe ? `${root}/${safe}` : root;
}

/**
 * 从 cwdRel 向上找含 .git 的目录（工作区内），返回仓库相对路径；
 * 找不到返回 null。git 命令在子目录里跑时按仓库根执行，
 * add 的路径参数需另行换算为仓库相对（见 toRepoRelPath）。
 */
export function findHarmonyGitRepoRel(cwdRel: string): string | null {
  const root = getHarmonyWorkspaceRootSync();
  let cur = cwdRel ? resolveHarmonySandboxRelPath(cwdRel) : '';
  for (;;) {
    const parts = cur ? cur.split('/') : [];
    const gitDir = new Directory(root, ...parts, '.git');
    if (gitDir.exists) return cur;
    if (!cur) return null;
    cur = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '';
  }
}

/** cwd 相对路径换算为仓库相对路径（cwd 在仓库子目录时加前缀）。 */
export function toRepoRelPath(
  repoRel: string,
  cwdRel: string,
  pathArg: string,
): string {
  if (pathArg === '.' || pathArg === '-A' || pathArg === '--all') {
    return pathArg === '.' && cwdRel !== repoRel
      ? cwdRel.slice(repoRel ? repoRel.length + 1 : 0)
      : pathArg;
  }
  const clean = pathArg.replace(/^\.\//, '').replace(/^\/workspace\/?/, '');
  if (!cwdRel || cwdRel === repoRel) return clean;
  const prefix = repoRel ? cwdRel.slice(repoRel.length + 1) : cwdRel;
  return prefix ? `${prefix}/${clean}` : clean;
}

export async function runHarmonyGit(
  cmd: string,
  repoRel: string,
  args: string[] = [],
  options: { message?: string; name?: string; email?: string } = {},
): Promise<HarmonyGitResult> {
  if ((Platform.OS as string) !== 'harmony') {
    return {
      ok: false,
      exitCode: -10,
      stdout: '',
      stderr: `local git only on harmony, current: ${Platform.OS}`,
    };
  }
  try {
    const mod = requireNativeModule<NativeJarvisGit>('JarvisGit');
    const raw = await mod.gitRunAsync(
      JSON.stringify({
        cmd,
        repo: harmonyGitRepoRealPath(repoRel),
        args,
        message: options.message ?? '',
        name: options.name ?? '',
        email: options.email ?? '',
      }),
    );
    const parsed = JSON.parse(raw) as HarmonyGitResult;
    return {
      ok: Boolean(parsed.ok),
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 1,
      stdout: parsed.stdout ?? '',
      stderr: parsed.stderr ?? '',
      data: parsed.data,
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: -10,
      stdout: '',
      stderr: `git 原生模块不可用：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 命令行切词：支持单/双引号与反斜杠转义（commit -m "a b"）。 */
export function tokenizeGitCommand(command: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? '';
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1;
        cur += command[i];
      } else {
        cur += ch;
      }
      has = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < command.length) {
      i += 1;
      cur += command[i] ?? '';
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) {
        tokens.push(cur);
        cur = '';
        has = false;
      }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) tokens.push(cur);
  return tokens;
}

export function isGitCommand(command: string): boolean {
  return /^\s*git(\s|$)/.test(command);
}

function execResult(
  result: HarmonyGitResult,
  cwdLabel: string,
): SandboxExecResult {
  return {
    status: result.exitCode === 0 ? 'ok' : 'error',
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    pluginPackage: HARMONY_GIT_PACKAGE,
    primaryAbi: 'harmony',
    cwd: cwdLabel,
  };
}

/**
 * linux_exec 的 git 路由：命令以 git 开头时走 libgit2 子集，
 * 返回 SandboxExecResult；非 git 命令返回 null 交回 busybox。
 * cwdRel 为工作区相对 cwd（'' 为根）。
 */
export async function execHarmonyGitCommand(
  command: string,
  cwdRel: string,
): Promise<SandboxExecResult | null> {
  if (!isGitCommand(command)) return null;
  const cwdLabel = cwdRel ? `/workspace/${cwdRel}` : '/workspace';
  const tokens = tokenizeGitCommand(command.trim());
  const sub = tokens[1] ?? '';
  const rest = tokens.slice(2);

  if (sub === '--version' || sub === 'version' || sub === '-v') {
    return execResult(
      {
        ok: true,
        exitCode: 0,
        stdout: 'git version libgit2 (JarvisAI Harmony local subset)\n',
        stderr: '',
      },
      cwdLabel,
    );
  }
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    return execResult(
      {
        ok: true,
        exitCode: 0,
        stdout: `usage: git <command> (Harmony local subset: ${HARMONY_GIT_SUPPORTED.join('/')})\n`,
        stderr: '',
      },
      cwdLabel,
    );
  }
  if (!(HARMONY_GIT_SUPPORTED as readonly string[]).includes(sub)) {
    return execResult(
      {
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: `git: '${sub}' is not supported in Harmony local git (libgit2 subset: ${HARMONY_GIT_SUPPORTED.join('/')}; network commands not yet)\n`,
      },
      cwdLabel,
    );
  }

  if (sub === 'init') {
    const target = rest.find((a) => !a.startsWith('-')) ?? '';
    let repoRel = cwdRel;
    try {
      if (target && target !== '.') {
        const clean = target.replace(/^\/workspace\/?/, '');
        repoRel = resolveHarmonySandboxRelPath(
          cwdRel ? `${cwdRel}/${clean}` : clean,
        );
      }
    } catch (error) {
      return execResult(
        {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        },
        cwdLabel,
      );
    }
    // 目标目录不存在时先建（git init <dir> 语义）。
    try {
      const root = getHarmonyWorkspaceRootSync();
      const dir = repoRel
        ? new Directory(root, ...repoRel.split('/'))
        : root;
      if (!dir.exists) dir.create({ intermediates: true });
    } catch {
      // 建目录失败交给原生 init 报错。
    }
    return execResult(await runHarmonyGit('init', repoRel), cwdLabel);
  }

  const repoRel = findHarmonyGitRepoRel(cwdRel);
  if (repoRel === null) {
    return execResult(
      {
        ok: false,
        exitCode: 128,
        stdout: '',
        stderr:
          'fatal: not a git repository (or any of the parent directories): .git\n',
      },
      cwdLabel,
    );
  }

  if (sub === 'add') {
    if (rest.length === 0) {
      return execResult(
        {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: 'Nothing specified, nothing added.\n',
        },
        cwdLabel,
      );
    }
    const args = rest.map((a) =>
      a.startsWith('-') ? a : toRepoRelPath(repoRel, cwdRel, a),
    );
    return execResult(await runHarmonyGit('add', repoRel, args), cwdLabel);
  }

  if (sub === 'commit') {
    let message = '';
    const args: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i] ?? '';
      if (a === '-m' || a === '--message') {
        message = rest[i + 1] ?? '';
        i += 1;
      } else if (a.startsWith('-m') && a.length > 2) {
        message = a.slice(2);
      } else if (a.startsWith('--message=')) {
        message = a.slice('--message='.length);
      } else {
        args.push(a);
      }
    }
    if (!message) {
      return execResult(
        {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr:
            'Aborting commit: Harmony local git requires -m <message> (no editor).\n',
        },
        cwdLabel,
      );
    }
    return execResult(
      await runHarmonyGit('commit', repoRel, args, { message }),
      cwdLabel,
    );
  }

  if (sub === 'log') {
    const args: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i] ?? '';
      if (a === '--oneline') continue;
      if (a === '-n' && rest[i + 1]) {
        args.push(rest[i + 1] ?? '');
        i += 1;
      } else if (/^-\d+$/.test(a)) {
        args.push(a.slice(1));
      } else if (a.startsWith('--max-count=')) {
        args.push(a.slice('--max-count='.length));
      }
      // 其余 log 选项子集忽略（输出恒为 oneline 形态）。
    }
    return execResult(await runHarmonyGit('log', repoRel, args), cwdLabel);
  }

  if (sub === 'diff') {
    const args = rest
      .filter((a) => !a.startsWith('-'))
      .map((a) => toRepoRelPath(repoRel, cwdRel, a));
    return execResult(await runHarmonyGit('diff', repoRel, args), cwdLabel);
  }

  // status
  return execResult(await runHarmonyGit('status', repoRel, rest), cwdLabel);
}

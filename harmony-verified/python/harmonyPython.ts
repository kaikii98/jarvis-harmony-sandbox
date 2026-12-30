import * as FileSystem from 'expo-file-system/legacy';
import { execPython } from './pythonProbe';
import { tokenizeGitCommand } from './harmonyGit';
import {
  getHarmonyWorkspaceRootSync,
  resolveHarmonySandboxRelPath,
} from './harmonyJsSandbox';
import type { SandboxExecResult } from './sandboxBridge';

/**
 * linux_exec / 工作台终端的 python 路由：python3/python 命令走嵌入式
 * CPython 3.12.15（libjarvis_python.so，进程内 dlopen，同 busybox 路线）。
 * 支持 -c 代码、脚本文件、- stdin（heredoc）、--version；sys.argv 注入。
 * 边界：无 ssl/https、无 pip、无子进程、二进制扩展装不了（见 pythonProbe）。
 */
export const HARMONY_PYTHON_PACKAGE = 'harmony-python';

export function isPythonCommand(command: string): boolean {
  return /^(python3|python)(\s|$)/.test(command.trim());
}

function result(
  exitCode: number,
  stdout: string,
  stderr: string,
  cwdLabel: string,
): SandboxExecResult {
  return {
    status: exitCode === 0 ? 'ok' : 'error',
    exitCode,
    stdout,
    stderr,
    pluginPackage: HARMONY_PYTHON_PACKAGE,
    primaryAbi: 'harmony',
    cwd: cwdLabel,
  };
}

function preamble(argv: string[], file?: string): string {
  const lines = [
    'import sys as _jarvis_sys',
    `_jarvis_sys.argv = ${JSON.stringify(argv)}`,
  ];
  if (file) lines.push(`__file__ = ${JSON.stringify(file)}`);
  return `${lines.join('\n')}\n`;
}

export async function execHarmonyPythonCommand(
  command: string,
  cwdRel: string,
  timeoutMs?: number,
): Promise<SandboxExecResult | null> {
  const trimmed = command.trim();
  if (!isPythonCommand(trimmed)) return null;
  const cwdLabel = cwdRel ? `/workspace/${cwdRel}` : '/workspace';
  const rootUri = getHarmonyWorkspaceRootSync().uri.replace(/\/+$/, '');
  const realRoot = rootUri.replace(/^file:\/\//, '');
  const realCwd = cwdRel ? `${realRoot}/${cwdRel}` : realRoot;

  // heredoc stdin: python3 - <<'PY' ... PY  /  python3 <<EOF ... EOF
  const heredoc = trimmed.match(
    /^(?:python3|python)(?:\s+-)?\s*<<-?\s*'?([A-Za-z_][A-Za-z0-9_]*)'?\s*\n([\s\S]*?)\n\1\s*$/,
  );
  if (heredoc) {
    const r = await execPython(preamble(['-']) + (heredoc[2] ?? ''), {
      cwd: realCwd,
      timeoutMs,
    });
    return result(r.exitCode, r.stdout, r.stderr, cwdLabel);
  }

  const tokens = tokenizeGitCommand(trimmed);
  const args = tokens.slice(1);
  const first = args[0] ?? '';

  if (first === '--version' || first === '-V' || first === 'version') {
    return result(
      0,
      'Python 3.12.15 (JarvisAI Harmony embedded, no ssl/pip)\n',
      '',
      cwdLabel,
    );
  }
  if (!first || first === '--help' || first === '-h') {
    return result(
      0,
      'usage: python3 [-c code | script.py [args...] | - <<EOF]\n',
      '',
      cwdLabel,
    );
  }
  if (first === '-m') {
    return result(
      1,
      '',
      `python3: -m ${args[1] ?? ''} not supported in Harmony embedded python (no pip/ssl); run a script file or -c instead\n`,
      cwdLabel,
    );
  }
  if (first === '-c') {
    const code = args[1] ?? '';
    if (!code) return result(1, '', 'python3: -c requires code\n', cwdLabel);
    const r = await execPython(preamble(['-c', ...args.slice(2)]) + code, {
      cwd: realCwd,
      timeoutMs,
    });
    return result(r.exitCode, r.stdout, r.stderr, cwdLabel);
  }
  if (first === '-') {
    return result(
      1,
      '',
      'python3: stdin needs heredoc form: python3 - <<\'PY\' ... PY\n',
      cwdLabel,
    );
  }
  if (first.startsWith('-')) {
    return result(1, '', `python3: unsupported option ${first}\n`, cwdLabel);
  }
  // 脚本文件：相对 cwd，/workspace 前缀归一，禁止越界
  let scriptRel: string;
  try {
    const clean = first.replace(/^\/workspace\/?/, '').replace(/^\.\//, '');
    scriptRel = resolveHarmonySandboxRelPath(
      first.startsWith('/workspace') || !cwdRel ? clean : `${cwdRel}/${clean}`,
    );
  } catch (error) {
    return result(
      1,
      '',
      `${error instanceof Error ? error.message : String(error)}\n`,
      cwdLabel,
    );
  }
  let code: string;
  try {
    code = await FileSystem.readAsStringAsync(`${rootUri}/${scriptRel}`);
  } catch {
    return result(
      1,
      '',
      `python3: can't open file '/workspace/${scriptRel}': No such file\n`,
      cwdLabel,
    );
  }
  const r = await execPython(
    preamble([first, ...args.slice(1)], `${realRoot}/${scriptRel}`) + code,
    { cwd: realCwd, timeoutMs },
  );
  return result(r.exitCode, r.stdout, r.stderr, cwdLabel);
}

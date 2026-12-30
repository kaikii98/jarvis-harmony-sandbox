import { Platform } from 'react-native';
import { requireNativeModule } from 'expo-modules-core';
import * as FileSystem from 'expo-file-system/legacy';
import { getHarmonyWorkspaceRootSync } from './harmonyJsSandbox';

/**
 * Harmony 嵌入式 Python 最小验证（CPython 3.12.15，静态扩展，
 * 进程内 dlopen libjarvis_python.so，同 busybox/libgit2 路线）。
 *
 * 边界（如实标注，不冒充完整 Python）：
 * - 解释器常驻、串行；每次运行新 globals，sys.path=[cwd, 标准库 zip]。
 * - 标准库 zip 内嵌在 .so 里，首次运行解到 documentDirectory/python-home。
 * - 无 _ssl（import ssl 失败、无 https）、无 pip（纯 Python 包需手动
 *   放进工作区）、无 _ctypes/_bz2/_lzma、二进制扩展装不了。
 * - 子进程不可用（execve 死路）：subprocess/os.system 会失败。
 * - hashlib 走内置哈希（无 OpenSSL）；sqlite3/zlib 静态编入可用。
 * - timeoutMs 靠中断纯 Python 循环（exitCode -3）；阻塞的 C 调用
 *   （sleep/网络 recv）要等它返回才中断，超时后按标记放弃处理。
 * - 脚本崩溃（段错误）会带崩 App，同 busybox。
 */

export interface PythonRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

export interface ExecPythonOptions {
  /** 真实文件系统路径（非 /workspace 逻辑路径）；默认工作区根。 */
  cwd?: string;
  /** 默认 15000；0 表示不设超时（不推荐）。 */
  timeoutMs?: number;
}

interface NativeJarvisPython {
  pythonRunAsync(requestJson: string): Promise<string>;
}

function plainPath(path: string): string {
  return path.replace(/^file:\/\//, '').replace(/\/+$/, '');
}

function pythonHomeDir(): string {
  const base = plainPath(FileSystem.documentDirectory ?? '');
  return base ? `${base}/python-home` : '';
}

function workspaceRealRoot(): string {
  return plainPath(getHarmonyWorkspaceRootSync().uri);
}

export async function execPython(
  code: string,
  options: ExecPythonOptions = {},
): Promise<PythonRunResult> {
  if ((Platform.OS as string) !== 'harmony') {
    return {
      ok: false,
      exitCode: -10,
      stdout: '',
      stderr: `embedded python only on harmony, current: ${Platform.OS}`,
      truncated: false,
      timedOut: false,
    };
  }
  const mod = requireNativeModule<NativeJarvisPython>('JarvisPython');
  const raw = await mod.pythonRunAsync(
    JSON.stringify({
      code,
      cwd: options.cwd ?? workspaceRealRoot(),
      homeDir: pythonHomeDir(),
      timeoutMs: options.timeoutMs ?? 15000,
    }),
  );
  return JSON.parse(raw) as PythonRunResult;
}

const PROBE_CASES: readonly { id: string; code: string }[] = [
  {
    id: 'version+print',
    code: 'import sys\nprint(sys.version)\nprint("hello-harmony-python")',
  },
  {
    id: 'json',
    code: 'import json\nprint(json.dumps({"a": [1, 2, 3], "b": "中文"}, ensure_ascii=False))',
  },
  {
    id: 'hashlib',
    code: 'import hashlib\nprint(hashlib.sha256(b"jarvis").hexdigest())',
  },
  {
    id: 'zlib',
    code: 'import zlib\nprint(len(zlib.compress(b"x" * 1000)))',
  },
  {
    id: 'sqlite3',
    code: [
      'import sqlite3',
      'con = sqlite3.connect(":memory:")',
      'con.execute("create table t (v text)")',
      'con.execute("insert into t values (?)", ("ok",))',
      'print(sqlite3.sqlite_version, con.execute("select v from t").fetchone()[0])',
    ].join('\n'),
  },
  {
    id: 'ssl(预期失败:无_ssl)',
    code: 'import ssl\nprint(ssl.OPENSSL_VERSION)',
  },
];

export async function runPythonProbeSuite(): Promise<string> {
  const lines: string[] = [];
  for (const c of PROBE_CASES) {
    try {
      const r = await execPython(c.code);
      lines.push(
        `[${c.id}] exit=${r.exitCode} timedOut=${r.timedOut}\nstdout=${JSON.stringify(r.stdout)}\nstderr=${JSON.stringify(r.stderr)}`,
      );
    } catch (err) {
      lines.push(
        `[${c.id}] ERROR ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return lines.join('\n\n');
}

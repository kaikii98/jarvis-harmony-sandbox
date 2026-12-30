import { Directory, File, Paths } from 'expo-file-system';
import type {
  SandboxExecResult,
  SandboxFileEntry,
  SandboxWriteResult,
} from './sandboxBridge';

/**
 * Harmony A+C 沙盒的 C 路线：Hermes 内受限 JS 执行 + expo-file-system 私有工作区。
 *
 * 能力边界（如实）：
 * - 只执行 JS，不提供 Python / Git / Shell；仅白名单全局对象与工作区相对路径文件 API；
 * - 同步执行，无法在 JS 层硬中断死循环；以 64KB 代码长度上限与上层 L3 审批作为兜底，
 *   不冒充进程级隔离。需要跑外部命令走 A 路线（远程桥接）。
 */
export const HARMONY_JS_WORKSPACE_SEGMENTS = ['jarvis-sandbox', 'workspace'] as const;
export const HARMONY_JS_MAX_CODE_CHARS = 64_000;
export const HARMONY_JS_MAX_OUTPUT_CHARS = 4_000;

export function resolveHarmonySandboxRelPath(relPath: string): string {
  const trimmed = relPath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed.length === 0) {
    return '';
  }
  if (
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('~') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.split('/').some((seg) => seg === '..')
  ) {
    throw new Error('工作区路径必须是安全的相对路径，禁止绝对路径与 ".."。');
  }
  return trimmed;
}

function getWorkspaceRoot(): Directory {
  return new Directory(Paths.document, ...HARMONY_JS_WORKSPACE_SEGMENTS);
}

/**
 * 旧版/其它入口可能落过文件的目录（JS 沙盒、file_ops、busybox 现已
 * 统一到 document/jarvis-sandbox/workspace）。首次访问工作区时把这些
 * 目录里的文件复制进来（同名不覆盖、旧文件不删），避免 preview_card.html
 * 这类旧文件在 ls /workspace 里看不到。
 */
const LEGACY_WORKSPACE_ROOTS: ReadonlyArray<() => Directory> = [
  () => new Directory(Paths.document, 'workspace'),
  () => new Directory(Paths.document, 'jarvis-workspace'),
  () => new Directory(Paths.cache, ...HARMONY_JS_WORKSPACE_SEGMENTS),
  () => new Directory(Paths.cache, 'workspace'),
];

let legacyMigrationDone = false;

function migrateLegacyDirSync(source: Directory, target: Directory, depth: number): void {
  if (depth > 6 || !source.exists) {
    return;
  }
  for (const entry of source.list()) {
    try {
      if (entry instanceof Directory) {
        // jarvis-sandbox 本体只迁散文件，workspace 子目录即统一目录本身，跳过。
        if (entry.name === 'workspace' && target.uri.endsWith('/jarvis-sandbox/workspace')) {
          continue;
        }
        const child = new Directory(target, entry.name);
        if (!child.exists) {
          child.create({ intermediates: true });
        }
        migrateLegacyDirSync(entry, child, depth + 1);
      } else {
        const dest = new File(target, entry.name);
        if (dest.exists) {
          continue;
        }
        const copyable = entry as unknown as {
          copy?: (destination: File) => void;
        };
        if (typeof copyable.copy === 'function') {
          copyable.copy(dest);
        } else if ((entry.size ?? 0) <= 1024 * 1024) {
          dest.create();
          dest.write(entry.textSync());
        }
      }
    } catch {
      // 单个旧文件迁移失败不阻断工作区使用。
    }
  }
}

function migrateLegacyWorkspacesSync(root: Directory): void {
  if (legacyMigrationDone) {
    return;
  }
  legacyMigrationDone = true;
  for (const makeLegacy of LEGACY_WORKSPACE_ROOTS) {
    try {
      const legacy = makeLegacy();
      if (legacy.uri.replace(/\/+$/, '') === root.uri.replace(/\/+$/, '')) {
        continue;
      }
      migrateLegacyDirSync(legacy, root, 0);
    } catch {
      // 旧目录不存在/不可读时跳过。
    }
  }
  // document/jarvis-sandbox 下的散文件（不在 workspace 子目录里的）。
  try {
    migrateLegacyDirSync(new Directory(Paths.document, 'jarvis-sandbox'), root, 0);
  } catch {
    // 同上。
  }
}

/** 三方（JS 沙盒 / linux_file_ops / busybox）共用的统一工作区根。 */
export function getHarmonyWorkspaceRootSync(): Directory {
  const root = getWorkspaceRoot();
  if (!root.exists) {
    root.create({ intermediates: true });
  }
  migrateLegacyWorkspacesSync(root);
  return root;
}

function getWorkspaceRootSync(): Directory {
  return getHarmonyWorkspaceRootSync();
}

function resolveDirectorySync(relPath: string): { dir: Directory; safe: string } {
  const root = getWorkspaceRootSync();
  const safe = resolveHarmonySandboxRelPath(relPath);
  if (!safe) {
    return { dir: root, safe: '' };
  }
  const dir = new Directory(root, ...safe.split('/'));
  if (!dir.exists) {
    throw new Error(`目录不存在：/workspace/${safe}`);
  }
  return { dir, safe };
}

function resolveFileSync(relPath: string, ensureParent: boolean): { file: File; safe: string } {
  const safe = resolveHarmonySandboxRelPath(relPath);
  if (!safe) {
    throw new Error('必须提供相对文件路径。');
  }
  const segments = safe.split('/');
  const fileName = segments.pop();
  if (!fileName) {
    throw new Error('必须提供相对文件路径。');
  }
  const root = getWorkspaceRootSync();
  const parent = new Directory(root, ...segments);
  if (ensureParent && !parent.exists) {
    parent.create({ intermediates: true });
  }
  return { file: new File(parent, fileName), safe };
}

function listEntriesSync(relPath: string): SandboxFileEntry[] {
  const { dir, safe } = resolveDirectorySync(relPath);
  return dir.list().map((entry) => {
    const isDirectory = entry instanceof Directory;
    // 鸿蒙 expo-file-system 的 info()/size 个别条目会抛
    // "Cannot read property buffer of undefined"，逐条兜底不整表失败。
    let size = 0;
    let lastModified = 0;
    try {
      const info = entry.info() as { size?: number; lastModified?: number } | undefined;
      size = info?.size ?? 0;
      lastModified = info?.lastModified != null ? Number(info.lastModified) : 0;
    } catch {
      try { size = (entry as { size?: number }).size ?? 0; } catch { size = 0; }
    }
    return {
      name: entry.name,
      path: safe ? `${safe}/${entry.name}` : entry.name,
      isDirectory,
      size: isDirectory ? 0 : size,
      modifiedAt: Number.isFinite(lastModified) ? lastModified : 0,
    };
  });
}

function readFileSync(relPath: string): string {
  const { file, safe } = resolveFileSync(relPath, false);
  if (!file.exists) {
    throw new Error(`文件不存在：/workspace/${safe}`);
  }
  try {
    return file.textSync();
  } catch {
    // 鸿蒙 textSync 可能因 buffer 差异抛错，退到字节手动 UTF-8 解码。
    const bytes = (file as unknown as { bytesSync?: () => Uint8Array }).bytesSync?.();
    if (!bytes) throw new Error(`读取文件失败：/workspace/${safe}`);
    return decodeUtf8(bytes);
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i] ?? 0;
    if (b < 0x80) { out += String.fromCharCode(b); i += 1; }
    else if (b < 0xe0) { out += String.fromCharCode(((b & 0x1f) << 6) | ((bytes[i+1] ?? 0) & 0x3f)); i += 2; }
    else if (b < 0xf0) { out += String.fromCharCode(((b & 0x0f) << 12) | (((bytes[i+1] ?? 0) & 0x3f) << 6) | ((bytes[i+2] ?? 0) & 0x3f)); i += 3; }
    else {
      const cp = ((b & 0x07) << 18) | (((bytes[i+1] ?? 0) & 0x3f) << 12) | (((bytes[i+2] ?? 0) & 0x3f) << 6) | ((bytes[i+3] ?? 0) & 0x3f);
      out += String.fromCodePoint(cp); i += 4;
    }
  }
  return out;
}

function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(bytes);
}

function writeFileSync(relPath: string, content: string): SandboxWriteResult {
  const { file, safe } = resolveFileSync(relPath, true);
  if (!file.exists) {
    file.create();
  }
  try {
    file.write(content);
  } catch {
    // 鸿蒙 File.write(string) 内部编码可能抛 buffer undefined，
    // 退到手动 UTF-8 字节写入。
    (file as unknown as { write: (b: Uint8Array) => void }).write(encodeUtf8(content));
  }
  let bytes = encodeUtf8(content).length;
  try { bytes = file.size ?? bytes; } catch { /* 保留计算值 */ }
  return { ok: true, path: `/workspace/${safe}`, bytes };
}

export async function listHarmonyWorkspaceFiles(relPath = ''): Promise<SandboxFileEntry[]> {
  return listEntriesSync(relPath);
}

export async function readHarmonyWorkspaceFile(relPath: string): Promise<string> {
  return readFileSync(relPath);
}

export async function writeHarmonyWorkspaceFile(
  relPath: string,
  content: string,
): Promise<SandboxWriteResult> {
  return writeFileSync(relPath, content);
}

function formatConsoleArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function truncateOutput(text: string): string {
  if (text.length <= HARMONY_JS_MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, HARMONY_JS_MAX_OUTPUT_CHARS)}\n... [已截断 ${text.length - HARMONY_JS_MAX_OUTPUT_CHARS} 字符]`;
}

export interface HarmonyJsExecOptions {
  cwd?: string;
}

/**
 * 在 Hermes 内执行受限 JS 片段，复用 SandboxExecResult 契约。
 * 注入的 fs API 全部经过 resolveHarmonySandboxRelPath 校验，禁止越出私有工作区。
 */
export async function execHarmonyJsSandbox(
  code: string,
  options: HarmonyJsExecOptions = {},
): Promise<SandboxExecResult> {
  const cwd = resolveHarmonySandboxRelPath(options.cwd ?? '');
  const source = String(code ?? '').trim();
  if (!source) {
    return {
      status: 'error',
      exitCode: 1,
      stdout: '',
      stderr: 'JS 沙盒必须提供非空代码。',
      pluginPackage: 'harmony-js-sandbox',
      primaryAbi: 'harmony',
      cwd,
    };
  }
  if (source.length > HARMONY_JS_MAX_CODE_CHARS) {
    return {
      status: 'error',
      exitCode: 1,
      stdout: '',
      stderr: `JS 沙盒代码超过 ${HARMONY_JS_MAX_CODE_CHARS} 字符上限。`,
      pluginPackage: 'harmony-js-sandbox',
      primaryAbi: 'harmony',
      cwd,
    };
  }

  let stdout = '';
  let stderr = '';
  const append = (target: 'stdout' | 'stderr', args: unknown[]) => {
    const line = `${args.map(formatConsoleArg).join(' ')}\n`;
    if (target === 'stdout') {
      stdout = truncateOutput(stdout + line);
    } else {
      stderr = truncateOutput(stderr + line);
    }
  };
  const consoleShim = {
    log: (...args: unknown[]) => append('stdout', args),
    info: (...args: unknown[]) => append('stdout', args),
    debug: (...args: unknown[]) => append('stdout', args),
    warn: (...args: unknown[]) => append('stderr', args),
    error: (...args: unknown[]) => append('stderr', args),
  };
  const resolveForJs = (relPath: string): string => {
    const safe = resolveHarmonySandboxRelPath(relPath);
    return cwd && safe ? `${cwd}/${safe}` : (cwd || safe);
  };
  const fsShim = {
    readFile: (relPath: string) => readFileSync(resolveForJs(relPath)),
    writeFile: (relPath: string, content: string) => {
      const target = resolveForJs(relPath);
      // 写入前留 Diff 基线快照（与 workspaceSnapshots 同格式；此处
      // 内联避免与 sandboxBridge 循环引用）。失败不阻断写入。
      try {
        if (target && !target.startsWith('.jarvis-snapshots/')) {
          let old = '';
          try { old = readFileSync(target); } catch { old = ''; }
          writeFileSync(`.jarvis-snapshots/${encodeURIComponent(target)}.snap`, old);
        }
      } catch { /* 快照失败不阻断 */ }
      return writeFileSync(target, content);
    },
    listDir: (relPath = '') => listEntriesSync(resolveForJs(relPath)),
  };

  const sandbox: Record<string, unknown> = {
    console: consoleShim,
    print: (...args: unknown[]) => append('stdout', args),
    fs: fsShim,
    JSON,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Error,
    TypeError,
    RangeError,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
  };
  const names = Object.keys(sandbox);
  const values = names.map((key) => sandbox[key]);

  try {
    // eslint-disable-next-line no-new-func
    const runner = new Function(...names, `"use strict";\n${source}`);
    const result = runner(...values);
    if (result !== undefined && result !== null && stdout.length === 0) {
      stdout = truncateOutput(`${formatConsoleArg(result)}\n`);
    }
    return {
      status: 'ok',
      exitCode: 0,
      stdout,
      stderr,
      pluginPackage: 'harmony-js-sandbox',
      primaryAbi: 'harmony',
      cwd,
    };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return {
      status: 'error',
      exitCode: 1,
      stdout,
      stderr: truncateOutput(stderr + `${message}\n`),
      pluginPackage: 'harmony-js-sandbox',
      primaryAbi: 'harmony',
      cwd,
    };
  }
}

/** 直接用文件系统建目录（不要走 busybox sh -c mkdir，ash 内跑外部 applet 可能带崩进程）。 */
export async function createHarmonyWorkspaceDirectory(relPath: string): Promise<void> {
  const safe = resolveHarmonySandboxRelPath(relPath);
  if (!safe) throw new Error('目录名不能为空。');
  const dir = new Directory(getWorkspaceRootSync(), ...safe.split('/'));
  if (!dir.exists) dir.create({ intermediates: true });
}

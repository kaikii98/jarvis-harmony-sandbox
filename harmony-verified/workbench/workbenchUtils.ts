import type { SandboxFileEntry } from '@/services/sandbox/sandboxBridge';

/** 编辑器可打开的文本上限：超过只提示、不载入，避免大文件卡死编辑框。 */
export const WORKBENCH_MAX_EDIT_BYTES = 512 * 1024;

const BINARY_EXT_RE =
  /\.(png|jpe?g|gif|webp|bmp|ico|mp3|mp4|mov|avi|mkv|wav|zip|gz|tar|rar|7z|pdf|so|o|a|dex|hap|apk|bin|exe|dll|woff2?|ttf|otf|db|sqlite)$/i;

export function isHtmlFile(path: string): boolean {
  return /\.html?$/i.test(path);
}

export function isBinaryFile(name: string): boolean {
  return BINARY_EXT_RE.test(name);
}

/**
 * 新建项目/文件名的校验：单段名称，禁止路径分隔符与保留名。
 * 返回错误文案，合法时返回 null。
 */
export function validateNewName(raw: string): string | null {
  const name = raw.trim();
  if (name.length === 0) return '名称不能为空。';
  if (name.length > 64) return '名称太长（最多 64 个字符）。';
  if (name === '.' || name === '..') return '名称不能是 . 或 ..。';
  if (/[/\\:*?"<>|'\0]/.test(name)) {
    return '名称不能包含 / \\ : * ? " < > | 或单引号。';
  }
  if (name.startsWith('.')) return '名称不能以 . 开头。';
  return null;
}

export function joinRelPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name;
}

export function parentRelPath(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx <= 0 ? '' : relPath.slice(0, idx);
}

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

/** 面包屑：工作区根 + 逐段累积路径。 */
export function breadcrumbSegments(relPath: string): BreadcrumbSegment[] {
  const segments: BreadcrumbSegment[] = [{ label: '工作区', path: '' }];
  if (!relPath) return segments;
  let acc = '';
  for (const part of relPath.split('/').filter(Boolean)) {
    acc = acc ? `${acc}/${part}` : part;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

/** 目录在前、名称升序。 */
export function sortEntries(
  entries: readonly SandboxFileEntry[],
): SandboxFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
}

/** 最近修改文件（git 状态降级用）：只要文件，按 modifiedAt 倒序取 top。 */
export function recentFiles(
  entries: readonly SandboxFileEntry[],
  limit = 20,
): SandboxFileEntry[] {
  return entries
    .filter((entry) => !entry.isDirectory)
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .slice(0, limit);
}

export function formatFileSize(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatModifiedAt(modifiedAt: number): string {
  if (!modifiedAt) return '时间未知';
  const date = new Date(modifiedAt);
  if (Number.isNaN(date.getTime())) return '时间未知';
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/**
 * 终端 `cd` 目标解析（每条命令独立执行，cd 靠改当前目录实现）：
 * 支持 cd、cd ..、cd 子目录、cd /workspace/子目录；越出工作区返回 null。
 */
export function resolveCdTarget(currentRelPath: string, arg: string): string | null {
  const trimmed = arg.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed || trimmed === '/workspace' || trimmed === '~' || trimmed === '.') {
    return trimmed === '.' ? currentRelPath : '';
  }
  let rel = trimmed;
  let parts = currentRelPath ? currentRelPath.split('/') : [];
  if (rel.startsWith('/workspace/')) {
    rel = rel.slice('/workspace/'.length);
    parts = [];
  } else if (rel.startsWith('/')) {
    return null;
  }
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

/**
 * 终端多命令拆分：支持中文逗号/顿号/分号与英文分号分隔
 * （如「pwd、ls -la，cat a.txt」），引号内不拆。逐条独立执行，
 * 避免整串进 sh -c 跑外部 applet（ash fork 受限可能带崩进程）。
 */
export function splitTerminalCommands(raw: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '，' || ch === '、' || ch === '；' || ch === ';') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/* ------------------------------------------------------------------ */
/* 红绿行级 diff（快照 vs 当前内容）                                    */
/* ------------------------------------------------------------------ */

export type DiffRowType = 'context' | 'add' | 'remove';

export interface DiffRow {
  type: DiffRowType;
  text: string;
  /** 旧文件行号（1 起），add 行无此字段。 */
  oldLine?: number;
  /** 新文件行号（1 起），remove 行无此字段。 */
  newLine?: number;
}

export interface DiffStats {
  added: number;
  removed: number;
  unchanged: number;
}

export interface LineDiffResult {
  rows: DiffRow[];
  stats: DiffStats;
  /**
   * true 表示中段超过行数上限、未跑 LCS，降级为
   * 「公共前缀/后缀裁剪 + 中段整块删/增」，结果仍正确但不最细。
   */
  degraded: boolean;
}

/** LCS 中段单侧行数上限，超过降级，避免大文件 DP 卡死。 */
export const DIFF_MAX_LINES = 2000;

function splitDiffLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r\n|\r|\n/);
  // 末尾换行不产生多余空行（"a\n" 与 "a" 视为无差异）。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * 行级 diff：先裁公共前缀/后缀，中段跑 LCS；
 * 中段任一侧超过 maxLines（默认 2000）时降级为整块 remove+add。
 * 变更块内顺序为先 remove 后 add。
 */
export function computeLineDiff(
  oldText: string,
  newText: string,
  maxLines: number = DIFF_MAX_LINES,
): LineDiffResult {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  const rows: DiffRow[] = [];
  const stats: DiffStats = { added: 0, removed: 0, unchanged: 0 };
  let degraded = false;

  const pushContext = (oldIdx: number, newIdx: number) => {
    rows.push({
      type: 'context',
      text: oldLines[oldIdx] ?? '',
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
    stats.unchanged += 1;
  };
  const pushRemove = (oldIdx: number) => {
    rows.push({ type: 'remove', text: oldLines[oldIdx] ?? '', oldLine: oldIdx + 1 });
    stats.removed += 1;
  };
  const pushAdd = (newIdx: number) => {
    rows.push({ type: 'add', text: newLines[newIdx] ?? '', newLine: newIdx + 1 });
    stats.added += 1;
  };

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  for (let i = 0; i < prefix; i += 1) pushContext(i, i);

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  if (oldMid.length > maxLines || newMid.length > maxLines) {
    degraded = true;
    oldMid.forEach((_, i) => pushRemove(prefix + i));
    newMid.forEach((_, j) => pushAdd(prefix + j));
  } else if (oldMid.length > 0 || newMid.length > 0) {
    const m = oldMid.length;
    const n = newMid.length;
    // dp[i][j] = oldMid[i..] 与 newMid[j..] 的 LCS 长度，扁平存储。
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * width + j] =
          oldMid[i] === newMid[j]
            ? (dp[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldMid[i] === newMid[j]) {
        pushContext(prefix + i, prefix + j);
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + j + 1] ?? 0)) {
        // 平局先 remove，保证变更块内红在绿前。
        pushRemove(prefix + i);
        i += 1;
      } else {
        pushAdd(prefix + j);
        j += 1;
      }
    }
    while (i < m) {
      pushRemove(prefix + i);
      i += 1;
    }
    while (j < n) {
      pushAdd(prefix + j);
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    pushContext(
      oldLines.length - suffix + k,
      newLines.length - suffix + k,
    );
  }

  return { rows, stats, degraded };
}

export interface DiffCollapsedRow {
  type: 'collapsed';
  /** 被折叠掉的未变更行数。 */
  count: number;
}

export type CollapsedDiffRow = DiffRow | DiffCollapsedRow;

/**
 * 上下文折叠：只保留变更行及其前后 contextLines 行（默认 3），
 * 其余连续 context 段替换为 { type: 'collapsed', count } 标记行。
 * 无变更时整段折叠为一个标记（count = 总行数）。
 */
export function collapseDiffRows(
  rows: readonly DiffRow[],
  contextLines = 3,
): CollapsedDiffRow[] {
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, idx) => {
    if (row.type === 'context') return;
    const from = Math.max(0, idx - contextLines);
    const to = Math.min(rows.length - 1, idx + contextLines);
    for (let k = from; k <= to; k += 1) keep[k] = true;
  });

  const out: CollapsedDiffRow[] = [];
  let hidden = 0;
  const flushHidden = () => {
    if (hidden > 0) out.push({ type: 'collapsed', count: hidden });
    hidden = 0;
  };
  rows.forEach((row, idx) => {
    if (keep[idx]) {
      flushHidden();
      out.push(row);
    } else {
      hidden += 1;
    }
  });
  flushHidden();
  return out;
}

/* ------------------------------------------------------------------ */
/* 编辑快照路径（保存前把旧内容存一份，供 diff/回滚）                    */
/* ------------------------------------------------------------------ */

/** 工作区根下的快照目录（隐藏目录，文件树不展示）。 */
export const SNAPSHOT_DIR = '.jarvis-snapshots';

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/^\.\//, '').replace(/^\//, '');
}

/**
 * 源文件相对路径 → 快照相对路径：
 * `.jarvis-snapshots/<encodeURIComponent(relPath)>.snap`（扁平存放，
 * 编码保证不同目录的同名文件不撞、且可逆解码回源路径）。
 * relPath 为空时返回快照目录本身。
 */
export function snapshotRelPath(relPath: string): string {
  const rel = normalizeRelPath(relPath);
  if (!rel) return SNAPSHOT_DIR;
  return `${SNAPSHOT_DIR}/${encodeURIComponent(rel)}.snap`;
}

/** 是否为快照目录本身或其内路径。 */
export function isSnapshotPath(relPath: string): boolean {
  const rel = normalizeRelPath(relPath);
  return rel === SNAPSHOT_DIR || rel.startsWith(`${SNAPSHOT_DIR}/`);
}

/** 文件树应隐藏的条目：以 . 开头（.git、.jarvis-snapshots、.env 等）。 */
export function isHiddenWorkbenchEntry(name: string): boolean {
  return name.startsWith('.');
}

import {
  SNAPSHOT_DIR,
  snapshotRelPath,
} from '@/features/workbench/workbenchUtils';
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  writeWorkspaceFile,
} from './sandboxBridge';

/**
 * 本地变更快照（无 git 的红绿 Diff 基线）：
 * 每个文件在被编辑保存 / AI 写入前，把旧内容存到工作区隐藏目录
 * `.jarvis-snapshots/<encodeURIComponent(相对路径)>.snap`。
 * 变更页拿快照与当前内容做行级 diff；「接受变更」= 用当前内容
 * 覆盖快照（基线前移）。快照失败不阻断正常写入。
 */

export { SNAPSHOT_DIR };

/** 写入前留基线：文件不存在时基线为空串（新增文件 diff 全绿）。 */
export async function captureSnapshotBeforeWrite(relPath: string): Promise<void> {
  const clean = relPath.trim().replace(/^\/+/, '');
  if (!clean || clean.startsWith(`${SNAPSHOT_DIR}/`)) return;
  let old = '';
  try {
    old = await readWorkspaceFile(clean);
  } catch {
    old = '';
  }
  try {
    await writeWorkspaceFile(snapshotRelPath(clean), old);
  } catch {
    // 快照失败不阻断写入，变更页会显示无基线。
  }
}

/** 读基线；无快照返回 null。 */
export async function readSnapshot(relPath: string): Promise<string | null> {
  try {
    return await readWorkspaceFile(snapshotRelPath(relPath));
  } catch {
    return null;
  }
}

/** 接受变更：当前内容成为新基线。 */
export async function acceptSnapshot(relPath: string): Promise<void> {
  const current = await readWorkspaceFile(relPath);
  await writeWorkspaceFile(snapshotRelPath(relPath), current);
}

/** 列出已有快照对应的文件相对路径。 */
export async function listSnapshotPaths(): Promise<string[]> {
  try {
    const entries = await listWorkspaceFiles(SNAPSHOT_DIR);
    return entries
      .filter((e) => !e.isDirectory && e.name.endsWith('.snap'))
      .map((e) => {
        try {
          return decodeURIComponent(e.name.slice(0, -'.snap'.length));
        } catch {
          return '';
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

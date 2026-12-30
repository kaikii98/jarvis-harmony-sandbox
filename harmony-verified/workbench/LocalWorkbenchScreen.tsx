import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { HtmlPreviewModal } from '@/components/chat/HtmlPreviewModal';
import {
  Banner,
  Button,
  EmptyState,
  GroupedSection,
  Row,
  Screen,
  SegmentedControl,
} from '@/components/ui';
import { radii, spacing, typography } from '@/constants/theme';
import { useColorTheme } from '@/hooks/useColorTheme';
import {
  createWorkspaceDirectory,
  listWorkspaceFiles,
  writeWorkspaceFile,
  type SandboxFileEntry,
} from '@/services/sandbox/sandboxBridge';
import { isDangerousSandboxCommand } from '@/services/sandbox/sandboxTools';
import {
  acceptSnapshot,
  captureSnapshotBeforeWrite,
  listSnapshotPaths,
  readSnapshot,
} from '@/services/sandbox/workspaceSnapshots';
import { readWorkspaceFile } from '@/services/sandbox/sandboxBridge';
import {
  findHarmonyGitRepoRel,
  runHarmonyGit,
  type HarmonyGitCommit,
  type HarmonyGitEntry,
} from '@/services/sandbox/harmonyGit';
import { useSandboxStore } from '@/stores/sandboxStore';
import {
  WORKBENCH_MAX_EDIT_BYTES,
  breadcrumbSegments,
  collapseDiffRows,
  computeLineDiff,
  formatFileSize,
  formatModifiedAt,
  isBinaryFile,
  isHiddenWorkbenchEntry,
  isHtmlFile,
  joinRelPath,
  parentRelPath,
  recentFiles,
  resolveCdTarget,
  sortEntries,
  splitTerminalCommands,
  validateNewName,
} from './workbenchUtils';

/**
 * B 档工作台第一批（一页可验）：
 * 项目（工作区根目录文件夹）/ 文件树 / 文本编辑保存 + HTML 预览 /
 * 终端（busybox 长任务流式输出+可取消，危险命令拦截）/
 * 变更（libgit2 本地 git 状态/暂存/提交/日志 + 快照红绿 Diff 并存）。
 * Web 预览增强留下一批。
 */

type WorkbenchTab = 'projects' | 'files' | 'editor' | 'terminal' | 'changes';

const TAB_OPTIONS: readonly { label: string; value: WorkbenchTab }[] = [
  { label: '项目', value: 'projects' },
  { label: '文件', value: 'files' },
  { label: '编辑', value: 'editor' },
  { label: '终端', value: 'terminal' },
  { label: '变更', value: 'changes' },
];

const MAX_RENDER_ENTRIES = 200;
const RECENT_SCAN_MAX_DEPTH = 3;
const RECENT_SCAN_MAX_DIRS = 60;

interface TerminalEntry {
  id: number;
  command: string;
  cwd: string;
  exitCode: number | null;
  output: string;
  running?: boolean;
}

interface ChangeDiff {
  path: string;
  added: number;
  removed: number;
  degraded: boolean;
  rows: ReturnType<typeof collapseDiffRows>;
}

function DiffRowsView({ rows }: { rows: ReturnType<typeof collapseDiffRows> }) {
  return (
    <View style={styles.diffBlock}>
      {rows.map((row, i) =>
        row.type === 'collapsed' ? (
          <Text key={i} style={styles.diffCollapsed}>
            {`··· 未变更 ${row.count} 行 ···`}
          </Text>
        ) : (
          <Text
            key={i}
            selectable
            style={[
              styles.diffRow,
              row.type === 'add'
                ? styles.diffAdd
                : row.type === 'remove'
                  ? styles.diffRemove
                  : styles.diffContext,
            ]}
          >
            {`${row.type === 'add' ? '+' : row.type === 'remove' ? '-' : ' '} ${row.text}`}
          </Text>
        ),
      )}
    </View>
  );
}

function entrySubtitle(entry: SandboxFileEntry): string {
  const when = formatModifiedAt(entry.modifiedAt);
  return entry.isDirectory
    ? `文件夹 · ${when}`
    : `${formatFileSize(entry.size)} · ${when}`;
}

export function LocalWorkbenchScreen() {
  const theme = useColorTheme();
  const status = useSandboxStore((state) => state.status);
  const currentRelPath = useSandboxStore((state) => state.currentRelPath);
  const files = useSandboxStore((state) => state.files);
  const selectedFileContent = useSandboxStore(
    (state) => state.selectedFileContent,
  );
  const storeError = useSandboxStore((state) => state.error);
  const loading = useSandboxStore((state) => state.loading);
  const refreshStatus = useSandboxStore((state) => state.refreshStatus);
  const loadFiles = useSandboxStore((state) => state.loadFiles);
  const openFile = useSandboxStore((state) => state.openFile);
  const saveFile = useSandboxStore((state) => state.saveFile);
  const runPluginCommand = useSandboxStore((state) => state.runPluginCommand);

  const [tab, setTab] = useState<WorkbenchTab>('projects');
  const [notice, setNotice] = useState<string | null>(null);
  const [rootEntries, setRootEntries] = useState<SandboxFileEntry[]>([]);
  const [rootLoaded, setRootLoaded] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newFileName, setNewFileName] = useState('');
  const [busy, setBusy] = useState(false);

  const [draft, setDraft] = useState('');
  const [draftPath, setDraftPath] = useState<string | null>(null);
  const [previewVisible, setPreviewVisible] = useState(false);

  const [command, setCommand] = useState('');
  const [terminalHistory, setTerminalHistory] = useState<TerminalEntry[]>([]);
  const [terminalRunning, setTerminalRunning] = useState(false);

  const [terminalTimeoutSec, setTerminalTimeoutSec] = useState(30);
  const abortRef = useRef<AbortController | null>(null);
  const [changeDiffs, setChangeDiffs] = useState<ChangeDiff[]>([]);
  const [openDiffPath, setOpenDiffPath] = useState<string | null>(null);
  const [recent, setRecent] = useState<SandboxFileEntry[]>([]);
  const [recentLoaded, setRecentLoaded] = useState(false);
  const [recentScanning, setRecentScanning] = useState(false);

  const [gitRepoRel, setGitRepoRel] = useState<string | null>(null);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [gitEntries, setGitEntries] = useState<HarmonyGitEntry[]>([]);
  const [gitCommits, setGitCommits] = useState<HarmonyGitCommit[]>([]);
  const [gitLoaded, setGitLoaded] = useState(false);
  const [gitBusy, setGitBusy] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');

  const gitAvailable =
    status?.envConfig.runtimes?.git?.available === true;
  const currentProject = currentRelPath.split('/')[0] || null;
  const projects = useMemo(
    () => sortEntries(rootEntries.filter((entry) => entry.isDirectory && !isHiddenWorkbenchEntry(entry.name))),
    [rootEntries],
  );
  const sortedFiles = useMemo(
    () => sortEntries(files.filter((e) => !isHiddenWorkbenchEntry(e.name))),
    [files],
  );
  const dirty = draftPath !== null && draft !== (selectedFileContent ?? '');
  const draftIsHtml = draftPath !== null && isHtmlFile(draftPath);
  const editorDiff = useMemo(
    () =>
      dirty
        ? computeLineDiff(selectedFileContent ?? '', draft)
        : null,
    [dirty, draft, selectedFileContent],
  );

  const refreshRoot = useCallback(async () => {
    try {
      const entries = await listWorkspaceFiles('');
      setRootEntries(entries);
      setRootLoaded(true);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '读取工作区根目录失败');
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        await refreshStatus();
      } catch {
        // 状态读取失败不阻塞文件浏览，错误由 store.error 展示。
      }
      await loadFiles('');
      await refreshRoot();
    })();
    // 仅挂载时初始化一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const goToDir = useCallback(
    async (relPath: string) => {
      setNotice(null);
      await loadFiles(relPath);
      const error = useSandboxStore.getState().error;
      if (error) setNotice(error);
    },
    [loadFiles],
  );

  const handleOpenEntry = useCallback(
    async (entry: SandboxFileEntry) => {
      setNotice(null);
      if (entry.isDirectory) {
        await goToDir(entry.path);
        setTab('files');
        return;
      }
      if (isBinaryFile(entry.name)) {
        setNotice(`「${entry.name}」是二进制文件，工作台只查看/编辑文本文件。`);
        return;
      }
      if (entry.size > WORKBENCH_MAX_EDIT_BYTES) {
        setNotice(
          `「${entry.name}」${formatFileSize(entry.size)}，超过 512KB，只读提示：` +
            '第一批不载入编辑器，避免卡死；可用终端 head/tail 查看片段。',
        );
        return;
      }
      await openFile(entry.path);
      const state = useSandboxStore.getState();
      if (state.error || state.selectedFilePath !== entry.path) {
        setNotice(state.error ?? '读取文件失败');
        return;
      }
      setDraft(state.selectedFileContent ?? '');
      setDraftPath(entry.path);
      setTab('editor');
    },
    [goToDir, openFile],
  );

  const handleCreateProject = useCallback(async () => {
    const name = newProjectName.trim();
    const invalid = validateNewName(name);
    if (invalid) {
      setNotice(invalid);
      return;
    }
    if (rootEntries.some((entry) => entry.name === name)) {
      setNotice(`工作区根目录已有「${name}」，换个项目名。`);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      // 新建项目直接用文件系统建目录：busybox sh -c 里跑外部 applet
      // （mkdir）ash fork 受限，真机直接闪退带崩进程。
      await createWorkspaceDirectory(name);
      setNewProjectName('');
      await refreshRoot();
      await goToDir(name);
      setTab('files');
      setNotice(`项目「${name}」已创建，已进入其文件树。`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '新建项目失败');
    } finally {
      setBusy(false);
    }
  }, [goToDir, newProjectName, refreshRoot, rootEntries]);

  const handleCreateFile = useCallback(async () => {
    const name = newFileName.trim();
    const invalid = validateNewName(name);
    if (invalid) {
      setNotice(invalid);
      return;
    }
    if (files.some((entry) => entry.name === name)) {
      setNotice(`当前目录已有「${name}」。`);
      return;
    }
    const relPath = joinRelPath(currentRelPath, name);
    setBusy(true);
    setNotice(null);
    try {
      await writeWorkspaceFile(relPath, '');
      setNewFileName('');
      await loadFiles(currentRelPath);
      await refreshRoot();
      await openFile(relPath);
      setDraft('');
      setDraftPath(relPath);
      setTab('editor');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '新建文件失败');
    } finally {
      setBusy(false);
    }
  }, [currentRelPath, files, loadFiles, newFileName, openFile, refreshRoot]);

  const handleSave = useCallback(async () => {
    if (!draftPath) return;
    setBusy(true);
    setNotice(null);
    try {
      await captureSnapshotBeforeWrite(draftPath);
      await saveFile(draftPath, draft);
      setRecentLoaded(false);
      await refreshRoot();
      setNotice(`已保存 /workspace/${draftPath}，文件列表已刷新。`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }, [draft, draftPath, refreshRoot, saveFile]);

  const runSingleCommandRef = useRef<(cmd: string) => Promise<void>>(async () => undefined);
  const handleRunCommand = useCallback(
    async (rawCommand: string) => {
      const commands = splitTerminalCommands(rawCommand);
      if (commands.length === 0 || terminalRunning) return;
      if (commands.length > 1) {
        setCommand('');
        for (const single of commands) {
          // 逐条执行（cd 切换对后续命令生效靠 store currentRelPath）。
          await runSingleCommandRef.current(single);
        }
        return;
      }
      await runSingleCommandRef.current(commands[0] ?? '');
    },
    [terminalRunning],
  );

  const runSingleCommand = useCallback(
    async (rawCommand: string) => {
      const trimmed = rawCommand.trim();
      if (!trimmed) return;
      const cwd = currentRelPath;
      const pushEntry = (exitCode: number | null, output: string) =>
        setTerminalHistory((prev) => [
          { id: Date.now() + prev.length, command: trimmed, cwd, exitCode, output },
          ...prev,
        ]);

      if (isDangerousSandboxCommand(trimmed)) {
        pushEntry(null, '已拦截：该命令命中危险命令规则（rm -rf /、mkfs、dd、关机等），未执行。');
        setCommand('');
        return;
      }

      const cdMatch = /^cd(?:\s+(.+))?$/.exec(trimmed);
      if (cdMatch) {
        const target = resolveCdTarget(cwd, cdMatch[1] ?? '');
        if (target === null) {
          pushEntry(1, 'cd 目标越出工作区，已拒绝。只能在 /workspace 内切换。');
        } else {
          await goToDir(target);
          const error = useSandboxStore.getState().error;
          pushEntry(
            error ? 1 : 0,
            error ?? `当前目录已切换到 /workspace${target ? `/${target}` : ''}`,
          );
        }
        setCommand('');
        return;
      }

      setTerminalRunning(true);
      const entryId = Date.now() + Math.random();
      const controller = new AbortController();
      abortRef.current = controller;
      setTerminalHistory((prev) => [
        { id: entryId, command: trimmed, cwd, exitCode: null, output: '执行中…', running: true },
        ...prev,
      ]);
      const updateEntry = (patch: Partial<TerminalEntry>) =>
        setTerminalHistory((prev) =>
          prev.map((e) => (e.id === entryId ? { ...e, ...patch } : e)),
        );
      try {
        const result = await runPluginCommand(trimmed, cwd, {
          timeoutMs: terminalTimeoutSec * 1000,
          signal: controller.signal,
          onChunk: (partial) => {
            const live = [partial.stdout, partial.stderr]
              .filter((part) => part && part.trim().length > 0)
              .join('\n')
              .trim();
            if (live) updateEntry({ output: live });
          },
        });
        const output = [result.stdout, result.stderr]
          .filter((part) => part && part.trim().length > 0)
          .join('\n')
          .trim();
        updateEntry({
          exitCode: result.exitCode,
          running: false,
          output: output || `（无输出，status=${result.status}）`,
        });
        // 命令可能改动文件，顺手刷新当前目录与项目列表。
        await loadFiles(useSandboxStore.getState().currentRelPath);
        await refreshRoot();
      } catch (error) {
        updateEntry({
          exitCode: null,
          running: false,
          output: error instanceof Error ? error.message : '命令执行失败',
        });
      } finally {
        abortRef.current = null;
        setTerminalRunning(false);
        setCommand('');
        setRecentLoaded(false);
      }
    },
    [currentRelPath, goToDir, loadFiles, refreshRoot, runPluginCommand, terminalRunning, terminalTimeoutSec],
  );

  runSingleCommandRef.current = runSingleCommand;

  const scanRecent = useCallback(async () => {
    setRecentScanning(true);
    setNotice(null);
    try {
      const collected: SandboxFileEntry[] = [];
      const queue: { path: string; depth: number }[] = [
        { path: currentProject ?? '', depth: 0 },
      ];
      let visitedDirs = 0;
      while (queue.length > 0 && visitedDirs < RECENT_SCAN_MAX_DIRS) {
        const next = queue.shift();
        if (!next) break;
        visitedDirs += 1;
        let entries: SandboxFileEntry[];
        try {
          entries = await listWorkspaceFiles(next.path);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (isHiddenWorkbenchEntry(entry.name)) continue;
          if (entry.isDirectory) {
            if (next.depth < RECENT_SCAN_MAX_DEPTH) {
              queue.push({ path: entry.path, depth: next.depth + 1 });
            }
          } else {
            collected.push(entry);
          }
        }
      }
      setRecent(recentFiles(collected, 20));
      // 快照基线 diff：AI/编辑写入前留的基线 vs 当前内容。
      const snapPaths = await listSnapshotPaths();
      const diffs: ChangeDiff[] = [];
      for (const path of snapPaths.slice(0, 30)) {
        try {
          const [base, current] = await Promise.all([
            readSnapshot(path),
            readWorkspaceFile(path),
          ]);
          if (base === null || base === current) continue;
          const diff = computeLineDiff(base, current);
          diffs.push({
            path,
            added: diff.stats.added,
            removed: diff.stats.removed,
            degraded: diff.degraded,
            rows: collapseDiffRows(diff.rows),
          });
        } catch {
          // 文件已删/不可读则跳过该条 diff。
        }
      }
      setChangeDiffs(diffs);
      setRecentLoaded(true);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '扫描最近修改失败');
    } finally {
      setRecentScanning(false);
    }
  }, [currentProject]);

  useEffect(() => {
    if (tab === 'changes' && !recentLoaded && !recentScanning) {
      void scanRecent();
    }
  }, [recentLoaded, recentScanning, scanRecent, tab]);

  // 本地 git（libgit2 子集）：仓库 = 当前项目根（无项目时工作区根）。
  const refreshGit = useCallback(async () => {
    const baseRel = currentProject ?? '';
    let repoRel: string | null = null;
    try {
      repoRel = findHarmonyGitRepoRel(baseRel);
    } catch {
      repoRel = null;
    }
    setGitRepoRel(repoRel);
    if (repoRel === null) {
      setGitBranch(null);
      setGitEntries([]);
      setGitCommits([]);
      setGitLoaded(true);
      return;
    }
    const [statusRes, logRes] = await Promise.all([
      runHarmonyGit('status', repoRel),
      runHarmonyGit('log', repoRel, ['10']),
    ]);
    setGitBranch(statusRes.data?.branch ?? null);
    setGitEntries(statusRes.data?.entries ?? []);
    setGitCommits(logRes.data?.commits ?? []);
    setGitLoaded(true);
    if (statusRes.exitCode !== 0 && statusRes.stderr) {
      setNotice(statusRes.stderr.trim());
    }
  }, [currentProject]);

  useEffect(() => {
    if (tab === 'changes' && !gitLoaded) {
      void refreshGit();
    }
  }, [gitLoaded, refreshGit, tab]);

  const runGitAction = useCallback(
    async (action: () => Promise<{ exitCode: number; stdout: string; stderr: string }>) => {
      setGitBusy(true);
      try {
        const res = await action();
        setNotice(
          (res.stdout + res.stderr).trim() ||
            (res.exitCode === 0 ? '完成' : `git 退出码 ${res.exitCode}`),
        );
        await refreshGit();
      } catch (error) {
        setNotice(error instanceof Error ? error.message : 'git 操作失败');
      } finally {
        setGitBusy(false);
      }
    },
    [refreshGit],
  );

  const inputStyle = [
    styles.input,
    {
      backgroundColor: theme.colors.bgSecondary,
      borderColor: theme.colors.cardBorder,
      color: theme.colors.text,
    },
  ];

  return (
    <Screen
      onBack={() => router.back()}
      scroll
      subtitle="本地项目 / 文件 / 编辑 / 终端（busybox + 本地 git + python3，无 node）"
      title="本地工作台"
    >
      {status && !status.supported ? (
        <Banner
          message="当前环境不支持本地沙盒工作区，文件与终端不可用。"
          title="沙盒不可用"
          variant="warning"
        />
      ) : null}
      {notice ? <Banner message={notice} variant="info" /> : null}
      {!notice && storeError ? (
        <Banner message={storeError} variant="danger" />
      ) : null}

      <SegmentedControl
        onChange={setTab}
        options={TAB_OPTIONS}
        value={tab}
      />

      {tab === 'projects' ? (
        <>
          <GroupedSection
            footer="项目 = 工作区根目录下的文件夹。点项目进入它的文件树；在文件页可继续进子目录。"
            title="项目列表"
          >
            {!rootLoaded ? (
              <Row title="正在读取工作区…" />
            ) : projects.length === 0 ? (
              <Row
                subtitle="在下方新建第一个项目"
                title="暂无项目"
              />
            ) : (
              projects.map((project) => (
                <Row
                  key={project.path}
                  onPress={() => void handleOpenEntry(project)}
                  subtitle={entrySubtitle(project)}
                  title={project.name}
                  value={currentProject === project.name ? '当前' : undefined}
                />
              ))
            )}
          </GroupedSection>
          <GroupedSection
            footer="新建项目会在工作区根目录执行 mkdir 创建同名文件夹。"
            title="新建项目"
          >
            <View style={styles.formBlock}>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setNewProjectName}
                placeholder="项目名，如 my-app"
                placeholderTextColor={theme.colors.textTertiary}
                style={inputStyle}
                value={newProjectName}
              />
              <Button
                disabled={busy}
                onPress={() => void handleCreateProject()}
                title={busy ? '创建中…' : '新建项目'}
              />
              <Button
                onPress={() => {
                  void refreshRoot();
                  void goToDir('');
                }}
                title="刷新项目列表"
                variant="secondary"
              />
            </View>
          </GroupedSection>
        </>
      ) : null}

      {tab === 'files' ? (
        <>
          <View style={styles.breadcrumb}>
            {breadcrumbSegments(currentRelPath).map((segment, index, all) => (
              <View key={segment.path || 'root'} style={styles.breadcrumbItem}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void goToDir(segment.path)}
                >
                  <Text
                    style={[
                      styles.breadcrumbText,
                      {
                        color:
                          index === all.length - 1
                            ? theme.colors.text
                            : theme.colors.textSecondary,
                        fontWeight: index === all.length - 1 ? '600' : '400',
                      },
                    ]}
                  >
                    {segment.label}
                  </Text>
                </Pressable>
                {index < all.length - 1 ? (
                  <Text style={{ color: theme.colors.textTertiary }}> / </Text>
                ) : null}
              </View>
            ))}
          </View>

          <GroupedSection
            title={`文件树 · /workspace${currentRelPath ? `/${currentRelPath}` : ''}`}
          >
            {currentRelPath ? (
              <Row
                onPress={() => void goToDir(parentRelPath(currentRelPath))}
                title="..（上一级）"
              />
            ) : null}
            {loading && sortedFiles.length === 0 ? (
              <Row title="正在读取目录…" />
            ) : sortedFiles.length === 0 ? (
              <Row
                subtitle="可在下方新建文件，或用终端 touch 创建"
                title="空目录"
              />
            ) : (
              sortedFiles.slice(0, MAX_RENDER_ENTRIES).map((entry) => (
                <Row
                  key={entry.path}
                  onPress={() => void handleOpenEntry(entry)}
                  subtitle={entrySubtitle(entry)}
                  title={entry.isDirectory ? `${entry.name}/` : entry.name}
                />
              ))
            )}
            {sortedFiles.length > MAX_RENDER_ENTRIES ? (
              <Row
                subtitle="第一批列表最多渲染前 200 项，请进子目录缩小范围"
                title={`共 ${sortedFiles.length} 项`}
              />
            ) : null}
          </GroupedSection>

          <GroupedSection title="当前目录操作">
            <View style={styles.formBlock}>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setNewFileName}
                placeholder="新文件名，如 index.html / notes.md"
                placeholderTextColor={theme.colors.textTertiary}
                style={inputStyle}
                value={newFileName}
              />
              <Button
                disabled={busy}
                onPress={() => void handleCreateFile()}
                title={busy ? '创建中…' : '新建文件并打开编辑'}
              />
              <Button
                onPress={() => void goToDir(currentRelPath)}
                title="刷新当前目录"
                variant="secondary"
              />
            </View>
          </GroupedSection>
        </>
      ) : null}

      {tab === 'editor' ? (
        draftPath === null ? (
          <EmptyState
            actionLabel="去文件页选文件"
            description="在「文件」页点一个文本文件（≤512KB）即可查看和编辑；HTML 文件可预览。"
            icon="doc.text"
            onAction={() => setTab('files')}
            title="未打开文件"
          />
        ) : (
          <>
            <GroupedSection
              footer={
                dirty
                  ? '有未保存修改。保存后文件列表自动刷新。'
                  : '已与磁盘内容一致。'
              }
              title={`/workspace/${draftPath}`}
            >
              <View style={styles.formBlock}>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  multiline
                  onChangeText={setDraft}
                  placeholder="文件内容（文本）"
                  placeholderTextColor={theme.colors.textTertiary}
                  style={[
                    styles.editor,
                    {
                      backgroundColor: theme.colors.codeBg,
                      borderColor: theme.colors.cardBorder,
                      color: theme.colors.text,
                    },
                  ]}
                  textAlignVertical="top"
                  value={draft}
                />
                <Button
                  disabled={busy || !dirty}
                  onPress={() => void handleSave()}
                  title={busy ? '保存中…' : dirty ? '保存' : '已保存'}
                />
                {draftIsHtml ? (
                  <Button
                    onPress={() => setPreviewVisible(true)}
                    title="预览 HTML（含未保存修改）"
                    variant="secondary"
                  />
                ) : null}
                <Button
                  onPress={() => setTab('files')}
                  title="返回文件树"
                  variant="secondary"
                />
              </View>
            </GroupedSection>
            {editorDiff ? (
              <GroupedSection
                footer={
                  editorDiff.degraded
                    ? '文件过大，仅粗略对比（整块增删）。'
                    : '基线为打开时/上次保存的内容；保存后变更页可继续看这份 diff。'
                }
                title={`未保存变更 +${editorDiff.stats.added} -${editorDiff.stats.removed}`}
              >
                <DiffRowsView rows={collapseDiffRows(editorDiff.rows)} />
              </GroupedSection>
            ) : null}
          </>
        )
      ) : null}

      {tab === 'terminal' ? (
        <>
          <Banner
            message={
              `在当前目录 /workspace${currentRelPath ? `/${currentRelPath}` : ''} 执行 busybox 命令；` +
              '长任务流式输出、可取消（标记放弃，进程内 worker 无法安全杀掉，仍在后台跑至结束/超时）；cd 会切换当前目录。危险命令会被拦截。'
            }
            variant="info"
          />
          <GroupedSection title="终端">
            <View style={styles.formBlock}>
              <TextInput
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setCommand}
                onSubmitEditing={() => void handleRunCommand(command)}
                placeholder="如 ls -la / pwd / echo hello / cat index.html"
                placeholderTextColor={theme.colors.textTertiary}
                returnKeyType="go"
                style={inputStyle}
                value={command}
              />
              <Button
                disabled={terminalRunning}
                onPress={() => void handleRunCommand(command)}
                title={terminalRunning ? '执行中…（输出流式更新）' : '执行'}
              />
              {terminalRunning ? (
                <Button
                  onPress={() => abortRef.current?.abort()}
                  title="取消（标记放弃，后台仍跑至结束/超时）"
                  variant="secondary"
                />
              ) : null}
              <View style={styles.quickRow}>
                {[30, 60, 120].map((sec) => (
                  <Pressable
                    accessibilityRole="button"
                    key={sec}
                    onPress={() => setTerminalTimeoutSec(sec)}
                    style={[
                      styles.quickChip,
                      {
                        backgroundColor:
                          terminalTimeoutSec === sec
                            ? theme.colors.text
                            : theme.colors.bgSecondary,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color:
                          terminalTimeoutSec === sec
                            ? theme.colors.bgSecondary
                            : theme.colors.textSecondary,
                      }}
                    >
                      {`超时 ${sec}s`}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <View style={styles.quickRow}>
                {['pwd', 'ls -la', 'echo hello'].map((quick) => (
                  <Pressable
                    accessibilityRole="button"
                    key={quick}
                    onPress={() => void handleRunCommand(quick)}
                    style={[
                      styles.quickChip,
                      { backgroundColor: theme.colors.bgSecondary },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text }}>{quick}</Text>
                  </Pressable>
                ))}
                {terminalHistory.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setTerminalHistory([])}
                    style={[
                      styles.quickChip,
                      { backgroundColor: theme.colors.bgSecondary },
                    ]}
                  >
                    <Text style={{ color: theme.colors.textSecondary }}>
                      清空输出
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {terminalRunning ? <ActivityIndicator /> : null}
            </View>
          </GroupedSection>
          {terminalHistory.length === 0 ? (
            <EmptyState
              description="输出会显示在这里（最新在上）。试试 ls -la。"
              icon="terminal"
              title="暂无输出"
            />
          ) : (
            terminalHistory.map((entry) => (
              <GroupedSection
                key={entry.id}
                title={`$ ${entry.command}  ·  /workspace${entry.cwd ? `/${entry.cwd}` : ''}${
                  entry.running
                    ? '  ·  运行中…'
                    : entry.exitCode === null
                      ? ''
                      : `  ·  exit ${entry.exitCode}`
                }`}
              >
                <View style={styles.formBlock}>
                  <Text
                    selectable
                    style={[styles.output, { color: theme.colors.text }]}
                  >
                    {entry.output}
                  </Text>
                </View>
              </GroupedSection>
            ))
          )}
        </>
      ) : null}

      {tab === 'changes' ? (
        <>
          <Banner
            message={
              gitAvailable
                ? '本地 git 为 libgit2 子集（init/status/add/commit/log/diff），无网络命令；快照红绿 diff 与最近修改并存保留。'
                : '本地无 git，用写入前快照做红绿 diff；shell 命令直接改的文件无快照时只出现在最近修改里。'
            }
            title="变更（Git + 快照 Diff）"
            variant="info"
          />
          <GroupedSection
            footer={
              gitRepoRel === null
                ? '初始化后可用 git status/add/commit/log（终端与 linux_exec 同样支持）。'
                : `仓库 /workspace${gitRepoRel ? `/${gitRepoRel}` : ''} · 分支 ${gitBranch ?? '（无提交）'}`
            }
            title="Git（本地）"
          >
            {!gitLoaded ? (
              <Row title="正在读取 git 状态…" />
            ) : gitRepoRel === null ? (
              <View style={styles.formBlock}>
                <Text style={{ color: theme.colors.text }}>
                  {currentProject
                    ? `项目 ${currentProject} 还不是 git 仓库`
                    : '工作区根还不是 git 仓库'}
                </Text>
                <Button
                  disabled={gitBusy}
                  onPress={() =>
                    void runGitAction(() =>
                      runHarmonyGit('init', currentProject ?? ''),
                    )
                  }
                  title={gitBusy ? '初始化中…' : '初始化仓库（git init）'}
                  variant="secondary"
                />
              </View>
            ) : (
              <>
                {gitEntries.length === 0 ? (
                  <Row subtitle="工作区干净" title="无变更" />
                ) : (
                  gitEntries.map((entry) => (
                    <Row
                      key={entry.path}
                      subtitle={`暂存 ${entry.index} · 工作区 ${entry.worktree}`}
                      title={entry.path}
                    />
                  ))
                )}
                <View style={styles.formBlock}>
                  <Button
                    disabled={gitBusy || gitEntries.length === 0}
                    onPress={() =>
                      void runGitAction(() =>
                        runHarmonyGit('add', gitRepoRel, ['-A']),
                      )
                    }
                    title="全部暂存（git add -A）"
                    variant="secondary"
                  />
                  <TextInput
                    onChangeText={setCommitMessage}
                    placeholder="提交说明，如 first commit"
                    placeholderTextColor={theme.colors.textTertiary}
                    style={inputStyle}
                    value={commitMessage}
                  />
                  <Button
                    disabled={gitBusy || !commitMessage.trim()}
                    onPress={() =>
                      void runGitAction(async () => {
                        const res = await runHarmonyGit(
                          'commit',
                          gitRepoRel,
                          [],
                          { message: commitMessage.trim() },
                        );
                        if (res.exitCode === 0) setCommitMessage('');
                        return res;
                      })
                    }
                    title={gitBusy ? '提交中…' : '提交（git commit）'}
                    variant="secondary"
                  />
                  <Button
                    disabled={gitBusy}
                    onPress={() => void refreshGit()}
                    title="刷新 git 状态"
                    variant="secondary"
                  />
                </View>
                {gitCommits.length > 0 ? (
                  <>
                    <Row title={`最近提交（${gitCommits.length}）`} />
                    {gitCommits.map((commit) => (
                      <Row
                        key={commit.oid}
                        subtitle={`${commit.short} · ${commit.author}`}
                        title={commit.message.split('\n')[0] ?? commit.message}
                      />
                    ))}
                  </>
                ) : null}
              </>
            )}
          </GroupedSection>
          <GroupedSection
            footer="基线为编辑保存/AI 写入前的快照（.jarvis-snapshots 隐藏目录）。点条目展开红绿 diff；接受变更后基线前移。"
            title={`变更 Diff（${changeDiffs.length} 个文件）`}
          >
            {recentScanning ? (
              <Row title="正在扫描…" />
            ) : changeDiffs.length === 0 ? (
              <Row
                subtitle="编辑保存或让 AI 改文件后，这里会出现红绿 diff"
                title="暂无变更"
              />
            ) : (
              changeDiffs.map((diff) => (
                <View key={diff.path}>
                  <Row
                    onPress={() =>
                      setOpenDiffPath(openDiffPath === diff.path ? null : diff.path)
                    }
                    subtitle={`+${diff.added} -${diff.removed}${diff.degraded ? ' · 粗略对比' : ''}`}
                    title={diff.path}
                  />
                  {openDiffPath === diff.path ? (
                    <>
                      <DiffRowsView rows={diff.rows} />
                      <View style={styles.formBlock}>
                        <Button
                          onPress={() => {
                            void (async () => {
                              try {
                                await acceptSnapshot(diff.path);
                                setRecentLoaded(false);
                                await scanRecent();
                                setNotice(`已接受 ${diff.path} 的变更，基线已更新。`);
                              } catch (error) {
                                setNotice(
                                  error instanceof Error ? error.message : '接受变更失败',
                                );
                              }
                            })();
                          }}
                          title="接受变更（基线前移）"
                          variant="secondary"
                        />
                      </View>
                    </>
                  ) : null}
                </View>
              ))
            )}
          </GroupedSection>
          <GroupedSection
            footer={`扫描范围：${currentProject ? `项目 ${currentProject}` : '整个工作区'}，最多 ${RECENT_SCAN_MAX_DEPTH} 层目录。点文件可打开编辑。`}
            title="最近修改（Top 20）"
          >
            {recentScanning ? (
              <Row title="正在扫描…" />
            ) : recent.length === 0 ? (
              <Row
                subtitle="先在项目里新建/保存一个文件，再回来刷新"
                title="暂无最近修改文件"
              />
            ) : (
              recent.map((entry) => (
                <Row
                  key={entry.path}
                  onPress={() => void handleOpenEntry(entry)}
                  subtitle={`${entry.path} · ${entrySubtitle(entry)}`}
                  title={entry.name}
                />
              ))
            )}
          </GroupedSection>
          <Button
            disabled={recentScanning}
            onPress={() => void scanRecent()}
            title={recentScanning ? '扫描中…' : '刷新最近修改'}
            variant="secondary"
          />
        </>
      ) : null}

      <HtmlPreviewModal
        html={draft}
        onClose={() => setPreviewVisible(false)}
        title={draftPath ?? 'HTML 预览'}
        visible={previewVisible && draftIsHtml}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  breadcrumb: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: spacing.xs,
  },
  breadcrumbItem: {
    alignItems: 'center',
    flexDirection: 'row',
  },
  breadcrumbText: {
    ...typography.subheadline,
    paddingVertical: spacing.xs,
  },
  formBlock: {
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  input: {
    borderRadius: radii.small,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 15,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  editor: {
    borderRadius: radii.small,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: 'Courier',
    fontSize: 13,
    lineHeight: 19,
    minHeight: 320,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  quickRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  quickChip: {
    borderRadius: radii.small,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  output: {
    fontFamily: 'Courier',
    fontSize: 13,
    lineHeight: 19,
  },
  diffBlock: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  diffRow: {
    fontFamily: 'Courier',
    fontSize: 12.5,
    lineHeight: 18,
    paddingHorizontal: spacing.sm,
  },
  diffAdd: {
    backgroundColor: 'rgba(46, 160, 67, 0.16)',
    color: '#1a7f37',
  },
  diffRemove: {
    backgroundColor: 'rgba(248, 81, 73, 0.14)',
    color: '#cf222e',
  },
  diffContext: {
    color: '#57606a',
  },
  diffCollapsed: {
    color: '#8b949e',
    fontSize: 12,
    lineHeight: 20,
    paddingHorizontal: spacing.sm,
    textAlign: 'center',
  },
});

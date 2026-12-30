import { Platform } from 'react-native';
import {
  cancelCommand,
  execCommand,
  execInPlugin,
  getPluginStatus,
  listWorkspaceFiles,
  readWorkspaceFile,
  startAgentForegroundService,
  stopAgentForegroundService,
  writeWorkspaceFile,
} from '@/services/sandbox/sandboxBridge';
import { useSandboxStore } from '@/stores/sandboxStore';
import { execHarmonyJsSandbox } from './harmonyJsSandbox';
import { captureSnapshotBeforeWrite } from './workspaceSnapshots';
import { execRemoteSandboxCommand } from './remoteSandboxClient';
import {
  execHarmonyBusybox,
  isHarmonyBusyboxUnavailable,
} from './harmonyBusyboxSandbox';
import {
  ToolExecutionError,
  type AgentTool,
  type ToolExecutionContext,
  type ToolExecutionResult,
} from '@/types/tools';

export interface LinuxFileOpsArgs {
  action: 'list' | 'read' | 'write';
  path?: string;
  content?: string;
}

export interface LinuxExecArgs {
  command: string;
  cwd?: string;
}

function assertCodingModeEnabled(): void {
  if (!useSandboxStore.getState().codingModeEnabled) {
    throw new ToolExecutionError(
      '随身编程沙盒模式未开启，请先在对话页开启「随身编程沙盒」开关。',
      'not_configured',
    );
  }
}

function isHarmony(): boolean {
  return (Platform.OS as string) === 'harmony';
}

export async function executeLinuxFileOps(
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  if (context.signal.aborted) {
    throw new ToolExecutionError('沙盒文件操作已中止。', 'aborted');
  }
  assertCodingModeEnabled();

  const action = String(args.action ?? '').trim() as LinuxFileOpsArgs['action'];
  const relPath = typeof args.path === 'string' ? args.path.trim() : '';

  if (action === 'list') {
    const entries = await listWorkspaceFiles(relPath);
    return {
      content: JSON.stringify({ action: 'list', path: relPath || '/', entries }, null, 2),
      summary: `列出 /workspace${relPath ? `/${relPath}` : ''}（${entries.length} 项）`,
    };
  }

  if (action === 'read') {
    if (!relPath) {
      throw new ToolExecutionError('read 操作必须提供 path。', 'invalid_arguments');
    }
    const content = await readWorkspaceFile(relPath);
    return {
      content: JSON.stringify({ action: 'read', path: relPath, content }, null, 2),
      summary: `读取 ${relPath}`,
    };
  }

  if (action === 'write') {
    if (!relPath) {
      throw new ToolExecutionError('write 操作必须提供 path。', 'invalid_arguments');
    }
    if (typeof args.content !== 'string') {
      throw new ToolExecutionError('write 操作必须提供字符串 content。', 'invalid_arguments');
    }
    await captureSnapshotBeforeWrite(relPath);
    const res = await writeWorkspaceFile(relPath, args.content);
    return {
      content: JSON.stringify({ action: 'write', ...res }, null, 2),
      summary: `写入 ${res.path}（${res.bytes} B）`,
    };
  }

  throw new ToolExecutionError(
    `不支持的 linux_file_ops action：${action}（仅支持 list / read / write）`,
    'invalid_arguments',
  );
}

export async function executeLinuxExec(
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  if (context.signal.aborted) {
    throw new ToolExecutionError('沙盒命令执行已中止。', 'aborted');
  }
  assertCodingModeEnabled();

  const command = String(args.command ?? '').trim();
  if (!command) {
    throw new ToolExecutionError('linux_exec 必须提供非空 command。', 'invalid_arguments');
  }
  const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';

  if (isHarmony()) {
    if (isDangerousSandboxCommand(command)) {
      throw new ToolExecutionError(
        '出于安全保护，已拦截高危破坏性命令（如全盘删除、格式化或系统关机指令）。',
        'invalid_arguments',
      );
    }
    // 本地 busybox 优先；仅原生不可用（-10 dlopen / -11 dlsym）才远程兜底，
    // 命令本身失败（非零退出）不重试，避免副作用重复执行。
    const local = await execHarmonyBusybox(command, {
      cwd: cwd || undefined,
      signal: context.signal,
      timeoutMs: context.timeoutMs > 0 ? context.timeoutMs : undefined,
    });
    if (!isHarmonyBusyboxUnavailable(local.exitCode)) {
      return {
        content: JSON.stringify(local, null, 2),
        summary:
          local.exitCode === 0 ? '本地 busybox 执行完成' : `退出码 ${local.exitCode}`,
        outputPreview: truncateSandboxOutput(
          [local.stdout.trim(), local.stderr.trim()].filter(Boolean).join('\n') ||
            `退出码 ${local.exitCode}`,
          1200,
        ),
      };
    }
    try {
      const res = await execRemoteSandboxCommand(command, { cwd: cwd || undefined });
      return {
        content: JSON.stringify(res, null, 2),
        summary: res.exitCode === 0 ? '远程沙盒执行完成' : `退出码 ${res.exitCode}`,
        outputPreview: truncateSandboxOutput(
          [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') ||
            `退出码 ${res.exitCode}`,
          1200,
        ),
      };
    } catch (error) {
      throw new ToolExecutionError(
        error instanceof Error
          ? `${error.message}（本地 busybox 不可用：${local.stderr.trim()}）`
          : '远程沙盒执行失败。',
        'not_configured',
      );
    }
  }

  const onAbort = () => {
    void stopAgentForegroundService();
  };
  context.signal.addEventListener('abort', onAbort, { once: true });

  await startAgentForegroundService(`执行沙盒命令：${command.slice(0, 36)}`);
  try {
    const res = await execInPlugin(command, cwd);
    return {
      content: JSON.stringify(res, null, 2),
      summary:
        res.status === 'plugin_not_installed'
          ? 'Mini-Linux 插件未安装'
          : `退出码 ${res.exitCode}`,
    };
  } finally {
    context.signal.removeEventListener('abort', onAbort);
    await stopAgentForegroundService();
  }
}

export const SANDBOX_OUTPUT_MAX_CHARS = 4_000;
export const DEFAULT_LOCAL_SANDBOX_TIMEOUT_MS = 30_000;

const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*\s+(\/|\*|\.\.|~|\.)(?:\s|$|\/)/,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*\s+(\/|\*|\.\.|~|\.)(?:\s|$|\/)/,
  /\brm\s+-rf\s+\//i,
  /\bmkfs(\.[a-z0-9]+)?\b/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/,
  /\b(shutdown|reboot|poweroff|halt)\b/i,
  /\bchmod\s+-R\s+777\s+\//i,
  />\s*\/dev\/sd[a-z]/i,
  /\b(fdisk|parted)\b/i,
];

/**
 * 校验相对工作区名称，拒绝绝对路径、`..`、`~` 及空字节。
 */
export function validateRelativeWorkspaceName(workspace?: unknown): string {
  if (workspace === undefined || workspace === null) {
    return 'default';
  }
  if (typeof workspace !== 'string') {
    throw new ToolExecutionError('workspace 必须是字符串。', 'invalid_arguments');
  }
  const trimmed = workspace.trim();
  if (trimmed.length === 0) {
    return 'default';
  }
  if (
    trimmed.includes('\0') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.startsWith('~') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.split(/[\\/]/).some((seg) => seg === '..')
  ) {
    throw new ToolExecutionError(
      'workspace 必须是安全的相对目录名，禁止绝对路径或包含 ".."。',
      'invalid_arguments',
    );
  }
  return trimmed;
}

export function isDangerousSandboxCommand(command: string): boolean {
  const normalized = command.trim();
  return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(normalized));
}

function truncateSandboxOutput(text: string, maxChars = SANDBOX_OUTPUT_MAX_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [已截断 ${omitted} 字符]`;
}

export async function isLocalSandboxToolAvailable(): Promise<boolean> {
  if (isHarmony()) {
    return true;
  }
  if (Platform.OS !== 'android') {
    return false;
  }
  try {
    const status = await getPluginStatus();
    return status.rootfsReady === true;
  } catch {
    return false;
  }
}

export interface RunLocalSandboxDeps {
  confirmDangerousCommand?: (command: string) => Promise<boolean>;
}

export function createRunLocalSandboxTool(
  deps?: RunLocalSandboxDeps,
): AgentTool<Record<string, unknown>> {
  return {
    name: 'run_local_sandbox',
    description: isHarmony()
      ? '在用户手机本地 Harmony 沙盒中执行 Shell 命令（busybox applet + git 本地子集 + python3 嵌入式 CPython 3.12，支持 -c/脚本文件/heredoc，无 ssl/pip；无 Node），工作区为 /workspace。'
      : '在用户手机本地 Android Mini-Linux 沙盒（Python 3.12 / Node 22 / Git）中执行命令并返回输出。适用于本地跑脚本、计算、代码验证等任务。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要在本地 Mini-Linux 沙盒中执行的 Shell 命令',
        },
        workspace: {
          type: 'string',
          description: '可选的相对工作区名称（默认 "default"，禁止绝对路径与 ".."）',
        },
        summary: {
          type: 'string',
          description: '简短中文说明本次本地运行的目的，用于向用户展示',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    timeoutMs: DEFAULT_LOCAL_SANDBOX_TIMEOUT_MS,
    async execute(
      args: Record<string, unknown>,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionResult> {
      if (context.signal.aborted) {
        throw new ToolExecutionError('本地沙盒执行已中止。', 'aborted');
      }

      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) {
        throw new ToolExecutionError('run_local_sandbox 必须提供非空 command。', 'invalid_arguments');
      }

      const workspace = validateRelativeWorkspaceName(args.workspace);

      if (isDangerousSandboxCommand(command)) {
        if (deps?.confirmDangerousCommand) {
          const approved = await deps.confirmDangerousCommand(command);
          if (!approved) {
            throw new ToolExecutionError('用户拒绝执行高危本地沙盒命令。', 'aborted');
          }
        } else {
          throw new ToolExecutionError(
            '出于安全保护，已拦截高危破坏性命令（如全盘删除、格式化或系统关机指令）。',
            'invalid_arguments',
          );
        }
      }

      const onAbort = () => {
        void cancelCommand();
      };
      context.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const res = await new Promise<Awaited<ReturnType<typeof execCommand>>>(
          (resolve, reject) => {
            if (context.signal.aborted) {
              reject(new ToolExecutionError('本地沙盒执行已中止。', 'aborted'));
              return;
            }
            const abortHandler = () => {
              reject(new ToolExecutionError('本地沙盒执行已中止或超时。', 'aborted'));
            };
            context.signal.addEventListener('abort', abortHandler, { once: true });
            execCommand(command, workspace, { signal: context.signal, timeoutMs: context.timeoutMs > 0 ? context.timeoutMs : undefined })
              .then((execRes) => {
                context.signal.removeEventListener('abort', abortHandler);
                resolve(execRes);
              })
              .catch((err) => {
                context.signal.removeEventListener('abort', abortHandler);
                reject(err);
              });
          },
        );

        const stdout = truncateSandboxOutput(res.stdout ?? '');
        const stderr = truncateSandboxOutput(res.stderr ?? '');
        const combinedPreview = [stdout.trim(), stderr.trim()]
          .filter(Boolean)
          .join('\n')
          .trim();
        const preview =
          combinedPreview.length > 0
            ? truncateSandboxOutput(combinedPreview, 1200)
            : `退出码 ${res.exitCode}`;

        return {
          content: JSON.stringify(
            {
              status: res.status,
              exitCode: res.exitCode,
              workspace,
              stdout,
              stderr,
            },
            null,
            2,
          ),
          summary: res.exitCode === 0 ? '本地执行完成' : `退出码 ${res.exitCode}`,
          outputPreview: preview,
        };
      } finally {
        context.signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

/** Harmony C 路线：Hermes 内受限 JS 执行，仅在「随身编程沙盒」开关开启时可用。 */
export function createHarmonyJsSandboxTool(): AgentTool<Record<string, unknown>> {
  return {
    name: 'js_sandbox_exec',
    description:
      '在手机本地 Harmony Hermes 受限 JS 沙盒中执行 JavaScript 代码，可用 console.log / print 输出，并可用 fs.readFile / fs.writeFile / fs.listDir 读写 /workspace 私有工作区。Python/Git 请用 linux_exec 的 python3/git 命令；Shell 命令请用 linux_exec / run_local_sandbox（本地 busybox）。',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: '要执行的受限 JavaScript 代码',
        },
        cwd: {
          type: 'string',
          description: '可选的相对工作区子目录，用于 fs 相对路径解析',
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
    timeoutMs: DEFAULT_LOCAL_SANDBOX_TIMEOUT_MS,
    async execute(
      args: Record<string, unknown>,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionResult> {
      if (context.signal.aborted) {
        throw new ToolExecutionError('JS 沙盒执行已中止。', 'aborted');
      }
      assertCodingModeEnabled();
      const code = typeof args.code === 'string' ? args.code : '';
      const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
      const res = await execHarmonyJsSandbox(code, { cwd: cwd || undefined });
      return {
        content: JSON.stringify(res, null, 2),
        summary: res.exitCode === 0 ? '本地 JS 沙盒执行完成' : 'JS 沙盒执行失败',
        outputPreview: truncateSandboxOutput(
          [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') ||
            '执行完成（无输出）',
          1200,
        ),
      };
    },
  };
}

/**
 * Harmony：linux_file_ops / linux_exec 此前只注册在 JAI 注册表（智能中枢开启才下发），
 * 普通聊天动态工具里只有 js_sandbox_exec + run_local_sandbox，模型看不到这两个工具。
 * 后端已接 busybox（executeLinuxExec）与统一工作区（executeLinuxFileOps），
 * 这里补 AgentTool 包装随动态工具一并下发；执行仍受随身编程沙盒开关与高危拦截约束。
 */
export function createLinuxFileOpsTool(): AgentTool<Record<string, unknown>> {
  return {
    name: 'linux_file_ops',
    description:
      '读写或列出手机本地沙盒私有持久化工作区（/workspace）文件，与 JS 沙盒 / busybox 共用同一目录。action=list 列目录、read 读文件、write 写文件。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'write'],
          description: '操作类型：list / read / write',
        },
        path: {
          type: 'string',
          description: '相对 /workspace 的路径（read/write 必填，list 可选）',
        },
        content: {
          type: 'string',
          description: 'write 时要写入的文本内容',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    timeoutMs: 15_000,
    execute: (args, context) => executeLinuxFileOps(args, context),
  };
}

export function createLinuxExecTool(): AgentTool<Record<string, unknown>> {
  return {
    name: 'linux_exec',
    description:
      '在手机本地 Harmony 沙盒中执行 Shell 命令（busybox + git 本地子集 + python3 嵌入式 CPython，-c/脚本/heredoc，无 ssl/pip；无 Node），工作区为 /workspace，未配对电脑也能跑。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要执行的 Shell 命令',
        },
        cwd: {
          type: 'string',
          description: '可选的相对 /workspace 子目录',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    timeoutMs: 60_000,
    execute: (args, context) => executeLinuxExec(args, context),
  };
}

export async function resolveLocalSandboxTools(): Promise<readonly AgentTool[]> {
  if (isHarmony()) {
    const available = await isLocalSandboxToolAvailable();
    return available
      ? [
          createHarmonyJsSandboxTool(),
          createRunLocalSandboxTool(),
          createLinuxFileOpsTool(),
          createLinuxExecTool(),
        ]
      : [];
  }
  const available = await isLocalSandboxToolAvailable();
  return available ? [createRunLocalSandboxTool()] : [];
}

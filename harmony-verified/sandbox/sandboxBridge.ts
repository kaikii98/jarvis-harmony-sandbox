import { requireNativeModule } from 'expo-modules-core';
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import {
  listHarmonyWorkspaceFiles,
  readHarmonyWorkspaceFile,
  writeHarmonyWorkspaceFile,
  createHarmonyWorkspaceDirectory,
} from './harmonyJsSandbox';
import { execHarmonyBusybox } from './harmonyBusyboxSandbox';

export interface SandboxRuntimeStatus {
  available: boolean;
  version: string | null;
}

export interface SandboxEnvConfig {
  schemaVersion?: number;
  workspacePath?: string;
  runtimes?: {
    js?: SandboxRuntimeStatus;
    busybox?: SandboxRuntimeStatus;
    python3?: SandboxRuntimeStatus;
    node?: SandboxRuntimeStatus;
    git?: SandboxRuntimeStatus;
  };
}

export interface SandboxStatus {
  supported: boolean;
  platform: string;
  primaryAbi: string;
  supportedAbis: readonly string[];
  isEmulatorAbi: boolean;
  pluginPackage: string;
  pluginInstalled: boolean;
  pluginBound?: boolean;
  rootfsReady?: boolean;
  pluginVersion: string | null;
  workspacePath: string;
  envConfig: SandboxEnvConfig;
  foregroundServiceRunning: boolean;
  jsSandboxReady?: boolean;
  busyboxReady?: boolean;
  remoteBridgeReady?: boolean;
  mode?: string;
}

export interface PluginStatus {
  installed: boolean;
  bound: boolean;
  rootfsReady: boolean;
  pythonVersion: string | null;
  nodeVersion: string | null;
  gitVersion: string | null;
  pluginVersion?: string | null;
  abi?: string;
  nativeBinariesReady?: boolean;
}

export interface BootstrapResult {
  ok: boolean;
  exitCode: number;
  errorMessage: string | null;
}

export interface JarvisSandboxEvent {
  type: 'stdout' | 'stderr' | 'complete';
  requestId: string;
  stream?: 'stdout' | 'stderr';
  chunk?: string;
  exitCode?: number;
  errorMessage?: string | null;
}

export interface SandboxFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: number;
}

export interface SandboxWriteResult {
  ok: boolean;
  path: string;
  bytes: number;
}

export interface SandboxExecResult {
  status:
    | 'plugin_not_installed'
    | 'plugin_bridge_ready'
    | 'ok'
    | 'error'
    | 'unsupported_platform';
  exitCode: number;
  stdout: string;
  stderr: string;
  pluginPackage: string;
  primaryAbi: string;
  cwd: string;
  requestId?: string;
  workspaceName?: string;
}

export interface SandboxExecOptions {
  timeoutMs?: number;
  onChunk?: (partial: { stdout: string; stderr: string }) => void;
  signal?: AbortSignal;
}

interface NativeHarmonySandboxInfo {
  supported: boolean;
  platform: string;
  mode: string;
  workspacePath: string;
  bundleName: string;
  jsSandboxReady: boolean;
  remoteBridgeReady: boolean;
}

interface NativeHarmonySandboxSpec {
  getSandboxInfoAsync(): Promise<string>;
}

interface NativeJarvisSandboxSpec {
  getSandboxStatus(): Promise<{
    primaryAbi: string;
    supportedAbis: string[];
    isEmulatorAbi: boolean;
    pluginPackage: string;
    pluginInstalled: boolean;
    pluginBound?: boolean;
    rootfsReady?: boolean;
    pluginVersion: string | null;
    workspacePath: string;
    envConfig: SandboxEnvConfig;
    foregroundServiceRunning: boolean;
  }>;
  getPluginStatus(): Promise<PluginStatus>;
  bootstrapRuntime(): Promise<BootstrapResult>;
  execCommand(command: string, workspaceName: string): Promise<SandboxExecResult>;
  cancelCommand(): Promise<boolean>;
  listWorkspaceFiles(relPath: string): Promise<SandboxFileEntry[]>;
  readWorkspaceFile(relPath: string): Promise<string>;
  writeWorkspaceFile(relPath: string, content: string): Promise<SandboxWriteResult>;
  execInPlugin(command: string, cwd: string | null): Promise<SandboxExecResult>;
  startAgentForegroundService(taskTitle: string | null): Promise<boolean>;
  stopAgentForegroundService(): Promise<boolean>;
}

export const MINI_LINUX_PLUGIN_PACKAGE = 'cn.trumpcard.jarvis.minilinux';
export const MINI_LINUX_RELEASES_URL =
  'https://github.com/marcuslong0618/jarvis-minilinux-plugin/releases';
/** 可选直链（如后续接入 dl.trumpcard.cn），留空时自动回退到 MINI_LINUX_RELEASES_URL。 */
export const MINI_LINUX_DIRECT_APK_URL = '';

export function getMiniLinuxDownloadUrl(): string {
  const direct = MINI_LINUX_DIRECT_APK_URL.trim();
  return direct.length > 0 ? direct : MINI_LINUX_RELEASES_URL;
}

function isHarmony(): boolean {
  return (Platform.OS as string) === 'harmony';
}

function getNativeModule(): NativeJarvisSandboxSpec | null {
  if (Platform.OS !== 'android') {
    return null;
  }
  const mod = NativeModules.JarvisSandbox as NativeJarvisSandboxSpec | undefined;
  return mod ?? null;
}

async function getHarmonyNativeInfo(): Promise<NativeHarmonySandboxInfo | null> {
  if (!isHarmony()) {
    return null;
  }
  try {
    const mod = requireNativeModule<NativeHarmonySandboxSpec>('JarvisSandbox');
    return JSON.parse(await mod.getSandboxInfoAsync()) as NativeHarmonySandboxInfo;
  } catch {
    return null;
  }
}

function createUnsupportedStatus(): SandboxStatus {
  return {
    supported: false,
    platform: Platform.OS,
    primaryAbi: Platform.OS === 'android' ? 'unavailable' : Platform.OS,
    supportedAbis: [],
    isEmulatorAbi: false,
    pluginPackage: MINI_LINUX_PLUGIN_PACKAGE,
    pluginInstalled: false,
    pluginBound: false,
    rootfsReady: false,
    pluginVersion: null,
    workspacePath: '/workspace (仅 Android 原生工程可用)',
    envConfig: {
      schemaVersion: 1,
      runtimes: {
        busybox: { available: false, version: null },
        python3: { available: false, version: null },
        node: { available: false, version: null },
        git: { available: false, version: null },
      },
    },
    foregroundServiceRunning: false,
  };
}

export async function getSandboxStatus(): Promise<SandboxStatus> {
  if (isHarmony()) {
    const info = await getHarmonyNativeInfo();
    const jsReady = info?.jsSandboxReady ?? true;
    const mode = `${info?.mode ?? 'A+C'}+busybox`;
    return {
      supported: true,
      platform: 'harmony',
      primaryAbi: 'harmony-arm64',
      supportedAbis: ['arm64-v8a'],
      isEmulatorAbi: false,
      pluginPackage: mode,
      pluginInstalled: true,
      pluginBound: true,
      rootfsReady: jsReady,
      pluginVersion: '1.0.0',
      workspacePath: info?.workspacePath ?? 'Harmony 私有工作区 /workspace',
      envConfig: {
        schemaVersion: 1,
        runtimes: {
          js: { available: jsReady, version: 'Hermes' },
          busybox: { available: true, version: 'busybox (dlopen)' },
          python3: { available: false, version: null },
          node: { available: false, version: null },
          git: { available: true, version: 'libgit2 (local subset)' },
        },
      },
      foregroundServiceRunning: false,
      jsSandboxReady: jsReady,
      busyboxReady: true,
      remoteBridgeReady: info?.remoteBridgeReady ?? true,
      mode,
    };
  }
  const mod = getNativeModule();
  if (!mod) {
    return createUnsupportedStatus();
  }
  const raw = await mod.getSandboxStatus();
  return {
    supported: true,
    platform: 'android',
    primaryAbi: raw.primaryAbi,
    supportedAbis: raw.supportedAbis ?? [],
    isEmulatorAbi: Boolean(raw.isEmulatorAbi),
    pluginPackage: raw.pluginPackage || MINI_LINUX_PLUGIN_PACKAGE,
    pluginInstalled: Boolean(raw.pluginInstalled),
    pluginBound: Boolean(raw.pluginBound),
    rootfsReady: Boolean(raw.rootfsReady),
    pluginVersion: raw.pluginVersion ?? null,
    workspacePath: raw.workspacePath,
    envConfig: raw.envConfig ?? {},
    foregroundServiceRunning: Boolean(raw.foregroundServiceRunning),
  };
}

export async function getPluginStatus(): Promise<PluginStatus> {
  if (isHarmony()) {
    // 与 getSandboxStatus 鸿蒙分支一致：本地 busybox+JS 沙盒即「插件」，
    // git 为 libgit2 本地子集，Python 为嵌入式 CPython 3.12（无 ssl/pip），无 Node，不要再报未安装。
    return {
      installed: true,
      bound: true,
      rootfsReady: true,
      pythonVersion: '3.12.15 (embedded, no ssl/pip)',
      nodeVersion: null,
      gitVersion: 'libgit2 (local subset)',
      pluginVersion: '1.0.0',
      abi: 'harmony-arm64',
      nativeBinariesReady: true,
    };
  }
  const mod = getNativeModule();
  if (!mod || typeof mod.getPluginStatus !== 'function') {
    return {
      installed: false,
      bound: false,
      rootfsReady: false,
      pythonVersion: null,
      nodeVersion: null,
      gitVersion: null,
    };
  }
  return mod.getPluginStatus();
}

export async function bootstrapRuntime(): Promise<BootstrapResult> {
  if (isHarmony()) {
    return {
      ok: true,
      exitCode: 0,
      errorMessage: null,
    };
  }
  const mod = getNativeModule();
  if (!mod || typeof mod.bootstrapRuntime !== 'function') {
    throw new Error('当前平台不支持 Android 原生 Mini-Linux 插件初始化。');
  }
  return mod.bootstrapRuntime();
}

export async function execCommand(
  command: string,
  workspaceName = 'default',
  options: SandboxExecOptions = {},
): Promise<SandboxExecResult> {
  if (isHarmony()) {
    // workspaceName 'default' 即工作区根，其余按相对子目录。
    return execHarmonyBusybox(command, {
      cwd: workspaceName === 'default' ? '' : workspaceName,
      ...options,
    });
  }
  const mod = getNativeModule();
  if (!mod || typeof mod.execCommand !== 'function') {
    return {
      status: 'unsupported_platform',
      exitCode: -1,
      stdout: '',
      stderr: '当前运行环境不支持 Android 原生沙盒插件调用。',
      pluginPackage: MINI_LINUX_PLUGIN_PACKAGE,
      primaryAbi: Platform.OS,
      cwd: workspaceName,
    };
  }
  return mod.execCommand(command, workspaceName);
}

export async function cancelCommand(): Promise<boolean> {
  if (isHarmony()) {
    return false;
  }
  const mod = getNativeModule();
  if (!mod || typeof mod.cancelCommand !== 'function') {
    return false;
  }
  return mod.cancelCommand();
}

export function subscribeSandboxEvents(
  onEvent: (event: JarvisSandboxEvent) => void,
): () => void {
  const mod = getNativeModule();
  if (!mod) {
    return () => undefined;
  }
  const emitter = new NativeEventEmitter(NativeModules.JarvisSandbox);
  const sub = emitter.addListener('JarvisSandboxEvent', (raw) => {
    onEvent(raw as JarvisSandboxEvent);
  });
  return () => sub.remove();
}

export async function listWorkspaceFiles(relPath = ''): Promise<SandboxFileEntry[]> {
  if (isHarmony()) {
    return listHarmonyWorkspaceFiles(relPath);
  }
  const mod = getNativeModule();
  if (!mod) {
    return [];
  }
  return mod.listWorkspaceFiles(relPath);
}

export async function readWorkspaceFile(relPath: string): Promise<string> {
  if (isHarmony()) {
    return readHarmonyWorkspaceFile(relPath);
  }
  const mod = getNativeModule();
  if (!mod) {
    throw new Error('当前平台不支持 Android 原生沙盒工作区。');
  }
  return mod.readWorkspaceFile(relPath);
}

export async function writeWorkspaceFile(
  relPath: string,
  content: string,
): Promise<SandboxWriteResult> {
  if (isHarmony()) {
    return writeHarmonyWorkspaceFile(relPath, content);
  }
  const mod = getNativeModule();
  if (!mod) {
    throw new Error('当前平台不支持 Android 原生沙盒工作区。');
  }
  return mod.writeWorkspaceFile(relPath, content);
}

export async function execInPlugin(
  command: string,
  cwd: string | null = '',
  options: SandboxExecOptions = {},
): Promise<SandboxExecResult> {
  if (isHarmony()) {
    return execHarmonyBusybox(command, { cwd: cwd ?? '', ...options });
  }
  const mod = getNativeModule();
  if (!mod) {
    return {
      status: 'unsupported_platform',
      exitCode: -1,
      stdout: '',
      stderr: '当前运行环境不支持 Android 原生沙盒插件调用。',
      pluginPackage: MINI_LINUX_PLUGIN_PACKAGE,
      primaryAbi: Platform.OS,
      cwd: cwd ?? '',
    };
  }
  return mod.execInPlugin(command, cwd);
}

export async function startAgentForegroundService(taskTitle?: string): Promise<boolean> {
  if (isHarmony()) {
    return false;
  }
  const mod = getNativeModule();
  if (!mod) {
    return false;
  }
  return mod.startAgentForegroundService(taskTitle ?? null);
}

export async function stopAgentForegroundService(): Promise<boolean> {
  if (isHarmony()) {
    return false;
  }
  const mod = getNativeModule();
  if (!mod) {
    return false;
  }
  return mod.stopAgentForegroundService();
}

export function subscribeAgentStopped(onStopped: () => void): () => void {
  const mod = getNativeModule();
  if (!mod) {
    return () => undefined;
  }
  const emitter = new NativeEventEmitter(NativeModules.JarvisSandbox);
  const sub = emitter.addListener('JarvisSandboxAgentStopped', onStopped);
  return () => sub.remove();
}

export async function createWorkspaceDirectory(relPath: string): Promise<void> {
  if (isHarmony()) {
    return createHarmonyWorkspaceDirectory(relPath);
  }
  const mod = getNativeModule();
  if (!mod) throw new Error('当前平台不支持本地沙盒工作区。');
  const result = await mod.execInPlugin(`mkdir -p -- '${relPath.replace(/'/g, '')}'`, '');
  if (result.exitCode !== 0) throw new Error(result.stderr || '新建目录失败');
}

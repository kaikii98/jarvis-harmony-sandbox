import { Platform } from 'react-native';
import { requireNativeModule } from 'expo-modules-core';
import * as FileSystem from 'expo-file-system/legacy';

export interface BusyboxProbeResult {
  exitCode: number;
  errno: number;
  stdout: string;
  stderr: string;
  path: string;
  supported?: boolean;
  route?: string;
  truncated?: boolean;
  truncatedStdout?: boolean;
  truncatedStderr?: boolean;
  /** 本次实际使用的流式文件前缀（传了 streamPath 或 onChunk 时才有）。 */
  streamPath?: string;
}

/** 流式回调的累计全文（不是增量片段）。 */
export interface BusyboxChunk {
  stdout: string;
  stderr: string;
}

export interface ExecBusyboxOptions {
  /** 真实文件系统路径（非 /workspace 逻辑路径），原生侧 chdir 后恢复。 */
  cwd?: string;
  timeoutMs?: number;
  /** 步骤日志路径；生产调用留空，probe suite 才传。 */
  logPath?: string;
  /**
   * 流式输出文件前缀（真实路径；传 file:// 也会剥掉再给原生）。
   * 原生开始前截断 streamPath + '.out' / '.err'，运行中边跑边追加。
   * 只给 streamPath 不给 onChunk：文件留给调用方自己读，结束不删。
   * 给 onChunk 不给 streamPath：在 documentDirectory 自动生成唯一
   * 前缀，实际值回填 result.streamPath。
   * 建议每次调用用唯一前缀：取消/超时后后台 worker 仍可能写同一
   * 文件，复用同一前缀会与下一次的截断/写入交错。
   */
  streamPath?: string;
  /**
   * 流式回调：每 300ms 轮询 .out/.err，内容变化时回调累计全文；
   * 原生结束后最后再回调一次全文，然后删除两文件。回调抛错被吞，
   * 不影响执行。signal 取消时不做最后回调、也不删文件（后台仍在
   * 追加，事后可读 result.streamPath + '.out'/'.err'，下次同前缀
   * 调用时原生截断覆盖）。
   */
  onChunk?: (partial: BusyboxChunk) => void;
  /**
   * 取消：abort 后立即以 exitCode=-5 返回，stderr 注明「已取消
   * （标记放弃，进程内 worker 无法安全杀掉，仍在后台跑至结束/
   * 超时）」，不假装杀进程。原生调用在后台继续，其结果被丢弃、
   * rejection 被吞；后台未结束前新 busybox 调用仍会排队等待或在
   * 超时后被原生以 -4 拒绝。传入时已 abort 的 signal 直接返回
   * -5，不启动原生、不动 stream 文件。
   */
  signal?: AbortSignal;
}

interface NativeBusyboxProbe {
  execBusyboxAsync(argsJson: string): Promise<string>;
}

// Second crash localisation: run echo only, native side appends step
// log (fsync per step) to filesDir/busybox-probe.log.
export const BUSYBOX_PROBE_COMMANDS: readonly (readonly string[])[] = [
  ['echo', 'hello-harmony'],
  ['ls', '@workspace'],
  ['cat', '/proc/self/cmdline'],
  ['sh', '-c', 'echo $((40+2))'],
];

function probeLogUri(): string {
  const base = FileSystem.documentDirectory ?? '';
  return `${base}busybox-probe.log`;
}

function probeLogPath(): string {
  // Native side needs a plain path, not a file:// URI.
  return probeLogUri().replace(/^file:\/\//, '');
}

const CANCELLED_STDERR =
  '已取消（标记放弃，进程内 worker 无法安全杀掉，仍在后台跑至结束/超时）';
const STREAM_POLL_MS = 300;

let streamCounter = 0;

function plainPath(path: string): string {
  return path.replace(/^file:\/\//, '');
}

function streamUri(path: string): string {
  return `file://${path}`;
}

function defaultStreamPath(): string {
  const base = plainPath(FileSystem.documentDirectory ?? '');
  if (!base) return '';
  streamCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${base}busybox-stream-${Date.now()}-${streamCounter}-${rand}`;
}

/** 读不到（不存在/二进制解码失败等）返回 null，调用方保留旧值。 */
async function readStreamFile(uri: string): Promise<string | null> {
  try {
    return await FileSystem.readAsStringAsync(uri);
  } catch {
    return null;
  }
}

async function deleteStreamFiles(streamPath: string): Promise<void> {
  await Promise.all([
    FileSystem.deleteAsync(streamUri(`${streamPath}.out`), {
      idempotent: true,
    }).catch(() => undefined),
    FileSystem.deleteAsync(streamUri(`${streamPath}.err`), {
      idempotent: true,
    }).catch(() => undefined),
  ]);
}

function cancelledResult(
  stdout: string,
  streamPath: string,
): BusyboxProbeResult {
  return {
    exitCode: -5,
    errno: 0,
    stdout,
    stderr: CANCELLED_STDERR,
    path: '',
    ...(streamPath ? { streamPath } : {}),
  };
}

export async function readBusyboxProbeLog(): Promise<string> {
  try {
    const uri = probeLogUri();
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists) return '';
    return await FileSystem.readAsStringAsync(uri);
  } catch {
    return '';
  }
}

/**
 * 通用 busybox 执行入口（dlopen 路线）：args[0] 为 applet 名，
 * 如 ['ls', '-la'] 或 ['sh', '-c', 'echo hi']。
 * 原生不可用 exitCode=-10（dlopen）/-11（dlsym），超时 -3，
 * 上次超时 worker 未结束时拒绝新调用 -4，signal 取消 -5
 * （标记放弃，后台 worker 继续跑，见 ExecBusyboxOptions.signal）。
 * 无 streamPath/onChunk/signal 时行为与此前一致。
 */
export async function execBusybox(
  args: readonly string[],
  options: ExecBusyboxOptions = {},
): Promise<BusyboxProbeResult> {
  const onChunk = options.onChunk;
  const signal = options.signal;
  const streamPath = options.streamPath
    ? plainPath(options.streamPath)
    : onChunk
      ? defaultStreamPath()
      : '';
  if (signal?.aborted) {
    return cancelledResult('', streamPath);
  }
  if ((Platform.OS as string) !== 'harmony') {
    return {
      exitCode: -10,
      errno: 0,
      stdout: '',
      stderr: `busybox only on harmony, current: ${Platform.OS}`,
      path: '',
      ...(streamPath ? { streamPath } : {}),
    };
  }

  const streaming = Boolean(onChunk && streamPath);
  let lastOut = '';
  let lastErr = '';
  let suppressEmit = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight: Promise<void> | null = null;

  const emit = (): void => {
    if (suppressEmit) return;
    try {
      onChunk?.({ stdout: lastOut, stderr: lastErr });
    } catch {
      // 调用方回调抛错不影响执行。
    }
  };
  const pollOnce = async (): Promise<void> => {
    const [out, err] = await Promise.all([
      readStreamFile(streamUri(`${streamPath}.out`)),
      readStreamFile(streamUri(`${streamPath}.err`)),
    ]);
    let changed = false;
    if (out !== null && out !== lastOut) {
      lastOut = out;
      changed = true;
    }
    if (err !== null && err !== lastErr) {
      lastErr = err;
      changed = true;
    }
    if (changed) emit();
  };
  const stopPolling = (): void => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  if (streaming) {
    // 先删上次取消遗留，避免轮询在原生截断前读到旧内容；
    // 原生开始前还会再截断两文件。
    await deleteStreamFiles(streamPath);
    if (signal?.aborted) {
      return cancelledResult('', streamPath);
    }
    pollTimer = setInterval(() => {
      if (pollInFlight) return;
      pollInFlight = pollOnce()
        .catch(() => undefined)
        .finally(() => {
          pollInFlight = null;
        });
    }, STREAM_POLL_MS);
  }

  const nativePromise = (async (): Promise<BusyboxProbeResult> => {
    const mod = requireNativeModule<NativeBusyboxProbe>('JarvisBusyboxProbe');
    const raw = await mod.execBusyboxAsync(
      JSON.stringify({
        args,
        logPath: options.logPath ?? '',
        cwd: options.cwd ?? '',
        timeoutMs: options.timeoutMs ?? 0,
        streamPath,
      }),
    );
    const result = JSON.parse(raw) as BusyboxProbeResult;
    if (streamPath) result.streamPath = streamPath;
    return result;
  })();
  // 取消后原生仍在后台跑：吞掉其后续 rejection，避免 unhandled。
  nativePromise.catch(() => undefined);

  let onAbort: (() => void) | null = null;
  try {
    type Outcome =
      | { kind: 'done'; result: BusyboxProbeResult }
      | { kind: 'aborted' };
    const outcome: Outcome = signal
      ? await Promise.race<Outcome>([
          nativePromise.then((result) => ({ kind: 'done', result })),
          new Promise<Outcome>((resolve) => {
            onAbort = () => resolve({ kind: 'aborted' });
            signal.addEventListener('abort', onAbort);
            if (signal.aborted) resolve({ kind: 'aborted' });
          }),
        ])
      : { kind: 'done', result: await nativePromise };

    stopPolling();
    if (outcome.kind === 'aborted') {
      // 立即返回，不等在飞轮询、不做最后回调、不删文件：
      // 后台 worker 仍往同一文件追加，留待事后读或下次截断覆盖。
      suppressEmit = true;
      return cancelledResult(lastOut, streamPath);
    }

    const result = outcome.result;
    if (streaming) {
      // 等在飞轮询落定，保证最后回调不被旧轮询覆盖。
      const inFlight = pollInFlight as Promise<void> | null;
      if (inFlight) await inFlight.catch(() => undefined);
      const [out, err] = await Promise.all([
        readStreamFile(streamUri(`${streamPath}.out`)),
        readStreamFile(streamUri(`${streamPath}.err`)),
      ]);
      // 最后回调以文件全文为准（不受内存 64KB 上限截断）；文件
      // 读不到或短于原生结果（如流文件打开失败、超时说明只在
      // 结果 stderr 里）时用原生结果兜底。
      lastOut =
        out !== null && out.length >= result.stdout.length
          ? out
          : result.stdout;
      lastErr =
        err !== null && err.length >= result.stderr.length
          ? err
          : result.stderr;
      emit();
      await deleteStreamFiles(streamPath);
    }
    return result;
  } catch (err) {
    stopPolling();
    suppressEmit = true;
    if (streaming) await deleteStreamFiles(streamPath);
    throw err;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function execBusyboxProbe(
  args: readonly string[],
): Promise<BusyboxProbeResult> {
  if ((Platform.OS as string) !== 'harmony') {
    return {
      exitCode: -1,
      errno: 0,
      stdout: '',
      stderr: `busybox probe only on harmony, current: ${Platform.OS}`,
      path: '',
    };
  }
  return execBusybox(args, { logPath: probeLogPath() });
}

export async function runBusyboxProbeSuite(): Promise<string> {
  const lines: string[] = [];
  const workspace = (FileSystem.documentDirectory ?? '').replace(/^file:\/\//, '');
  for (const rawArgs of BUSYBOX_PROBE_COMMANDS) {
    const args = rawArgs.map((a) => (a === '@workspace' ? workspace : a));
    try {
      const r = await execBusyboxProbe(args);
      lines.push(
        `$ busybox ${args.join(' ')}\npath=${r.path}\nroute=${r.route} supported=${r.supported} exit=${r.exitCode} errno=${r.errno}\nstdout=${JSON.stringify(r.stdout)}\nstderr=${JSON.stringify(r.stderr)}`,
      );
    } catch (err) {
      lines.push(
        `$ busybox ${args.join(' ')}\nERROR ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const stepLog = await readBusyboxProbeLog();
  if (stepLog) lines.push(`--- step log ---\n${stepLog}`);
  return lines.join('\n\n');
}

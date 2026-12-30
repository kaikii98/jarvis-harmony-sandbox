import {
  ExpoFunction,
  ExpoModule,
  ExpoModuleDefinition,
  ExpoValueTypes,
} from '@expo-harmony/expo-modules-core';
import { bundleManager } from '@kit.AbilityKit';
import probe, { BusyboxExecOptions, BusyboxExecResult } from 'libbusybox_probe.so';

/**
 * busybox 真机验证模块（dlopen 路线）。
 * execve 真机 EACCES、childProcessManager 手机不支持，改进程内
 * dlopen libbusybox_lib.so 调 busybox_lib_run（setjmp 拦截 exit）。
 * JS 接口：execBusyboxAsync(argsJson) -> JSON
 * {exitCode, errno, stdout, stderr, path, route, truncated*}；
 * argsJson 可带 cwd（真实路径）/ timeoutMs / streamPath（真实路径
 * 前缀，流式输出写 streamPath+'.out'/'.err'），透传原生 options。
 * dlopen 失败 exitCode=-10、dlsym 失败 -11，stderr 带 dlerror；
 * 超时 -3、超时 worker 未结束时新调用 -4。
 */
interface ProbeResult {
  exitCode: number;
  errno: number;
  stdout: string;
  stderr: string;
  path: string;
  route: string;
  truncated: boolean;
  truncatedStdout: boolean;
  truncatedStderr: boolean;
}

export class BusyboxProbeModule extends ExpoModule {
  definition(): ExpoModuleDefinition {
    return new ExpoModuleDefinition()
      .name('JarvisBusyboxProbe')
      .asyncFunction(
        'execBusyboxAsync',
        ExpoFunction.typed1(
          ExpoValueTypes.string(),
          (argsJson: string): Promise<string> => this.exec(argsJson),
        ),
      );
  }

  private async exec(argsJson: string): Promise<string> {
    let args: string[] = [];
    let logPath: string = '';
    let cwd: string = '';
    let timeoutMs: number = 0;
    let streamPath: string = '';
    try {
      const parsed: Object = JSON.parse(argsJson) as Object;
      if (Array.isArray(parsed)) {
        args = parsed as string[];
      } else {
        const wrap: Record<string, Object> = parsed as Record<string, Object>;
        args = wrap['args'] as string[];
        if (wrap['logPath'] !== undefined) {
          logPath = wrap['logPath'] as string;
        }
        if (wrap['cwd'] !== undefined) {
          cwd = wrap['cwd'] as string;
        }
        if (wrap['timeoutMs'] !== undefined) {
          timeoutMs = wrap['timeoutMs'] as number;
        }
        if (wrap['streamPath'] !== undefined) {
          streamPath = wrap['streamPath'] as string;
        }
      }
    } catch {
      const bad: ProbeResult = {
        exitCode: -1,
        errno: 22,
        stdout: '',
        stderr: 'argsJson parse failed',
        path: '',
        route: 'dlopen',
        truncated: false,
        truncatedStdout: false,
        truncatedStderr: false,
      };
      return JSON.stringify(bad);
    }
    const bundleInfo = await bundleManager.getBundleInfoForSelf(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION,
    );
    const path: string =
      `${bundleInfo.appInfo.nativeLibraryPath}/libbusybox_lib.so`;
    const options: BusyboxExecOptions = {
      cwd: cwd,
      timeoutMs: timeoutMs,
      streamPath: streamPath,
    };
    const result: BusyboxExecResult = probe.execLib(path, args, logPath, options);
    const ok: ProbeResult = {
      exitCode: result.exitCode,
      errno: result.errno,
      stdout: result.stdout,
      stderr: result.stderr,
      path: path,
      route: 'dlopen',
      truncated: result.truncated,
      truncatedStdout: result.truncatedStdout,
      truncatedStderr: result.truncatedStderr,
    };
    return JSON.stringify(ok);
  }
}

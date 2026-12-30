import {
  ExpoFunction,
  ExpoModule,
  ExpoModuleDefinition,
  ExpoValueTypes,
} from '@expo-harmony/expo-modules-core';
import { bundleManager } from '@kit.AbilityKit';
import python from 'libpython_bridge.so';

/**
 * 嵌入式 Python 模块（CPython 3.12 静态扩展，dlopen 路线同
 * busybox/libgit2）。解释器常驻、串行执行；标准库 zip 内嵌在
 * libjarvis_python.so 里，首次运行解到 JS 传的 homeDir。
 * JS 接口：pythonRunAsync(requestJson) -> JSON
 * {ok, exitCode, stdout, stderr, truncated, timedOut}；
 * requestJson: {code, cwd（真实路径）, homeDir（真实路径）,
 * timeoutMs}。无 ssl/pip/子进程，见 pythonProbe.ts 说明。
 */
export class PythonModule extends ExpoModule {
  definition(): ExpoModuleDefinition {
    return new ExpoModuleDefinition()
      .name('JarvisPython')
      .asyncFunction(
        'pythonRunAsync',
        ExpoFunction.typed1(
          ExpoValueTypes.string(),
          (requestJson: string): Promise<string> => this.run(requestJson),
        ),
      );
  }

  private async run(requestJson: string): Promise<string> {
    let code: string = '';
    let cwd: string = '';
    let homeDir: string = '';
    let timeoutMs: number = 0;
    try {
      const parsed: Object = JSON.parse(requestJson) as Object;
      const wrap: Record<string, Object> = parsed as Record<string, Object>;
      code = wrap['code'] as string;
      if (wrap['cwd'] !== undefined) {
        cwd = wrap['cwd'] as string;
      }
      if (wrap['homeDir'] !== undefined) {
        homeDir = wrap['homeDir'] as string;
      }
      if (wrap['timeoutMs'] !== undefined) {
        timeoutMs = wrap['timeoutMs'] as number;
      }
    } catch {
      return JSON.stringify({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: 'requestJson parse failed',
        truncated: false,
        timedOut: false,
      });
    }
    const bundleInfo = await bundleManager.getBundleInfoForSelf(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION,
    );
    const path: string =
      `${bundleInfo.appInfo.nativeLibraryPath}/libjarvis_python.so`;
    return python.run(path, code, cwd, homeDir, timeoutMs);
  }
}

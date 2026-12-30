import {
  ExpoFunction,
  ExpoModule,
  ExpoModuleDefinition,
  ExpoValueTypes,
} from '@expo-harmony/expo-modules-core';
import { bundleManager } from '@kit.AbilityKit';
import git from 'libgit_bridge.so';

/**
 * 本地 git 模块（libgit2 子集，dlopen 路线同 busybox）。
 * JS 接口：gitRunAsync(requestJson) -> JSON
 * {ok, exitCode, stdout, stderr, data}；
 * requestJson: {cmd, repo（真实路径）, args, message, name, email}。
 */
export class GitModule extends ExpoModule {
  definition(): ExpoModuleDefinition {
    return new ExpoModuleDefinition()
      .name('JarvisGit')
      .asyncFunction(
        'gitRunAsync',
        ExpoFunction.typed1(
          ExpoValueTypes.string(),
          (requestJson: string): Promise<string> => this.run(requestJson),
        ),
      );
  }

  private async run(requestJson: string): Promise<string> {
    const bundleInfo = await bundleManager.getBundleInfoForSelf(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION,
    );
    const path: string =
      `${bundleInfo.appInfo.nativeLibraryPath}/libjarvis_git.so`;
    return git.run(path, requestJson);
  }
}

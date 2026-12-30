declare module 'libgit_bridge.so' {
  const git: {
    /**
     * dlopen libPath（libjarvis_git.so）调 jarvis_git_run，
     * 入参/返回均为 JSON 字符串。dlopen 失败 exitCode=-10、
     * dlsym 失败 -11，stderr 带 dlerror。
     */
    run(libPath: string, requestJson: string): string;
  };

  export default git;
}

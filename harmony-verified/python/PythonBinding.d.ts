declare module 'libpython_bridge.so' {
  const python: {
    /**
     * dlopen libPath（libjarvis_python.so）调 jarvis_python_run，
     * 返回 JSON 字符串 {ok, exitCode, stdout, stderr, truncated,
     * timedOut}。dlopen 失败 exitCode=-10、dlsym 失败 -11，
     * stderr 带 dlerror；超时中断 -3。
     */
    run(
      libPath: string,
      code: string,
      cwd: string,
      homeDir: string,
      timeoutMs: number,
    ): string;
  };

  export default python;
}

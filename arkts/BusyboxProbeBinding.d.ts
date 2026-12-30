declare module 'libbusybox_probe.so' {
  export interface BusyboxExecResult {
    exitCode: number;
    errno: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    truncatedStdout: boolean;
    truncatedStderr: boolean;
  }

  export interface BusyboxExecOptions {
    cwd?: string;
    timeoutMs?: number;
    /**
     * 真实路径前缀（非 file:// URI）。非空时原生侧开始前截断
     * streamPath + '.out' / '.err'，运行中每读到一个 chunk 就
     * 追加写对应文件，供 JS 侧轮询做流式输出。空/缺省不写文件。
     */
    streamPath?: string;
  }

  const probe: {
    exec(path: string, args: string[]): BusyboxExecResult;
    execLib(
      path: string,
      args: string[],
      logPath: string,
      options?: BusyboxExecOptions,
    ): BusyboxExecResult;
  };

  export default probe;
}

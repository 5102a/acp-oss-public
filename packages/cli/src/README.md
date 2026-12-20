# packages/cli/src

命令行 `acp` 的源码。进程入口是 `index.ts`（只把进程的 stdout / stderr / 退出码交给 `runCli`）；一条命令行的执行体是 `run-cli.ts` 的 `runCli(argv, io)`：每次调用自带 invocation、emit 和操作运行记录，输出、退出码、stdin、环境都经 `io`，所以 MCP 可以在自己的进程里直接跑短的只读命令（MCP 源码见 `packages/mcp`）。分发表是 `command-registry.ts`，命令的参数与 effect 声明在各组的 `specs.ts` 里。命令清单不在这里维护，用 `acp help` 看。

## 冻结副本（`.acp-release-*`）

生产部署时，某些 SOP 项目会在本地保存冻结的 CLI 副本（v1 为 `.acp-release-<64 位十六进制>.ts`，v2 为 `.acp-release-tree-<64 位十六进制>/`）。公开快照不包含具体项目的历史冻结副本；运行时如需固定 CLI 版本，请在本地私有部署目录生成对应的 manifest 与树清单。

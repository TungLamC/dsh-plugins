# dsh-plugins

DeepSeek Harness（dsh）插件集合，每个插件一个顶层目录。

## 插件结构

每个插件目录自成一体：有自己的 `package.json` 和 README，只 import 本目录内的文件和声明过的依赖，单独拿出去也能运行。dsh 提供的包（`@deepseek-ai/cordis` 等）写成 `peerDependencies`，由使用方的 profile 提供。

## 支持的 dsh 版本

`develop` 只支持 dsh 的 alpha 通道：npm 的 `alpha` 指向哪个版本（`npm view @deepseek-ai/dsh dist-tags`），插件就对着哪个版本构建和测试。

- `pnpm-workspace.yaml` 的 catalog 钉这个版本，所有插件的开发依赖都从它取。
- `engines.dsh` 只写下限 `>=<版本>`，dsh 包的 `peerDependencies` 写同一个范围。dsh 启动时拿自己的版本对 `engines.dsh`，低于下限就跳过这个插件，并在日志里写明。
- 下限只在适配破坏性变更时抬，抬到适配所针对的版本。其余的版本更新只动 catalog。

## dsh 发了新的 alpha 之后

1. 把 catalog 里 dsh 包的版本换成新版本，第三方包换成这个 dsh 版本自己用的：
   - cordis、cordis-plugin-loader、schemastery：`npm view @deepseek-ai/dsh@<版本> dependencies`
   - zod：`npm view @deepseek-ai/dsh-typert-protocol@<版本> dependencies.zod`
   - pi-ai：`npm view @deepseek-ai/dsh-llm-pi-ai@<版本> dependencies`
2. `pnpm install`，再跑 `pnpm build` 和 `pnpm test`。
3. 有不通过的，说明这个版本改了插件用到的东西。照官方升级指南把插件改成新写法，旧版本由下限挡住，不用同时兼容；改完把这个插件的下限抬到新版本。指南在 deepseek-ai/deepseek-harness 的 `docs/upgrade-guide/v<上一个版本>/`：目录按升级前的版本命名，要在 `dsh-v<新版本>` 这个 tag 上看。
4. 两个命令都通过后，把 catalog、lockfile、源码和 `lib/` 放进同一个提交。

## 从 GitHub 安装带来的约束

用户不经过 npm，直接从 GitHub 安装单个插件：

```
github:TungLamC/dsh-plugins#<tag>&path:/<插件目录>
```

pnpm 拿到的是仓库里的原样文件，所以每个插件要满足：

- `lib/` 随源码一起提交：dsh 加载的是构建产物，用户那边不会构建。改完源码先构建，再提交。
- `dependencies` 和 `peerDependencies` 写真实的版本范围，`catalog:`、`workspace:` 只用在 `devDependencies` 里：这两种写法只有 `pnpm publish` / `pack` 才会替换成版本号，从 git 安装会报 `ERR_PNPM_SPEC_NOT_SUPPORTED_BY_ANY_RESOLVER`；`devDependencies` 用户不安装。
- 构建在仓库根目录统一执行，插件 `package.json` 的 `scripts` 只放 `build`、`test` 这类不参与安装的脚本：带 `prepare` 或 `prepack` 的 git 依赖会被 pnpm 拒装（`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`）。

## 分支

- `develop`：开发分支，所有改动都进这里。
- `main`：默认分支，留给 dsh rc 通道的用户，停在现有提交：`develop` 的插件只支持 alpha，推过去 rc 用户的插件会被 dsh 跳过。它以后怎么更新还没定。

两个分支都保持线性历史。

## 开发与协作

- 维护者直接在 `develop` 上提交并推送；其他协作者从 `develop` 开分支开发，PR 提到 `develop`。
- 同步 `develop` 用 `git pull --rebase`。
- 合并 PR 用 GitHub 的 Rebase and merge 或 Squash and merge，`develop` 保持线性。

## 已推送的历史

已推送的历史保持原样，修正用新提交：用户的 lockfile 按提交 hash 锁定，改写历史会让他们重装时 404。

## 提交

仓库公开，提交信息只描述插件改动。提交信息、tag、release notes、PR 描述、代码和文档里都不出现 agent 署名（`Co-Authored-By`、`Generated with ...` 之类）。

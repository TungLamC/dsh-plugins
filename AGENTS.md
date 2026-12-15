# dsh-plugins

DeepSeek Harness（dsh）插件集合，每个插件一个顶层目录。

## 插件结构

每个插件目录自成一体：有自己的 `package.json` 和 README，只 import 本目录内的文件和声明过的依赖，单独拿出去也能运行。dsh 提供的包（`@deepseek-ai/cordis` 等）写成 `peerDependencies`，由使用方的 profile 提供。

## 支持的 dsh 版本

两个分支各追一个 dsh 版本，都从 npm 的 dist-tag 里取（`npm view @deepseek-ai/dsh dist-tags`，按 semver 比较）：

- `develop`：所有标签里最高的版本。
- `main`：`latest` 和 `next` 里较高的版本。dsh 的发布脚本把 alpha 发到 `alpha`、rc 发到 `next`，`latest` 由上游手动提升，常常落后于 `next`，所以 `main` 追的是最新的 rc；dsh 发了正式版之后是正式版。

两个分支的规则相同：

- `pnpm-workspace.yaml` 的 catalog 钉分支追的版本，所有插件的开发依赖都从它取。
- `engines.dsh` 只写下限 `>=<版本>`，dsh 包的 `peerDependencies` 写同一个范围。dsh 启动时拿自己的版本对 `engines.dsh`，低于下限就跳过这个插件，并在日志里写明。
- 下限只在适配破坏性变更时抬，抬到适配所针对的版本。其余的版本更新只动 catalog。

## dsh 发了新版本之后

`develop` 追的版本变了：

1. 在 `develop` 上把 catalog 里 dsh 包的版本换成新版本，第三方包换成这个 dsh 版本自己用的：
   - cordis、cordis-plugin-loader、schemastery：`npm view @deepseek-ai/dsh@<版本> dependencies`
   - zod：`npm view @deepseek-ai/dsh-typert-protocol@<版本> dependencies.zod`
   - pi-ai：`npm view @deepseek-ai/dsh-llm-pi-ai@<版本> dependencies`
2. `pnpm install`，再跑 `pnpm build` 和 `pnpm test`。
3. 有不通过的，说明这个版本改了插件用到的东西。照官方升级指南把插件改成新写法，不用同时兼容旧版本：改完的代码在旧版本上用不了时，把这个插件的下限抬到新版本，由下限挡住旧版本；在旧版本上照样能用的改动（比如只改了测试）不抬。指南在 deepseek-ai/deepseek-harness 的 `docs/upgrade-guide/v<版本>/`：目录按升级前的版本命名，要在 `dsh-v<新版本>` 这个 tag 上看。一次跨了几个版本时，从原来钉的版本起、到新版本之前的每个目录都要读，比如从 0.2.3-alpha.4 升到 0.3.0-rc.2，读 `v0.2.3-alpha.4/`、`v0.3.0-alpha.1/`、`v0.3.0-rc.1/`。
4. 两个命令都通过后，把 catalog、lockfile、源码和 `lib/` 放进同一个提交。
5. 这个版本也是 `main` 追的版本时，把 `develop` 合并进 `main`（见「分支」）。

`main` 追的版本变了，`develop` 却不追它（rc 出了补丁版本，比 `develop` 追的 alpha 低）：在 `main` 上照第 1 到 4 步做，通过后同样提交，只换了 catalog 也提交，记下 `main` 在这个版本上验证过。其中的修复按「分支」同步到 `develop`。

## 从 GitHub 安装带来的约束

用户不经过 npm，直接从 GitHub 安装单个插件，按自己的 dsh 选分支：dsh 跟 rc 的（桌面版 stable、nightly 通道，npm 的 `latest`、`next`）装 `main`，跟最高版本的（桌面版开发版通道，npm 的 `alpha`）装 `develop`。仓库不打 tag。

```
github:TungLamC/dsh-plugins#<分支>&path:/<插件目录>
```

pnpm 拿到的是仓库里的原样文件，所以每个插件要满足：

- `lib/` 随源码一起提交：dsh 加载的是构建产物，用户那边不会构建。改完源码先构建，再提交。
- `dependencies` 和 `peerDependencies` 写真实的版本范围，`catalog:`、`workspace:` 只用在 `devDependencies` 里：这两种写法只有 `pnpm publish` / `pack` 才会替换成版本号，从 git 安装会报 `ERR_PNPM_SPEC_NOT_SUPPORTED_BY_ANY_RESOLVER`；`devDependencies` 用户不安装。
- 构建在仓库根目录统一执行，插件 `package.json` 的 `scripts` 只放 `build`、`test` 这类不参与安装的脚本：带 `prepare` 或 `prepack` 的 git 依赖会被 pnpm 拒装（`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`）。

## 分支

- `develop`：开发分支，常规改动都进这里，保持线性，不合并 `main`。
- `main`：默认分支，给 dsh 跟 rc 的用户。只有两种提交：
  - **合并 `develop`**：`develop` 在 `main` 追的版本上通过 `pnpm build` 和 `pnpm test` 后，在 `main` 上 `git merge --no-ff develop`，提交信息写明对应的 dsh 版本，`git log --first-parent main` 就是发布记录。冲突以 `develop` 为准，合并后两个分支内容一致（`git diff develop main` 为空）。
  - **`main` 自己的提交**：`develop` 已经追到更高的版本、没法合并过来时，直接提交在 `main` 上（见「dsh 发了新版本之后」的最后一段）。其中的修复在 `develop` 上也要处理，cherry-pick 或确认 `develop` 已经没有这个问题：下一次合并以 `develop` 为准，不在 `develop` 上的修复会丢。

## 开发与协作

- 维护者直接在 `develop` 上提交并推送，`main` 上的提交也由维护者做；其他协作者从 `develop` 开分支开发，PR 提到 `develop`。
- 同步 `develop` 用 `git pull --rebase`。
- 合并 PR 用 GitHub 的 Rebase and merge 或 Squash and merge，`develop` 保持线性。

## 已推送的历史

已推送的历史保持原样，修正用新提交：用户的 lockfile 按提交 hash 锁定，改写历史会让他们重装时 404。

## 提交

仓库公开，提交信息只描述插件改动。提交信息、tag、release notes、PR 描述、代码和文档里都不出现 agent 署名（`Co-Authored-By`、`Generated with ...` 之类）。

# fork/ —— 本仓库相对上游的 patch 序列

`fork/patches/` 是 fork 相对上游（`origin/main`）的完整增量，按能力分成若干条 patch。
以后同步上游不再手解 merge，而是：

```bash
node scripts/fork-patches.mjs sync
```

`sync` 做的事：

1. `git fetch origin main`；
2. 在临时 worktree `.workbuddy/tmp/fork-sync`（分支 `fork/sync`，基于 `origin/main`）
   里按序 `git apply --3way` 应用 `fork/patches/*.patch`，每条 patch 单独提交；
3. 全部应用成功后，在 `main` 上生成一个 merge commit（父：旧 `main` + `origin/main`，
   树 = 重放结果），不会改写已发布历史；
4. 用新的差分重写 `fork/patches/`。

## 有冲突时

`sync` 会停在第一条不干净的 patch 上，给出冲突文件清单和 worktree 路径。
在 worktree 里解决冲突、`git add`、`git commit`（消息随意），然后：

```bash
node scripts/fork-patches.mjs resume
```

`resume` 会继续应用剩下的 patch，再完成合并与重新导出。上游改写同一批文件时仍会有
冲突，但冲突被限定在单条 patch、单个 worktree 里，主工作区保持干净；同样的冲突解
`git rerere` 会自动记住复用。一条都没有时 `sync` 会直接跑完并提示已同步。

## 手动维护

- `node scripts/fork-patches.mjs export`：只重新生成 `fork/patches/`（不 fetch、不合并）。
  改完 fork 功能、在 `main` 上提交后跑一次，保持 patch 与当前差分一致。
- 新增/调整分组：改 `scripts/fork-patches.mjs` 顶部的 `GROUPS`，文件按顺序匹配第一条
  规则，未命中的进 `misc`。
- patch 是纯文件差分（`git diff --binary`），不是带 commit 信息的 mbox；应用顺序以
  文件名前缀为准。

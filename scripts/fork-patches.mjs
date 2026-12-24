#!/usr/bin/env node
/**
 * Fork patch series.
 *
 * The fork delta over upstream is stored as ordered patch files in
 * fork/patches/. `export` regenerates them from the current delta;
 * `sync` replays them onto a newer upstream in a scratch worktree and folds
 * the result into main as one merge commit, so published history is never
 * rewritten. When a patch does not apply cleanly the replay stops there:
 * resolve the conflicts in the scratch worktree, commit, then `resume` to
 * continue with the remaining patches.
 *
 * Usage:
 *   node scripts/fork-patches.mjs export   # regenerate fork/patches/
 *   node scripts/fork-patches.mjs sync     # fetch upstream + replay + merge
 *   node scripts/fork-patches.mjs resume   # continue after conflict resolution
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATCH_DIR = 'fork/patches';
const SYNC_BRANCH = 'fork/sync';
const SYNC_WORKTREE = path.join(ROOT, '.workbuddy', 'tmp', 'fork-sync');
const UPSTREAM = process.env.FORK_UPSTREAM || 'origin/main';

/** Ordered file groups: each fork capability owns its files outright. */
const GROUPS = [
  {
    name: 'brand',
    patterns: [
      /^lib\/brand\//,
      /^lib\/server\/brand\.ts$/,
      /^lib\/config\/aigc-label-preference\.ts$/,
      /^app\/layout\.tsx$/,
      /^app\/globals\.css$/,
      /^components\/access-code-modal\.tsx$/,
      /^public\/brand\//,
      /^tests\/lib\/brand\//,
    ],
  },
  {
    name: 'delivery',
    patterns: [
      /^app\/api\/deliver\//,
      /^components\/stage\/delivery-order-dialog\.tsx$/,
      /^lib\/config\/export-link-preference\.ts$/,
      /^lib\/device-storage\//,
      /^lib\/download\//,
      /^lib\/export\//,
      /^lib\/persistence\/export-deliveries\.ts$/,
      /^lib\/server\/deliver\//,
      /^deploy\/deliver-sidecar\//,
      /^tests\/deliver\//,
      /^tests\/download\//,
      /^tests\/export\//,
    ],
  },
  {
    name: 'video',
    patterns: [
      /^app\/api\/export-video\//,
      /^components\/stage\/video-export-dialog\.tsx$/,
      /^lib\/store\/video-render\.ts$/,
      /^lib\/video-export\//,
      /^lib\/video-export-app\//,
      /^render-service\//,
      /^tests\/api\/export-video/,
      /^tests\/store\/video-render\.test\.ts$/,
      /^tests\/video-export\//,
    ],
  },
  {
    name: 'media',
    patterns: [
      /^lib\/server\/agent-runtime\//,
      /^packages\/@openmaic\/generation\//,
      /^public\/comfyui-sdxl/,
      /^skills\/agent-runtime\/contest-entry\//,
      /^tests\/agent-runtime\//,
    ],
  },
  {
    name: 'deploy',
    patterns: [
      /^\.dockerignore$/,
      /^\.env\.example$/,
      /^\.prettierignore$/,
      /^Dockerfile$/,
      /^deploy\//,
      /^docker-compose/,
      /^openmaic\.example\.yml$/,
      /^package\.json$/,
      /^scripts\/test-local\.mjs$/,
      /^lib\/server\/model-config\/openmaic-yml\.ts$/,
      /^lib\/server\/provider-config\.ts$/,
      /^tests\/server\/model-config\/openmaic-yml\.test\.ts$/,
    ],
  },
  {
    name: 'i18n',
    patterns: [/^lib\/i18n\//],
  },
];

function git(args, { cwd = ROOT, allowFail = false } = {}) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed:\n${res.stderr || res.stdout}`);
  }
  return res;
}

function out(args, opts) {
  return git(args, opts).stdout.trim();
}

function classify(file) {
  for (const group of GROUPS) {
    if (group.patterns.some((re) => re.test(file))) return group.name;
  }
  return 'misc';
}

function listPatches() {
  const dir = path.join(ROOT, PATCH_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.patch'))
    .sort()
    .map((f) => ({ name: f, path: path.join(dir, f) }));
}

function cmdExport() {
  // .workbuddy holds the scratch worktree (a nested repo, which `add -A`
  // would otherwise record as a gitlink) and local scratch files. Reset the
  // path after staging instead of excluding it in the pathspec: `git add`
  // refuses a negative pathspec that names an ignored directory.
  git(['add', '-A', '--', '.']);
  git(['reset', '-q', '--', '.workbuddy'], { allowFail: true });
  const changed = out(['diff', '--cached', '--name-only', UPSTREAM])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((file) => !file.startsWith(`${PATCH_DIR}/`))
    .filter((file) => !file.startsWith('.workbuddy/'));

  const grouped = new Map(GROUPS.map((group) => [group.name, []]));
  grouped.set('misc', []);
  for (const file of changed) grouped.get(classify(file)).push(file);

  const dir = path.join(ROOT, PATCH_DIR);
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir)) {
    if (old.endsWith('.patch')) fs.unlinkSync(path.join(dir, old));
  }

  let sequence = 0;
  const lines = [];
  for (const [name, files] of grouped) {
    if (files.length === 0) continue;
    sequence += 1;
    const patch = git(['diff', '--cached', '--binary', UPSTREAM, '--', ...files]).stdout;
    const file = `${String(sequence).padStart(4, '0')}-${name}.patch`;
    fs.writeFileSync(path.join(dir, file), patch, 'utf8');
    lines.push(`  ${file}  (${files.length} file${files.length === 1 ? '' : 's'})`);
  }
  console.log(`exported ${sequence} patch(es) for ${changed.length} file(s) into ${PATCH_DIR}/`);
  console.log(lines.join('\n'));
}

function assertOnMain() {
  const branch = git(['symbolic-ref', '--short', 'HEAD'], { allowFail: true }).stdout.trim();
  if (branch !== 'main') {
    throw new Error(`run this on main (currently on "${branch || 'detached HEAD'}")`);
  }
}

function assertClean() {
  const dirty = out(['status', '--porcelain', '--untracked-files=no']);
  if (dirty) {
    throw new Error(`main has uncommitted changes:\n${dirty}\ncommit or stash them first`);
  }
}

function cleanupWorktree() {
  if (fs.existsSync(SYNC_WORKTREE)) {
    git(['worktree', 'remove', '--force', SYNC_WORKTREE], { allowFail: true });
    if (fs.existsSync(SYNC_WORKTREE)) {
      fs.rmSync(SYNC_WORKTREE, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  git(['worktree', 'prune'], { allowFail: true });
  git(['branch', '-D', SYNC_BRANCH], { allowFail: true });
}

function applyFrom(patches, startIndex) {
  for (let index = startIndex; index < patches.length; index += 1) {
    const patch = patches[index];
    const res = git(['apply', '--3way', '--binary', '--whitespace=nowarn', patch.path], {
      cwd: SYNC_WORKTREE,
      allowFail: true,
    });
    if (res.status !== 0) {
      const conflicts = out(['diff', '--name-only', '--diff-filter=U'], { cwd: SYNC_WORKTREE });
      console.error(`\n${patch.name} does not apply cleanly (patch ${index + 1}/${patches.length}).`);
      if (conflicts) console.error(`conflicted files:\n${conflicts}`);
      else console.error(res.stderr || res.stdout);
      console.error(
        [
          '',
          `Resolve the conflicts in ${SYNC_WORKTREE} (branch ${SYNC_BRANCH}),`,
          'stage them and commit on that branch, then run:',
          '  node scripts/fork-patches.mjs resume',
        ].join('\n'),
      );
      process.exitCode = 1;
      return false;
    }
    git(['add', '-A'], { cwd: SYNC_WORKTREE });
    git(['commit', '-m', `apply ${patch.name}`], { cwd: SYNC_WORKTREE });
  }
  return true;
}

function cmdFinish() {
  assertOnMain();
  assertClean();
  const unmerged = out(['diff', '--name-only', '--diff-filter=U'], { cwd: SYNC_WORKTREE });
  if (unmerged) throw new Error(`unresolved conflicts in the scratch worktree:\n${unmerged}`);
  const dirty = out(['status', '--porcelain', '--untracked-files=no'], { cwd: SYNC_WORKTREE });
  if (dirty) throw new Error(`commit the resolved conflicts on ${SYNC_BRANCH} first:\n${dirty}`);

  const upstream = out(['rev-parse', '--short', UPSTREAM]);
  // Record the merge parents without touching main's tree; the replayed tree
  // replaces it wholesale so main makes one merge commit and never rewrites
  // published history.
  git(['merge', '-s', 'ours', '--no-commit', UPSTREAM]);
  git(['read-tree', '-u', '--reset', SYNC_BRANCH]);
  git(['checkout', 'HEAD', '--', PATCH_DIR], { allowFail: true });
  cmdExport();
  git(['add', PATCH_DIR]);
  git(['commit', '-m', `Merge upstream main (${upstream}) with fork patches replayed`]);
  cleanupWorktree();
  console.log(`main is now upstream ${upstream} + the fork patch series.`);
}

function cmdSync() {
  assertOnMain();
  assertClean();
  console.log(`fetching ${UPSTREAM}...`);
  git(['fetch', 'origin', 'main']);
  const upToDate = git(['merge-base', '--is-ancestor', UPSTREAM, 'main'], { allowFail: true }).status === 0;
  if (upToDate) {
    console.log(`${UPSTREAM} has nothing new for main; re-exporting patches for the current delta.`);
    cmdExport();
    return;
  }
  const patches = listPatches();
  if (patches.length === 0) throw new Error(`no patch files in ${PATCH_DIR}; run \`export\` first`);

  cleanupWorktree();
  git(['worktree', 'add', '-b', SYNC_BRANCH, SYNC_WORKTREE, UPSTREAM]);
  console.log(`replaying ${patches.length} patch(es) onto ${UPSTREAM} in ${path.relative(ROOT, SYNC_WORKTREE)}`);
  if (!applyFrom(patches, 0)) return;
  cmdFinish();
}

function cmdResume() {
  assertOnMain();
  assertClean();
  if (!fs.existsSync(SYNC_WORKTREE)) throw new Error('no scratch worktree; run `sync` first');
  const patches = listPatches();
  const applied = Number(out(['rev-list', '--count', `${UPSTREAM}..${SYNC_BRANCH}`]));
  const unmerged = out(['diff', '--name-only', '--diff-filter=U'], { cwd: SYNC_WORKTREE });
  if (unmerged) throw new Error(`resolve the conflicts in the scratch worktree first:\n${unmerged}`);
  const dirty = out(['status', '--porcelain', '--untracked-files=no'], { cwd: SYNC_WORKTREE });
  if (dirty) throw new Error(`stage and commit the resolved conflicts on ${SYNC_BRANCH} first:\n${dirty}`);
  if (applied > patches.length) {
    throw new Error(`scratch branch has ${applied} commits for ${patches.length} patches; reset it and re-run sync`);
  }
  if (applied < patches.length && !applyFrom(patches, applied)) return;
  cmdFinish();
}

const command = process.argv[2];
if (command === 'export') cmdExport();
else if (command === 'sync') cmdSync();
else if (command === 'resume') cmdResume();
else {
  console.error('usage: node scripts/fork-patches.mjs <export|sync|resume>');
  process.exitCode = 1;
}

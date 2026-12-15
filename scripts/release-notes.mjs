#!/usr/bin/env node
// 生成 Release 说明:Install/Update + What's New(仅用户可感知变更)+ Commits。
// 用法: node scripts/release-notes.mjs <tag> [out-file]
// 依赖: git(当前 checkout 需含完整历史)

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const name = pkg.name;

const [tag, out] = process.argv.slice(2);
if (!tag) {
  console.error('usage: node scripts/release-notes.mjs <tag> [out-file]');
  process.exit(1);
}

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

// 上一个 tag(排除当前),用于圈定提交范围;首个发布则回退到首个 commit。
let prev = '';
try {
  prev = git(['describe', '--tags', '--abbrev=0', `${tag}^`]);
} catch {
  prev = git(['rev-list', '--max-parents=0', 'HEAD']).split('\n')[0].slice(0, 7);
}
const range = prev ? `${prev}..${tag}` : `${tag}`;

const all = git(['log', '--no-merges', '--date=short', '--pretty=%h%x09%s', range])
  .split('\n')
  .filter(Boolean)
  .map((l) => {
    const [sha, subject] = l.split('\t');
    return { sha, subject };
  });

// 过滤发版动作本身的提交(chore(release): x.y.z / release vX.Y.Z),不上任何区块。
const isReleaseCommit = (s) => /^(chore(\([^)]*\))?\s*[:：]\s*)?release\b/i.test(s) || /^chore\((release|version)\)/i.test(s);
const lines = all.filter(({ subject }) => !isReleaseCommit(subject));

// What's New 分组对齐 deepseek-harness 官方 release note:新增功能/体验优化/问题修复/其他变更。
// chore/ci/docs/test 归"其他变更";条件组(空组不出现)与官方一致。
const TYPES = {
  feat: { title: '新增功能', rank: 0 },
  fix: { title: '问题修复', rank: 1 },
  perf: { title: '体验优化', rank: 2 },
  refactor: { title: '体验优化', rank: 2 },
  change: { title: '体验优化', rank: 2 },
  chore: { title: '其他变更', rank: 3 },
  ci: { title: '其他变更', rank: 3 },
  docs: { title: '其他变更', rank: 3 },
  test: { title: '其他变更', rank: 3 },
  other: { title: '其他变更', rank: 3 },
};
// 按 title 聚合:chore/ci/docs/test/other 同属"其他变更",分桶键必须与
// 输出小节一致,否则同标题组会拆成多个重复小节。
const groups = new Map();
for (const { sha, subject } of lines) {
  const m = /^(\w+)(?:\([^)]*\))?(!)?:\s*(.+)$/.exec(subject);
  const type = m ? (TYPES[m[1]] ? m[1] : 'other') : 'other';
  const { title, rank } = TYPES[type];
  const g = groups.get(title) ?? { title, rank, items: [] };
  const desc = m ? m[3] : subject;
  const bang = m ? m[2] : '';
  g.items.push(`- ${bang ? `**${desc}**（含破坏性变更）` : desc} (${sha})`);
  groups.set(title, g);
}

const parts = [];
parts.push('## 安装 / 更新\n');
parts.push(`在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 上安装 \`${name}\` 插件，使用已发布的 [NPM 包](https://www.npmjs.com/package/${name})：\n`);
parts.push('```sh');
parts.push(`dsh plugin --profile web add ${name}@latest`);
parts.push('```\n');
parts.push(`更新 \`${name}\` 插件（按你的 profile 名替换 \`web\`）：\n`);
parts.push('```sh');
parts.push(`dsh plugin --profile web update ${name}@latest`);
parts.push('```\n');

if (groups.size) {
  parts.push('## 变更内容\n');
  const ordered = [...groups.values()].sort((a, b) => a.rank - b.rank);
  for (const g of ordered) {
    parts.push(`### ${g.title}\n`);
    parts.push(g.items.join('\n') + '\n');
  }
}

const repoSlug = pkg.repository?.url?.match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] ?? '';
const compare = repoSlug ? `https://github.com/${repoSlug}/compare/${prev}...${tag}` : `${prev}...${tag}`;
parts.push(`**Full Changelog**: [${prev}...${tag}](${compare}) · ${lines.length} commit${lines.length > 1 ? 's' : ''}\n`);

const notes = parts.join('\n');
if (out) {
  fs.writeFileSync(out, notes, 'utf8');
} else {
  process.stdout.write(notes);
}

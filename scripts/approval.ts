import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import { readConfig } from '../src/config.ts';

const [file, id] = process.argv.slice(2);
if (!file) throw Error('用法：node scripts/approval.ts 配置路径 [审批 ID]');
const c = readConfig(path.resolve(file));
const db = new DatabaseSync(path.join(c.stateDir, 'swarm.sqlite'));
try {
  const rows = db
    .prepare('SELECT id,task,kind,details,expires FROM approvals WHERE decision IS NULL AND expires>?')
    .all(Date.now());
  if (!id) console.log(JSON.stringify(rows, null, 2));
  else {
    const request = rows.find((x) => x.id === id);
    if (!request) throw Error('审批不存在或已过期');
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('需要操作者的交互式终端');
    console.log(JSON.stringify(request, null, 2));
    const term = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const yes = (await term.question('输入完整审批 ID 以仅批准本次命令；回车拒绝：')) === id;
      const r = db
        .prepare('UPDATE approvals SET decision=? WHERE id=? AND decision IS NULL AND expires>?')
        .run(yes ? 'accept' : 'decline', id, Date.now());
      console.log(r.changes ? '已记录本次决定' : '请求已失效');
    } finally {
      term.close();
    }
  }
} finally {
  db.close();
}

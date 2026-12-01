import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AppClient, type Wire } from '../src/protocol.ts';
import { readConfig, message } from '../src/config.ts';
import {
  account,
  quota,
  reportFields,
  taskInput,
  threadParams,
  turnPermissions,
  verifyThread,
} from '../src/native.ts';

const [file, model, effort] = process.argv.slice(2);
if (!file || !model || !effort)
  throw Error('用法：npm run compare -- 配置路径 目录中的模型ID effort（运行两次真实轻量推理）');
const cfg = readConfig(path.resolve(file));
if (cfg.resumeThread) throw Error('对照测试请使用独立测试配置');
const cwd = cfg.roots[0];
const w = { id: 'compare-' + randomUUID(), cwd, model, effort, speed: null, mode: 'read-only', approvalsReviewer: 'user' } as const;
const prompt =
  '计算数列 [2,4,9] 的中位数。只在 summary 中回答中位数=4，evidence 给出排序后的数列。无需工具或子 Agent。';
const bridge = new Client({ name: 'swarm-acceptance', version: '1' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve(import.meta.dirname, '../src/main.ts'), path.resolve(file)],
  stderr: 'inherit',
});
const direct = new AppClient(cfg.codex, cfg.codexHome, undefined, cfg.allowGpu);
const tool = async (name: string, args: Wire) => {
  const reply = await bridge.callTool({ name, arguments: args });
  const body = (reply.content as { text: string }[])[0].text;
  if (reply.isError) throw Error(body);
  return JSON.parse(body);
};
try {
  await bridge.connect(transport);
  const list = await bridge.listTools();
  const worker = await tool('codex_create_worker', { worker: w.id, cwd, model, effort });
  const clock = Date.now();
  const [task] = await tool('codex_submit', {
    assignments: [{ worker: w.id, key: 'paired', prompt, timeoutSeconds: 120 }],
  });
  let status;
  do {
    [status] = await tool('codex_wait', { tasks: [task.id], ms: 15000 });
    if (Date.now() - clock > 150000) {
      await tool('codex_control', { action: 'interrupt', task: task.id });
      throw Error('桥接对照超时');
    }
  } while (['queued', 'starting', 'running', 'stopping'].includes(status.state));
  const result = await tool('codex_result', { task: task.id });
  console.log(
    JSON.stringify(
      {
        arm: 'MCP',
        tools: list.tools.length,
        thread: worker.thread,
        model,
        effort,
        elapsedMs: Date.now() - clock,
        result,
      },
      null,
      2,
    ),
  );
  if (status.state !== 'completed') throw Error(status.problem ?? status.state);
  await tool('codex_worker', { action: 'close', worker: w.id });
  await bridge.close();
  const restored = new Client({ name: 'swarm-restart-check', version: '1' });
  try {
    await restored.connect(
      new StdioClientTransport({ command: process.execPath, args: transportParams(), stderr: 'inherit' }),
    );
    const res = await restored.callTool({
      name: 'codex_worker',
      arguments: { action: 'resume', worker: w.id },
    });
    if (res.isError) throw Error((res.content as { text: string }[])[0].text);
    const saved = JSON.parse((res.content as { text: string }[])[0].text);
    if (saved.thread !== worker.thread) throw Error('重启后 Thread ID 变更');
    console.log(JSON.stringify({ restart: true, sameThread: true }));
  } finally {
    await restored.close();
  }
  if ((await account(direct)).type !== 'chatgpt' || (await quota(direct)).blocked)
    throw Error('对照组账号或额度不可用');
  const native = await direct.call(
    'thread/start',
    threadParams(w, cfg.allowGoals && !cfg.maxTasks && !cfg.maxTaskSeconds),
  );
  verifyThread(cfg, w, native);
  const thread = native.thread.id;
  let answer = '',
    usage = null;
  let resolveEnd!: (p: Wire) => void;
  const end = new Promise<Wire>((resolve) => {
    resolveEnd = resolve;
  });
  direct.on('notice', (name, p) => {
    if (p.threadId !== thread) return;
    if (name === 'item/completed' && p.item?.type === 'agentMessage' && p.item.phase !== 'commentary')
      answer = p.item.text;
    if (name === 'thread/tokenUsage/updated') usage = p.tokenUsage;
    if (name === 'turn/completed') resolveEnd(p.turn);
  });
  const start = Date.now();
  const nativeTurn = await direct.call('turn/start', {
    threadId: thread,
    ...turnPermissions(w),
    input: taskInput(prompt, task.id),
    clientUserMessageId: task.id,
    model,
    effort,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const turn = await Promise.race([
      end,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('原生对照超时')), 120000);
      }),
    ]);
    if (turn.status !== 'completed') throw Error(JSON.stringify(turn.error ?? turn.status));
    answer =
      turn.items?.filter((i: Wire) => i.type === 'agentMessage' && i.phase !== 'commentary').at(-1)?.text ??
      answer;
    console.log(
      JSON.stringify(
        {
          arm: 'native app-server',
          thread,
          model: native.model,
          effort: native.reasoningEffort,
          elapsedMs: Date.now() - start,
          usage,
          answer,
          correctBoth:
            result.summary.includes('4') && (reportFields(answer).summary ?? answer).includes('4'),
        },
        null,
        2,
      ),
    );
  } catch (e) {
    await direct.call('turn/interrupt', { threadId: thread, turnId: nativeTurn.turn.id }).catch(() => {});
    throw e;
  } finally {
    clearTimeout(timer);
  }
} catch (e) {
  console.error(message(e));
  process.exitCode = 1;
} finally {
  await bridge.close();
  await direct.stop();
}
function transportParams() {
  return [path.resolve(import.meta.dirname, '../src/main.ts'), path.resolve(file)];
}

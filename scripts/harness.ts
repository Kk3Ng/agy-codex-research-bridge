import path from 'node:path';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Bridge } from '../src/bridge.ts';
import { threadParams } from '../src/native.ts';
import { AppClient, inspectProtocol, type Wire } from '../src/protocol.ts';
import { readConfig, message } from '../src/config.ts';
const [file, model, effort, option] = process.argv.slice(2);
if (!file || !model || !effort)
  throw Error(
    '用法：node scripts/harness.ts 配置 模型 effort [--subagent|--controls|--artifact]，可选项会运行真实推理',
  );
const cfg = readConfig(path.resolve(file));
if (cfg.resumeThread) throw Error('验收脚本请使用独立测试配置');
const app = new AppClient(cfg.codex, cfg.codexHome, undefined, cfg.allowGpu),
  proto = await inspectProtocol(cfg.codex, cfg.codexHome);
const b = new Bridge(cfg, app, proto);
const emit = (event: string, data: unknown) => console.log(JSON.stringify({ event, data }));
try {
  await b.start();
  const w = await b.create('probe-' + randomUUID(), cfg.roots[0], model, effort, 'read-only');
  const other = await b.create(
    'probe-' + randomUUID(),
    cfg.roots[1] ?? cfg.roots[0],
    model,
    effort,
    cfg.allowWrite ? 'workspace-write' : 'read-only',
  );
  emit('independentThreads', w.thread !== other.thread);
  emit('secondSandbox', other.mode);
  const inspected = await app.call('thread/resume', {
    ...threadParams(w, cfg.allowGoals),
    threadId: w.thread,
    excludeTurns: true,
  });
  emit(
    'instructionFiles',
    (inspected.instructionSources ?? []).map((s: string) => path.basename(s)),
  );
  const skills = await app.call('skills/list', { cwds: [w.cwd] });
  emit(
    'skills',
    skills.data.map((group: Wire) => group.skills.length),
  );
  let servers = 0;
  for await (const _ of app.pages('mcpServerStatus/list')) servers++;
  emit('nativeMcpCount', servers);
  if (cfg.allowGoals) emit('goalRead', await b.goal('get', w.id));
  if (option === '--artifact') {
    if (other.mode !== 'workspace-write') throw Error('文件验收需要专用可写目录');
    const fileName = 'median-' + randomUUID() + '.json';
    const [task] = b.submit([
      {
        worker: other.id,
        key: 'cpu-artifact',
        timeoutSeconds: 90,
        prompt:
          '在当前工作目录用本机 CPU 和终端计算 [7, 1, 13, 2, 5] 的中位数，把含数值 median 字段的 JSON 写入新文件 ' +
          fileName +
          '。在最终结构化报告 artifacts 中给出该文件名。仅运行这项计算，无需子 Agent。',
      },
    ]);
    let status;
    const deadline = Date.now() + 110000;
    do {
      [status] = await b.wait([task.id], 10000);
    } while (['queued', 'starting', 'running', 'stopping'].includes(status.state) && Date.now() < deadline);
    const result = b.result(task.id, 'summary', 0, 10) as Wire;
    emit('cpuArtifact', result);
    const output = path.join(other.cwd, fileName);
    if (
      status.state !== 'completed' ||
      !result.artifacts.some((a: Wire) => a.path === output) ||
      JSON.parse(readFileSync(output, 'utf8').replace(/^\uFEFF/, '')).median !== 5
    )
      throw Error('产物索引、文件内容或任务终态不符');
    emit('cpuArtifactVerified', true);
  }
  if (option === '--controls') {
    const [one, two] = b.submit(
      [w, other].map((v) => ({
        worker: v.id,
        key: 'controls',
        prompt: '无需工具，给出 3×7 的值。',
        timeoutSeconds: 60,
      })),
    );
    const deadline = Date.now() + 25000;
    while ([one, two].some((t) => b.status(t.id).state === 'starting') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 25));
    const pair = [one, two].map((t) => b.status(t.id));
    if (!pair.every((t) => t.state === 'running')) throw Error('未观测到两个同时运行的原生 Turn');
    emit(
      'parallelTurns',
      pair.map((t) => t.turn),
    );
    emit('steer', await b.steer(one.id, '将答案写为“21”。'));
    emit('interruptRequest', await b.interrupt(two.id));
    for (const t of [one, two]) {
      let status;
      do {
        [status] = await b.wait([t.id], 10000);
      } while (
        ['queued', 'starting', 'running', 'stopping'].includes(status.state) &&
        Date.now() < deadline + 65000
      );
      emit('controlResult', b.result(t.id, 'summary', 0, 20));
      if (status.state !== (t.id === one.id ? 'completed' : 'interrupted'))
        throw Error('控制动作未达到预期终态');
    }
    if (cfg.allowGoals) {
      emit('setGoal', await b.goal('set', w.id, '记录本次已完成的算术验收结果。', 1000));
      emit('getGoal', await b.goal('get', w.id));
      emit('clearGoal', await b.goal('clear', w.id));
    }
  }
  if (option === '--subagent') {
    const [task] = b.submit([
      {
        worker: w.id,
        key: 'native-child',
        timeoutSeconds: 120,
        prompt:
          '请显式使用一个 Codex 原生子 Agent 计算 7×8，等待它返回；只使用一次子 Agent，不调用其他工具。若原生协作工具不可用请如实报告。',
      },
    ]);
    let result;
    do {
      [result] = await b.wait([task.id], 15000);
      if (result.state === 'uncertain') break;
    } while (['starting', 'running', 'queued', 'stopping'].includes(result.state));
    emit('task', b.result(task.id, 'summary', 0, 10));
    const events = b.result(task.id, 'events', 0, 100) as Wire;
    const collab = events.events.filter((e: Wire) => /collabAgentToolCall|subAgentActivity/.test(e.detail));
    emit('nativeCollaborationEvents', collab);
    if (result.state !== 'completed' || !collab.length) throw Error('缺少子 Agent 完成证据');
  }
  await b.worker('close', other.id);
  try {
    const r = (await b.worker('resume', other.id)) as Wire;
    emit(
      option === '--controls' || option === '--artifact' ? 'usedThreadRestored' : 'emptyThreadRestored',
      r.thread === other.thread,
    );
  } catch (e) {
    emit('threadRestoreError', message(e));
    throw e;
  }
  if (!option) {
    const child = app.child!;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.kill('SIGKILL');
    await closed;
    const recovered = (await b.worker('resume', w.id)) as Wire;
    emit('appServerCrashRecovery', recovered.thread === w.thread && app.child?.pid !== child.pid);
    if (recovered.thread !== w.thread) throw Error('异常重启后 Thread 绑定改变');
  }
  await b.worker('close', other.id);
  await b.worker('close', w.id);
} finally {
  await b.stop();
}

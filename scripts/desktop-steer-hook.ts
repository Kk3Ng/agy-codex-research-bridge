import { serveSteerHook } from '../src/desktop-steering.ts';

// Hook 只在有属于当前轮次的消息时输出 JSON。空闲或配置不可用时正常放行。
try {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  await serveSteerHook(process.argv[2], JSON.parse(input), value => new Promise<void>((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
  }));
} catch {
  process.stderr.write('AGY 后台引导未确认，请从 MCP 查询原 key。\n');
}

import { AppClient, inspectProtocol } from '../src/protocol.ts';
import { message } from '../src/config.ts';
const bin = process.argv[2] ?? 'codex';
const schema = await inspectProtocol(bin);
const app = new AppClient(bin);
try {
  const info = await app.connect();
  const auth = (await app.call('account/read', { refreshToken: false })).account;
  const models = [];
  for await (const m of app.pages('model/list', { modelProvider: 'openai' })) {
    models.push({
      model: m.model,
      efforts: m.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => e.reasoningEffort),
    });
  }
  const flags = [];
  for await (const f of app.pages('experimentalFeature/list')) {
    if (['goals', 'multi_agent', 'multi_agent_v2', 'async_compaction'].includes(f.name))
      flags.push({ name: f.name, enabled: f.enabled, stage: f.stage });
  }
  console.log(
    JSON.stringify(
      {
        version: schema.version,
        handshake: Boolean(info.userAgent),
        auth: auth?.type ?? null,
        plan: auth?.planType ?? null,
        models,
        flags,
        goal: schema.methods.has('thread/goal/set'),
      },
      null,
      2,
    ),
  );
} catch (e) {
  console.error(message(e));
  process.exitCode = 1;
} finally {
  await app.stop();
}

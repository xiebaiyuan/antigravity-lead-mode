#!/usr/bin/env node
import { isMainModule } from '../../lib/cli-utils.mjs';
import { BIND_HOST, startSidecarServer } from '../../lib/sidecar-server.mjs';
import { clearSidecarPanelStatus } from '../../lib/state.mjs';

export async function runSidecarMain(env = process.env) {
  const instance = await startSidecarServer({ env });
  console.log(`[lead-panel-sidecar] listening on ${BIND_HOST}:${instance.port}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await instance.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('exit', () => {
    try {
      clearSidecarPanelStatus(process.pid, instance.dataDir);
    } catch {
      // Ignore cleanup errors during process exit
    }
  });

  return instance;
}

if (isMainModule(import.meta.url)) {
  runSidecarMain(process.env).catch((err) => {
    process.stderr.write(
      `[lead-panel-sidecar] failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}

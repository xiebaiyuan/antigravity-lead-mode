#!/usr/bin/env node
import { isMainModule } from '../../lib/cli-utils.mjs';
import { BIND_HOST, startSidecarServer } from '../../lib/sidecar-server.mjs';
import { clearSidecarPanelStatus } from '../../lib/state.mjs';

const SHUTDOWN_FORCE_TIMEOUT_MS = 2000;

export async function runSidecarMain(env = process.env) {
  const instance = await startSidecarServer({ env });
  console.log(`[lead-panel-sidecar] listening on ${BIND_HOST}:${instance.port}`);

  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;

    const forceTimer = setTimeout(() => {
      try {
        instance.server?.closeAllConnections?.();
      } catch {
        // Ignore errors while forcibly closing connections
      }
      try {
        clearSidecarPanelStatus(process.pid, instance.dataDir);
      } catch {
        // Ignore cleanup errors during forced shutdown
      }
      process.exit(exitCode);
    }, SHUTDOWN_FORCE_TIMEOUT_MS);
    forceTimer.unref?.();

    try {
      await instance.close();
    } finally {
      clearTimeout(forceTimer);
      try {
        clearSidecarPanelStatus(process.pid, instance.dataDir);
      } catch {
        // Ignore cleanup errors during shutdown
      }
      process.exit(exitCode);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown(0);
  });
  process.on('SIGINT', () => {
    void shutdown(0);
  });

  if (env?.LEAD_MODE_SIDECAR_EXIT_ON_STDIN_END === '1') {
    const onStdinEnded = () => {
      void shutdown(0);
    };
    process.stdin.on('end', onStdinEnded);
    process.stdin.on('close', onStdinEnded);
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      void shutdown(0);
    } else {
      process.stdin.resume();
    }
  }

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

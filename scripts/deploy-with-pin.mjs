import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const { APP_PIN: pin, ...wranglerEnv } = process.env;
const branch = wranglerEnv.WORKERS_CI_BRANCH;
const worker = 'gpt';
const workerOverride = wranglerEnv.WRANGLER_CI_OVERRIDE_NAME;

async function deploy() {
  const project = fileURLToPath(new URL('../', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'studio-flow-deploy-'));
  try {
    const secretsFile = join(directory, 'secrets.json');
    writeFileSync(secretsFile, JSON.stringify({ APP_PIN: pin }), { mode: 0o600, flag: 'wx' });
    const wrangler = join(project, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const child = spawn(process.execPath, [wrangler, 'deploy', '--name', worker, '--secrets-file', secretsFile, ...args], {
      cwd: project,
      env: wranglerEnv,
      stdio: 'inherit',
    });
    let interruptedBy;
    function interrupt(signal) {
      interruptedBy ??= signal;
      child.kill(signal);
    }
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      return await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
          const stop = interruptedBy ?? signal;
          resolve(stop ? 128 + constants.signals[stop] : code ?? 1);
        });
      });
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (args.length && !(args.length === 1 && args[0] === '--dry-run')) {
  console.error('Uso: npm run deploy:with-pin [-- --dry-run]');
  process.exitCode = 1;
} else if (branch && branch !== 'studio-flow-free') {
  console.error('Configure este comando de publicação somente na branch studio-flow-free.');
  process.exitCode = 1;
} else if (workerOverride && workerOverride !== worker) {
  console.error('Configure este comando de publicação somente no Worker gpt.');
  process.exitCode = 1;
} else if (!/^\d{4,12}$/.test(pin ?? '')) {
  console.error('Defina APP_PIN como segredo de build de produção com 4 a 12 dígitos.');
  process.exitCode = 1;
} else {
  try { process.exitCode = await deploy(); }
  catch {
    console.error('Não foi possível preparar ou executar a publicação pelo Wrangler.');
    process.exitCode = 1;
  }
}

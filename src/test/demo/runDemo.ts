import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

/**
 * Lanza un VS Code de pruebas con un `~/.claude` de mentira poblado a mano y deja la vista
 * abierta el tiempo suficiente para hacer capturas de la ficha. No toca nada real: el
 * `CLAUDE_CONFIG_DIR` y el almacén viven en un directorio temporal que se borra al salir.
 *
 * Uso: npm run demo. Cada vez que el guion deja una marca en media/shots/.step-*, se captura el
 * contenido de ESA ventana por el puerto de depuración: ni se ve ni sale el escritorio de nadie.
 */
function entry(type: string, text: string, minutesAgo: number, cwd?: string): string {
  return JSON.stringify({
    type,
    cwd,
    timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    message: { role: type, content: [{ type: 'text', text }] },
  });
}

const DEBUG_PORT = 9377;
const SIZE = { width: 1180, height: 620 };
const SHOTS = path.resolve(__dirname, '../../../media/shots');

/** Una orden al inspector de la ventana, por su propia conexión. */
async function inspect(method: string, params: unknown, keep?: (close: () => void) => void): Promise<{ data?: string }> {
  const targets = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((t) => t.type === 'page' && t.url.includes('workbench'));
  if (!page) {
    throw new Error('la ventana de la demo no aparece en el inspector');
  }
  // `WebSocket` es global en Node 22; los tipos del proyecto son los de Node 20.
  const Socket = (globalThis as unknown as { WebSocket: new (url: string) => any }).WebSocket;
  const socket = new Socket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const answer = new Promise<{ data?: string }>((resolve) => {
    socket.onmessage = (e: { data: string }) => resolve((JSON.parse(e.data) as { result: { data?: string } }).result);
  });
  socket.send(JSON.stringify({ id: 1, method, params }));
  const result = await answer;
  if (keep) {
    keep(() => socket.close());
  } else {
    socket.close();
  }
  return result;
}

/** Atiende las marcas del guion hasta que se le dice que pare. */
async function captureSteps(stopped: () => boolean): Promise<void> {
  let release: (() => void) | undefined;
  while (!stopped()) {
    await new Promise((r) => setTimeout(r, 300));
    for (const name of fs.existsSync(SHOTS) ? fs.readdirSync(SHOTS) : []) {
      if (!name.startsWith('.step-')) {
        continue;
      }
      if (!release) {
        // El tamaño fijo dura lo que dure esta conexión: por eso se deja abierta.
        await inspect('Emulation.setDeviceMetricsOverride', { ...SIZE, deviceScaleFactor: 1.5, mobile: false }, (close) => (release = close));
        await new Promise((r) => setTimeout(r, 1500));
      }
      const { data } = await inspect('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS, `${name.slice('.step-'.length)}.png`), Buffer.from(data!, 'base64'));
      fs.rmSync(path.join(SHOTS, name), { force: true });
      console.log(`capturado ${name.slice('.step-'.length)}`);
    }
  }
  release?.();
}

async function main(): Promise<void> {
  delete process.env.ELECTRON_RUN_AS_NODE;

  // La ruta sale en las capturas: en Windows, la carpeta temporal lleva el nombre de la persona.
  const tmp = fs.mkdtempSync(path.join(process.env.PUBLIC ?? os.tmpdir(), 'sk-demo-'));
  const claudeHome = path.join(tmp, 'claude');
  const vault = path.join(tmp, 'vault');
  const workspace = path.join(tmp, 'checkout-service');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(vault, { recursive: true });

  const projects: Array<[string, string[]]> = [
    ['c--work-checkout-service', ['3f2b1c44-9a01-4b7e-8c31-5d0e7a9b1122', '7c1d9e02-4b55-4a10-9f22-1188aa22bb33']],
    ['c--work-billing-api', ['91ab77cd-2211-4f60-b8aa-cc1122334455']],
    ['c--work-mobile-app', ['a1b2c3d4-5566-4778-899a-bbccddeeff00']],
  ];

  const prompts = [
    'Fix the 500 when an expired coupon is applied',
    'Why does the payments webhook arrive twice',
    'Move the VAT calculation to the new table',
    'App loses the session when coming back from checkout',
  ];

  let n = 0;
  for (const [slug, ids] of projects) {
    const dir = path.join(claudeHome, 'projects', slug);
    fs.mkdirSync(dir, { recursive: true });
    for (const id of ids) {
      const lines: string[] = [];
      for (let i = 0; i < 40; i++) {
        lines.push(entry(i % 2 ? 'assistant' : 'user', i === 0 ? prompts[n % prompts.length] : `step ${i}: ${'detail '.repeat(20)}`, 600 - i, slug.replace('c--work-', 'C:\\work\\')));
      }
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.join('\n') + '\n');
      const subagents = path.join(dir, id, 'subagents');
      fs.mkdirSync(subagents, { recursive: true });
      fs.writeFileSync(path.join(subagents, 'agent-1.jsonl'), entry('assistant', 'subagent: going over the tests', 300) + '\n');
      n++;
    }
    fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'memory', 'MEMORY.md'), '# project decisions\n');
  }

  fs.writeFileSync(path.join(claudeHome, 'settings.json'), JSON.stringify({ model: 'demo' }, null, 2));

  const userDataDir = path.join(path.resolve(__dirname, '../../../'), '.vscode-test', 'demo-user-data');
  const userSettings = path.join(userDataDir, 'User', 'settings.json');
  fs.mkdirSync(path.dirname(userSettings), { recursive: true });
  fs.writeFileSync(
    userSettings,
    JSON.stringify(
      {
        'sessionkeeper.warnBeforeCleanup': false,
        'sessionkeeper.claudeHome': claudeHome,
        'sessionkeeper.vaultPath': vault,
        'workbench.colorTheme': 'Default Dark Modern',
        'window.zoomLevel': 0,
        'window.commandCenter': false,
        'chat.disableAIFeatures': true,
        'workbench.startupEditor': 'none',
        'workbench.tips.enabled': false,
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
      },
      null,
      2,
    ),
  );

  let finished = false;
  const captures = captureSteps(() => finished).catch((err) => console.error('captura:', err));
  try {
    const vscodeExecutablePath = process.env.SK_VSCODE_EXE || undefined;
    await runTests({
      ...(vscodeExecutablePath ? { vscodeExecutablePath } : {}),
      extensionDevelopmentPath: path.resolve(__dirname, '../../../'),
      extensionTestsPath: path.resolve(__dirname, './index'),
      launchArgs: [
        workspace,
        `--user-data-dir=${userDataDir}`,
        '--disable-extensions',
        '--disable-workspace-trust',
        `--remote-debugging-port=${DEBUG_PORT}`,
      ],
      extensionTestsEnv: { SK_DEMO_CLAUDE_HOME: claudeHome, SK_DEMO_VAULT: vault, SK_DEMO: '1' },
    });
  } finally {
    finished = true;
    await captures;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('demo falló', err);
  process.exit(1);
});

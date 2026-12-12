import './vscodeStub';
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { discoverClaude } from '../../core/discover';
import { LockedError } from '../../core/lock';
import { needsBackup } from '../../core/status';
import { AutoBackup, keyOfChange, type AutoBackupOptions } from '../../service/autoBackup';
import { Keeper, type BackupOutcome, type DiscoverRequest } from '../../service/keeper';
import { appendLines, line, makeSandbox, writeSession, type Sandbox } from './fixtures';

/**
 * La vigilancia continua es la función de pago. Estas pruebas usan la clase de verdad, con el
 * `fs.watch` de verdad y los plazos acortados: la versión anterior probaba una copia de la
 * lógica escrita dentro del test, y no se enteró de que los cambios llegados durante una copia
 * se perdían.
 */
const ID = '55555555-6666-4777-8888-999999999999';
const SLUG = 'c--auto';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const limit = Date.now() + ms;
  while (!(await ready())) {
    assert.ok(Date.now() < limit, `no llegó a tiempo: ${what}`);
    await wait(20);
  }
}

describe('vigilancia continua — cuándo copia', function () {
  this.timeout(20_000);
  let box: Sandbox;
  let auto: AutoBackup | undefined;
  let requests: DiscoverRequest[];
  let outcomes: BackupOutcome[];

  beforeEach(() => {
    box = makeSandbox('vigila');
    requests = [];
    outcomes = [];
  });
  afterEach(async () => {
    auto?.dispose();
    auto = undefined;
    await wait(50);
    box.dispose();
  });

  const keeper = (): Keeper => new Keeper({ env: box.env, vaultPath: box.vault, claudeHome: box.claudeHome });

  async function watch(options: AutoBackupOptions): Promise<void> {
    auto = new AutoBackup(
      keeper,
      { onDone: (r) => requests.push(r), onOutcome: (o) => outcomes.push(o) },
      { intervalMs: 60_000, minDeltaBytes: 0, ...options },
    );
    auto.start();
    await until('la primera copia', () => outcomes.length === 1);
    // macOS y Linux tardan un instante en empezar a dar eventos.
    await wait(300);
  }

  const state = async (): Promise<string | undefined> =>
    (await keeper().discover()).views.find((v) => v.session.sessionId === ID)?.status.state;

  it('copia lo que ya estaba pendiente al arrancar, y luego solo la sesión que cambia', async () => {
    const transcript = writeSession(box, SLUG, ID, { messages: 3 });
    writeSession(box, 'c--otra', '11111111-1111-4111-8111-111111111111', { messages: 3 });
    await watch({ quietMs: 50, maxWaitMs: 1000 });
    assert.deepStrictEqual(requests[0], {}, 'el primer repaso es completo');

    appendLines(transcript, [line('user', { i: 99 })]);
    await until('la copia del cambio', () => outcomes.length >= 2);
    assert.deepStrictEqual([...(requests[1].only ?? [])], [`${SLUG}/${ID}`]);
    assert.strictEqual(outcomes[1].sessions, 1);
    assert.strictEqual(await state(), 'backed-up');
  });

  it('copia durante la actividad sostenida, no solo cuando para', async () => {
    const transcript = writeSession(box, SLUG, ID, { messages: 3 });
    await watch({ quietMs: 300, maxWaitMs: 600 });
    const until3 = Date.now() + 3000;
    while (Date.now() < until3) {
      appendLines(transcript, [line('assistant', { t: Date.now() })]);
      await wait(60);
    }
    assert.ok(outcomes.length >= 4, `sin parar de escribir, en 3 s hubo ${outcomes.length - 1} copias`);
  });

  it('un cambio que llega en plena copia no se pierde', async () => {
    const transcript = writeSession(box, SLUG, ID, { messages: 3 });
    await watch({ quietMs: 50, maxWaitMs: 1000 });

    // Se escribe justo al terminar de mirar el disco: lo ve el vigilante, no esta copia.
    const original = Keeper.prototype.backup;
    let injected = false;
    Keeper.prototype.backup = async function (this: Keeper, ...args: Parameters<typeof original>) {
      const outcome = await original.apply(this, args);
      if (!injected) {
        injected = true;
        appendLines(transcript, [line('user', { tarde: true })]);
        await wait(400);
      }
      return outcome;
    };
    try {
      appendLines(transcript, [line('user', { pronto: true })]);
      await until('la copia del cambio tardío', async () => injected && (await state()) === 'backed-up');
    } finally {
      Keeper.prototype.backup = original;
    }
  });

  it('un cambio pequeño espera a que haya más, pero nunca más allá del tope', async () => {
    const transcript = writeSession(box, SLUG, ID, { messages: 3 });
    await watch({ quietMs: 50, maxWaitMs: 1200, minDeltaBytes: 64 * 1024 });
    const at = Date.now();
    appendLines(transcript, [line('user', { i: 1 })]);
    await wait(600);
    assert.strictEqual(outcomes.length, 1, 'por cuatro letras no se hace una copia aparte');
    await until('la copia al cumplirse el tope', () => outcomes.length === 2);
    assert.ok(Date.now() - at < 2500, `tardó ${Date.now() - at} ms con un tope de 1200`);
  });

  it('también copia lo que no es .jsonl: resultados de herramientas y memoria', async () => {
    writeSession(box, SLUG, ID, { messages: 3, toolResults: 1 });
    const memory = path.join(box.claudeHome, 'projects', SLUG, 'memory');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), '# uno\n');
    await watch({ quietMs: 50, maxWaitMs: 1000 });

    fs.writeFileSync(path.join(memory, 'MEMORY.md'), '# dos\n');
    fs.writeFileSync(path.join(box.claudeHome, 'projects', SLUG, ID, 'tool-results', 'nuevo.txt'), 'salida\n');
    await until('que no quede nada pendiente', async () =>
      (await keeper().discover()).views.every((v) => v.status.state === 'backed-up'),
    );
    assert.ok(outcomes.length >= 2);
  });

  it('al apagarla deja de copiar', async () => {
    const transcript = writeSession(box, SLUG, ID, { messages: 3 });
    await watch({ quietMs: 50, maxWaitMs: 500 });
    auto!.dispose();
    appendLines(transcript, [line('user', { i: 1 })]);
    await wait(800);
    assert.strictEqual(outcomes.length, 1);
  });

  it('sabe de qué sesión es cada ruta', () => {
    assert.strictEqual(keyOfChange(`${SLUG}/${ID}.jsonl`), `${SLUG}/${ID}`);
    assert.strictEqual(keyOfChange(`${SLUG}\\${ID}\\subagents\\workflows\\wf_1\\a.jsonl`), `${SLUG}/${ID}`);
    assert.strictEqual(keyOfChange(`${SLUG}/memory/MEMORY.md`), `${SLUG}/memory`);
    assert.strictEqual(keyOfChange(`${SLUG}/notas.jsonl`), undefined);
    assert.strictEqual(keyOfChange(SLUG), undefined);
  });
});

describe('vigilancia continua — qué copia', () => {
  let box: Sandbox;
  beforeEach(() => {
    box = makeSandbox('auto');
  });
  afterEach(() => box.dispose());

  const keeperOf = (): Keeper =>
    new Keeper({ env: box.env, vaultPath: box.vault, claudeHome: box.claudeHome });

  it('copia lo pendiente y deja de haber pendientes', async () => {
    writeSession(box, 'c--auto', '55555555-6666-4777-8888-999999999999', { messages: 3 });
    const keeper = keeperOf();
    const pendientes = async () => (await keeper.discover()).views.filter((v) => needsBackup(v.status));

    assert.strictEqual((await pendientes()).length, 1);
    await keeper.backup((await pendientes()).map((v) => v.session));
    assert.strictEqual((await pendientes()).length, 0);

    // Y cuando la sesión crece, vuelve a estar pendiente.
    appendLines(path.join(box.claudeHome, 'projects', 'c--auto', '55555555-6666-4777-8888-999999999999.jsonl'), [
      line('user', { i: 99 }),
    ]);
    assert.strictEqual((await pendientes()).length, 1);
  });

  it('una sesión nueva que aparece después entra en el siguiente ciclo', async () => {
    writeSession(box, 'c--auto', '11111111-1111-4111-8111-111111111111', { messages: 2 });
    const keeper = keeperOf();
    await keeper.backup((await keeper.discover()).views.map((v) => v.session));

    writeSession(box, 'c--auto', '22222222-2222-4222-8222-222222222222', { messages: 2 });
    const pendientes = (await keeper.discover()).views.filter((v) => needsBackup(v.status));
    assert.strictEqual(pendientes.length, 1);
    assert.ok(pendientes[0].session.sessionId.startsWith('22222222'));
  });

  it('si otra ventana tiene el almacén, el ciclo falla con LockedError y no corrompe nada', async () => {
    writeSession(box, 'c--auto', '33333333-3333-4333-8333-333333333333', { messages: 2 });
    const keeper = keeperOf();
    fs.mkdirSync(keeper.vaultRoot, { recursive: true });
    fs.writeFileSync(
      path.join(keeper.vaultRoot, '.lock'),
      JSON.stringify({ pid: process.ppid, host: 'otra-ventana', takenAt: new Date().toISOString(), heartbeatMs: Date.now() }),
    );

    const { views } = await keeper.discover();
    await assert.rejects(keeper.backup(views.map((v) => v.session)), LockedError);
  });

  it('el tamaño del almacén se mantiene sin pasear el almacén entero en cada ciclo', async () => {
    writeSession(box, 'c--auto', '44444444-4444-4444-8444-444444444444', { messages: 4 });
    const keeper = keeperOf();
    await keeper.backup((await discoverClaude(box.env, box.claudeHome)).sessions);

    const cacheado = await keeper.vaultBytes();
    const real = await keeper.vaultBytes(true);
    assert.ok(cacheado > 0);
    // El valor mantenido no puede pasarse del real: se usa para el presupuesto.
    assert.ok(cacheado <= real + 4096, `cacheado ${cacheado} frente a real ${real}`);
  });
});

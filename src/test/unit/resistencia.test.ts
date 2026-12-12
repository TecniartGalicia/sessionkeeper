import './vscodeStub';
import * as assert from 'assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { backupSession, generationState, partVersions, rebuildPart } from '../../core/backup';
import { discoverClaude, type DiscoveredSession } from '../../core/discover';
import { acquireLock, LockedError } from '../../core/lock';
import { restoreSession } from '../../core/restore';
import { scanText } from '../../core/secrets';
import { sessionStatus } from '../../core/status';
import { partDir, partDirName } from '../../core/vault';
import { AutoBackup } from '../../service/autoBackup';
import { Keeper } from '../../service/keeper';
import { jsonl, line, makeSandbox, writeSession, type Sandbox } from './fixtures';

/**
 * Los fallos que encontró la auditoría de la 0.3.0. Casi todos eran del mismo tipo, el peor que
 * puede tener este producto: una copia que no vale y una etiqueta que dice «copiada».
 */
const ID = '45454545-6767-4898-8a1a-232323232323';
const OTHER = '56565656-6767-4898-8a1a-232323232323';
const SLUG = 'c--Users-dev-app';

function write(file: string, content: string | Buffer): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe('resistencia', function () {
  this.timeout(40_000);
  let box: Sandbox;
  let project: string;
  beforeEach(() => {
    box = makeSandbox('resiste');
    project = path.join(box.claudeHome, 'projects', SLUG);
  });
  afterEach(() => box.dispose());

  const session = async (id = ID): Promise<DiscoveredSession> =>
    (await discoverClaude(box.env)).sessions.find((s) => s.sessionId === id)!;
  const keeper = (extra: { freeBytes?: () => number } = {}): Keeper =>
    new Keeper({ env: box.env, vaultPath: box.vault, claudeHome: box.claudeHome, ...extra });
  const copyIsExact = async (rel: string, file: string, id = ID): Promise<void> => {
    const s = await session(id);
    assert.strictEqual((await sessionStatus(box.vault, s)).state, 'backed-up');
    assert.ok((await rebuildPart(box.vault, s, rel)).equals(fs.readFileSync(file)), `la copia de ${rel} no es el original`);
  };

  describe('ficheros que se editan', () => {
    it('ve un cambio de la misma longitud en mitad de un JSON', async () => {
      writeSession(box, SLUG, ID);
      const items = Array.from({ length: 6000 }, (_, i) => ({ i, estado: 'pendiente', nota: 'texto de relleno' }));
      const file = write(path.join(project, ID, 'workflows', 'wf.json'), JSON.stringify(items));
      await backupSession(box.vault, await session());
      items[1100].estado = 'terminado';
      fs.writeFileSync(file, JSON.stringify(items));
      assert.ok(fs.statSync(file).size > 300_000);
      assert.strictEqual((await sessionStatus(box.vault, await session())).state, 'pending');
      await backupSession(box.vault, await session());
      await copyIsExact('workflows/wf.json', file);
    });

    it('una nota editada y además ampliada no se toma por una que ha crecido', async () => {
      writeSession(box, SLUG, ID);
      const rows = Array.from({ length: 8000 }, (_, i) => `- línea ${String(i).padStart(5, '0')} de la nota`);
      const file = write(path.join(project, 'memory', 'nota.md'), rows.join('\n') + '\n');
      await backupSession(box.vault, await session('memory'));
      rows[1500] = '- línea XXXXX de la nota';
      fs.writeFileSync(file, [...rows, '- otra', ''].join('\n'));
      await backupSession(box.vault, await session('memory'));
      await copyIsExact('nota.md', file, 'memory');
    });

    it('una transcripción que cambia por dentro sin cambiar de tamaño', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, jsonl(Array.from({ length: 1000 }, (_, i) => ({ type: 'user', i, pad: 'a'.repeat(300) }))));
      await backupSession(box.vault, await session());
      const data = fs.readFileSync(file);
      data.write('bbbb', Math.floor(data.length / 4));
      fs.writeFileSync(file, data);
      await backupSession(box.vault, await session());
      await copyIsExact('main.jsonl', file);
    });
  });

  describe('cambios mientras se copia', () => {
    const rows = (letter: string): string =>
      jsonl(Array.from({ length: 20_000 }, (_, i) => ({ type: 'user', i, pad: letter.repeat(900) })));

    it('si se reescribe a medias, empieza de nuevo en vez de mezclar', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, rows('a'));
      let blocks = 0;
      const result = await backupSession(box.vault, await session(), {
        onProgress: () => {
          if (++blocks === 2) {
            fs.writeFileSync(file, rows('b'));
          }
        },
      });
      assert.ok(blocks > 3, `el fixture debería dar más bloques: ${blocks}`);
      assert.strictEqual(result.bytesCopied, fs.statSync(file).size);
      await copyIsExact('main.jsonl', file);
    });

    it('si no para de reescribirse, lo deja pendiente y conserva la copia anterior', async () => {
      const file = writeSession(box, SLUG, ID);
      await backupSession(box.vault, await session());
      const good = fs.readFileSync(file);
      let n = 0;
      const result = await backupSession(box.vault, { ...(await session()), parts: (await session()).parts }, {
        onProgress: () => fs.writeFileSync(file, rows(String(n++ % 10))),
      });
      assert.strictEqual(result.bytesCopied, 0, 'no había cambiado nada todavía');

      fs.writeFileSync(file, rows('z'));
      const s = await session();
      const torn = await backupSession(box.vault, s, { onProgress: () => fs.writeFileSync(file, rows(String(n++ % 10))) });
      assert.strictEqual(torn.parts[0].action, 'wait');
      assert.strictEqual((await sessionStatus(box.vault, await session())).state, 'pending');
      assert.ok((await rebuildPart(box.vault, s, 'main.jsonl')).equals(good), 'se sigue pudiendo volver a la buena');
    });

    it('si el proceso muere a media copia de algo reescrito, la siguiente lo descubre', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, rows('a'));
      const s = await session();
      // Un corte se imita lanzando desde donde ya no se puede comprobar nada más.
      let blocks = 0;
      const result = await backupSession(box.vault, s, {
        onProgress: () => {
          blocks++;
          if (blocks === 1) {
            fs.writeFileSync(file, rows('b') + rows('c'));
          }
          if (blocks === 2) {
            throw new Error('corte');
          }
        },
      });
      assert.strictEqual(result.parts[0].action, 'error');
      assert.strictEqual(generationState(box.vault, s, 'main.jsonl').state.unverified, true);
      await backupSession(box.vault, await session());
      await copyIsExact('main.jsonl', file);
      assert.strictEqual(generationState(box.vault, s, 'main.jsonl').state.unverified, undefined);
      assert.strictEqual(partVersions(box.vault, s, 'main.jsonl').length, 1, 'la mezcla no se ofrece como versión');
    });

    it('si muere a media copia y nada cambió, sigue donde estaba', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, rows('a'));
      let copied = 0;
      await backupSession(box.vault, await session(), {
        onProgress: () => {
          throw new Error('corte');
        },
      });
      const rest = await backupSession(box.vault, await session());
      copied = rest.bytesCopied;
      assert.strictEqual(rest.parts[0].action, 'append');
      assert.ok(copied < fs.statSync(file).size, 'sin repetir el primer bloque');
      await copyIsExact('main.jsonl', file);
    });

    it('un intento fallido no deja una versión vacía ni cuenta como espacio usado', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, rows('a'));
      const s = await session();
      let n = 0;
      let stored = 0;
      await backupSession(box.vault, s, {
        onProgress: () => fs.writeFileSync(file, rows(String(n++ % 10))),
        onStored: (bytes) => (stored += bytes),
      });
      assert.deepStrictEqual(fs.readdirSync(partDir(box.vault, s, 'main.jsonl')), []);
      assert.strictEqual(stored, 0);
    });

    it('si solo crece, vale lo copiado y lo nuevo entra en la siguiente', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, rows('a'));
      const size = fs.statSync(file).size;
      let first = true;
      const result = await backupSession(box.vault, await session(), {
        onProgress: () => {
          if (first) {
            first = false;
            fs.appendFileSync(file, jsonl([line('user')]));
          }
        },
      });
      assert.strictEqual(result.bytesCopied, size);
      assert.strictEqual((await sessionStatus(box.vault, await session())).state, 'pending');
      await backupSession(box.vault, await session());
      await copyIsExact('main.jsonl', file);
    });

    it('un cambio del mismo tamaño justo después de leer se ve en la siguiente', async () => {
      const file = writeSession(box, SLUG, ID);
      fs.writeFileSync(file, '{"a":1}\n');
      const s = await session();
      const later = new Date(Date.now() + 3000);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const real = require('fs') as { readSync: (...args: unknown[]) => number };
      const readSync = real.readSync;
      real.readSync = (...args) => {
        const read = readSync(...args);
        fs.utimesSync(file, later, later);
        return read;
      };
      try {
        await backupSession(box.vault, s);
      } finally {
        real.readSync = readSync;
      }
      const { state } = generationState(box.vault, s, 'main.jsonl');
      assert.notStrictEqual(state.sourceMtimeMs, fs.statSync(file).mtimeMs, 'la fecha guardada es la de antes de leer');
    });
  });

  describe('almacén con algo roto', () => {
    const openEmptyVersion = async (): Promise<Buffer> => {
      const file = writeSession(box, SLUG, ID, { messages: 5 });
      const original = fs.readFileSync(file);
      const k = keeper();
      const s = await session();
      await k.backup([s]);
      fs.mkdirSync(path.join(partDir(k.vaultRoot, s, 'main.jsonl'), 'gen-002'));
      fs.rmSync(file);
      return original;
    };

    it('una versión nueva que se quedó vacía no esconde la anterior', async () => {
      const original = await openEmptyVersion();
      const { views } = await keeper().discover();
      assert.strictEqual(views[0]?.status.state, 'orphan', 'tiene que seguir en la lista');
      const [result] = await keeper().restore(views[0].session);
      assert.deepStrictEqual(fs.readFileSync(result.target), original);
    });

    it('y al restaurar dice que no es la más reciente', async () => {
      await openEmptyVersion();
      const { views } = await keeper().discover();
      const [plan] = await keeper().planRestore(views[0].session);
      assert.strictEqual(plan.outdated, true);
    });

    it('tampoco para el script de rescate', async () => {
      const original = await openEmptyVersion();
      const root = keeper().vaultRoot;
      const out = path.join(box.root, 'sale');
      execFileSync(process.execPath, [path.join(root, 'restore.mjs'), root, out], { stdio: 'pipe' });
      const [project] = fs.readdirSync(path.join(out, 'claude-code'));
      assert.deepStrictEqual(fs.readFileSync(path.join(out, 'claude-code', project, ID, 'main.jsonl')), original);
    });

    it('un estado dañado no impide seguir: se abre otra versión y las demás sesiones se listan', async () => {
      const file = writeSession(box, SLUG, ID);
      writeSession(box, SLUG, OTHER);
      const k = keeper();
      await k.backup((await discoverClaude(box.env)).sessions);
      const s = await session();
      const base = partDir(k.vaultRoot, s, 'main.jsonl');
      fs.writeFileSync(path.join(base, 'gen-001', 'gen.json'), '');

      const { views, warnings } = await keeper().discover();
      assert.deepStrictEqual(views.map((v) => v.status.state).sort(), ['backed-up', 'pending']);
      assert.strictEqual(warnings.length, 1);

      await k.backup([s]);
      assert.deepStrictEqual(fs.readdirSync(base), ['gen-001', 'gen-002']);
      assert.ok((await rebuildPart(k.vaultRoot, s, 'main.jsonl')).equals(fs.readFileSync(file)));
    });

    it('la ficha se escribe antes que los trozos, para encontrarlos si la copia se corta', async () => {
      writeSession(box, SLUG, ID);
      const s = await session();
      const meta = path.join(path.dirname(path.dirname(partDir(box.vault, s, 'main.jsonl'))), 'meta.json');
      let seen = false;
      await backupSession(box.vault, s, { onStored: () => (seen = fs.existsSync(meta)) });
      assert.ok(seen);
    });
  });

  describe('nombres', () => {
    it('a/b.md y a__b.md son dos ficheros', async () => {
      const one = write(path.join(project, 'memory', 'a', 'b.md'), 'uno\n');
      const two = write(path.join(project, 'memory', 'a__b.md'), 'dos\n');
      for (let i = 0; i < 2; i++) {
        await backupSession(box.vault, await session('memory'));
      }
      await copyIsExact('a/b.md', one, 'memory');
      await copyIsExact('a__b.md', two, 'memory');
      assert.strictEqual((await sessionStatus(box.vault, await session('memory'))).generations, 1);
      assert.notStrictEqual(partDirName('a_/b'), partDirName('a/_b'));
    });

    it('lo que ya copiaba la 0.2 no cambia de carpeta, y lo demás se aparta', () => {
      const flat = (rel: string): string => rel.replace(/\//g, '__');
      for (const rel of ['main.jsonl', 'tool-results/mcp__srv__x.txt', 'subagents/agent-_1.jsonl', 'subagents/a__b']) {
        assert.strictEqual(partDirName(rel), flat(rel));
      }
      const names = ['subagents/a__b', 'subagents/a/b', 'subagents__a__b', 'subagents__a/b', 'x/y', 'x__y'].map(partDirName);
      assert.strictEqual(new Set(names).size, names.length, names.join(' '));
    });

    it('el resto de una restauración cortada no pasa a formar parte de la sesión', async () => {
      writeSession(box, SLUG, ID);
      write(path.join(project, ID, 'tool-results', 'x.txt.sk-restore-4242'), 'a medias');
      assert.deepStrictEqual((await session()).parts.map((p) => p.rel), ['main.jsonl']);
    });
  });

  describe('lock', () => {
    const lockFile = (): string => path.join(box.vault, '.lock');

    it('uno vacío y viejo se releva; uno vacío y reciente se respeta', () => {
      fs.writeFileSync(lockFile(), '');
      assert.throws(() => acquireLock(box.vault, 'yo'), LockedError);
      const old = new Date(Date.now() - 5 * 60_000);
      fs.utimesSync(lockFile(), old, old);
      acquireLock(box.vault, 'yo').release();
      assert.deepStrictEqual(fs.readdirSync(box.vault), []);
    });

    it('varias ventanas ante un lock abandonado: solo una se lo queda', async () => {
      const script = write(
        path.join(box.root, 'ventana.cjs'),
        [
          `const { acquireLock } = require(${JSON.stringify(path.resolve(__dirname, '../../core/lock.js'))});`,
          'const at = Number(process.argv[3]);',
          'while (Date.now() < at) {}',
          "try { acquireLock(process.argv[2], 'x'); console.log('mio'); } catch (e) { console.log(e.name); }",
          'setTimeout(() => {}, 1500);', // sigue vivo, como una ventana
        ].join('\n'),
      );
      for (let round = 0; round < 3; round++) {
        fs.writeFileSync(
          lockFile(),
          JSON.stringify({ pid: 999999, host: 'muerto', takenAt: '', heartbeatMs: Date.now() }),
        );
        const at = Date.now() + 1200;
        const answers = await Promise.all(
          Array.from(
            { length: 5 },
            () =>
              new Promise<string>((resolve) => {
                let out = '';
                const child = spawn(process.execPath, [script, box.vault, String(at)]);
                child.stdout.on('data', (d) => (out += d));
                child.on('close', () => resolve(out.trim()));
              }),
          ),
        );
        assert.strictEqual(answers.filter((a) => a === 'mio').length, 1, answers.join(', '));
        assert.ok(answers.every((a) => a === 'mio' || a === 'LockedError'), answers.join(', '));
        fs.rmSync(lockFile(), { force: true });
      }
    });

    it('si otra lo releva entre que se mira y se actúa, no se lo quita', () => {
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: 999999, host: 'muerto', takenAt: '', heartbeatMs: Date.now() }));
      const theirs = JSON.stringify({ pid: process.ppid, host: 'otra', takenAt: 'x', heartbeatMs: Date.now() });
      const rm = fs.rmSync;
      // El módulo de verdad: lo que da `import` es un envoltorio de solo lectura.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mutable = require('fs') as { openSync: typeof fs.openSync };
      const open = fs.openSync;
      mutable.openSync = ((file: string, ...rest: [string, number?]) => {
        if (String(file).endsWith('.takeover')) {
          rm(lockFile(), { force: true });
          fs.writeFileSync(lockFile(), theirs);
        }
        return open(file, ...rest);
      }) as typeof fs.openSync;
      try {
        assert.throws(() => acquireLock(box.vault, 'yo'), LockedError);
      } finally {
        mutable.openSync = open;
      }
      assert.strictEqual(fs.readFileSync(lockFile(), 'utf8'), theirs);
      assert.deepStrictEqual(fs.readdirSync(box.vault), ['.lock'], 'sin dejar el fichero del relevo');
    });

    it('quien lo pierde se entera, y no borra el del otro', () => {
      const mine = acquireLock(box.vault, 'yo');
      assert.strictEqual(mine.heartbeat(), true);
      const theirs = JSON.stringify({ pid: 4242, host: 'otro', takenAt: 'x', heartbeatMs: Date.now() });
      fs.writeFileSync(lockFile(), theirs);
      assert.strictEqual(mine.heartbeat(), false);
      mine.release();
      assert.strictEqual(fs.readFileSync(lockFile(), 'utf8'), theirs);
    });
  });

  it('con el disco casi lleno para y lo dice', async () => {
    writeSession(box, SLUG, ID);
    const outcome = await keeper({ freeBytes: () => 500 * 1024 * 1024 }).backup([await session()]);
    assert.strictEqual(outcome.stopped, 'disk');
    assert.strictEqual(outcome.sessions, 0);
  });

  it('si la sesión se abre mientras se comprueba la copia, no se restaura', async () => {
    const file = writeSession(box, SLUG, ID);
    const s = await session();
    await backupSession(box.vault, s);
    fs.writeFileSync(file, '{"a":1}\n');
    const live = (): Promise<void> => {
      write(path.join(box.claudeHome, 'sessions', 'x.json'), JSON.stringify({ pid: process.pid, sessionId: ID }));
      return Promise.resolve();
    };
    await assert.rejects(restoreSession(box.vault, s, { env: box.env, overwrite: true, breathe: live }), /is running/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"a":1}\n');
  });

  it('el estado recordado se olvida si cambia la fecha, aunque el tamaño sea el mismo', async () => {
    const file = writeSession(box, SLUG, ID);
    await backupSession(box.vault, await session());
    assert.strictEqual((await sessionStatus(box.vault, await session())).state, 'backed-up');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"i":0', '"i":7'));
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(file, later, later);
    assert.strictEqual((await sessionStatus(box.vault, await session())).state, 'pending');
  });

  it('la vigilancia no pierde lo pendiente si otra ventana tiene el almacén', async () => {
    const file = writeSession(box, SLUG, ID);
    const original = Keeper.prototype.backup;
    const asked: string[][] = [];
    let busy = false;
    Keeper.prototype.backup = async function (this: Keeper, ...args: Parameters<typeof original>) {
      asked.push(args[0].map((s) => s.sessionId));
      if (busy) {
        busy = false;
        throw new LockedError({ pid: 1, host: 'x', takenAt: '', heartbeatMs: 0 });
      }
      return original.apply(this, args);
    };
    const auto = new AutoBackup(
      () => keeper(),
      { onDone: () => undefined, onOutcome: () => undefined },
      { quietMs: 50, maxWaitMs: 700, intervalMs: 600_000, minDeltaBytes: 0 },
    );
    try {
      auto.start();
      const until = async (n: number): Promise<void> => {
        for (let i = 0; i < 400 && asked.length < n; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(asked.length >= n, `solo hubo ${asked.length} intentos`);
      };
      await until(1);
      await new Promise((r) => setTimeout(r, 300));
      busy = true;
      fs.appendFileSync(file, '{"a":1}\n');
      await until(3);
      assert.deepStrictEqual(asked[2], [ID], 'el reintento lleva lo que no se pudo copiar');
    } finally {
      auto.dispose();
      Keeper.prototype.backup = original;
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  it('la vigilancia reintenta si la relevan a media copia', async () => {
    writeSession(box, SLUG, ID);
    const original = Keeper.prototype.backup;
    let calls = 0;
    Keeper.prototype.backup = async function (this: Keeper, ...args: Parameters<typeof original>) {
      const empty = { sessions: 0, bytesCopied: 0, rotated: [], waiting: 0, secrets: [], errors: [] };
      return ++calls === 1 ? { ...empty, stopped: 'lock' as const } : original.apply(this, args);
    };
    const hooks = { onDone: () => undefined, onOutcome: () => undefined };
    const auto = new AutoBackup(() => keeper(), hooks, { quietMs: 50, maxWaitMs: 400, intervalMs: 600_000 });
    try {
      auto.start();
      for (let i = 0; i < 300 && calls < 2; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(calls, 2);
    } finally {
      auto.dispose();
      Keeper.prototype.backup = original;
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  it('buscar un JWT en texto preparado para atascarlo no para el editor', () => {
    const t0 = Date.now();
    scanText('-eyJaaaaaaaaaa'.repeat(60_000));
    assert.ok(Date.now() - t0 < 3000, `tardó ${Date.now() - t0} ms`);
  });
});

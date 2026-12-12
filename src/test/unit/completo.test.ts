import './vscodeStub';
import * as assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { partVersions, rebuildPart } from '../../core/backup';
import { discoverClaude, isMemory } from '../../core/discover';
import { toMarkdown } from '../../core/exporter';
import { canonicalPartPath } from '../../core/paths';
import { expiringWithoutCopy } from '../../core/risk';
import { scanText } from '../../core/secrets';
import { readLabel } from '../../core/title';
import { DEFAULT_BUDGET_BYTES, effectiveBudget, scanVault } from '../../core/vault';
import { Keeper, type SessionView } from '../../service/keeper';
import { projectsOf, SessionsProvider } from '../../view/sessionsView';
import { jsonl, line, makeSandbox, writeSession, type Sandbox } from './fixtures';

const ID = '12121212-3434-4565-8787-909090909090';
const OTHER = '98989898-7676-4545-8323-101010101010';
const SLUG = 'c--Users-dev-app';
const DAY = 24 * 60 * 60 * 1000;

function write(file: string, content: string | Buffer): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe('0.3.0', function () {
  this.timeout(30_000);
  let box: Sandbox;
  let projects: string;
  beforeEach(() => {
    box = makeSandbox('completo');
    projects = path.join(box.claudeHome, 'projects');
  });
  afterEach(() => box.dispose());

  const keeper = (extra: { maxVaultBytes?: number } = {}): Keeper =>
    new Keeper({ env: box.env, vaultPath: box.vault, claudeHome: box.claudeHome, ...extra });
  const views = async (): Promise<SessionView[]> => (await keeper().discover()).views;
  const view = async (id = ID): Promise<SessionView> => {
    const found = (await views()).find((v) => v.session.sessionId === id);
    assert.ok(found, `${id} tendría que estar en la lista`);
    return found;
  };
  const backUpAll = async (k = keeper()) => k.backup((await views()).map((v) => v.session));

  describe('la sesión entera', () => {
    it('copia y devuelve lo que hay a cualquier profundidad', async () => {
      writeSession(box, SLUG, ID, { subagents: 1, toolResults: 1 });
      const dir = path.join(projects, SLUG, ID);
      const nested = [
        'subagents/workflows/wf_1/agent-a.jsonl',
        'subagents/workflows/wf_1/agent-a.meta.json',
        'subagents/model-calls/x.json',
        'workflows/wf_1.json',
        'workflows/scripts/plan.js',
        'custom-title.json',
      ];
      for (const rel of nested) {
        write(path.join(dir, ...rel.split('/')), `{"rel":"${rel}"}\n`);
      }
      const before = new Map((await view()).session.parts.map((p) => [p.rel, fs.readFileSync(p.path)]));
      assert.deepStrictEqual(nested.filter((rel) => !before.has(rel)), [], 'no puede faltar ninguno');

      await backUpAll();
      fs.rmSync(path.join(projects, SLUG), { recursive: true });

      const gone = await view();
      assert.strictEqual(gone.status.state, 'orphan');
      assert.strictEqual(gone.session.parts[0].rel, 'main.jsonl', 'la principal va la primera');
      const results = await keeper().restore(gone.session);
      assert.strictEqual(results.length, before.size);
      for (const r of results) {
        assert.deepStrictEqual(fs.readFileSync(r.target), before.get(r.rel), r.rel);
      }
      assert.ok(fs.existsSync(path.join(projects, SLUG, `${ID}.jsonl`)), 'en su sitio, para que --resume la encuentre');
    });

    it('una sesión viva que ha perdido partes las enseña y las recupera sin tocar lo demás', async () => {
      const main = writeSession(box, SLUG, ID, { subagents: 2, toolResults: 1 });
      await backUpAll();
      fs.rmSync(path.join(projects, SLUG, ID, 'subagents'), { recursive: true });

      const damaged = await view();
      assert.strictEqual(damaged.status.state, 'backed-up');
      assert.strictEqual(damaged.session.parts.filter((p) => p.gone).length, 4);
      const { findings } = await keeper().doctor(await views());
      assert.ok(findings.some((f) => f.title.startsWith('Sessions that have lost files')));

      const stamp = fs.statSync(main).mtimeMs;
      const results = await keeper().restore(damaged.session, { overwrite: true });
      assert.strictEqual(results.length, 4, 'solo lo que faltaba');
      assert.strictEqual(fs.statSync(main).mtimeMs, stamp);
      assert.strictEqual((await view()).session.parts.filter((p) => p.gone).length, 0);
    });

    it('si hay algo nuevo sin copiar, se restaura igual lo que sí tiene copia', async () => {
      const main = writeSession(box, SLUG, ID);
      await backUpAll();
      write(path.join(projects, SLUG, ID, 'tool-results', 'nuevo.txt'), 'nuevo\n');
      fs.writeFileSync(main, '{"roto":1}\n');
      const results = await keeper().restore((await view()).session, { overwrite: true });
      assert.deepStrictEqual(results.map((r) => r.rel), ['main.jsonl']);
    });
  });

  describe('memoria del proyecto', () => {
    it('se copia, guarda versiones y vuelve aunque se borre la carpeta', async () => {
      writeSession(box, SLUG, ID);
      const note = write(path.join(projects, SLUG, 'memory', 'sub', 'nota.md'), '# uno\n');
      await backUpAll();
      fs.writeFileSync(note, '# dos\n');
      await backUpAll();

      const memory = (await views()).find((v) => isMemory(v.session))!;
      assert.strictEqual(memory.status.state, 'backed-up');
      assert.strictEqual(partVersions(keeper().vaultRoot, memory.session, 'sub/nota.md').length, 2);

      fs.rmSync(path.join(projects, SLUG, 'memory'), { recursive: true });
      const gone = (await views()).find((v) => isMemory(v.session))!;
      assert.strictEqual(gone.status.state, 'orphan');
      await keeper().restore(gone.session);
      assert.strictEqual(fs.readFileSync(note, 'utf8'), '# dos\n');
    });

    it('no cuenta como sesión ni como riesgo', async () => {
      const note = write(path.join(projects, SLUG, 'memory', 'nota.md'), '# uno\n');
      const old = new Date(Date.now() - 400 * DAY);
      fs.utimesSync(note, old, old);
      const all = await views();
      assert.strictEqual(keeper().expiringWithoutCopy(all).length, 0);
      const { findings } = await keeper().doctor(all);
      assert.ok(findings.some((f) => f.title === 'Sessions on disk: 0 (0 B)'));
      assert.ok(findings.some((f) => f.title === 'Projects with memory: 1'));
      assert.ok(findings.every((f) => f.level !== 'risk'));
    });
  });

  describe('versiones', () => {
    it('se puede volver a una anterior, y lo que había se guarda', async () => {
      const main = writeSession(box, SLUG, ID, { messages: 6 });
      const complete = fs.readFileSync(main);
      await backUpAll();
      const truncated = jsonl([line('user', { i: 0 })]);
      fs.writeFileSync(main, truncated);
      const outcome = await backUpAll();
      assert.strictEqual(outcome.rotated.length, 1);

      const { session } = await view();
      const versions = keeper().versions(session);
      assert.deepStrictEqual(versions.map((v) => v.generation), [2, 1]);
      assert.strictEqual(versions[1].bytes, complete.length);

      const [result] = await keeper().restore(session, { overwrite: true, mainGeneration: 1 });
      assert.deepStrictEqual(fs.readFileSync(main), complete);
      assert.strictEqual(fs.readFileSync(result.backedUpTo!, 'utf8'), truncated);
    });

    it('una copia dañada no escribe nada, ni siquiera de las partes sanas', async () => {
      const main = writeSession(box, SLUG, ID, { subagents: 1 });
      await backUpAll();
      const { session } = await view();
      fs.rmSync(path.join(projects, SLUG), { recursive: true });
      const chunk = findAll(keeper().vaultRoot, '000001.gz').find((f) => f.includes('agent-0.jsonl'))!;
      fs.writeFileSync(chunk, 'basura');
      await assert.rejects(keeper().restore(session), /is corrupt/);
      assert.ok(!fs.existsSync(main));
    });
  });

  describe('espacio', () => {
    it('el tope cuenta lo que ocupa de verdad, no lo que mide sin comprimir', async () => {
      const main = writeSession(box, SLUG, ID);
      fs.writeFileSync(main, jsonl(Array.from({ length: 4000 }, (_, i) => ({ type: 'user', i, pad: 'x'.repeat(500) }))));
      writeSession(box, SLUG, OTHER);
      const size = fs.statSync(main).size;

      const outcome = await backUpAll(keeper({ maxVaultBytes: Math.floor(size / 2) }));
      assert.strictEqual(outcome.stopped, undefined, 'comprimido cabe de sobra');
      assert.strictEqual(outcome.sessions, 2);
    });

    it('al llegar al tope para, lo dice y no borra nada', async () => {
      writeSession(box, SLUG, ID);
      writeSession(box, SLUG, OTHER);
      const old = new Date(Date.now() - 20 * DAY);
      fs.utimesSync(path.join(projects, SLUG, `${OTHER}.jsonl`), old, old);
      await keeper().backup([]);
      const used = await keeper().vaultBytes(true);

      const outcome = await backUpAll(keeper({ maxVaultBytes: used + 1 }));
      assert.strictEqual(outcome.stopped, 'budget');
      assert.strictEqual((await view(OTHER)).status.state, 'backed-up', 'la más antigua va primero');
      assert.strictEqual((await view(ID)).status.state, 'new');
    });

    it('manda el ajuste; si no, lo que se puso a mano en el manifiesto', () => {
      const manifest = { formatVersion: 1, hostId: 'x', createdAt: '', budgetBytes: 2 * 1024 ** 3 };
      assert.strictEqual(effectiveBudget(manifest), DEFAULT_BUDGET_BYTES, '2 GB era el valor de serie antiguo');
      assert.strictEqual(effectiveBudget({ ...manifest, budgetBytes: 5 }), 5);
      assert.strictEqual(effectiveBudget({ ...manifest, budgetBytes: 5 }, 7), 7);
      assert.strictEqual(effectiveBudget(manifest, 0), 0);
    });

    it('barre los restos de escrituras a medias y cuenta lo demás', async () => {
      write(path.join(box.vault, 'a', 'x.json.tmp-123'), 'resto');
      write(path.join(box.vault, 'a', 'x.json'), '12345');
      assert.deepStrictEqual(await scanVault(box.vault), { bytes: 10, swept: 0 });
      assert.deepStrictEqual(await scanVault(box.vault, { sweepTemp: true }), { bytes: 5, swept: 1 });
    });
  });

  describe('sin congelar el editor', () => {
    const big = (): void => {
      const main = writeSession(box, SLUG, ID);
      const rows = jsonl(Array.from({ length: 9000 }, (_, i) => ({ type: 'user', i, pad: String(i).repeat(200) })));
      fs.writeFileSync(main, rows);
      for (let i = 0; i < 5; i++) {
        fs.appendFileSync(main, rows);
      }
    };

    it('cede el hilo mientras copia', async () => {
      big();
      const sessions = (await views()).map((v) => v.session);
      let ticks = 0;
      const timer = setInterval(() => ticks++, 1);
      const outcome = await keeper().backup(sessions);
      clearInterval(timer);
      assert.ok(outcome.bytesCopied > 20 * 1024 * 1024, `el fixture se queda corto: ${outcome.bytesCopied}`);
      assert.ok(ticks >= 4, `el temporizador solo corrió ${ticks} veces`);
    });

    it('se puede cancelar a mitad de una sesión, y luego sigue donde estaba', async () => {
      big();
      const { session } = await view();
      let blocks = 0;
      const outcome = await keeper().backup([session], {
        onProgress: () => blocks++,
        isCancelled: () => blocks >= 2,
      });
      assert.strictEqual(outcome.stopped, 'cancelled');
      assert.strictEqual(outcome.sessions, 0);
      assert.ok(outcome.bytesCopied > 0 && outcome.bytesCopied < session.totalBytes);

      const rest = await backUpAll();
      assert.strictEqual(outcome.bytesCopied + rest.bytesCopied, session.totalBytes, 'sin repetir ni saltarse nada');
      const copy = await rebuildPart(keeper().vaultRoot, session, 'main.jsonl');
      assert.ok(copy.equals(fs.readFileSync(session.parts[0].path)));
    });

    it('dos copias a la vez en la misma ventana hacen cola', async () => {
      big();
      const { session } = await view();
      const [a, b] = await Promise.all([keeper().backup([session]), keeper().backup([session])]);
      assert.strictEqual(a.bytesCopied, session.totalBytes);
      assert.strictEqual(b.bytesCopied, 0);
      assert.strictEqual(keeper().versions(session).length, 1);
    });

    it('buscar credenciales en un volcado largo no se dispara', () => {
      const dump = 'ab-cd.ef_'.repeat(60_000);
      const t0 = Date.now();
      scanText(dump);
      assert.ok(Date.now() - t0 < 3000, `tardó ${Date.now() - t0} ms`);
    });
  });

  describe('títulos', () => {
    const label = (...rows: unknown[]) => readLabel(write(path.join(box.root, 'x.jsonl'), jsonl(rows)));
    const user = (text: string, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });

    it('prefiere el puesto a mano, luego el de la herramienta y luego la primera petición', () => {
      const prompt = user('arregla   el\nlogin', { cwd: 'C:\\app' });
      assert.deepStrictEqual(label(prompt), { title: 'arregla el login', cwd: 'C:\\app' });
      const ai = { type: 'ai-title', aiTitle: 'Login roto' };
      assert.strictEqual(label(prompt, ai).title, 'Login roto');
      assert.strictEqual(label({ type: 'custom-title', customTitle: 'Mío' }, prompt, ai).title, 'Mío');
    });

    it('se salta lo que no ha escrito la persona', () => {
      const injected = user('<command-name>/clear</command-name>');
      const meta = user('Caveat: …', { isMeta: true });
      assert.strictEqual(label(injected, meta, user('lo de verdad')).title, 'lo de verdad');
      assert.strictEqual(label(injected).title, undefined);
    });

    it('lo encuentra al final de una transcripción enorme', () => {
      const rows = Array.from({ length: 2000 }, (_, i) => ({ type: 'assistant', i, pad: 'y'.repeat(500) }));
      assert.strictEqual(label(user('primero'), ...rows, { type: 'ai-title', aiTitle: 'Al final' }).title, 'Al final');
    });

    it('entiende Codex y recorta sin partir letras', () => {
      const meta = { type: 'session_meta', payload: { cwd: '/w/app' } };
      const msg = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
      assert.deepStrictEqual(label(meta, msg('<environment_context>x'), msg('haz esto')), { title: 'haz esto', cwd: '/w/app' });
      const long = label(user('😀'.repeat(200))).title!;
      assert.strictEqual([...long].length, 90);
      assert.ok(long.endsWith('😀…'));
    });

    it('sobrevive a que el original desaparezca', async () => {
      const main = writeSession(box, SLUG, ID);
      fs.writeFileSync(main, jsonl([user('cambia el color', { cwd: 'C:\\Users\\dev\\app' })]));
      await backUpAll();
      fs.rmSync(main);
      const gone = (await view()).session;
      assert.strictEqual(gone.title, 'cambia el color');
      assert.strictEqual(gone.cwd, 'C:\\Users\\dev\\app');
    });
  });

  describe('árbol', () => {
    it('agrupa por carpeta de trabajo, lo reciente primero, y distingue las que se llaman igual', async () => {
      const at = (slug: string, id: string, cwd: string, daysAgo: number): void => {
        const file = writeSession(box, slug, id);
        fs.writeFileSync(file, jsonl([{ type: 'user', cwd, message: { content: 'hola' } }]));
        const when = new Date(Date.now() - daysAgo * DAY);
        fs.utimesSync(file, when, when);
      };
      at('c--uno-app', ID, 'c:\\uno\\app', 5);
      at('c--dos-app', OTHER, 'c:\\dos\\app', 1);
      write(path.join(projects, 'c--dos-app', 'memory', 'm.md'), 'm\n');
      const nodes = projectsOf(await views());
      assert.deepStrictEqual(nodes.map((n) => n.label), ['dos/app', 'uno/app']);
      assert.deepStrictEqual(nodes[0].children.map((c) => c.session.sessionId), ['memory', OTHER]);
    });

    it('un cambio suelto actualiza solo su fila, y uno que desaparece lo repasa todo', async () => {
      const main = writeSession(box, SLUG, ID);
      writeSession(box, SLUG, OTHER);
      const provider = new SessionsProvider(keeper, () => undefined);
      let full = 0;
      provider.onDidLoadAll(() => full++);
      await provider.refresh();
      assert.strictEqual(provider.all.length, 2);

      fs.appendFileSync(main, '{"a":1}\n');
      const only = new Set([`${SLUG}/${ID}`]);
      await Promise.all([provider.refresh({ only }), provider.refresh({ only })]);
      assert.strictEqual(provider.all.length, 2);
      assert.strictEqual(full, 1);

      fs.rmSync(main);
      await provider.refresh({ only });
      assert.deepStrictEqual(provider.all.map((v) => v.session.sessionId), [OTHER]);
      provider.dispose();
    });
  });

  describe('aviso antes de la limpieza', () => {
    const aged = async (days: number): Promise<SessionView[]> => {
      const file = writeSession(box, SLUG, ID);
      const when = new Date(Date.now() - days * DAY);
      fs.utimesSync(file, when, when);
      return views();
    };
    const expiring = (all: SessionView[], days?: number): number =>
      expiringWithoutCopy(all, { days, source: 'default' }, Date.now()).length;

    it('avisa una semana antes y calla cuando hay copia o la limpieza está apagada', async () => {
      assert.strictEqual(expiring(await aged(22)), 0);
      const soon = await aged(24);
      assert.strictEqual(expiring(soon), 1);
      assert.strictEqual(expiring(soon, 36500), 0);
      await backUpAll();
      assert.strictEqual(expiring(await views()), 0);
    });

    it('con un plazo de un día no avisa de lo que se acaba de escribir', async () => {
      assert.strictEqual(expiring(await aged(0.1), 1), 0);
      assert.strictEqual(expiring(await aged(0.6), 1), 1);
    });
  });

  describe('seguridad del almacén', () => {
    it('un almacén manipulado no puede escribir fuera de la carpeta de sesiones', async () => {
      writeSession(box, SLUG, ID);
      await backUpAll();
      const { session } = await view();
      const outside = path.join(box.root, 'fuera.txt');
      fs.rmSync(path.join(projects, SLUG), { recursive: true });

      // La ruta apuntada se ignora: manda la de la configuración de ahora.
      const [meta] = findAll(keeper().vaultRoot, 'meta.json');
      const data = JSON.parse(fs.readFileSync(meta, 'utf8'));
      data.parts[0].path = outside;
      fs.writeFileSync(meta, JSON.stringify(data));
      await keeper().restore((await view()).session);
      assert.ok(!fs.existsSync(outside));
      assert.ok(fs.existsSync(path.join(projects, SLUG, `${ID}.jsonl`)));

      for (const rel of ['../../x', 'a/../../x', '/x', 'a//b']) {
        assert.throws(() => canonicalPartPath(box.env, session, rel), /unsafe path/, rel);
      }
      assert.throws(() => canonicalPartPath(box.env, { ...session, projectSlug: '..' }, 'main.jsonl'), /unsafe path/);
    });

    it('el script de rescate tampoco, y con --all saca todas las versiones', async () => {
      const main = writeSession(box, SLUG, ID, { messages: 6 });
      const first = fs.readFileSync(main, 'utf8');
      await backUpAll();
      const second = jsonl([line('user')]);
      fs.writeFileSync(main, second);
      await backUpAll();

      const root = keeper().vaultRoot;
      const out = path.join(box.root, 'sale');
      const script = path.join(root, 'restore.mjs');
      execFileSync(process.execPath, [script, root, out, '--all'], { stdio: 'pipe' });
      const [latest] = findAll(out, 'main.jsonl');
      assert.strictEqual(fs.readFileSync(latest, 'utf8'), second);
      assert.strictEqual(fs.readFileSync(latest.replace('main.jsonl', 'main.v001.jsonl'), 'utf8'), first);

      const state = findAll(root, 'gen.json').find((f) => f.includes('gen-002'))!;
      fs.writeFileSync(state, fs.readFileSync(state, 'utf8').replace('"main.jsonl"', '"../../../../../fuera.jsonl"'));
      const bad = spawnSync(process.execPath, [script, root, path.join(box.root, 'sale2')], { encoding: 'utf8' });
      assert.strictEqual(bad.status, 2);
      assert.match(bad.stderr, /unsafe name/);
      assert.deepStrictEqual(findAll(box.root, 'fuera.jsonl'), []);
    });
  });

  describe('exportar', () => {
    it('saca la conversación de Codex, sin las instrucciones de la herramienta', async () => {
      const item = (payload: unknown) => ({ type: 'response_item', timestamp: '2026-01-01T00:00:00Z', payload });
      const { markdown, messages } = await toMarkdown(
        jsonl([
          { type: 'session_meta', payload: { cwd: '/w' } },
          item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'instrucciones' }] }),
          item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hola' }] }),
          item({ type: 'function_call', name: 'shell' }),
          item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'listo' }] }),
        ]),
      );
      assert.strictEqual(messages, 3);
      assert.ok(markdown.includes('### You') && markdown.includes('hola') && markdown.includes('listo'));
      assert.ok(markdown.includes('[tool: shell]'));
      assert.ok(!markdown.includes('instrucciones'));
    });

    it('la salida de una herramienta con vallas no rompe el documento', async () => {
      const { markdown } = await toMarkdown(
        jsonl([{ type: 'user', message: { content: [{ type: 'tool_result', content: 'a\n```\nb' }] } }]),
      );
      assert.ok(markdown.includes('````\na\n```\nb\n````'), markdown);
    });

    it('exporta lo último aunque todavía no esté copiado', async () => {
      const main = writeSession(box, SLUG, ID);
      await backUpAll();
      fs.appendFileSync(main, jsonl([{ type: 'user', message: { content: 'recién dicho' } }]));
      const { markdown } = await keeper().export((await view()).session);
      assert.ok(markdown.includes('recién dicho'));
    });
  });

  it('discover con `only` mira solo lo pedido', async () => {
    writeSession(box, SLUG, ID);
    writeSession(box, SLUG, OTHER);
    write(path.join(projects, SLUG, 'memory', 'm.md'), 'm\n');
    const only = (k: string) => discoverClaude(box.env, undefined, { only: new Set([k]) });
    assert.deepStrictEqual((await only(`${SLUG}/${ID}`)).sessions.map((s) => s.sessionId), [ID]);
    assert.deepStrictEqual((await only(`${SLUG}/memory`)).sessions.map((s) => s.sessionId), ['memory']);
  });
});

function findAll(dir: string, name: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? findAll(full, name) : e.name === name ? [full] : [];
  });
}

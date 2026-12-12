import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const CLAUDE_HOME = process.env.SK_IT_CLAUDE_HOME!;
const VAULT = process.env.SK_IT_VAULT!;
const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('SessionKeeper (integración)', function () {
  this.timeout(30000);

  it('arranca con VS Code, sin que nadie abra su vista', async () => {
    const ext = vscode.extensions.getExtension('argalla.sessionkeeper');
    assert.ok(ext, 'la extensión debería estar instalada');
    // Nada de `activate()` aquí: la vigilancia continua depende de que se active ella sola.
    const limit = Date.now() + 20_000;
    while (!ext!.isActive && Date.now() < limit) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ext!.isActive, 'debería activarse al terminar de arrancar');
  });

  it('registra sus comandos', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      'sessionkeeper.backupAll',
      'sessionkeeper.restoreSession',
      'sessionkeeper.doctor',
      'sessionkeeper.showStorage',
    ]) {
      assert.ok(commands.includes(id), `falta el comando ${id}`);
    }
  });

  it('copia la sesión de prueba entera, con su subagente', async () => {
    await vscode.commands.executeCommand('sessionkeeper.backupAll');

    const files = walk(VAULT);
    assert.ok(files.some((f) => f.endsWith('manifest.json')), 'debería haber manifest');
    assert.ok(files.some((f) => f.endsWith('RESTORE.md')), 'debería haber instrucciones de recuperación');
    assert.ok(files.some((f) => f.endsWith('restore.mjs')), 'debería haber script de recuperación');
    assert.ok(files.some((f) => f.includes(SESSION) && f.endsWith('meta.json')), 'debería haber meta de la sesión');

    const chunks = files.filter((f) => f.endsWith('.gz'));
    assert.strictEqual(chunks.length, 3, 'transcripción, subagente y memoria del proyecto');
  });

  it('no escribe nada fuera del almacén', async () => {
    const before = walk(CLAUDE_HOME).map((f) => `${f}:${fs.statSync(f).size}`).sort();
    await vscode.commands.executeCommand('sessionkeeper.backupAll');
    await new Promise((r) => setTimeout(r, 1000));
    const after = walk(CLAUDE_HOME).map((f) => `${f}:${fs.statSync(f).size}`).sort();
    assert.deepStrictEqual(after, before, 'el directorio de Claude Code no puede cambiar');
  });

  it('el diagnóstico abre un informe sin tocar nada', async () => {
    await vscode.commands.executeCommand('sessionkeeper.doctor');
    const find = () => vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'sessionkeeper');
    const limit = Date.now() + 15_000;
    while (!find() && Date.now() < limit) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const doc = find();
    assert.ok(doc, 'debería abrirse el informe');
    assert.strictEqual(doc!.isDirty, false, 'al cerrarlo no puede preguntar si se guarda');
    assert.strictEqual(doc!.languageId, 'markdown');
    assert.ok(doc!.getText().includes('SessionKeeper'), 'el informe debería llevar cabecera');
    assert.ok(!/\p{Extended_Pictographic}/u.test(doc!.getText()), 'sin emojis');
  });

  it('la sesión copiada se puede exportar desde el menú', async () => {
    const session = {
      provider: 'claude-code',
      projectSlug: 'c--tmp-demo',
      sessionId: SESSION,
      origin: 'disk',
      parts: [{ kind: 'main', rel: 'main.jsonl', path: path.join(CLAUDE_HOME, 'projects', 'c--tmp-demo', `${SESSION}.jsonl`), size: 1, mtimeMs: 1 }],
    };
    await vscode.commands.executeCommand('sessionkeeper.exportSession', { kind: 'session', view: { session } });
    const text = vscode.window.activeTextEditor?.document.getText() ?? '';
    assert.ok(text.includes('arregla el login') && text.includes('hecho'), text);
  });
});

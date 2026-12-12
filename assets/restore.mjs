#!/usr/bin/env node
// Recovers a SessionKeeper vault without the extension:
//   node restore.mjs <vault-folder> <destination>          latest version of everything
//   node restore.mjs <vault-folder> <destination> --all    every version kept
//
// Checks the sha256 of every chunk before writing anything. Needs neither the extension, nor a
// licence, nor a network connection.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const all = args.includes('--all');
const [vault, dest] = args.filter((a) => a !== '--all');
if (!vault || !dest) {
  console.error('usage: node restore.mjs <vault-folder> <destination> [--all]');
  process.exit(1);
}

const WIN = process.platform === 'win32';
// Prefijo de rutas largas de Windows: sin él, una ruta de más de 260 caracteres falla en
// equipos donde LongPathsEnabled está desactivado (que es el valor por defecto).
const long = (p) => (WIN && !p.startsWith('\\\\?\\') ? '\\\\?\\' + path.resolve(p) : p);
const dirs = (d) => {
  try {
    return fs.readdirSync(long(d), { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
};

const generationOf = (name) => {
  if (!name.startsWith('gen-')) return NaN;
  const n = Number(name.slice(4));
  return Number.isInteger(n) ? n : NaN;
};

const stateOf = (partDir, gen) => path.join(partDir, 'gen-' + String(gen).padStart(3, '0'), 'gen.json');

let ok = 0;
let bad = 0;

/** Comprueba una versión entera y la escribe en `out`. */
function recover(genDir, outOf) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(long(path.join(genDir, 'gen.json')), 'utf8'));
  } catch (err) {
    throw new Error('unreadable state in ' + genDir + ': ' + err.message);
  }
  // El nombre sale de un fichero del almacén: que no pueda sacar la escritura del destino.
  const segments = String(state.rel).split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || (WIN && /[\\:]/.test(s)))) {
    throw new Error('unsafe name in ' + genDir + ': ' + state.rel);
  }

  // Orden por posición y no por el del array: si `gen.json` llegara con los trozos
  // desordenados, concatenarlos tal cual daría un fichero del tamaño correcto, con todas
  // las líneas válidas y el contenido mezclado — el peor fallo posible en la herramienta
  // que existe justo para el día en que todo lo demás falla.
  const chunks = [...state.chunks].sort((a, b) => a.from - b.from);
  const read = (chunk) => {
    const file = path.join(genDir, 'chunks', String(chunk.n).padStart(6, '0') + '.gz');
    let raw;
    try {
      raw = zlib.gunzipSync(fs.readFileSync(long(file)));
    } catch (err) {
      throw new Error('unreadable chunk ' + file + ': ' + err.message);
    }
    if (crypto.createHash('sha256').update(raw).digest('hex') !== chunk.sha256) {
      throw new Error('corrupt chunk ' + file);
    }
    return raw;
  };

  let offset = 0;
  for (const chunk of chunks) {
    if (chunk.from !== offset) {
      throw new Error('gap or overlap in ' + genDir + ': chunk ' + chunk.n + ' starts at ' + chunk.from + ', expected ' + offset);
    }
    read(chunk);
    offset = chunk.to;
  }
  if (offset !== state.copiedBytes) {
    throw new Error('incomplete copy in ' + genDir + ': ' + offset + ' of ' + state.copiedBytes + ' bytes');
  }

  // Segunda vuelta para escribir, trozo a trozo: una sesión puede no caber en memoria.
  const out = outOf(state.rel);
  fs.mkdirSync(long(path.dirname(out)), { recursive: true });
  const fd = fs.openSync(long(out), 'w', 0o600);
  try {
    for (const chunk of chunks) fs.writeFileSync(fd, read(chunk));
  } finally {
    fs.closeSync(fd);
  }
}

/** `main.jsonl` → `main.v001.jsonl`, para que las versiones no se pisen. */
const versioned = (file, gen) => {
  const ext = path.extname(file);
  return file.slice(0, file.length - ext.length) + '.v' + String(gen).padStart(3, '0') + ext;
};

// <vault>/<proveedor>/<proyecto>/<sesión>/parts/<parte>/gen-NNN/
for (const provider of dirs(vault)) {
  if (provider.name.startsWith('_')) continue; // _pre-restore y demás carpetas internas
  const providerDir = path.join(vault, provider.name);
  for (const project of dirs(providerDir)) {
    const projectDir = path.join(providerDir, project.name);
    for (const session of dirs(projectDir)) {
      const partsDir = path.join(projectDir, session.name, 'parts');
      const outDir = path.join(dest, provider.name, project.name, session.name);
      for (const part of dirs(partsDir)) {
        const partDir = path.join(partsDir, part.name);
        const gens = dirs(partDir)
          .map((e) => generationOf(e.name))
          .filter((n) => !Number.isNaN(n))
          .sort((a, b) => a - b);
        // La más reciente que se pueda leer: si el disco se llenó justo al abrir una versión
        // nueva, esa carpeta está vacía y la buena es la anterior.
        const readable = [];
        const unfinished = [];
        for (const gen of gens) {
          try {
            const state = JSON.parse(fs.readFileSync(long(stateOf(partDir, gen)), 'utf8'));
            if (state.copiedBytes > 0) (state.unverified ? unfinished : readable).push(gen);
          } catch {
            /* ilegible: quedan las demás */
          }
        }
        const latest = readable.at(-1) ?? unfinished.at(-1) ?? gens.at(-1);
        if (latest !== gens.at(-1) && !all) {
          console.error('NOTE: the newest copy of ' + partDir + ' is damaged or unfinished; recovering version ' + latest);
        }
        for (const gen of all ? gens : gens.length ? [latest] : []) {
          const genDir = path.dirname(stateOf(partDir, gen));
          try {
            recover(genDir, (rel) => {
              const out = path.join(outDir, ...rel.split('/'));
              return gen === latest ? out : versioned(out, gen);
            });
            ok++;
          } catch (err) {
            console.error('SKIPPED: ' + err.message);
            bad++;
          }
        }
      }
    }
  }
}

console.log('recovered ' + ok + ' files into ' + dest + (bad ? ' (' + bad + ' with problems)' : ''));
if (bad) process.exit(2);

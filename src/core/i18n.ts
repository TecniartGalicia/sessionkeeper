/**
 * Traducción sin depender de `vscode`: el núcleo escribe sus mensajes en inglés y la capa de
 * interfaz inyecta `l10n.t` al activarse. Fuera de VS Code (tests, scripts) salen en inglés.
 */
export type Translate = (message: string, ...args: (string | number)[]) => string;

const format: Translate = (message, ...args) =>
  message.replace(/\{(\d+)\}/g, (whole, i: string) => (args[Number(i)] === undefined ? whole : String(args[Number(i)])));

let translate: Translate = format;

export function setTranslator(fn: Translate | undefined): void {
  translate = fn ?? format;
}

export function t(message: string, ...args: (string | number)[]): string {
  return translate(message, ...args);
}

/** Marca un texto que se declara en una constante y se traduce al usarlo (`t(variable)`). */
export function msg(message: string): string {
  return message;
}

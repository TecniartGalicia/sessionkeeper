/**
 * Cede el hilo cuando el trabajo lleva demasiado rato seguido.
 *
 * El host de extensiones es un solo hilo compartido con todas las demás extensiones: una copia
 * de varios GB hecha de un tirón lo deja sin responder, la barra de progreso no se pinta y el
 * botón de cancelar no llega nunca a pulsarse.
 */
export type Breathe = () => Promise<void>;

export const SLICE_MS = 25;

export function makeBreather(sliceMs = SLICE_MS): Breathe {
  let last = Date.now();
  return async () => {
    if (Date.now() - last < sliceMs) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    last = Date.now();
  };
}

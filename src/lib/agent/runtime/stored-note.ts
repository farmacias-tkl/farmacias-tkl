/**
 * La nota para el operador, como queda en el registro de decisiones (21/12). PURO.
 *
 * La nota que arma el motor puede traer el enlace al recorrido en el mapa, y ese enlace lleva la
 * dirección que escribió el cliente. Al operador le sirve; en el registro no se guarda. Se saca la
 * línea del recorrido y, por las dudas, cualquier otro enlace. La zona, la distancia y la tarifa
 * quedan: no son la dirección.
 */
export function storedNote(note: string | null): string | null {
  if (note === null) return null;
  return note.split("\n").filter((line) => !/^\s*Recorrido:/i.test(line)).map((line) => line.replace(/https?:\/\/\S+/gi, "[enlace]")).join("\n");
}

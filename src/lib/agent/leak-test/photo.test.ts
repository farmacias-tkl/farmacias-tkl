/**
 * Prueba de fuga: cómo se arma la foto de una conversación guardada. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/photo.test.ts
 */
import assert from "node:assert/strict";
import { contactNamesOf, toSnapshotMessages, type StoredMessage } from "./photo";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const at = (second: number) => new Date(Date.UTC(2026, 11, 7, 12, 0, second));
const row = (id: string, author: string, body: string | null, extra: Partial<StoredMessage> = {}): StoredMessage =>
  ({ id, author, isPrivate: false, body, sentAt: at(0), createdAt: at(0), ...extra });

test("cada autor guardado tiene su autor de la foto; uno que no se conoce queda como desconocido", () => {
  const out = toSnapshotMessages([row("a", "CUSTOMER", "hola"), row("b", "BOT", "menú"), row("c", "OPERATOR", "buen día"), row("d", "OTRO", "?")]);
  assert.deepEqual(out.map((m) => m.author), ["customer", "bot", "operator", "unknown"]);
});

test("una nota interna sigue siendo una nota interna, y un mensaje sin texto sigue sin texto", () => {
  const [note, empty] = toSnapshotMessages([row("a", "OPERATOR", "nota inventada", { isPrivate: true }), row("b", "CUSTOMER", null)]);
  assert.equal(note.isInternalNote, true);
  assert.equal(empty.isInternalNote, false);
  assert.equal(empty.text, null);
});

test("van en el orden en que se mandaron; a igual hora, en el que se guardaron, y a igual hora, por id", () => {
  const out = toSnapshotMessages([
    row("z", "CUSTOMER", "tercero", { sentAt: at(5), createdAt: at(9) }),
    row("b", "CUSTOMER", "segundo-b", { sentAt: at(2), createdAt: at(3) }),
    row("a", "CUSTOMER", "segundo-a", { sentAt: at(2), createdAt: at(3) }),
    row("y", "CUSTOMER", "primero", { sentAt: at(2), createdAt: at(1) }),
  ]);
  assert.deepEqual(out.map((m) => m.text), ["primero", "segundo-a", "segundo-b", "tercero"]);
  assert.deepEqual(out.map((m) => m.at.getTime()), [at(2), at(2), at(2), at(5)].map((d) => d.getTime()));
});

test("no cambia la lista que recibe", () => {
  const rows = [row("b", "CUSTOMER", "dos", { sentAt: at(2) }), row("a", "CUSTOMER", "uno", { sentAt: at(1) })];
  toSnapshotMessages(rows);
  assert.deepEqual(rows.map((r) => r.id), ["b", "a"]);
});

test("el nombre del contacto: el que tiene el canal, o ninguno", () => {
  assert.deepEqual(contactNamesOf("  Lunoria Brumazul "), ["Lunoria Brumazul"]);
  assert.deepEqual(contactNamesOf(""), []);
  assert.deepEqual(contactNamesOf("   "), []);
  assert.deepEqual(contactNamesOf(null), []);
  assert.deepEqual(contactNamesOf(undefined), []);
});

console.log(`\nleak-test/photo: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);

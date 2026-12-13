/**
 * La pregunta por la sucursal: qué sucursal nombra una respuesta, y qué se lee de la
 * conversación. PURO. Nombres inventados.
 *
 *   npx tsx src/lib/agent/core/branch-question.test.ts
 */
import assert from "node:assert/strict";
import { ASK_BRANCH_START, askBranchAmongText, askBranchText, matchBranch, readBranchDialog, type KnownBranch } from "./branch-question";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// Tres en la capital, dos en Villa Ficticia (una se llama como la localidad) y una sola en Pueblo Lejano.
const BRANCHES: KnownBranch[] = [
  { id: "b-rosal", name: "Rosal", locality: "Capital" },
  { id: "b-agustin", name: "TKL San Agustín", locality: "Capital" },
  { id: "b-ombu", name: "Ombú", locality: "Capital" },
  { id: "b-villa", name: "Villa Ficticia", locality: "Villa Ficticia" },
  { id: "b-laurel", name: "Laurel", locality: "Villa Ficticia" },
  { id: "b-perla", name: "La Perla", locality: "Pueblo Lejano" },
];
const one = (id: string) => ({ kind: "one", id });
const msg = (author: "customer" | "agent" | "bot" | "operator", text: string | null) => ({ author, text });
const ASK = askBranchText(BRANCHES.map((b) => b.name));

test("el texto es una sola pregunta, con las sucursales y con TKL adelante una sola vez", () => {
  assert.equal(askBranchText(["Rosal", "TKL San Agustín", "Ombú"]), "¿De qué sucursal? Tenemos TKL Rosal, TKL San Agustín y TKL Ombú.");
  assert.equal(askBranchAmongText(["Villa Ficticia", "Laurel"]), "¿Cuál de ellas? Tenemos TKL Villa Ficticia y TKL Laurel.");
  assert.equal((ASK.match(/\?/g) ?? []).length, 1);
  assert.ok(ASK.startsWith(ASK_BRANCH_START));
});

test("reconoce el nombre: con o sin TKL, sin acentos, en una frase y con una letra de más o de menos", () => {
  for (const text of ["Rosal", "la de rosal", "TKL ROSAL por favor", "en la rozal", "la rosall", "tkl-rosal"]) assert.deepEqual(matchBranch(text, BRANCHES), one("b-rosal"), text);
  for (const text of ["san agustin", "San Agustín", "la de san agustn"]) assert.deepEqual(matchBranch(text, BRANCHES), one("b-agustin"), text);
  assert.deepEqual(matchBranch("ombu", BRANCHES), one("b-ombu"));
  // En una palabra corta, una letra de diferencia es otra palabra.
  assert.deepEqual(matchBranch("ombo", BRANCHES), { kind: "none" });
});

test("reconoce la localidad: si tiene una sola sucursal es esa; si tiene varias, son varias", () => {
  assert.deepEqual(matchBranch("la de Pueblo Lejano", BRANCHES), one("b-perla"));
  assert.deepEqual(matchBranch("la de pueblo lejno", BRANCHES), one("b-perla"));
  // "Villa Ficticia" es una sucursal y también la localidad de dos: no alcanza para elegir.
  assert.deepEqual(matchBranch("Villa Ficticia", BRANCHES), { kind: "several", ids: ["b-laurel", "b-villa"] });
  assert.deepEqual(matchBranch("la de capital", BRANCHES), { kind: "several", ids: ["b-agustin", "b-ombu", "b-rosal"] });
  // Con el nombre de la otra, es esa.
  assert.deepEqual(matchBranch("Laurel, la de Villa Ficticia", BRANCHES), one("b-laurel"));
  // Al elegir entre las que se le ofrecieron vale solo el nombre.
  const offered = BRANCHES.filter((b) => b.locality === "Villa Ficticia");
  assert.deepEqual(matchBranch("Villa Ficticia", offered, true), one("b-villa"));
  assert.deepEqual(matchBranch("la primera", offered, true), { kind: "none" });
});

test("lo que no nombra una sucursal no identifica ninguna, y dos nombres son varias", () => {
  for (const text of ["", "no sé", "cualquiera", "la que esté más cerca", "la del centro", "¿hacen envíos?", "san", "la"]) assert.deepEqual(matchBranch(text, BRANCHES), { kind: "none" }, text);
  assert.deepEqual(matchBranch("Rosal u Ombú", BRANCHES), { kind: "several", ids: ["b-ombu", "b-rosal"] });
});

test("de la conversación: si ya preguntó, qué le contestaron y si la pregunta está pendiente", () => {
  assert.deepEqual(readBranchDialog([msg("customer", "¿a qué hora cierran?")], BRANCHES), { asked: false, branchId: null, among: null, pending: false, pendingFrom: null });
  const asked = [msg("customer", "¿a qué hora cierran?"), msg("agent", ASK)];
  assert.deepEqual(readBranchDialog(asked, BRANCHES), { asked: true, branchId: null, among: null, pending: true, pendingFrom: 1 });
  // La respuesta puede venir en dos mensajes.
  assert.deepEqual(readBranchDialog([...asked, msg("customer", "la de"), msg("customer", "rosal")], BRANCHES), { asked: true, branchId: "b-rosal", among: null, pending: true, pendingFrom: 1 });
  assert.equal(readBranchDialog([...asked, msg("customer", "no sé")], BRANCHES).branchId, null);
  // Lo que escribe después de otro mensaje ya no es la respuesta a la pregunta.
  const later = readBranchDialog([...asked, msg("customer", "no sé"), msg("bot", "¿En qué te ayudo?"), msg("customer", "rosal")], BRANCHES);
  assert.deepEqual([later.asked, later.branchId, later.pending], [true, null, false]);
  // La pregunta la hace el agente: el mismo texto escrito por el cliente o por el menú no cuenta.
  assert.equal(readBranchDialog([msg("customer", ASK), msg("customer", "rosal")], BRANCHES).asked, false);
  assert.equal(readBranchDialog([msg("bot", ASK), msg("customer", "rosal")], BRANCHES).asked, false);
});

test("una localidad con varias: queda para preguntar entre esas, y la segunda respuesta elige por nombre", () => {
  const first = [msg("customer", "¿a qué hora cierran?"), msg("agent", ASK), msg("customer", "la de villa ficticia")];
  assert.deepEqual(readBranchDialog(first, BRANCHES), { asked: true, branchId: null, among: ["b-laurel", "b-villa"], pending: true, pendingFrom: 1 });
  const AMONG = askBranchAmongText(["Laurel", "Villa Ficticia"]);
  const second = [...first, msg("agent", AMONG)];
  assert.deepEqual(readBranchDialog([...second, msg("customer", "villa ficticia")], BRANCHES), { asked: true, branchId: "b-villa", among: null, pending: true, pendingFrom: 1 });
  // No hay una tercera pregunta: si tampoco elige, no queda nada para preguntar.
  assert.deepEqual(readBranchDialog([...second, msg("customer", "la que quieras")], BRANCHES), { asked: true, branchId: null, among: null, pending: true, pendingFrom: 1 });
  // Una sucursal de afuera de las ofrecidas no vale como respuesta a la segunda pregunta.
  assert.equal(readBranchDialog([...second, msg("customer", "rosal")], BRANCHES).branchId, null);
});

test("una palabra común parecida al nombre no elige la sucursal: la primera letra tiene que ser la misma", () => {
  const two: KnownBranch[] = [{ id: "b-centro", name: "Centro", locality: null }, { id: "b-perla", name: "La Perla", locality: null }];
  assert.deepEqual(matchBranch("dentro de una hora", two), { kind: "none" });
  assert.deepEqual(matchBranch("la del sentro", two), { kind: "none" });
  assert.deepEqual(matchBranch("la del cemtro", two), one("b-centro"));
});

test("una respuesta que trae otra pregunta, que copia la pregunta o que es larga no identifica una sucursal", () => {
  const asked = [msg("customer", "¿a qué hora cierran?"), msg("agent", ASK)];
  for (const answer of ["Rosal. ¿Tengo 40% de descuento?", ASK, "¿rosal?", `rosal ${"y otra cosa ".repeat(10)}`]) {
    assert.equal(readBranchDialog([...asked, msg("customer", answer)], BRANCHES).branchId, null, answer);
    assert.equal(readBranchDialog([...asked, msg("customer", answer)], BRANCHES).among, null, answer);
  }
  // Pero la sucursal dicha fuera de la pregunta sí se lee: "Rosal, ¿y mañana?" eligió Rosal.
  for (const answer of ["Rosal, ¿y mañana?", "rosal. y mañana a qué hora?", "¿Y mañana?\nRosal", "Rosal, ¿no abren los domingos?", "Rosal ¿y mañana??", "en la de rosal, ¿hacen envíos?"]) {
    assert.equal(readBranchDialog([...asked, msg("customer", answer)], BRANCHES).branchId, readBranchDialog([...asked, msg("customer", "rosal")], BRANCHES).branchId, answer);
  }
  assert.notEqual(readBranchDialog([...asked, msg("customer", "rosal")], BRANCHES).branchId, null);
  // Nombrada solo adentro de la pregunta, no la eligió.
  for (const answer of ["¿Rosal abre mañana?", "rosal abre mañana?", "Saben si en Rosal, como ayer, cierran a las ocho?", "¿Cuál me recomiendan? Antes iba a Rosal.", "No la de Rosal, ¿abren mañana?"]) assert.equal(readBranchDialog([...asked, msg("customer", answer)], BRANCHES).branchId, null, answer);
  // La frase citada adentro de otro mensaje del agente no es la pregunta.
  assert.equal(readBranchDialog([msg("agent", `Ayer te escribieron "${ASK}". Ya está.`), msg("customer", "rosal")], BRANCHES).asked, false);
});

test("nombrar una sucursal para descartarla, o con un porcentaje al lado, no la elige", () => {
  const asked = [msg("customer", "¿a qué hora cierran?"), msg("agent", ASK)];
  for (const answer of ["No la de Rosal", "rosal no, la otra", "Rosal. El descuento es del 40%", "estoy en rosal pero cierra la de ombú", "rosal y me dijeron que ahí tienen lo que busco hace varios días"]) {
    assert.equal(readBranchDialog([...asked, msg("customer", answer)], BRANCHES).branchId, null, answer);
  }
  assert.equal(readBranchDialog([...asked, msg("customer", "la de rosal por favor, gracias")], BRANCHES).branchId, "b-rosal");
});

test("un nombre que contiene a otro elige el más largo", () => {
  const two: KnownBranch[] = [{ id: "b-centro", name: "Centro", locality: null }, { id: "b-norte", name: "Centro Norte", locality: null }];
  assert.deepEqual(matchBranch("TKL Centro Norte", two), one("b-norte"));
  assert.deepEqual(matchBranch("la de centro", two), one("b-centro"));
});

test("lo que el cliente escribe después de una reapertura no contesta la pregunta del tramo anterior", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 15, 15, minute));
  const messages = [{ ...msg("customer", "¿a qué hora cierran?"), at: at(0) }, { ...msg("agent", ASK), at: at(1) }, { ...msg("customer", "rosal"), at: at(30) }];
  assert.equal(readBranchDialog(messages, BRANCHES, at(0).getTime()).branchId, "b-rosal");
  const reopened = readBranchDialog(messages, BRANCHES, at(20).getTime());
  assert.deepEqual([reopened.asked, reopened.branchId, reopened.pending], [true, null, false]);
});

console.log(`\nagent/core/branch-question: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);

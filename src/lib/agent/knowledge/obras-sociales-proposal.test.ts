/**
 * Propuesta de obras sociales por sucursal desde las ventas. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/knowledge/obras-sociales-proposal.test.ts
 */
import assert from "node:assert/strict";
import { buildSiafProposal, type SalesDay, type SiafProposalRow } from "./obras-sociales-proposal";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const A = "suc-inventada-a", B = "suc-inventada-b";
const BRANCHES = [{ id: A, name: "Sucursal Inventada A" }, { id: B, name: "Sucursal Inventada B" }];

type Os = { codigo?: unknown; nombre?: unknown; ventas_bruto?: unknown; tickets?: unknown };
const os = (codigo: string, nombre: string, ventas_bruto = 1000, tickets = 10): Os => ({ codigo, nombre, ventas_bruto, tickets });
const day = (branchId: string, d: string, ...obrasSociales: Os[]): SalesDay => ({ branchId, day: d, obrasSociales });

const find = (rows: SiafProposalRow[], branchId: string, codigo: string, nombre?: string) =>
  rows.find((r) => r.branchId === branchId && r.codigo === codigo && (nombre === undefined || r.nombre === nombre));

test("una fila por sucursal, código y nombre, con tickets, días con venta y último día", () => {
  const p = buildSiafProposal([
    day(A, "2026-11-01", os("001", "ALFA", 500, 4)),
    day(A, "2026-11-03", os("001", "ALFA", 700, 6)),
    day(A, "2026-11-02", os("001", "ALFA", -200, 1)),
    day(B, "2026-11-05", os("001", "ALFA", 100, 5)),
  ], BRANCHES);
  assert.equal(p.principales.length + p.resto.length, 2);
  const a = find(p.principales, A, "001")!;
  assert.deepEqual({ tickets: a.tickets, diasConVenta: a.diasConVenta, ultimoDia: a.ultimoDia, seTrabaja: a.seTrabaja },
    { tickets: 11, diasConVenta: 2, ultimoDia: "2026-11-03", seTrabaja: true });
  assert.deepEqual(a.avisos, []);
});

test("el mismo código con dos nombres en una sucursal son dos filas, y se avisa", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("001", "ALFA"), os("001", "ALFA PLAN DOS")), day(A, "2026-11-02", os("001", "ALFA"), os("001", "ALFA PLAN DOS")), day(B, "2026-11-01", os("001", "ALFA")), day(B, "2026-11-02", os("001", "ALFA"))], BRANCHES);
  const rows = [...p.principales, ...p.resto];
  assert.equal(rows.length, 3);
  assert.ok(find(rows, A, "001", "ALFA")!.avisos.some((x) => x.includes("otro nombre")));
  assert.ok(find(rows, A, "001", "ALFA PLAN DOS")!.avisos.some((x) => x.includes("otro nombre")));
  assert.deepEqual(find(rows, B, "001")!.avisos, []);
});

test("nombres que solo cambian en mayúsculas o acentos no se unen: quedan una al lado de la otra", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("001", "Ámbar"), os("009", "ZETA")), day(B, "2026-11-01", os("040", "AMBAR"))], BRANCHES);
  const rows = [...p.principales, ...p.resto];
  assert.equal(rows.length, 3);
  const names = p.principales.map((r) => r.nombre);
  assert.equal(Math.abs(names.indexOf("Ámbar") - names.indexOf("AMBAR")), 1);
});

test("sin ningún día con venta positiva: \"se trabaja\" queda vacío", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("001", "ALFA", 0, 2)), day(A, "2026-11-02", os("001", "ALFA", -300, 1))], BRANCHES);
  const r = [...p.principales, ...p.resto][0];
  assert.equal(r.seTrabaja, null);
  assert.ok(r.avisos.includes("sin ningún día con venta positiva"));
});

test("avisos de un solo día con venta y de menos de 3 tickets, que no cambian \"se trabaja\"", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("001", "ALFA", 100, 2))], BRANCHES);
  const r = [...p.principales, ...p.resto][0];
  assert.equal(r.seTrabaja, true);
  assert.deepEqual(r.avisos, ["un solo día con venta", "menos de 3 tickets"]);
});

test("\"Particular\" no es una obra social: no entra", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("000", "PARTICULAR", 9000, 500), os("000", "Particular"), os("001", "ALFA"))], BRANCHES);
  const rows = [...p.principales, ...p.resto];
  assert.deepEqual(rows.map((r) => r.nombre), ["ALFA"]);
  assert.equal(p.codigosTotales, 1);
});

test("un nombre cortado por una coma va primero, marcado, sin importes y sin \"se trabaja\"", () => {
  // Así queda guardada una fila cuyo nombre tenía una coma: empieza con comillas y los importes están corridos.
  const p = buildSiafProposal([
    day(A, "2026-11-01", os("001", "ALFA", 1000, 1000), { codigo: "077", nombre: "\"GAMA", ventas_bruto: 0, tickets: 4321 }),
    day(A, "2026-11-02", os("001", "ALFA", 1000, 1000), { codigo: "077", nombre: "\"GAMA", ventas_bruto: 0, tickets: 1234 }),
  ], BRANCHES);
  const r = find(p.principales, A, "077")!;
  assert.equal(r.nombre, "");
  assert.equal(r.seTrabaja, null);
  assert.equal(r.tickets, null);
  assert.deepEqual(r.avisos, ["nombre incompleto, empieza con \"GAMA\": escribir el nombre completo"]);
  // Sus tickets no cuentan para decidir qué códigos van primero.
  assert.equal(p.codigosTotales, 1);
});

test("van primero los códigos que juntan el 95% de los tickets; el resto, aparte", () => {
  const days = [
    day(A, "2026-11-01", os("001", "ALFA", 100, 600), os("002", "BETA", 100, 300), os("003", "GAMA", 100, 60), os("004", "DELTA", 100, 30), os("005", "EPSILON", 100, 10)),
    day(B, "2026-11-01", os("005", "EPSILON SUR", 100, 5)),
  ];
  const p = buildSiafProposal(days, BRANCHES);
  // 600 + 300 + 60 = 960 de 1005 (95,5%): alcanzan tres códigos.
  assert.deepEqual([...new Set(p.principales.map((r) => r.codigo))].sort(), ["001", "002", "003"]);
  assert.deepEqual(p.resto.map((r) => `${r.branchId}/${r.codigo}`).sort(), [`${A}/004`, `${A}/005`, `${B}/005`]);
  assert.equal(p.codigosPrincipales, 3);
  assert.equal(p.codigosTotales, 5);
});

test("con los mismos tickets, el orden de los códigos no depende del orden de los días", () => {
  const days = [day(A, "2026-11-01", os("003", "GAMA", 100, 50), os("002", "BETA", 100, 50), os("001", "ALFA", 100, 50), os("004", "DELTA", 100, 1))];
  const one = buildSiafProposal(days, BRANCHES);
  const two = buildSiafProposal([{ ...days[0], obrasSociales: [...(days[0].obrasSociales as Os[])].reverse() }], BRANCHES);
  assert.deepEqual(one, two);
});

test("un nombre o un código con forma de dato personal, o demasiado largo, no se escribe en la propuesta", () => {
  const p = buildSiafProposal([day(A, "2026-11-01",
    os("002", "BETA 5550000000"), os("003", "x".repeat(121)), os("5550000000", "GAMA"), { codigo: "077", nombre: "\"DELTA 5550000000", ventas_bruto: 0, tickets: 1 },
  )], BRANCHES);
  const rows = [...p.principales, ...p.resto];
  assert.equal(rows.length, 4);
  const text = JSON.stringify(rows);
  assert.equal(text.includes("5550000000"), false);
  assert.equal(text.includes("xxxxxxxx"), false);
  assert.ok(find(rows, A, "002")!.nombre === "" && find(rows, A, "002")!.avisos.some((x) => x.startsWith("el nombre no se muestra")));
  assert.ok(find(rows, A, "003")!.nombre === "" && find(rows, A, "003")!.avisos.some((x) => x.startsWith("el nombre no se muestra")));
  assert.ok(find(rows, A, "", "GAMA")!.avisos.some((x) => x.startsWith("el código no se muestra")));
  assert.deepEqual(find(rows, A, "077")!.avisos, ["nombre incompleto: escribir el nombre completo"]);
});

test("un código que la carga rechazaría se muestra y se avisa", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("0/1", "ALFA"))], BRANCHES);
  const r = [...p.principales, ...p.resto][0];
  assert.equal(r.codigo, "0/1");
  assert.ok(r.avisos.includes("la carga va a rechazar este código tal como está"));
});

test("un nombre cortado que empieza con \"Particular\" no se descarta", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("001", "ALFA"), { codigo: "000", nombre: "\"PARTICULAR", ventas_bruto: 0, tickets: 9 })], BRANCHES);
  assert.ok(find(p.principales, A, "000"));
});

test("dos filas del mismo día cuentan un solo día con venta", () => {
  const p = buildSiafProposal([day(A, "2026-11-01", os("001", "ALFA", 500, 4), os("001", "ALFA", 300, 4)), day(A, "2026-11-02", os("001", "ALFA", 500, 1), os("001", "ALFA", -500, 1))], BRANCHES);
  const r = [...p.principales, ...p.resto][0];
  assert.deepEqual({ diasConVenta: r.diasConVenta, tickets: r.tickets }, { diasConVenta: 1, tickets: 10 });
  assert.ok(r.avisos.includes("un solo día con venta"));
});

test("lo que no se puede leer se cuenta y no rompe", () => {
  const p = buildSiafProposal([
    { branchId: A, day: "2026-11-01", obrasSociales: null },
    { branchId: A, day: "2026-11-01", obrasSociales: "texto" },
    day(A, "2026-11-02", { codigo: "", nombre: "ALFA" }, { codigo: "001" }, { codigo: "002", nombre: "\"" }, 7 as unknown as Os, os("003", "GAMA", "mil" as unknown as number, "dos" as unknown as number), { codigo: 12, nombre: "DOCE", ventas_bruto: 5, tickets: 3 }),
    day("suc-que-no-esta", "2026-11-02", os("001", "ALFA")),
  ], BRANCHES);
  const rows = [...p.principales, ...p.resto];
  assert.equal(p.filasIlegibles, 5);
  assert.deepEqual(rows.map((r) => r.codigo).sort(), ["003", "12"]);
  const gama = find(rows, A, "003")!;
  assert.deepEqual({ tickets: gama.tickets, diasConVenta: gama.diasConVenta, seTrabaja: gama.seTrabaja }, { tickets: 0, diasConVenta: 0, seTrabaja: null });
});

test("sin ventas, la propuesta está vacía", () => {
  assert.deepEqual(buildSiafProposal([], BRANCHES), { principales: [], resto: [], filasIlegibles: 0, codigosPrincipales: 0, codigosTotales: 0 });
});

console.log(`\nobras-sociales-proposal: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);

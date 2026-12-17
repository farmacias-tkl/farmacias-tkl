/**
 * Documento de conocimiento del agente: esquema, claves, huella y vigencias. PURO.
 * Todos los datos son inventados (ver fixture.ts).
 *
 *   npx tsx src/lib/agent/knowledge/schema.test.ts
 */
import assert from "node:assert/strict";
import {
  FIELD_DESTINATIONS, KNOWLEDGE_SCHEMA_VERSION, PROGRAM_ID_PREFIX, SECTION_NAMES,
  activePromotions, arDayISO, branchCoverage, dispatchBranchIds, buildDocument, contentHash, contentOf, diffContent, entryKey,
  fieldsWithDestination, insurerKind, normalizeName, parseKnowledgeContent, parseKnowledgeDocument, programNames, weekHoursOf,
  type KnowledgeContent,
} from "./schema";
import { BRANCH_A, BRANCH_B, BRANCH_DEPOSITO, sampleContent } from "./fixture";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const errorsOf = (c: unknown): string[] => {
  const r = parseKnowledgeContent(c);
  return r.ok ? [] : r.errors;
};
const change = (fn: (c: KnowledgeContent) => void): KnowledgeContent => { const c = sampleContent(); fn(c); return c; };
const at = (s: string) => new Date(`${s}:00.000-03:00`);

// ---- Esquema ----

test("el conocimiento de prueba es válido", () => {
  assert.deepEqual(errorsOf(sampleContent()), []);
});

test("una sección que falta o una de más es un error", () => {
  const missing = sampleContent() as Partial<KnowledgeContent>;
  delete missing.promociones;
  assert.ok(errorsOf(missing).length > 0);
  assert.ok(errorsOf({ ...sampleContent(), telefonos: [] }).length > 0);
});

test("un campo desconocido en una fila es un error", () => {
  const c = sampleContent() as unknown as { obrasSociales: Array<Record<string, unknown>> };
  c.obrasSociales[0].telefono = "inventado";
  assert.ok(errorsOf(c).length > 0);
});

test("los errores dicen dónde, y nunca repiten el valor cargado", () => {
  const SECRET = "valor-que-no-debe-salir";
  const errs = [
    ...errorsOf(change((c) => { (c.obrasSociales[0] as { estado: string }).estado = SECRET; })),
    ...errorsOf(change((c) => { c.promociones[0].desde = SECRET; })),
    ...errorsOf({ ...sampleContent(), [SECRET]: [] }),
    ...errorsOf(change((c) => { c.obrasSocialesAlias.push({ obraSocialId: SECRET, alias: "Otro" }); })),
    ...errorsOf(change((c) => { c.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "ALFA salud" }); })),
  ];
  assert.ok(errs.length >= 5);
  assert.equal(errs.join("\n").includes(SECRET), false);
  assert.equal(errs.join("\n").toLowerCase().includes("alfa salud"), false);
  assert.ok(errs.some((e) => e.startsWith("obrasSociales.0.estado")));
});

test("clave repetida dentro de una sección", () => {
  assert.ok(errorsOf(change((c) => { c.obrasSociales.push({ ...c.obrasSociales[0] }); })).some((e) => e.includes("clave repetida")));
  assert.ok(errorsOf(change((c) => { c.promociones.push({ ...c.promociones[0] }); })).some((e) => e.includes("clave repetida")));
});

test("horario: hora mal escrita, cierre antes de abrir y franjas que se pisan", () => {
  assert.ok(errorsOf(change((c) => { c.horarios[0].franjas = [{ from: "8:00", to: "20:00" }]; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.horarios[0].franjas = [{ from: "20:00", to: "08:00" }]; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.horarios[0].franjas = [{ from: "08:00", to: "13:00" }, { from: "12:00", to: "20:00" }]; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.horarios[0].dia = 8; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.horarios[1].dia = 1; })).some((e) => e.includes("clave repetida")));
});

test("horario: abierto las 24 horas y día sin dato son válidos", () => {
  const c = change((x) => { x.horarios[0].franjas = [{ from: "00:00", to: "24:00" }]; x.horarios.splice(1, 1); });
  assert.deepEqual(errorsOf(c), []);
  const week = weekHoursOf(c, BRANCH_A);
  assert.deepEqual(week[1], [{ from: "00:00", to: "24:00" }]);
  assert.equal(week[2], null);
  assert.deepEqual(week[7], []);
});

test("cambiar el horario de un día no cambia la versión de carga de los otros seis", () => {
  const v1 = buildDocument(sampleContent(), null, 1);
  const v2 = buildDocument(change((c) => { c.horarios[0].franjas = [{ from: "10:00", to: "18:00" }]; }), v1, 2);
  const changed = v2.sections.horarios.filter((e) => e.since === 2).map((e) => e.key);
  assert.deepEqual(changed, [`horarios/${BRANCH_A}/1`]);
  assert.equal(v2.sections.horarios.length, 13);
});

test("fecha inválida, y promoción con 'desde' posterior a 'hasta'", () => {
  assert.ok(errorsOf(change((c) => { c.feriados[0].fecha = "2026-02-30"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.promociones[0].desde = "2026-12-31"; c.promociones[0].hasta = "2026-12-01"; })).some((e) => e.includes("desde")));
});

test("una sucursal usada en otra sección tiene que estar en la de sucursales", () => {
  assert.ok(errorsOf(change((c) => { c.horarios[0].branchId = "suc-que-no-esta"; })).some((e) => e.includes("sucursal")));
  assert.ok(errorsOf(change((c) => { c.retiro[0].branchId = "suc-que-no-esta"; })).some((e) => e.includes("sucursal")));
});

test("una obra social nombrada en alias, SIAF o carga manual tiene que existir", () => {
  assert.ok(errorsOf(change((c) => { c.obrasSocialesAlias[0].obraSocialId = "os-nada"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.obrasSocialesSiaf[0].obraSocialId = "os-nada"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.obrasSocialesManual[0].obraSocialId = "os-nada"; })).length > 0);
});

test("obra social o programa de laboratorio: la columna 'tipo', y si falta, el prefijo del identificador", () => {
  assert.equal(PROGRAM_ID_PREFIX, "prog-");
  assert.equal(insurerKind({ id: "os-alfa" }), "obra_social");
  assert.equal(insurerKind({ id: "prog-gamma" }), "programa");
  assert.equal(insurerKind({ id: "PROG-Gamma" }), "programa");
  assert.equal(insurerKind({ id: "programa-x" }), "obra_social");
  assert.equal(insurerKind({ id: "lab-gamma", tipo: "programa" }), "programa");
  assert.equal(insurerKind({ id: "prog-gamma", tipo: "obra_social" }), "obra_social");
  // El campo es opcional (una versión guardada antes de la columna sigue siendo válida) y cerrado.
  assert.deepEqual(errorsOf(change((c) => { c.obrasSociales[0].tipo = "programa"; })), []);
  assert.ok(errorsOf(change((c) => { (c.obrasSociales[0] as { tipo?: string }).tipo = "bono"; })).length > 0);
});

test("un mismo nombre normalizado no puede apuntar a dos obras sociales", () => {
  // alias contra alias, alias contra nombre al cliente y nombre de SIAF contra alias.
  assert.ok(errorsOf(change((c) => { c.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "alfa  SALUD." }); })).length > 0);
  assert.ok(errorsOf(change((c) => { c.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "obra social alfa" }); })).length > 0);
  assert.ok(errorsOf(change((c) => { c.obrasSocialesSiaf.push({ branchId: BRANCH_B, codigoSiaf: "099", nombreSiaf: "Alfa Salud", obraSocialId: "os-beta", seTrabaja: true }); })).length > 0);
});

test("un programa no puede reconocerse con el mismo texto que una obra social: sin lo que va entre paréntesis, ni por un alias", () => {
  const program = (nombre: string, alias?: string) => change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre, tipo: "programa", estado: "se_trabaja", nota: null });
    if (alias) c.obrasSocialesAlias.push({ obraSocialId: "prog-delta", alias });
  });
  // El nombre del programa, sin el paréntesis, es un alias de una obra social ("Alfa Salud" es de os-alfa).
  assert.ok(errorsOf(program("Alfa Salud (Laboratorio Zeta)")).some((e) => e.includes("obrasSociales.") && e.includes("otra obra social")));
  // Un alias del programa, sin el paréntesis, es el nombre de una obra social.
  assert.ok(errorsOf(program("Programa Delta", "Obra Social Alfa (bono)")).length > 0);
  // Al revés: el alias de una obra social coincide con el nombre del programa sin el paréntesis.
  assert.ok(errorsOf(change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre: "Programa Delta (Laboratorio Zeta)", tipo: "programa", estado: "se_trabaja", nota: null });
    c.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "programa delta" });
  })).length > 0);
  // Y con "bono" en singular o en plural, que el programa reconoce igual.
  assert.ok(errorsOf(change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre: "Bonos Delta", tipo: "programa", estado: "se_trabaja", nota: null });
    c.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "Bono Delta" });
  })).length > 0);
  // Dos programas tampoco pueden compartir el nombre sin el paréntesis.
  assert.ok(errorsOf(change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre: "Programa Delta (Laboratorio Zeta)", tipo: "programa", estado: "se_trabaja", nota: null },
      { id: "prog-delta-2", nombre: "Programa Delta (Laboratorio Kappa)", tipo: "programa", estado: "se_trabaja", nota: null });
  })).length > 0);
  // Sin coincidencia, la planilla pasa: con paréntesis, con alias y por el prefijo del identificador.
  assert.deepEqual(errorsOf(program("Programa Delta (Laboratorio Zeta)", "Bono Delta Plus")), []);
  assert.deepEqual(errorsOf(change((c) => { c.obrasSociales.push({ id: "prog-omega", nombre: "Bonos Omega", estado: "se_trabaja", nota: null }); })), []);
  // Una obra social con paréntesis sigue como antes: la regla es de los programas.
  assert.deepEqual(errorsOf(change((c) => { c.obrasSociales.push({ id: "os-nueva", nombre: "Mutual Inventada (plan uno)", tipo: "obra_social", estado: "se_trabaja", nota: null }); })), []);
});

test("la regla de los programas es de la importación: una versión ya guardada con un choque se sigue leyendo, para poder corregirla", () => {
  const clash = change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre: "Bono Delta (Laboratorio Zeta)", tipo: "programa", estado: "se_trabaja", nota: null });
    c.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "bonos de descuentos delta" });
  });
  assert.ok(errorsOf(clash).length > 0);
  const stored = parseKnowledgeContent(clash, { stored: true });
  assert.ok(stored.ok);
  // Un documento guardado con ese contenido se lee. Las otras reglas siguen valiendo al leer.
  assert.ok(parseKnowledgeDocument(JSON.parse(JSON.stringify(buildDocument(stored.content, null, 1))), 1).ok);
  const broken = change((c) => { c.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "alfa  SALUD." }); });
  assert.equal(parseKnowledgeContent(broken, { stored: true }).ok, false);
});

test("programas: el nombre de una palabra choca también solo, los paréntesis anidados se sacan enteros, y un nombre que queda vacío no se acepta", () => {
  // "Delta (Laboratorio Zeta)" se reconoce como "bono Delta"; una obra social con el alias "Delta" se confundiría igual.
  assert.ok(errorsOf(change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre: "Delta (Laboratorio Zeta)", tipo: "programa", estado: "se_trabaja", nota: null });
    c.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "Delta" });
  })).length > 0);
  assert.deepEqual(programNames("Programa Delta (Zeta (sur) norte)"), programNames("Programa Delta"));
  assert.ok(errorsOf(change((c) => {
    c.obrasSociales.push({ id: "prog-delta", nombre: "Programa Delta (Zeta (sur) norte)", tipo: "programa", estado: "se_trabaja", nota: null });
    c.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "Programa Delta" });
  })).length > 0);
  assert.ok(errorsOf(change((c) => { c.obrasSociales.push({ id: "prog-delta", nombre: "(Delta)", tipo: "programa", estado: "se_trabaja", nota: null }); }))
    .some((e) => e.includes("paréntesis")));
});

test("el mismo nombre para la misma obra social no es una colisión", () => {
  assert.deepEqual(errorsOf(change((c) => { c.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "O.S. Alfa" }); })), []);
});

test("SIAF y carga manual no pueden contradecirse en 'se trabaja' para la misma sucursal y obra social", () => {
  assert.ok(errorsOf(change((c) => { c.obrasSocialesManual.push({ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }); })).some((e) => e.includes("se trabaja")));
  assert.ok(errorsOf(change((c) => { c.obrasSocialesSiaf.push({ branchId: BRANCH_A, codigoSiaf: "050", nombreSiaf: "ALFA BIS", obraSocialId: "os-alfa", seTrabaja: false }); })).some((e) => e.includes("se trabaja")));
});

test("una sucursal que atiende público tiene que decir si tiene las promociones", () => {
  assert.ok(errorsOf(change((c) => { c.promocionesPorSucursal.pop(); })).some((e) => e.includes("promocionesPorSucursal")));
});

test("una sucursal sin promociones necesita el texto que lo explica", () => {
  assert.ok(errorsOf(change((c) => { c.promocionesPorSucursal[1].texto = null; })).length > 0);
});

test("envíos: solo la información general lleva texto; las demás reglas, un valor de uso interno", () => {
  const rule = (regla: string) => (c: KnowledgeContent) => c.envios.find((e) => e.regla === regla)!;
  assert.ok(errorsOf(change((c) => { rule("tarifa1_limite_km")(c).texto = "Texto inventado en una fila de tarifa"; })).some((e) => e.startsWith("envios.") && e.includes("texto")));
  assert.ok(errorsOf(change((c) => { rule("tarifa1_importe")(c).valor = "mil pesos"; })).length > 0);
  assert.ok(errorsOf(change((c) => { rule("tarifa1_importe")(c).valor = null; })).length > 0);
  assert.ok(errorsOf(change((c) => { rule("informacion_general")(c).valor = "1000"; })).length > 0);
  assert.ok(errorsOf(change((c) => { rule("informacion_general")(c).texto = null; })).length > 0);
  assert.ok(errorsOf(change((c) => { rule("punto_de_salida")(c).valor = "suc-que-no-esta"; })).some((e) => e.includes("sucursal")));
  // Sucursales de despacho: ids de sucursales cargadas que atienden público, sin repetir.
  assert.deepEqual(dispatchBranchIds(sampleContent()), [BRANCH_A, BRANCH_B]);
  assert.deepEqual(dispatchBranchIds(change((c) => { c.envios = c.envios.filter((e) => e.regla !== "sucursales_de_despacho"); })), []);
  for (const valor of ["suc-que-no-esta", `${BRANCH_A}, ${BRANCH_A}`, `${BRANCH_A}; ${BRANCH_B}`, BRANCH_DEPOSITO]) {
    assert.ok(errorsOf(change((c) => { rule("sucursales_de_despacho")(c).valor = valor; })).some((e) => e.startsWith("envios.")), valor);
  }
  assert.ok(errorsOf(change((c) => { rule("sucursales_de_despacho")(c).texto = "Texto inventado"; })).some((e) => e.startsWith("envios.")));
  // Diez ids largos entran en el campo: lo que se rechaza es que no estén cargados, no el largo.
  const long = Array.from({ length: 10 }, (_, i) => `c${"x".repeat(23)}${i}`);
  const tooLong = errorsOf(change((c) => { rule("sucursales_de_despacho")(c).valor = long.join(", "); }));
  assert.ok(tooLong.length > 0 && tooLong.every((e) => e.includes("no está en la sección de sucursales")), tooLong.join(" | "));
});

test("tienda online: la dirección del sitio va en 'url' y no admite texto; los demás temas, al revés", () => {
  const site = (c: KnowledgeContent) => c.tiendaOnline.find((t) => t.tema === "direccion_del_sitio")!;
  assert.ok(errorsOf(change((c) => { site(c).texto = "Entrá a un sitio inventado"; })).length > 0);
  assert.ok(errorsOf(change((c) => { site(c).url = null; })).length > 0);
  assert.ok(errorsOf(change((c) => { site(c).url = "http://sin-https.example"; })).length > 0);
  for (const bad of ["https://999.999.999.999", "https://localhost", "https://usuario@sitio.example", "https://sitio.example/?q=1", "https://sitio.example:8443"]) {
    assert.ok(errorsOf(change((c) => { site(c).url = bad; })).length > 0, bad);
  }
  assert.ok(errorsOf(change((c) => { c.tiendaOnline[0].url = "https://otro.example"; })).length > 0);
});

test("tienda online: el WhatsApp y el correo de atención se guardan en su forma única y cada uno en su fila", () => {
  const row = (c: KnowledgeContent, tema: string) => c.tiendaOnline.find((t) => t.tema === tema)!;
  for (const bad of ["+54 9 11 5555-0100", "5491155550100", "+0491155550100", "+549115555", "+5491155550100000000", "+54911555501oo", ""]) {
    assert.ok(errorsOf(change((c) => { row(c, "whatsapp_de_atencion").whatsapp = bad; })).length > 0, bad);
  }
  for (const bad of ["Tienda@tienda-inventada.example", "tienda@localhost", "tienda@tienda-inventada..example", ".tienda@tienda-inventada.example", "tienda @tienda-inventada.example",
    "tienda@tienda-inventada.example ", "tienda@-inventada.example", `${"a".repeat(95)}@tienda-inventada.example`, "",
    // Dos puntos seguidos antes de la arroba, y un correo de más de 100 caracteres con cada parte de un largo válido.
    "tien..da@tienda-inventada.example", `tienda@${"inventada.".repeat(10)}example`]) {
    assert.ok(errorsOf(change((c) => { row(c, "correo_de_atencion").correo = bad; })).length > 0, bad);
  }
  // Cada dato en su fila: ni falta en la suya ni aparece en otra.
  assert.ok(errorsOf(change((c) => { row(c, "whatsapp_de_atencion").whatsapp = null; })).length > 0);
  assert.ok(errorsOf(change((c) => { row(c, "correo_de_atencion").correo = null; })).length > 0);
  assert.ok(errorsOf(change((c) => { row(c, "como_se_paga").whatsapp = "+5491155550100"; })).length > 0);
  assert.ok(errorsOf(change((c) => { row(c, "direccion_del_sitio").correo = "tienda@tienda-inventada.example"; })).length > 0);
  assert.ok(errorsOf(change((c) => { row(c, "whatsapp_de_atencion").correo = "tienda@tienda-inventada.example"; })).length > 0);
  assert.ok(errorsOf(change((c) => { row(c, "whatsapp_de_atencion").texto = "Escribinos"; })).length > 0);
  assert.ok(errorsOf(change((c) => { row(c, "correo_de_atencion").url = "https://tienda-inventada.example"; })).length > 0);
  // El horario de atención es de un contacto, va completo y en orden.
  assert.ok(errorsOf(change((c) => { row(c, "como_se_paga").atencion = { desde: 1, hasta: 5, abre: "09:00", cierra: "18:00" }; })).length > 0);
  assert.deepEqual(errorsOf(change((c) => { row(c, "correo_de_atencion").atencion = { desde: 1, hasta: 6, abre: "00:00", cierra: "24:00" }; })), []);
  assert.deepEqual(errorsOf(change((c) => { row(c, "whatsapp_de_atencion").atencion = null; })), []);
  for (const bad of [{ desde: 5, hasta: 1, abre: "09:00", cierra: "18:00" }, { desde: 0, hasta: 5, abre: "09:00", cierra: "18:00" }, { desde: 1, hasta: 8, abre: "09:00", cierra: "18:00" },
    { desde: 1, hasta: 5, abre: "18:00", cierra: "09:00" }, { desde: 1, hasta: 5, abre: "9:00", cierra: "18:00" }, { desde: 1, hasta: 5, abre: "09:00" }]) {
    assert.ok(errorsOf(change((c) => { row(c, "whatsapp_de_atencion").atencion = bad as never; })).length > 0, JSON.stringify(bad));
  }
  // Los errores no repiten el valor.
  const errors = errorsOf(change((c) => { row(c, "whatsapp_de_atencion").whatsapp = "+54 9 11 5555-0100"; row(c, "correo_de_atencion").correo = "Tienda@tienda-inventada.example"; }));
  assert.equal(errors.some((e) => /5555|tienda@|inventada/i.test(e)), false, errors.join(" | "));
});

test("caracteres de control y pares Unicode rotos se rechazan sin romper la validación", () => {
  assert.ok(errorsOf(change((c) => { c.obrasSociales[0].nota = "nota\u0000inventada"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.servicios[0].servicio = "servicio \ud800 roto"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.obrasSocialesSiaf[0].codigoSiaf = "\ud800"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.servicios[0].servicio = "Turno\u0085tarde"; })).length > 0);
  assert.ok(errorsOf(change((c) => { c.servicios[0].servicio = "Turno tarde\n"; })).length > 0);
  assert.deepEqual(errorsOf(change((c) => { c.servicios[0].servicio = "  Turno tarde  "; })), []);
  assert.deepEqual(errorsOf(change((c) => { c.obrasSociales[0].nota = "Nota con eñe, acentó y emoji 🙂"; })), []);
});

test("las claves no llevan texto de la planilla, y el contenido más largo que se acepta se puede volver a leer", () => {
  const long = "Ñ".repeat(120);
  const c = change((x) => {
    x.obrasSocialesSiaf[0] = { ...x.obrasSocialesSiaf[0], branchId: BRANCH_A, codigoSiaf: "Z".repeat(32), nombreSiaf: long };
    x.obrasSocialesAlias[0].alias = `${long.slice(0, 100)} alias`;
    x.servicios[0].servicio = long;
    x.mediosDePago[0].medio = long;
  });
  assert.deepEqual(errorsOf(c), []);
  const doc = buildDocument(c, null, 1);
  assert.ok(parseKnowledgeDocument(JSON.parse(JSON.stringify(doc)), 1).ok);
  const keys = SECTION_NAMES.flatMap((s) => doc.sections[s].map((e) => e.key));
  assert.ok(keys.every((k) => k.length <= 160));
  for (const k of keys) for (const leak of ["ALFA", "PRESION", "TARJETA", "NNNN", "Alfa", "os-alfa", "os-beta"]) assert.equal(k.includes(leak), false, k);
});

test("dos filas de SIAF que solo difieren en mayúsculas o signos son dos filas, no una clave repetida", () => {
  const c = change((x) => { x.obrasSocialesSiaf.push({ ...x.obrasSocialesSiaf[0], nombreSiaf: "o.s. alfa" }); });
  assert.deepEqual(errorsOf(c), []);
});

test("un documento que dice haberse cargado en una versión posterior a la suya se rechaza", () => {
  const doc = JSON.parse(JSON.stringify(buildDocument(sampleContent(), null, 1)));
  doc.sections.promociones[0].since = 123;
  assert.equal(parseKnowledgeDocument(doc, 1).ok, false);
  assert.equal(parseKnowledgeDocument(doc, 123).ok, true);
});

// ---- Destino de cada campo ----

test("cada campo de cada sección tiene un destino declarado, de una lista cerrada", () => {
  // El conocimiento de prueba, con lo que no trae: una obra social que pide token y las dos secciones del Call Center.
  const sample = sampleContent();
  const content = { ...sample,
    obrasSociales: sample.obrasSociales.map((o, i) => (i === 0 ? { ...o, pideToken: true as const } : o)),
    atencionCallCenter: [{ dia: 1, franjas: [{ from: "09:00", to: "19:00" }] }],
    horarioPedidos: [{ branchId: BRANCH_B, franjas: [{ from: "09:30", to: "18:00" }] }],
    aclaracionesProductos: [{ producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] }],
    servicios: [...sample.servicios, { branchId: BRANCH_B, servicio: "Toma de presión", disponible: false, diasHorarios: null, condiciones: null, sucursalAlternativa: BRANCH_A }],
    sucursales: sample.sucursales.map((s, i) => (i === 0 ? { ...s, nombreCliente: "Inventada A", barriosCercanos: ["Barrio Imaginario"], latitud: -34.6, longitud: -58.4 } : s)),
    zonasEnvio: [{ zona: "Capital", branchId: BRANCH_A, localidades: ["CABA"], limiteKm: "5", importeHasta: "6000", importeMas: "8000" }],
    enviosDiasEspeciales: [{ fecha: "2026-12-24", hasta: "14:00", sinEnvios: false }],
    beneficios: [{ beneficio: "Billetera Inventada", alias: [], obraSocialId: null, dias: [1], rubro: "medicamentos", noIncluye: [], porcentaje: "20", importe: null, minimo: null, unoPorCompra: false, valeEn: ["mostrador"], seSumaA: [], noSeSumaA: [], sucursales: [], desde: null, hasta: null }],
  } as unknown as Record<string, Array<Record<string, unknown>>>;
  assert.equal(parseKnowledgeContent(content).ok, true);
  for (const section of SECTION_NAMES) {
    const declared = Object.keys(FIELD_DESTINATIONS[section]).sort();
    const used = [...new Set(content[section].flatMap((row) => Object.keys(row)))].sort();
    assert.deepEqual(declared, used, section);
    for (const d of Object.values(FIELD_DESTINATIONS[section])) assert.ok(["modelo", "codigo", "personas"].includes(d), section);
  }
});

test("las notas, los alias, las obras sociales y las direcciones no van al modelo", () => {
  assert.equal(FIELD_DESTINATIONS.obrasSociales.nota, "personas");
  assert.deepEqual(fieldsWithDestination("obrasSociales", "modelo"), []);
  assert.deepEqual(fieldsWithDestination("obrasSocialesAlias", "modelo"), []);
  assert.deepEqual(fieldsWithDestination("obrasSocialesSiaf", "modelo"), []);
  assert.deepEqual(fieldsWithDestination("sucursales", "modelo"), []);
  assert.equal(FIELD_DESTINATIONS.promociones.equivaleA, "codigo");
  assert.equal(FIELD_DESTINATIONS.envios.valor, "codigo");
  assert.equal(FIELD_DESTINATIONS.tiendaOnline.url, "codigo");
  // El contacto de la tienda lo inserta el código: nunca va al modelo.
  assert.deepEqual(fieldsWithDestination("tiendaOnline", "codigo").sort(), ["atencion", "correo", "url", "whatsapp"]);
  assert.deepEqual(fieldsWithDestination("tiendaOnline", "modelo").sort(), ["tema", "texto"]);
});

// ---- Huella, claves y versión de carga ----

test("la huella no cambia al reordenar filas ni campos", () => {
  const a = sampleContent();
  const b = sampleContent();
  b.obrasSociales.reverse();
  b.promociones.reverse();
  b.sucursales = b.sucursales.map((s) => ({ referencia: s.referencia, localidad: s.localidad, direccion: s.direccion, atiendePublico: s.atiendePublico, branchId: s.branchId }));
  assert.equal(contentHash(a), contentHash(b));
});

test("la huella cambia con cualquier cambio de contenido", () => {
  const base = contentHash(sampleContent());
  assert.notEqual(base, contentHash(change((c) => { c.promociones[0].oferta = "3x2"; })));
  assert.notEqual(base, contentHash(change((c) => { c.obrasSociales[0].nota = null; })));
  assert.match(base, /^[0-9a-f]{64}$/);
});

test("primera versión: todas las entradas quedan cargadas en la versión 1", () => {
  const doc = buildDocument(sampleContent(), null, 1);
  assert.equal(doc.schemaVersion, KNOWLEDGE_SCHEMA_VERSION);
  for (const section of SECTION_NAMES) for (const e of doc.sections[section]) assert.equal(e.since, 1);
  assert.equal(doc.sections.horarios.length, 13);
  assert.equal(doc.sections.horarios[0].key, `horarios/${BRANCH_A}/1`);
});

test("una entrada que no cambió conserva la versión en que se cargó; la que cambió toma la nueva", () => {
  const v1 = buildDocument(sampleContent(), null, 1);
  const v2 = buildDocument(change((c) => { c.promociones[0].oferta = "3x2"; }), v1, 2);
  const since = Object.fromEntries(v2.sections.promociones.map((e) => [e.key, e.since]));
  assert.deepEqual(since, { "promociones/2026-12-a": 2, "promociones/2026-12-b": 1 });
  assert.ok(v2.sections.horarios.every((e) => e.since === 1));
  const v3 = buildDocument(contentOf(v2), v2, 3);
  assert.deepEqual(v3.sections, v2.sections);
});

test("el documento guardado se puede volver a leer, y su contenido tiene la misma huella", () => {
  const doc = buildDocument(sampleContent(), null, 1);
  const parsed = parseKnowledgeDocument(JSON.parse(JSON.stringify(doc)));
  assert.ok(parsed.ok);
  assert.equal(contentHash(contentOf(parsed.document)), contentHash(sampleContent()));
});

test("un documento guardado con una clave que no corresponde a su fila se rechaza", () => {
  const doc = JSON.parse(JSON.stringify(buildDocument(sampleContent(), null, 1)));
  doc.sections.promociones[0].key = "promociones/otra";
  assert.equal(parseKnowledgeDocument(doc).ok, false);
  assert.equal(parseKnowledgeDocument({ schemaVersion: 99, sections: {} }).ok, false);
});

test("las diferencias cuentan altas, cambios y bajas por sección, sin contenido", () => {
  const v1 = buildDocument(sampleContent(), null, 1);
  const next = change((c) => {
    c.promociones[0].oferta = "3x2";
    c.promociones.pop();
    c.obrasSociales.push({ id: "os-gamma", nombre: "Obra Social Gamma", estado: "se_trabaja", nota: null });
  });
  const d = diffContent(v1, next);
  assert.deepEqual(d.promociones, { added: [], changed: ["promociones/2026-12-a"], removed: ["promociones/2026-12-b"] });
  assert.deepEqual(d.obrasSociales.added, [entryKey("obrasSociales", next.obrasSociales[2])]);
  assert.deepEqual(d.horarios, { added: [], changed: [], removed: [] });
  assert.deepEqual(diffContent(null, sampleContent()).retiro.added, ["retiro/todas"]);
});

// ---- Promociones vigentes ----

test("el día se toma en hora de Argentina", () => {
  assert.equal(arDayISO(new Date("2026-12-11T02:59:00.000Z")), "2026-12-10");
  assert.equal(arDayISO(new Date("2026-12-11T03:00:00.000Z")), "2026-12-11");
});

test("promoción vigente: 'hasta' es inclusive hasta las 23:59 de Argentina", () => {
  const ids = (when: Date) => activePromotions(sampleContent(), when).map((p) => p.id);
  assert.deepEqual(ids(at("2026-12-09T23:59")), ["2026-12-a"]);
  assert.deepEqual(ids(at("2026-12-10T00:00")), ["2026-12-a", "2026-12-b"]);
  assert.deepEqual(ids(at("2026-12-20T23:59")), ["2026-12-a", "2026-12-b"]);
  assert.deepEqual(ids(at("2026-12-21T00:00")), ["2026-12-a"]);
  assert.deepEqual(ids(at("2027-01-01T00:00")), []);
});

// ---- Cobertura por sucursal ----

test("cobertura: qué dato hay por sucursal que atiende público", () => {
  const cov = branchCoverage(sampleContent());
  assert.deepEqual(cov.map((c) => c.branchId), [BRANCH_A, BRANCH_B]);
  const a = cov.find((c) => c.branchId === BRANCH_A)!;
  const b = cov.find((c) => c.branchId === BRANCH_B)!;
  assert.deepEqual(a, { branchId: BRANCH_A, direccion: true, horarios: "completo", obrasSociales: true, promociones: "si", servicios: true });
  assert.deepEqual(b, { branchId: BRANCH_B, direccion: true, horarios: "incompleto", obrasSociales: true, promociones: "no", servicios: false });
});

test("los nombres se normalizan: mayúsculas, sin acentos ni signos", () => {
  assert.equal(normalizeName("  O.S.  Álfa-Salud "), "O S ALFA SALUD");
  assert.equal(normalizeName("Ñandú"), "NANDU");
});

// ── Rama 2: secciones y campos nuevos, sin romper lo que ya está guardado ───────────

test("la huella de un conocimiento sin las secciones nuevas es la de antes de que existieran", () => {
  // La huella de `sampleContent()` calculada antes del cambio: las versiones guardadas se comprueban contra la suya al leerlas.
  assert.equal(contentHash(sampleContent()), "0ebe6fc7de4f45d140b394c63605509f9c8358ab277b8f83570b943a4b147e78");
  const withHours = { ...sampleContent(), atencionCallCenter: [{ dia: 1, franjas: [{ from: "09:00", to: "19:00" }] }] };
  assert.notEqual(contentHash(withHours), contentHash(sampleContent()));
});

test("un documento guardado antes de las secciones nuevas se lee igual, con esas secciones vacías", () => {
  const doc = buildDocument(sampleContent(), null, 1);
  const stored = JSON.parse(JSON.stringify(doc));
  delete stored.sections.atencionCallCenter;
  delete stored.sections.horarioPedidos;
  const parsed = parseKnowledgeDocument(stored, 1);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.errors.join(" | "));
  if (!parsed.ok) return;
  assert.deepEqual([parsed.document.sections.atencionCallCenter, parsed.document.sections.horarioPedidos], [[], []]);
  assert.equal(contentHash(contentOf(parsed.document)), contentHash(sampleContent()));
  // Y un contenido que llega sin esas secciones (una versión vieja que se restaura) también.
  const { atencionCallCenter: _a, horarioPedidos: _b, ...before } = sampleContent();
  const content = parseKnowledgeContent(before, { stored: true });
  assert.equal(content.ok, true);
});

test("atención del Call Center y horario de pedidos: un día por fila, sin repetir; la sucursal tiene que existir", () => {
  const ok = parseKnowledgeContent({ ...sampleContent(),
    atencionCallCenter: [{ dia: 1, franjas: [{ from: "09:00", to: "19:00" }] }, { dia: 7, franjas: [] }, { dia: 8, franjas: [] }],
    horarioPedidos: [{ branchId: BRANCH_B, franjas: [{ from: "09:30", to: "18:00" }] }] });
  assert.equal(ok.ok, true, ok.ok ? "" : ok.errors.join(" | "));
  const repeated = parseKnowledgeContent({ ...sampleContent(), atencionCallCenter: [{ dia: 1, franjas: [] }, { dia: 1, franjas: [] }] });
  assert.equal(repeated.ok, false);
  const day9 = parseKnowledgeContent({ ...sampleContent(), atencionCallCenter: [{ dia: 9, franjas: [] }] });
  assert.equal(day9.ok, false);
  const unknown = parseKnowledgeContent({ ...sampleContent(), horarioPedidos: [{ branchId: "suc-que-no-esta", franjas: [{ from: "09:30", to: "18:00" }] }] });
  assert.equal(unknown.ok, false);
  const empty = parseKnowledgeContent({ ...sampleContent(), horarioPedidos: [{ branchId: BRANCH_B, franjas: [] }] });
  assert.equal(empty.ok, false);
});


// ── Rama 3 (13/12): aclaraciones de productos ──

test("aclaraciones de productos: la sección es opcional, no cambia la huella si está vacía y valida sus filas", () => {
  const { aclaracionesProductos: _a, ...before } = sampleContent();
  const old = parseKnowledgeContent(before);
  assert.equal(old.ok, true);
  if (old.ok) assert.deepEqual([old.content.aclaracionesProductos, contentHash(old.content)], [[], contentHash(sampleContent())]);
  const row = { producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] };
  assert.equal(parseKnowledgeContent({ ...sampleContent(), aclaracionesProductos: [row] }).ok, true);
  const bad = (change: Record<string, unknown>) => parseKnowledgeContent({ ...sampleContent(), aclaracionesProductos: [{ ...row, ...change }] }).ok;
  // Una sola opción no es una pregunta; la segunda pregunta va con sus opciones o no va.
  assert.deepEqual([bad({ opciones: ["x10"] }), bad({ pregunta2: "ancho" }), bad({ opciones2: ["1 cm", "2 cm"] }), bad({ producto: [] })], [false, false, false, false]);
  assert.equal(bad({ pregunta2: "ancho", opciones2: ["1 cm", "2 cm"] }), true);
  // Nada de esta hoja va al modelo: la pregunta la arma el código.
  assert.deepEqual(fieldsWithDestination("aclaracionesProductos", "modelo"), []);
});

console.log(`\nagent/knowledge/schema: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);

/**
 * El conocimiento como lo consume el núcleo: qué se elige para cada tema, sucursal y fecha.
 * PURO. Conocimiento inventado.
 *
 *   npx tsx src/lib/agent/knowledge/source.test.ts
 */
import assert from "node:assert/strict";
import { TOPICS } from "../core/model";
import { BRANCH_A, BRANCH_B, BRANCH_DEPOSITO, sampleContent } from "./fixture";
import { PRICE_DISCLAIMER } from "./offer-text";
import { FIELD_DESTINATIONS, type SectionName } from "./schema";
import { knowledgeSource, NATIONAL_CALENDAR, type HolidayCalendar } from "./source";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// Martes 15/12/2026 al mediodía de Argentina.
const TUESDAY = new Date("2026-12-15T15:00:00.000Z");
const source = knowledgeSource(sampleContent(), 3);
const keys = (r: ReturnType<typeof source.select>) => (r.ok ? r.entries.map((e) => e.key) : r.reason);

test("horarios: siete días desde hoy, cada uno con su fila, solo de esa sucursal", () => {
  const r = source.select("horarios", BRANCH_A, TUESDAY);
  assert.ok(r.ok && !r.writtenByCode);
  assert.deepEqual(keys(r), [2, 3, 4, 5, 6, 7, 1].map((d) => `horarios/${BRANCH_A}/${d}`));
  assert.deepEqual(r.entries.map((e) => e.fields.dia), [
    "hoy, martes", "mañana, miércoles", "el jueves que viene", "el viernes que viene", "el sábado que viene", "el domingo que viene", "el lunes que viene",
  ]);
  assert.deepEqual(r.entries.map((e) => e.fields.franjas).slice(4, 6), ["de 09:00 a 13:00", "cerrado"]);
  // La sucursal B no tiene fila del domingo: ese día va marcado "sin dato", no con la fila de otro día.
  const b = source.select("horarios", BRANCH_B, TUESDAY);
  assert.ok(b.ok);
  assert.deepEqual(b.entries.map((e) => e.key)[5], `sin-dato/${BRANCH_B}/2026-12-20`);
  assert.deepEqual([b.entries[5].noData, b.entries[5].fields.franjas, b.entries[5].fields.dia], [true, "sin dato", "el domingo que viene"]);
  assert.equal(b.entries.filter((e) => e.noData).length, 1);
});

test("horarios: el día cambia con la hora de Argentina, no con la de UTC", () => {
  // 02:00 UTC del miércoles todavía es martes a la noche en Argentina.
  const r = source.select("horarios", BRANCH_A, new Date("2026-12-16T02:00:00.000Z"));
  assert.equal(r.ok && r.entries[0].fields.dia, "hoy, martes");
  const next = source.select("horarios", BRANCH_A, new Date("2026-12-16T03:00:00.000Z"));
  assert.equal(next.ok && next.entries[0].fields.dia, "hoy, miércoles");
});

test("horarios: hoy sin fila deriva; sucursal desconocida o que no atiende público también", () => {
  // Domingo 20/12: la sucursal B no tiene fila.
  assert.equal(keys(source.select("horarios", BRANCH_B, new Date("2026-12-20T15:00:00.000Z"))), "NO_ENTRY");
  for (const branch of [null, BRANCH_DEPOSITO, "no-existe"]) assert.equal(keys(source.select("horarios", branch, TUESDAY)), "NO_BRANCH");
});

test("feriados: con fila se usa la del feriado; sin fila, hoy deriva y un día siguiente no se manda", () => {
  const christmas = new Date("2026-12-25T15:00:00.000Z");
  const a = source.select("horarios", BRANCH_A, christmas);
  assert.ok(a.ok);
  assert.deepEqual([a.entries[0].key, a.entries[0].fields.fecha, a.entries[0].fields.franjas], [`feriados/2026-12-25/${BRANCH_A}`, "hoy, viernes, feriado", "cerrado"]);
  const content = sampleContent();
  content.feriados = [];
  const bare = knowledgeSource(content, 3);
  assert.equal(keys(bare.select("horarios", BRANCH_A, christmas)), "HOLIDAY_WITHOUT_ROW");
  // El 24, Navidad es "mañana": "¿abren hoy?" se puede contestar, y mañana va como "sin dato".
  const eve = bare.select("horarios", BRANCH_A, new Date("2026-12-24T15:00:00.000Z"));
  assert.ok(eve.ok);
  assert.deepEqual([eve.entries[0].fields.dia, eve.entries[1].key, eve.entries[1].noData], ["hoy, jueves", `sin-dato/${BRANCH_A}/2026-12-25`, true]);
  // El 22, Navidad está a tres días: va "sin dato", y no se manda en su lugar la fila del viernes.
  const before = bare.select("horarios", BRANCH_A, new Date("2026-12-22T15:00:00.000Z"));
  assert.ok(before.ok && !before.entries.some((e) => e.key === `horarios/${BRANCH_A}/5`));
  assert.deepEqual(before.entries.filter((e) => e.noData).map((e) => e.key), [`sin-dato/${BRANCH_A}/2026-12-25`]);
});

test("un día que no es feriado con su fila en Feriados: vale esa fila, con la fecha y sin decir que es feriado; sin fila, el horario de siempre", () => {
  const content = sampleContent();
  content.feriados.push({ fecha: "2026-12-24", branchId: BRANCH_A, franjas: [{ from: "09:00", to: "13:00" }] });
  const special = knowledgeSource(content, 3);
  const onEve = new Date("2026-12-24T15:00:00.000Z");
  const key = `feriados/2026-12-24/${BRANCH_A}`;
  const eve = special.select("horarios", BRANCH_A, onEve);
  assert.ok(eve.ok);
  assert.deepEqual([eve.entries[0].key, eve.entries[0].fields.fecha, eve.entries[0].fields.franjas], [key, "hoy, jueves, con horario especial", "de 09:00 a 13:00"]);
  assert.deepEqual(eve.entries[0].hours, { when: "today", dayName: "jueves", holiday: false, special: true, ranges: [{ from: "09:00", to: "13:00" }] });
  // A más de un día lleva la fecha: "el jueves" solo parecería el horario de todos los jueves.
  const before = special.select("horarios", BRANCH_A, new Date("2026-12-21T15:00:00.000Z"));
  assert.ok(before.ok);
  assert.deepEqual([before.entries[3].key, before.entries[3].fields.fecha, before.entries[3].hours?.date], [key, "el jueves 24 de diciembre, con horario especial", "24 de diciembre"]);
  assert.equal(before.entries[3].day?.holiday, false);
  // De la B no hay fila para el 24: su jueves de siempre.
  assert.equal(special.rangesOn?.(BRANCH_B, "2026-12-24")?.key, `horarios/${BRANCH_B}/4`);
  assert.equal(special.rangesOn?.(BRANCH_A, "2026-12-24")?.key, key);
  assert.deepEqual(special.hoursToday?.(BRANCH_A, onEve)?.key, key);
  // Abiertas en este momento, y lo que ya se dijo al pasar el cierre: con el horario de ese día.
  assert.ok(special.openBranchesNow?.(onEve).some((b) => b.id === BRANCH_A && b.until === "13:00"));
  assert.equal(special.stillHolds([key], onEve, new Date("2026-12-24T16:30:00.000Z")), false);
});

test("feriados: un año sin calendario no es un año sin feriados", () => {
  assert.equal(keys(source.select("horarios", BRANCH_A, new Date("2028-03-01T15:00:00.000Z"))), "OUT_OF_CALENDAR");
  assert.deepEqual([NATIONAL_CALENDAR.hasYear(2026), NATIONAL_CALENDAR.hasYear(2027), NATIONAL_CALENDAR.hasYear(2028)], [true, true, false]);
  // Fin de año: los días de 2027 entran; con un calendario que termina en 2026, no.
  const only2026: HolidayCalendar = { hasYear: (y) => y === 2026, isHoliday: () => false };
  const r = knowledgeSource(sampleContent(), 3, only2026).select("horarios", BRANCH_A, new Date("2026-12-29T15:00:00.000Z"));
  assert.ok(r.ok && r.entries.filter((e) => !e.noData).length === 3 && r.entries.filter((e) => e.noData).length === 4);
  // El 1/1 de un año sin calendario, hoy no se puede resolver: deriva.
  assert.equal(keys(knowledgeSource(sampleContent(), 3, only2026).select("horarios", BRANCH_A, new Date("2027-01-01T15:00:00.000Z"))), "OUT_OF_CALENDAR");
  // Un feriado de 2027 todavía no tiene fecha fijada: ni el día de ley ni los de alrededor se dan por ciertos.
  for (const day of ["2027-11-19", "2027-11-20", "2027-11-22"]) {
    assert.equal(keys(source.select("horarios", BRANCH_A, new Date(`${day}T15:00:00.000Z`))), "OUT_OF_CALENDAR", day);
  }
  assert.ok(source.select("horarios", BRANCH_A, new Date("2027-11-10T15:00:00.000Z")).ok);
});

test("promociones: solo las vigentes, sin fechas ni código de barras, con las condiciones como campo opcional", () => {
  const r = source.select("promociones", BRANCH_A, TUESDAY);
  assert.ok(r.ok && r.writtenByCode);
  assert.deepEqual(keys(r), ["promociones/2026-12-a", "promociones/2026-12-b"]);
  // Las condiciones figuran para que el núcleo las mire; el núcleo no las manda al modelo (decide.test.ts).
  assert.deepEqual(Object.keys(r.entries[0].fields).sort(), ["canal", "condiciones", "oferta", "producto"]);
  assert.deepEqual(r.entries[0].optional, ["condiciones"]);
  assert.equal(keys(source.select("promociones", BRANCH_A, new Date("2027-01-05T15:00:00.000Z"))), "NO_ENTRY");
  assert.equal(keys(source.select("promociones", null, TUESDAY)), "NO_BRANCH");
});

test("promociones sin sucursal (16/12): si todas tienen las de la cadena, van esas; si alguna no, o no hay dato, depende de la sucursal", () => {
  const content = sampleContent();
  content.promocionesPorSucursal = content.promocionesPorSucursal.map((p) => ({ ...p, tienePromociones: true, texto: null }));
  assert.deepEqual(keys(knowledgeSource(content, 3).select("promociones", null, TUESDAY)), ["promociones/2026-12-a", "promociones/2026-12-b"]);
  content.promocionesPorSucursal = content.promocionesPorSucursal.slice(1);
  assert.equal(keys(knowledgeSource(content, 3).select("promociones", null, TUESDAY)), "NO_BRANCH");
});

test("promociones: una sucursal sin las de la cadena da su texto aprobado; sin definir, deriva", () => {
  const key = `promocionesPorSucursal/${BRANCH_B}`;
  assert.deepEqual(keys(source.select("promociones", BRANCH_B, TUESDAY)), [key]);
  assert.equal(source.approvedText(key, TUESDAY), "Esta sucursal no tiene las promociones de la cadena. Podés retirar en otra.");
  const content = sampleContent();
  content.promocionesPorSucursal = [];
  assert.equal(keys(knowledgeSource(content, 3).select("promociones", BRANCH_A, TUESDAY)), "NO_ENTRY");
});

test("el texto aprobado de una oferta va entero y con la aclaración del precio; vencida, no hay texto", () => {
  const text = source.approvedText("promociones/2026-12-b", TUESDAY);
  assert.ok(text !== null && text.startsWith("Hasta el 20/12 Shampoo Inventado 400 ml tiene 30% de descuento en nuestra tienda online.") && text.includes("Hasta 2 unidades") && text.endsWith(PRICE_DISCLAIMER));
  assert.equal(source.approvedText("promociones/2026-12-b", new Date("2026-12-21T15:00:00.000Z")), null);
  assert.equal(source.approvedText("no-existe", TUESDAY), null);
  assert.equal(source.approvedText(`promocionesPorSucursal/${BRANCH_A}`, TUESDAY), null);
});

test("una oferta citada deja de valer si vence o si su texto cambia al cambiar el mes", () => {
  const key = "promociones/2026-12-a";
  const content = sampleContent();
  content.promociones[0] = { ...content.promociones[0], hasta: "2027-01-15" };
  const twoMonths = knowledgeSource(content, 3);
  const dec31 = new Date("2027-01-01T02:30:00.000Z"), jan1 = new Date("2027-01-01T03:10:00.000Z"), jan16 = new Date("2027-01-16T15:00:00.000Z");
  assert.equal(twoMonths.stillHolds([key], TUESDAY, dec31), true);
  // En diciembre decía "Este mes"; en enero dice "Hasta el 15/01": lo decidido antes no se manda.
  assert.ok(twoMonths.approvedText(key, dec31)!.startsWith("Este mes ") && twoMonths.approvedText(key, jan1)!.startsWith("Hasta el 15/01 "));
  assert.equal(twoMonths.stillHolds([key], dec31, jan1), false);
  assert.equal(twoMonths.stillHolds([key], jan1, jan16), false);
  assert.equal(source.stillHolds([`promocionesPorSucursal/${BRANCH_B}`], TUESDAY, jan1), true);
});

test("los demás temas: lo de la sucursal, o lo general", () => {
  assert.deepEqual(keys(source.select("retiro", null, TUESDAY)), ["retiro/todas"]);
  assert.deepEqual(keys(source.select("retiro", BRANCH_A, TUESDAY)), ["retiro/todas"]);
  assert.deepEqual(keys(source.select("envios", null, TUESDAY)), ["envios/informacion_general"]);
  assert.deepEqual(keys(source.select("tienda_online", null, TUESDAY)), ["tiendaOnline/como_se_paga"]);
  assert.equal(keys(source.select("servicios", null, TUESDAY)), "NO_BRANCH");
  assert.equal(keys(source.select("servicios", BRANCH_B, TUESDAY)), "NO_ENTRY");
  const services = source.select("servicios", BRANCH_A, TUESDAY);
  assert.ok(services.ok && services.entries.length === 1 && services.entries[0].fields.disponible === "sí");
  const pay = source.select("medios_de_pago", null, TUESDAY);
  assert.ok(pay.ok && pay.entries[0].fields.valeEn === "en sucursal, con envío");
  assert.equal(keys(source.select("sucursales", BRANCH_A, TUESDAY)), "TOPIC_NOT_DRAFTED");
  assert.equal(keys(source.select("atencion_por_chat", BRANCH_A, TUESDAY)), "TOPIC_NOT_DRAFTED");
  // Si una sucursal tiene su propia forma de retiro, sin saber la sucursal no se da la general.
  const content = sampleContent();
  content.retiro.push({ branchId: BRANCH_A, texto: "Se retira por la ventanilla lateral." });
  const own = knowledgeSource(content, 3);
  assert.equal(keys(own.select("retiro", null, TUESDAY)), "NO_BRANCH");
  assert.deepEqual(keys(own.select("retiro", BRANCH_A, TUESDAY)), [`retiro/${BRANCH_A}`]);
  assert.deepEqual(keys(own.select("retiro", BRANCH_B, TUESDAY)), ["retiro/todas"]);
  assert.equal(keys(source.select("obras_sociales", BRANCH_A, TUESDAY)), "TOPIC_NOT_DRAFTED");
});

test("el contacto de la tienda online no va al modelo, se pregunte lo que se pregunte: ni el WhatsApp, ni el correo, ni su horario", () => {
  const christmas = new Date("2026-12-25T15:00:00.000Z");
  let seen = 0;
  for (const topic of TOPICS) for (const branch of [BRANCH_A, BRANCH_B, null]) for (const at of [TUESDAY, christmas]) {
    const r = source.select(topic, branch, at);
    if (!r.ok) continue;
    for (const entry of r.entries) {
      seen++;
      const sent = JSON.stringify([entry.key, entry.typedKey, entry.fields]);
      for (const forbidden of ["5550100", "+549", "tienda@", "@", "whatsapp_de_atencion", "correo_de_atencion", "17:30"]) assert.equal(sent.includes(forbidden), false, `${entry.key}: ${forbidden}`);
      const approved = source.approvedText(entry.key, at);
      if (approved !== null) assert.equal(/5550100|@/.test(approved), false, entry.key);
    }
  }
  assert.ok(seen > 10);
  // El tema de la tienda manda solo las filas de texto.
  assert.deepEqual(keys(source.select("tienda_online", null, TUESDAY)), ["tiendaOnline/como_se_paga"]);
});

test("al modelo solo van campos con destino 'modelo'", () => {
  const sections: Record<string, SectionName> = {
    horarios: "horarios", feriados: "feriados", promociones: "promociones", promocionesPorSucursal: "promocionesPorSucursal", retiro: "retiro",
    envios: "envios", tiendaOnline: "tiendaOnline", servicios: "servicios", mediosDePago: "mediosDePago",
  };
  const christmas = new Date("2026-12-25T15:00:00.000Z");
  for (const topic of TOPICS) for (const branch of [BRANCH_A, BRANCH_B, null]) for (const at of [TUESDAY, christmas]) {
    const r = source.select(topic, branch, at);
    if (!r.ok) continue;
    for (const entry of r.entries) {
      if (entry.noData) continue;
      const section = sections[entry.key.split("/")[0]];
      assert.ok(section, entry.key);
      const destinations = FIELD_DESTINATIONS[section] as Record<string, string>;
      for (const field of Object.keys(entry.fields)) assert.equal(destinations[field], "modelo", `${entry.key}.${field}`);
    }
  }
});

test("obras sociales: nombres y alias para el filtro, y qué sabe cada sucursal", () => {
  const alfa = source.insurers.find((i) => i.id === "os-alfa");
  assert.deepEqual(alfa?.names, ["Obra Social Alfa", "Alfa Salud", "O.S. ALFA", "ALFA OBRA SOCIAL"]);
  assert.deepEqual(source.insurers.map((i) => i.status), ["se_trabaja", "suspendida"]);
  assert.equal(source.insurerAtBranch("os-alfa", BRANCH_A), "se_trabaja");
  // Lo cargado a mano manda sobre las ventas; sin fila, sin dato; una sucursal que no atiende público, sin dato.
  assert.equal(source.insurerAtBranch("os-beta", BRANCH_B), "no_se_trabaja");
  assert.equal(source.insurerAtBranch("os-beta", BRANCH_A), "se_trabaja");
  assert.equal(source.insurerAtBranch("os-inexistente", BRANCH_A), "sin_dato");
  assert.equal(source.insurerAtBranch("os-alfa", BRANCH_DEPOSITO), "sin_dato");
  assert.equal(source.version, 3);
});

test("rama 2 · el horario del Call Center, el de pedidos por sucursal y si una obra social pide token salen de la planilla; sin el dato, no se sabe", () => {
  const content = sampleContent();
  const old = knowledgeSource(content, 3);
  // Una versión anterior de la planilla no trae nada de esto: desconocido, nunca inventado.
  assert.deepEqual([old.callCenter?.(new Date("2026-12-15T15:00:00.000Z")), old.orderHours?.(BRANCH_A), old.insurerAsksToken?.("os-alfa")], [null, null, false]);

  content.atencionCallCenter = [...[1, 2, 3, 4].map((dia) => ({ dia, franjas: [{ from: "09:00", to: "19:00" }] })), { dia: 6, franjas: [{ from: "08:00", to: "13:00" }] }, { dia: 7, franjas: [] }, { dia: 8, franjas: [] }];
  content.horarioPedidos = [{ branchId: BRANCH_B, franjas: [{ from: "09:30", to: "18:00" }] }];
  content.obrasSociales = content.obrasSociales.map((o) => (o.id === "os-alfa" ? { ...o, pideToken: true as const } : o));
  const source = knowledgeSource(content, 4);
  // Martes 22/12/2026, 20:30 de Argentina (23:30 UTC): la hora es la de Argentina y el día no se corre.
  const cc = source.callCenter!(new Date("2026-12-22T23:30:00.000Z"))!;
  assert.equal(cc.time, "20:30");
  assert.deepEqual(cc.days.map((d) => [d.offset, d.dayName, d.holiday, d.ranges === null ? "sin dato" : d.ranges.map((r) => `${r.from}-${r.to}`).join(",")]), [
    [0, "martes", false, "09:00-19:00"], [1, "miércoles", false, "09:00-19:00"], [2, "jueves", false, "09:00-19:00"],
    // El viernes 25/12 es feriado: vale la fila de los feriados, no la del viernes (que además no está cargada).
    [3, "viernes", true, ""], [4, "sábado", false, "08:00-13:00"], [5, "domingo", false, ""], [6, "lunes", false, "09:00-19:00"],
  ]);
  // El viernes no tiene fila: un viernes común va sin dato.
  assert.equal(source.callCenter!(new Date("2026-12-15T15:00:00.000Z"))!.days[3].ranges, null);
  assert.deepEqual([source.orderHours!(BRANCH_B), source.orderHours!(BRANCH_A)], [[{ from: "09:30", to: "18:00" }], null]);
  assert.deepEqual([source.insurerAsksToken!("os-alfa"), source.insurerAsksToken!("os-beta"), source.insurerAsksToken!("no-existe")], [true, false, false]);
});


// ── Rama 3 (13/12): aclaraciones de productos y medios de pago para la toma de pedido ──

test("rama 3 · la aclaración de un producto sale de la hoja: se compara normalizado, y si coinciden varias filas gana la más específica", () => {
  const content = sampleContent();
  assert.equal(knowledgeSource(content, 3).productClarification?.("Analgésico Inventado 400"), null);
  content.aclaracionesProductos = [
    { producto: ["Analgésico Inventado"], pregunta: "concentración", opciones: ["400", "600"], pregunta2: null, opciones2: [] },
    { producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] },
    { producto: ["venda inventada", "vendaje"], pregunta: "tipo", opciones: ["elástica", "de gasa"], pregunta2: "ancho", opciones2: ["5 cm", "10 cm"] },
  ];
  const s = knowledgeSource(content, 4);
  const of = (product: string) => { const c = s.productClarification!(product); return c === null ? null : [c.product, ...c.questions.map((q) => `${q.ask}: ${q.options.join("|")}`)]; };
  assert.deepEqual(of("analgesico inventado 400"), ["Analgésico Inventado 400", "presentación: x10|x20"]);
  assert.deepEqual(of("ANALGÉSICO   INVENTADO"), ["Analgésico Inventado", "concentración: 400|600"]);
  assert.deepEqual(of("un vendaje"), ["venda inventada", "tipo: elástica|de gasa", "ancho: 5 cm|10 cm"]);
  // Palabras enteras: "venda" sola no es "venda inventada", y un producto que no está no tiene aclaración.
  assert.deepEqual([of("venda"), of("Crema Inventada 50 g"), of("")], [null, null, null]);
});

test("rama 3 · la promoción de una opción: mismo producto con esa opción, vigente y para sucursales", () => {
  const content = sampleContent();
  content.promociones = [
    { id: "p-10", ean: null, producto: "Analgésico Inventado 400 x10", oferta: "2x1", canal: "tiendas", desde: "2026-12-01", hasta: "2026-12-31", condiciones: null, equivaleA: [] },
    { id: "p-web", ean: null, producto: "Analgésico Inventado 400 x20", oferta: "30%", canal: "online", desde: "2026-12-01", hasta: "2026-12-31", condiciones: null, equivaleA: [] },
    { id: "p-vieja", ean: null, producto: "Analgésico Inventado 400 x20", oferta: "3x2", canal: "ambos", desde: "2026-11-01", hasta: "2026-11-30", condiciones: null, equivaleA: [] },
  ];
  const s = knowledgeSource(content, 4);
  assert.deepEqual(s.optionPromotion?.("Analgésico Inventado 400", "x10", TUESDAY), { key: "promociones/p-10", period: "Este mes", offer: "está 2x1" });
  // La de la tienda online y la vencida no se nombran en un pedido por chat.
  assert.equal(s.optionPromotion?.("Analgésico Inventado 400", "x20", TUESDAY), null);
});

test("rama 3 · la promoción de una opción no se nombra si es de otra variante, si tiene condiciones, o si esa sucursal no tiene las promociones", () => {
  const content = sampleContent();
  const promo = (id: string, producto: string, condiciones: string | null = null) => ({ id, ean: null, producto, oferta: "2x1", canal: "ambos" as const, desde: "2026-12-01", hasta: "2026-12-31", condiciones, equivaleA: [] });
  content.promociones = [promo("p-forte", "Analgésico Inventado 400 Forte x10"), promo("p-cond", "Jarabe Inventado x1", "Solo con tarjeta inventada"), promo("p-crema", "Crema Inventada x1")];
  content.promocionesPorSucursal = [{ branchId: BRANCH_A, tienePromociones: true, texto: null }, { branchId: BRANCH_B, tienePromociones: false, texto: null }];
  const s = knowledgeSource(content, 4);
  assert.equal(s.optionPromotion?.("Analgésico Inventado 400", "x10", TUESDAY), null);
  assert.equal(s.optionPromotion?.("Jarabe Inventado", "x1", TUESDAY), null);
  assert.equal(s.optionPromotion?.("Crema Inventada", "x1", TUESDAY, BRANCH_A)?.key, "promociones/p-crema");
  assert.equal(s.optionPromotion?.("Crema Inventada", "x1", TUESDAY, BRANCH_B), null);
});

test("rama 3 · los medios de pago para ofrecer salen de la hoja, según la modalidad", () => {
  const content = sampleContent();
  content.mediosDePago = [
    { medio: "Tarjeta de débito", valeEn: ["sucursal", "envio"], condiciones: null },
    { medio: "Efectivo", valeEn: ["sucursal"], condiciones: null },
    { medio: "Pago en el sitio", valeEn: ["tienda_online"], condiciones: null },
  ];
  const s = knowledgeSource(content, 4);
  assert.deepEqual([s.paymentMethods?.("delivery"), s.paymentMethods?.("pickup")], [["Tarjeta de débito"], ["Tarjeta de débito", "Efectivo"]]);
});

test("rama 3 · las sucursales abiertas en este momento, con la hora hasta la que atienden; un feriado usa su fila y una sin dato no figura", () => {
  const at = (iso: string) => source.openBranchesNow?.(new Date(iso));
  // Martes 12:00: A (8 a 20) y B (9 a 13). A las 14:00 solo A. A las 21:00, ninguna.
  assert.deepEqual(at("2026-12-15T15:00:00.000Z"), [{ id: BRANCH_A, until: "20:00" }, { id: BRANCH_B, until: "13:00" }]);
  assert.deepEqual(at("2026-12-15T17:00:00.000Z"), [{ id: BRANCH_A, until: "20:00" }]);
  assert.deepEqual(at("2026-12-16T00:00:00.000Z"), []);
  // Feriado del 25/12: A cerrada, B de 9 a 13. El depósito no atiende público.
  assert.deepEqual(at("2026-12-25T15:00:00.000Z"), [{ id: BRANCH_B, until: "13:00" }]);
});

console.log(`\nsource: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);

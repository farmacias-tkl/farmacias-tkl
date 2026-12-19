/** Las consultas de envío (17/12): cuáles contesta el código y cuáles no. Datos inventados. */
import assert from "node:assert/strict";
import { answersShippingAddress, COST_OF_WHAT_ASK, costOfWhatTurn, isGeneralShippingTurn, isShippingCostFollowUp, SHIPPING_WHEN_OR_COST_ASK, shippingInfoText, shippingReason, whenOrCostText, whenOrCostTurn } from "./shipping";
import { PRICE_ASK_TEXT } from "./price-inquiry";
import { fareText, SHIPPING_FREE_TEXT } from "./shipping-fare";
import type { ConversationSnapshot } from "./types";

let passed = 0;
const failures: string[] = [];
const test = (name: string, fn: () => void) => { try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.log(`  ✗ ${name}: ${(e as Error).message}`); } };

const snap = (...said: Array<string | { agent: string }>) => ({
  segmentStartAt: null,
  messages: said.map((m, i) => ({ id: `m${i}`, at: new Date(i * 60_000), author: typeof m === "string" ? "customer" : "agent", text: typeof m === "string" ? m : m.agent, attachment: null, isInternalNote: false })),
}) as unknown as ConversationSnapshot;
const INFO = { agent: shippingInfoText(["CABA", "Munro", "San Miguel"]) };

test("el texto, con una, dos o tres zonas", () => {
  assert.equal(shippingInfoText(["CABA"]), "Sí, hacemos envíos a domicilio en CABA. Pasame tu dirección y un compañero te confirma el costo en breve.");
  assert.ok(shippingInfoText(["CABA", "Munro"]).startsWith("Sí, hacemos envíos a domicilio en CABA y Munro."));
  assert.ok(INFO.agent.startsWith("Sí, hacemos envíos a domicilio en CABA, Munro y San Miguel."));
});

test("es una consulta general", () => {
  for (const said of [
    ["¿Hacen envíos? ¿Cuánto valen?"], ["hacen envios"], ["Hola buenas tardes, hacen envíos a domicilio?"], ["Hola, quería saber si hacen envíos"], ["¿Hacen envíos?", "¿y cuánto sale?"],
    ["¿Cuánto sale el envío a Palermo?"], ["cuanto cuesta el envio"], ["Soy de Palermo. ¿Hacen envíos?"], ["Hola, soy de Villa Inventada, ¿llegan hasta acá?"], ["¿Llegan a Palermo, CABA?"],
    ["costo de envío"], ["¿El envío cuánto sale?"], ["¿Hasta dónde llegan?"], ["¿Cuál es la zona de envío?"], ["¿a qué zonas hacen envíos?"], ["¿Envían a domicilio? Gracias"], ["¿cuánto valen los envíos?"],
    ["¿Hacen envíos de medicamentos?"], ["¿Hacen envíos y cuánto salen?"], ["¿Hacen envíos a Munro y San Miguel?"], ["¿Envían a mi casa?"], ["¿Cuánto cobran el envío?"], ["¿Tienen delivery?"],
  ]) assert.equal(isGeneralShippingTurn(snap(...said)), true, said.join(" | "));
});

test("no lo es: pide otra cosa, o algo que el texto no contesta", () => {
  for (const said of [
    ["¿Hacen envíos los domingos?"], ["¿El envío es gratis?"], ["¿Hacen envíos sin cargo?"], ["¿El envío tiene costo?"], ["¿Hacen envíos hoy?"], ["¿Hacen envíos al interior?"], ["¿Hacen envíos? ¿Tienen descuento?"], ["¿Aplican vacunas a domicilio?"], ["¿Cuánto sale el ibuprofeno con envío?"],
    ["¿Cuánto sale el ibuprofeno? ¿Hacen envíos?"], ["¿Cuándo llega mi pedido?"], ["¿Cuánto sale?"], ["¿Mandan por mail la factura?"], ["¿Cuánto sale el envío a Calle Inventada 1234?"], ["Envío a domicilio"], ["¿Envían a mi correo?"], ["¿Envían a mi email la factura?"],
    ["¿Hacen envíos y qué dosis le doy a mi bebé?"], ["¿Hacen envíos y tienen ibuprofeno?"], ["Busco un jarabe, soy de Palermo. ¿Hacen envíos?"], ["¿Hacen envíos o tengo que ir yo a buscarlo con la orden?"],
    ["¿Hacen envíos de psicotrópicos?"], ["No hacen envíos?"], ["Te envío el precio"], ["¿Hacen envíos y a qué hora cierran?"], ["¿Cuánto tardan los envíos?"], ["¿Cuándo llega?", "¿Hacen envíos?"],
    ["¿Cuándo llega mi pedido?", { agent: "Te derivo." }, "¿Cuánto sale el envío?"], ["¿Hacen envíos?", INFO, "¿Y cuánto sale el envío?"],
  ]) assert.equal(isGeneralShippingTurn(snap(...said)), false, JSON.stringify(said));
});

test("después de pedirle la dirección: qué cuenta como que la pasó", () => {
  for (const text of ["Calle Inventada 1234", "Los Inventados 742, Munro", "Av. Falsa y Calle Imaginaria", "Palermo", "vivo en Villa Inventada"]) {
    assert.equal(answersShippingAddress(snap("¿Hacen envíos?", INFO, text)), true, text);
  }
  for (const text of ["gracias", "ok, dale", "¿a qué hora cierran?", "a que hora cierran", "ya pagué", "después te la paso", "Quiero un jarabe inventado", "Hola"]) {
    assert.equal(answersShippingAddress(snap("¿Hacen envíos?", INFO, text)), false, text);
  }
  assert.equal(answersShippingAddress(snap("Calle Inventada 1234")), false);
  // Una vez que la pasó, la consulta sigue siendo de una persona. Y si la pasa después de otra cosa, también.
  assert.equal(answersShippingAddress(snap("¿Hacen envíos?", INFO, "Calle Inventada 1234", { agent: "Te derivo." }, "gracias")), true);
  assert.equal(answersShippingAddress(snap("¿Hacen envíos?", INFO, "gracias", { agent: "De nada." }, "Calle Inventada 1234")), true);
  assert.equal(answersShippingAddress(snap("¿Hacen envíos?", INFO, "gracias", { agent: "De nada." }, "Los Inventados 742, ¿llegan?")), true);
  assert.equal(answersShippingAddress(snap("¿Hacen envíos?", INFO, "gracias", { agent: "De nada." }, "Hola de nuevo amigos")), false);
});

test("el motivo lo da lo último que preguntó del envío", () => {
  assert.equal(shippingReason(["¿Cuándo llega mi pedido?"]), "SHIPPING_IN_PROGRESS");
  assert.equal(shippingReason(["¿Cuándo llega mi pedido?", "¿y cuánto sale el envío?"]), "SHIPPING_COST");
  assert.equal(shippingReason(["Si lo compro mañana, ¿cuándo llega?"]), "SHIPPING_QUERY");
  assert.equal(shippingReason(["¿Hacen envíos?"]), "SHIPPING_COST");
  assert.equal(shippingReason(["¿A qué hora lo traen?"]), "SHIPPING_IN_PROGRESS");
  assert.equal(shippingReason(["Quiero un jarabe inventado a domicilio"]), "SHIPPING_QUERY");
});

test("«hacen envíos? cuando cobran?» (Dirección, 20/12): se pregunta qué quiso decir, con el texto aprobado y una sola vez", () => {
  const first = whenOrCostTurn(snap("hola, hacen envios? cuando cobran?"));
  assert.deepEqual(first, { kind: "ask", told: false, greets: true });
  assert.equal(whenOrCostText({ told: false, greets: true }), "¡Hola! Sí, hacemos envíos a domicilio. ¿Querés saber cuánto cuesta el envío o en qué momento se paga?");
  assert.equal(whenOrCostText({ told: false, greets: false }), "Sí, hacemos envíos a domicilio. ¿Querés saber cuánto cuesta el envío o en qué momento se paga?");
  assert.equal(whenOrCostText({ told: true, greets: false }), SHIPPING_WHEN_OR_COST_ASK);
  for (const said of [["¿Hacen envíos? ¿Cuándo cobran?"], ["Buenas, hacen envíos a domicilio?", "cuando cobran"], ["hacen envios y cuando cobran el envio?"]]) assert.equal(whenOrCostTurn(snap(...said))?.kind, "ask", said.join(" | "));
  // Ya se le dijo que hay envíos: va la pregunta sola, sin saludo.
  assert.deepEqual(whenOrCostTurn(snap("hola, hacen envios?", INFO, "cuando cobran?")), { kind: "ask", told: true, greets: false });
  // Sin que se venga hablando del envío no se sabe de qué pregunta: no es esto.
  assert.equal(whenOrCostTurn(snap("cuando cobran?")), null);
  // Dicho claro, es la pregunta por el costo. Y con otra consulta al lado, tampoco es esto.
  for (const said of ["hacen envios? cuanto cobran?", "hacen envios? cuánto sale?", "hacen envios? que costo tiene?", "hacen envios? cuando llega?", "hacen envios? cuando cobran? tienen ibuprofeno?", "hacen envios? cuando cobran la jubilación?"]) assert.equal(whenOrCostTurn(snap(said)), null, said);
  // Una sola vez: si lo repite igual después de la pregunta, no se le pregunta de nuevo.
  assert.equal(whenOrCostTurn(snap("hacen envios? cuando cobran?", { agent: whenOrCostText({ told: false, greets: false }) }, "cuando cobran?")), null);
});

test("precisión de Dirección: el «¡Hola!» va solo si el cliente saludó, una sola vez, al inicio de la conversación; sale del historial de la foto", () => {
  const GREETED = "¡Hola! Sí, hacemos envíos a domicilio. ¿Querés saber cuánto cuesta el envío o en qué momento se paga?";
  const text = (s: ConversationSnapshot) => { const turn = whenOrCostTurn(s); return turn?.kind === "ask" ? whenOrCostText(turn) : null; };
  // Saludó y es lo primero que se le contesta en toda la conversación.
  for (const said of ["hola, hacen envios? cuando cobran?", "Buenas! hacen envíos? cuando cobran?", "buen día, hacen envios y cuando cobran?"]) assert.equal(text(snap(said)), GREETED, said);
  assert.equal(text(snap("Hola", "hacen envios? cuando cobran?")), GREETED);
  // No saludó: sin el «¡Hola!».
  assert.equal(text(snap("hacen envios? cuando cobran?")), GREETED.slice("¡Hola! ".length));
  // Ya se le contestó algo antes en este tramo: no es el inicio, aunque vuelva a saludar.
  assert.deepEqual(whenOrCostTurn(snap("Hola", { agent: "¡Hola! ¿En qué te puedo ayudar?" }, "hola, hacen envios? cuando cobran?")), { kind: "ask", told: false, greets: false });
  // Un tramo nuevo de la misma conversación no es el inicio: lo que se le contestó en un tramo anterior está en la foto, y alcanza. No hace falta ninguna ficha guardada.
  const later = snap("¿A qué hora cierran?", { agent: "Hoy TKL Inventada A abre de 8 a 20." }, "hola, hacen envios? cuando cobran?");
  assert.deepEqual(whenOrCostTurn({ ...later, segmentStartAt: later.messages[2].at }), { kind: "ask", told: false, greets: false });
  assert.equal(text({ ...later, segmentStartAt: later.messages[2].at }), GREETED.slice("¡Hola! ".length));
  // Aunque en el tramo anterior no haya quedado ninguna respuesta en la foto.
  const alone = snap("¿Me recomendás algo para la tos?", "hola, hacen envios? cuando cobran?");
  assert.deepEqual(whenOrCostTurn({ ...alone, segmentStartAt: alone.messages[1].at }), { kind: "ask", told: false, greets: false });
  // Lo mismo si antes lo atendió una persona del equipo.
  const attended = snap("necesito ayuda", { agent: "Ya lo vemos." }, "hola, hacen envios? cuando cobran?");
  (attended.messages[1] as { author: string }).author = "operator";
  assert.deepEqual(whenOrCostTurn({ ...attended, segmentStartAt: attended.messages[2].at }), { kind: "ask", told: false, greets: false });
  // Una nota interna del agente no es algo que se le haya dicho al cliente, y el menú automático tampoco es una respuesta del equipo.
  const noted = snap("Hola", { agent: "Sugerencia para el operador." }, "hola, hacen envios? cuando cobran?");
  (noted.messages[1] as { isInternalNote: boolean }).isInternalNote = true;
  assert.equal(text(noted), GREETED);
  const menu = snap("Hola", { agent: "Elegí una opción del menú." }, "hola, hacen envios? cuando cobran?");
  (menu.messages[1] as { author: string }).author = "bot";
  assert.equal(text(menu), GREETED);
  // Y no se repite: después de la pregunta con el saludo, lo que sigue no vuelve a saludar.
  assert.equal(whenOrCostTurn(snap("hola, hacen envios? cuando cobran?", { agent: GREETED }, "hola, cuando cobran?")), null);
});

test("lo que contesta a esa pregunta se lee con la pregunta, aunque sea corto", () => {
  const asked = ["hola, hacen envios? cuando cobran?", { agent: whenOrCostText({ told: false, greets: true }) }] as const;
  for (const said of ["el costo", "lo primero", "cuanto sale", "Cuánto cuesta el envío", "el precio", "costo", "cuanto cobran"]) assert.deepEqual(whenOrCostTurn(snap(...asked, said)), { kind: "cost" }, said);
  for (const said of ["lo segundo", "cuando se paga", "el pago", "en qué momento se paga", "cuándo hay que pagar"]) assert.deepEqual(whenOrCostTurn(snap(...asked, said)), { kind: "payment" }, said);
  // Las dos cosas, ninguna, otra consulta o una dirección: no se adivina.
  for (const said of ["las dos cosas", "cuanto sale y cuando se paga", "gracias", "tienen ibuprofeno?", "Calle Inventada 1234"]) assert.equal(whenOrCostTurn(snap(...asked, said)), null, said);
  // Con otra respuesta del agente en el medio ya no contesta a esa pregunta.
  assert.equal(whenOrCostTurn(snap(...asked, "gracias", { agent: "De nada." }, "el costo")), null);
});

test("revisión de Codex: la respuesta a la aclaración vale solo si explica el mensaje entero", () => {
  const asked = ["hola, hacen envios? cuando cobran?", { agent: whenOrCostText({ told: false, greets: true }) }] as const;
  // Una consulta clínica, u otra cosa pegada, no es la respuesta: no alcanza con encontrar «costo» o «cuánto».
  for (const said of ["El costo y qué dosis tomo?", "¿cuánto jarabe inventado puedo tomar?", "cuánto sale el jarabe inventado", "el costo de la crema ficticia", "cuando llega", "cuanto tarda", "el costo? no, mejor paso por la sucursal", "lo primero que necesito es un jarabe inventado"]) {
    assert.equal(whenOrCostTurn(snap(...asked, said)), null, said);
  }
  // Con relleno alrededor sigue siendo la respuesta.
  for (const said of ["el costo por favor", "quería saber el costo", "el costo del envío, gracias", "Lo primero", "el precio del envio", "cuanto sale el envio?", "saber cuánto cuesta"]) assert.deepEqual(whenOrCostTurn(snap(...asked, said)), { kind: "cost" }, said);
  for (const said of ["el momento del pago", "cuándo se paga, gracias", "quería saber cuándo se paga", "en que momento se paga"]) assert.deepEqual(whenOrCostTurn(snap(...asked, said)), { kind: "payment" }, said);
  // Era el costo y pasa la dirección en el mismo mensaje, o en el siguiente sin esperar: sigue con el cálculo.
  for (const said of [["El costo. Calle Inventada 1234"], ["el costo", "Calle Inventada 1234"], ["el costo, es Calle Inventada 1234"]]) assert.deepEqual(whenOrCostTurn(snap(...asked, ...said)), { kind: "cost" }, said.join(" | "));
  assert.equal(whenOrCostTurn(snap(...asked, "el pago. Calle Inventada 1234")), null);
});

test("revisión de Codex: la aclaración no sale de un tramo que ya cerró", () => {
  const closed = snap("hacen envios? cuando cobran?", "Hola");
  assert.equal(whenOrCostTurn({ ...closed, segmentStartAt: closed.messages[1].at }), null);
  // Y la respuesta a una pregunta del tramo anterior, tampoco.
  const answered = snap("hacen envios? cuando cobran?", { agent: whenOrCostText({ told: false, greets: false }) }, "el costo");
  assert.equal(whenOrCostTurn({ ...answered, segmentStartAt: answered.messages[2].at }), null);
  assert.deepEqual(whenOrCostTurn(answered), { kind: "cost" });
});

test("revisión de Codex: «¿y cuánto sale?» es el costo del envío solo si eso es lo último que se le contestó", () => {
  assert.equal(isShippingCostFollowUp(snap("hacen envios?", INFO, "y cuanto sale?")), true);
  // Cambió de tema y se le contestó otra cosa: ya no es el envío.
  assert.equal(isShippingCostFollowUp(snap("hacen envios?", INFO, "cuanto sale el jarabe inventado?", { agent: "Un compañero te confirma el precio de Jarabe inventado en breve." }, "y cuanto sale?")), false);
  // Ya se le dijo el importe: no se le pide la calle de nuevo.
  assert.equal(isShippingCostFollowUp(snap("hacen envios?", INFO, "Calle Inventada 1234", { agent: "El envío a esa dirección sale $6.000." }, "cuanto sale?")), false);
  // Tampoco con lo de un tramo que ya cerró.
  const reopened = snap("hacen envios?", INFO, "cuanto sale?");
  assert.equal(isShippingCostFollowUp({ ...reopened, segmentStartAt: reopened.messages[2].at }), false);
});

test("precisión de Dirección: con el importe ya dicho, «¿cuánto sale?» sin decir de qué se aclara una vez antes de pasar a una persona", () => {
  const told = ["¿Cuánto sale el envío?", { agent: "Pasame tu calle y altura, o una esquina, y te digo el costo." }, "Calle Inventada 1234", { agent: fareText(6000) }];
  const ASK = { agent: COST_OF_WHAT_ASK };
  assert.equal(COST_OF_WHAT_ASK, "¿Querés saber el precio de un producto o el costo del envío?");
  // Pregunta un importe y nada más, justo después del importe o de «es sin cargo».
  for (const said of ["¿Cuánto sale?", "y cuanto sale?", "cuanto es?", "Hola, ¿cuánto cuesta?", "¿Y el precio?", "q sale?", "¿cuánto sale? gracias", "el costo", "qué precio tiene?"]) {
    assert.deepEqual(costOfWhatTurn(snap(...told, said)), { kind: "ask" }, said);
    assert.deepEqual(costOfWhatTurn(snap("¿Cuánto sale el envío a Calle Inventada 1234?", { agent: SHIPPING_FREE_TEXT }, said)), { kind: "ask" }, said);
  }
  // Dice de qué, trae otra cosa, o el importe no es lo último que se le dijo: no es esto.
  for (const said of ["¿cuánto sale el envío?", "cuánto sale el jarabe inventado?", "¿cuánto me sale en total?", "¿cuánto sale? ¿aceptan tarjeta?", "gracias", "Calle Lejana 9000", "¿cuánto sale a Calle Lejana 9000?", "quiero hacer un reclamo, cuánto sale?"]) {
    assert.equal(costOfWhatTurn(snap(...told, said)), null, said);
  }
  assert.equal(costOfWhatTurn(snap("¿Hacen envíos?", INFO, "¿Cuánto sale?")), null);
  assert.equal(costOfWhatTurn(snap(...told, "gracias", { agent: "¡De nada!" }, "¿Cuánto sale?")), null);
  assert.equal(costOfWhatTurn(snap("¿Cuánto sale?")), null);
  // Lo que contesta enseguida se lee con la pregunta.
  for (const said of ["el envío", "el del envio", "lo segundo", "el costo del envío", "cuánto sale el envío", "el delivery", "la segunda"]) assert.deepEqual(costOfWhatTurn(snap(...told, "¿Cuánto sale?", ASK, said)), { kind: "shipping" }, said);
  for (const said of ["el producto", "de un producto", "lo primero", "el precio del producto", "un remedio", "Es el producto, gracias"]) assert.deepEqual(costOfWhatTurn(snap(...told, "¿Cuánto sale?", ASK, said)), { kind: "product", generic: true }, said);
  for (const said of ["el jarabe inventado", "cuánto sale el jarabe inventado?", "el precio de la crema ficticia", "del jarabe inventado"]) assert.deepEqual(costOfWhatTurn(snap(...told, "¿Cuánto sale?", ASK, said)), { kind: "product", generic: false }, said);
  // Repite la pregunta, no elige ninguna, o contesta otra cosa: no se adivina, y no se pregunta otra vez.
  for (const said of ["¿cuánto sale?", "el precio", "eso, cuánto sale", "gracias", "no, nada", "ninguno", "¿aceptan tarjeta?", "ok", "quiero hacer un reclamo", "Calle Lejana 9000",
    "mirá, en realidad te quería preguntar otra cosa que no tiene nada que ver con esto"]) assert.equal(costOfWhatTurn(snap(...told, "¿Cuánto sale?", ASK, said)), null, said);
  // Vale para lo que contesta enseguida: con otra cosa en el medio ya no es la respuesta.
  assert.equal(costOfWhatTurn(snap(...told, "¿Cuánto sale?", ASK, "gracias", { agent: "Un compañero del equipo te responde en breve." }, "el envío")), null);
  // Dijo que era un producto, se le preguntó cuál, y lo nombra. Solo si esa pregunta vino de la aclaración.
  const which = [...told, "¿Cuánto sale?", ASK, "el producto", { agent: PRICE_ASK_TEXT }];
  assert.deepEqual(costOfWhatTurn(snap(...which, "el jarabe inventado")), { kind: "product", generic: false });
  for (const said of ["¿cuánto sale?", "no sé", "gracias", "el envío", "¿aceptan tarjeta?"]) assert.equal(costOfWhatTurn(snap(...which, said)), null, said);
  assert.equal(costOfWhatTurn(snap("necesito un precio", { agent: PRICE_ASK_TEXT }, "el jarabe inventado")), null);
  // Una sola vez por tramo: lo de un tramo que cerró no cuenta, ni para preguntar de nuevo ni como respuesta.
  const again = snap(...told, "¿Cuánto sale?", ASK, "el producto", { agent: PRICE_ASK_TEXT }, "el jarabe inventado", { agent: "Un compañero te confirma el precio en breve." }, "Calle Inventada 1234", { agent: fareText(6000) }, "¿cuánto sale?");
  assert.equal(costOfWhatTurn(again), null);
  assert.deepEqual(costOfWhatTurn({ ...again, segmentStartAt: again.messages[10].at }), { kind: "ask" });
  const reopened = snap(...told, "¿Cuánto sale?", ASK, "el envío");
  assert.equal(costOfWhatTurn({ ...reopened, segmentStartAt: reopened.messages[6].at }), null);
});

console.log(`\nshipping: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);

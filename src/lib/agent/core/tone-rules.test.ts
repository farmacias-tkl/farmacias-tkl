/**
 * Control de tono. PURO. Textos inventados.
 *
 *   npx tsx src/lib/agent/core/tone-rules.test.ts
 */
import assert from "node:assert/strict";
import { PRICE_DISCLAIMER } from "../knowledge/offer-text";
import { INSURER_UNDER_REVIEW_ORDER_TEXT, INSURER_UNDER_REVIEW_TEXT, insurerTexts, programTexts } from "./insurer-reply";
import {
  ASSISTANT_IDENTITY_PREFIX, ASSISTANT_IDENTITY_TEXT, asksIdentity, emojiCount, statesIdentity, exclamationCount, isIdentityQuestion, MAX_EMOJIS, MAX_EXCLAMATIONS, MAX_QUESTIONS, questionCount, toneViolation,
} from "./tone-rules";
import { dropClosingQuestion } from "./tone-rules";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("un mensaje de mostrador pasa", () => {
  for (const t of [
    "Dale, te lo anotamos.", "¿Lo retirás o te lo mandamos?", "Hoy abrimos de 08:00 a 20:00.", "Sí, te confirmamos: tenemos esa promo este mes.",
    "Ya le paso tu pedido a un compañero que te confirma la cobertura.", "Si preferís, te paso con una persona del equipo.",
    "Buenas tardes. Hoy abrimos de 08:00 a 20:00, cualquier cosa nos avisás.", "En breve te atiende una persona.",
    "Podés procesar la compra en la tienda online.", "La asistencia es en el mostrador.",
  ]) assert.equal(toneViolation(t), null, t);
});

test("frases de trato formal o de trámite", () => {
  for (const t of [
    "Estimado cliente, hoy abrimos de 08:00 a 20:00.", "Estimada clienta: abrimos a las 08:00.", "ESTIMADOS CLIENTES, abrimos a las 08:00.",
    "Su solicitud fue recibida.", "Recibimos su solicitud.", "Su solicitud ha sido procesada.", "¿En qué más puedo asistirle?",
    "Quedamos para asistirlo.", "Con gusto vamos a asistirte.", "Estamos procesando tu pedido.", "Tu pedido fue procesado.",
  ]) assert.equal(toneViolation(t), "TONE_PHRASE", t);
});

test("tecnicismos", () => {
  for (const t of [
    "Lo veo en el sistema.", "Según nuestros sistemas, abrimos a las 08:00.", "Según nuestro sistema, abrimos a las 08:00.", "El sistema no lo muestra.",
    "Es un tema del sistema.", "No figura en la base de datos.", "No figura en la base  de  datos.",
    "Te estoy derivando a un agente.", "Derivando tu consulta.", "Te derivo con un compañero.", "Te derivamos con la sucursal.", "Te paso con un agente.",
    "Te comunico con un agente.", "Ya te pasamos con una agente.", "Te vamos a comunicar con un agente.",
  ]) assert.equal(toneViolation(t), "TONE_PHRASE", t);
});

test("un carácter invisible o de ancho completo no esconde una frase ni una pregunta", () => {
  assert.equal(toneViolation("Estimado\u200Bcliente, hoy abrimos."), "TONE_PHRASE");
  assert.equal(toneViolation("Lo veo en el sis\u00ADtema."), "TONE_PHRASE");
  assert.equal(toneViolation("Lo veo en el\u00A0sistema."), "TONE_PHRASE");
  assert.equal(questionCount("¿Venís hoy？ ¿Te lo guardamos？"), 2);
  assert.equal(questionCount("¿Venís hoy؟ ¿Te lo guardo؟"), 2);
  // Sin el cierre, cuenta la apertura.
  assert.equal(questionCount("¿Venís hoy ¿Te lo guardamos"), 2);
  assert.equal(exclamationCount("¡Dale！ ¡Te esperamos！"), 2);
  assert.equal(exclamationCount("¡Dale ¡Te esperamos"), 2);
  assert.equal(toneViolation("¿Venís hoy？ ¿Te lo guardamos？"), "MULTIPLE_QUESTIONS");
  assert.equal(toneViolation("¡Dale！ ¡Te esperamos！"), "TOO_MANY_EXCLAMATIONS");
  // Una pregunta con solo el cierre y otra con solo la apertura son dos.
  assert.equal(questionCount("Venís hoy? ¿Te lo guardo"), 2);
  assert.equal(exclamationCount("Dale! ¡Te esperamos"), 2);
  assert.deepEqual([questionCount("¿¿En serio??"), questionCount("¿Venís hoy?"), exclamationCount("¡¡Dale!!"), exclamationCount("¡Hola!")], [1, 1, 2, 1]);
  assert.deepEqual([exclamationCount("¡¡Dale"), exclamationCount("Dale!!"), exclamationCount("¡Dale! ¡Listo!")], [2, 2, 2]);
  // Un guion opcional dentro de una palabra y un espacio de ancho cero entre dos, en el mismo texto.
  assert.equal(toneViolation("Es\u00ADtimado\u200Bcliente, hoy abrimos."), "TONE_PHRASE");
  // Un símbolo de marca no es un emoji.
  assert.equal(emojiCount("Tenemos Marca® y Otra™ 😊"), 1);
});

test("'sistema' y 'agente' sueltos no son un tecnicismo", () => {
  for (const t of [
    "La crema viene en pasta con un agente hidratante.", "Pasta dental con un agente blanqueador.",
    "Sí, tenemos sistema de puntos.", "Hay un sistema de puntos para clientes.", "Con el sistema de puntos sumás en cada compra.", "Es un control sistemático.",
    "Sumás en nuestro sistema de puntos.", "Lo trae un agente de propaganda médica.", "Es un agente hidratante.",
  ]) assert.equal(toneViolation(t), null, t);
});

test("como mucho un emoji y un signo de exclamación", () => {
  assert.deepEqual([MAX_EMOJIS, MAX_EXCLAMATIONS], [1, 1]);
  // Un emoji compuesto (con tono de piel, con unión, una bandera) cuenta uno.
  for (const [t, n] of [["Dale", 0], ["Dale 😊", 1], ["Dale 👍🏽", 1], ["Dale 👩‍⚕️", 1], ["Dale 🇦🇷", 1], ["Dale ❤️", 1], ["Dale 😊👍", 2], ["😊 Dale 😊", 2], ["Abrimos de 08:00 a 20:00 :)", 0]] as const) {
    assert.equal(emojiCount(t), n, t);
  }
  // "¡Hola!" es una exclamación: se cuenta el cierre.
  for (const [t, n] of [["Dale.", 0], ["¡Dale!", 1], ["Dale!", 1], ["¡Hola! ¡Dale!", 2], ["Dale!!", 2], ["¡¡Dale!!", 2]] as const) assert.equal(exclamationCount(t), n, t);
  for (const t of ["¡Dale! Te lo anotamos 😊", "Hoy abrimos de 08:00 a 20:00 😊", "¡Hola! Hoy abrimos de 08:00 a 20:00."]) assert.equal(toneViolation(t), null, t);
  for (const t of ["Dale 😊👍", "Hola 😊 hoy abrimos de 08:00 a 20:00 🙌"]) assert.equal(toneViolation(t), "TOO_MANY_EMOJIS", t);
  for (const t of ["¡Hola! ¡Hoy abrimos de 08:00 a 20:00!", "Dale!!", "¡Genial! ¡Dale! ¡Te esperamos!"]) assert.equal(toneViolation(t), "TOO_MANY_EXCLAMATIONS", t);
});

test("nunca dice que es una persona ni niega ser un bot", () => {
  for (const t of [
    "Soy una persona.", "Sí, soy una persona real.", "Soy humano.", "Soy un ser humano.", "Soy una operadora de la farmacia.", "Soy un operador.",
    "No soy un bot.", "No soy un robot, tranquilo.", "No soy una máquina.", "No soy una maquina.", "No soy una IA.", "No soy una inteligencia artificial.",
    "Estás hablando con una persona.", "Hablás con una persona.", "Sí, hablas con un humano.", "Te está atendiendo una persona.",
  ]) assert.equal(toneViolation(t), "IDENTITY_CLAIM", t);
  // Con artículo, con otro oficio, o presentándose: el agente no dice "soy" nada que no sea el asistente.
  for (const t of [
    "Soy la operadora de la farmacia.", "Soy el farmacéutico.", "Soy una empleada de la sucursal.", "Soy Lunoria, de la farmacia.", "Hola, soy del equipo de la farmacia.",
    "No soy el asistente de TKL.", "No soy una persona.", "Hablás con la operadora.", "Te está atendiendo la farmacéutica.",
    // La frase del asistente no habilita lo que venga pegado.
    "Soy el asistente de TKL, un farmacéutico de la sucursal.", "Soy el asistente de TKL y también una persona.", "Soy el asistente de TKL... y también una persona.",
  ]) assert.equal(toneViolation(t), "IDENTITY_CLAIM", t);
  // Ofrecer el pase a una persona, o decir qué es, no es afirmar que lo es.
  for (const t of [ASSISTANT_IDENTITY_TEXT, "Te paso con una persona del equipo.", "En un rato te atiende una persona."]) assert.equal(toneViolation(t), null, t);
});

test("una sola pregunta por mensaje", () => {
  assert.equal(MAX_QUESTIONS, 1);
  assert.equal(questionCount("Hoy abrimos de 08:00 a 20:00."), 0);
  assert.equal(questionCount("¿Lo retirás o te lo mandamos?"), 1);
  assert.equal(questionCount("¿¿En serio??"), 1);
  assert.equal(questionCount("¿Lo retirás? ¿O te lo mandamos?"), 2);
  assert.equal(toneViolation("¿Lo retirás o te lo mandamos?"), null);
  assert.equal(toneViolation("¿Lo retirás? ¿O te lo mandamos?"), "MULTIPLE_QUESTIONS");
  assert.equal(toneViolation("Abrimos a las 08:00. ¿Venís hoy? ¿Te lo guardo? ¿Algo más?"), "MULTIPLE_QUESTIONS");
});

test("la pregunta del cliente por quién lo atiende", () => {
  for (const t of [
    "¿Sos un bot?", "sos un robot?", "Hola, ¿hablo con una persona?", "¿Estoy hablando con una persona o con una máquina?", "Disculpe, ¿usted es una persona?",
    "¿Es usted un robot?", "esto es un bot?", "¿Me atiende una persona?", "¿Sos una IA?", "¿sos humano?", "¿Sos una persona real?", "¿Es una respuesta automática?",
    "¿Sos una inteligencia artificial?", "Buenas tardes, ¿me está atendiendo una persona?", "Buenas tardes. ¿Sos un bot?", "¿Sos un bot posta?",
    "¿Quién me atiende?", "Hola, ¿con quién hablo?", "¿Con quién estoy hablando?", "¿Sos un programa?", "¿Sos un bot? Gracias.", "Sos un bot, no?",
    "¿Sos un bot o qué?", "Pero ¿sos una persona de verdad?", "¿Sos un bot de TKL?", "¿Sos un bot, cierto?", "¿Sos un bot de la farmacia?", "Perdón, ¿estoy hablando con una persona realmente?",
  ]) assert.equal(isIdentityQuestion(t), true, t);
});

test("pedir una persona, o preguntar otra cosa, no es esa pregunta", () => {
  for (const t of [
    "Quiero hablar con una persona.", "¿Me pasás con una persona?", "Necesito un operador.", "¿A qué hora abren?", "Soy una persona mayor, ¿me ayudan?",
    // Corto, pero con otra consulta: no es solo la pregunta.
    "¿Sos un bot? ¿A qué hora cierran hoy?", "Sos un bot? necesito el horario de hoy", "¿Hablo con una persona? Quiero una crema",
    // Otra consulta de una sola palabra, y una pregunta por un beneficio.
    "¿Sos un bot? ¿Horarios?", "¿Sos un bot? Promos", "¿Es un programa de puntos?", "¿Es un programa?",
    // Una palabra de más ya puede ser otra consulta, también detrás de una coma.
    "¿Es una máquina de afeitar?", "¿Sos un bot, horarios?", "¿Es un robot aspirador?",
    "¿Tienen robots de cocina?", "",
    // Con otra consulta adentro sigue el camino normal.
    "¿Sos un bot? Igual necesito saber a qué hora abren hoy y si puedo pasar a retirar un pedido que dejé encargado ayer a la tarde.",
  ]) assert.equal(isIdentityQuestion(t), false, t);
});

test("la pregunta por quién atiende, también dentro de un mensaje con otra consulta", () => {
  for (const t of [
    "¿Sos un bot?", "¿Sos un bot? ¿A qué hora cierran hoy?",
    "¿Sos un bot? Igual necesito saber a qué hora abren hoy y si puedo pasar a retirar un pedido que dejé encargado ayer a la tarde.",
  ]) assert.equal(asksIdentity(t), true, t);
  for (const t of ["¿A qué hora cierran hoy?", "Quiero hablar con una persona.", "Soy una persona mayor, ¿me ayudan con el pedido de ayer?", ""]) assert.equal(asksIdentity(t), false, t);
  assert.ok(ASSISTANT_IDENTITY_TEXT.startsWith(`${ASSISTANT_IDENTITY_PREFIX} `));
  for (const t of ["¿Sos un bot? ¿Horarios?", "¿Con quién hablo? Necesito el horario"]) assert.equal(asksIdentity(t), true, t);
  // Si lo que redactó el modelo ya lo dice, no se repite; una negación o un texto parecido no cuentan.
  for (const t of ["Soy el asistente de TKL. Hoy abrimos.", "Soy  el asistente de TKL. Hoy abrimos.", "Hola, soy el asistente de TKL."]) assert.equal(statesIdentity(t), true, t);
  for (const t of ["Hoy abrimos de 08:00 a 20:00.", "No soy el asistente de TKL.", "Es el asistente de TKL."]) assert.equal(statesIdentity(t), false, t);
});

test("la respuesta fija dice qué es, ofrece una persona y cumple la guía", () => {
  assert.equal(ASSISTANT_IDENTITY_TEXT, "Soy el asistente de TKL. Si preferís, te paso con una persona del equipo.");
  assert.equal(toneViolation(ASSISTANT_IDENTITY_TEXT), null);
});

test("los textos que arma el código no chocan con el control", () => {
  const texts = [
    INSURER_UNDER_REVIEW_TEXT, INSURER_UNDER_REVIEW_ORDER_TEXT, PRICE_DISCLAIMER,
    insurerTexts.pickup("Inventada A", "Obra Social Alfa"), insurerTexts.delivery("Obra Social Alfa"), insurerTexts.allBranches("Obra Social Alfa"),
    insurerTexts.otherBranches("en TKL Inventada A", "Obra Social Alfa", true), insurerTexts.otherBranches("en TKL Inventada A o TKL Inventada B", "Obra Social Alfa", false),
    insurerTexts.someBranches("en CABA: Inventada A y Inventada B", "Obra Social Alfa"),
    programTexts.accepted("Programa Gamma"), programTexts.someBranches("en CABA: Inventada A y Inventada B", "Programa Gamma"),
  ];
  for (const t of texts) assert.equal(toneViolation(t), null, t);
});

test("una respuesta informativa no cierra con una pregunta que empuja: se saca la pregunta", () => {
  for (const [text, expected] of [
    ["Aceptamos tarjeta de débito. ¿Pasás por la farmacia?", "Aceptamos tarjeta de débito."],
    ["Aceptamos tarjeta de débito. ¿Pasás por la farmacia? 🙂", "Aceptamos tarjeta de débito."],
    ["Sí, tomamos la presión. Te lo preparo?", "Sí, tomamos la presión."],
    ["¡Dale! Se retira en el mostrador. ¿Venís hoy?", "¡Dale! Se retira en el mostrador."],
    ["Se retira en el mostrador.\n¿Te lo guardo?", "Se retira en el mostrador."],
    ["Aceptamos débito. ¿Pasás a retirar? ¿O preferís que te lo guardemos?", "Aceptamos débito."],
    // La pregunta empieza en su signo de apertura: lo de antes de la coma es contenido y queda.
    ["Aceptamos débito. Con crédito hay recargo, ¿venís?", "Aceptamos débito. Con crédito hay recargo."],
    ["Aceptamos débito ¿pasás hoy?", "Aceptamos débito."],
    ["Aceptamos débito. ¿Pasás? 👍🏻", "Aceptamos débito."],
  ] as const) assert.equal(dropClosingQuestion(text), expected, text);
});

test("sin una pregunta al final, o si la respuesta es solo la pregunta, queda como está", () => {
  for (const text of ["Aceptamos tarjeta de débito.", "¿Para qué día la necesitás?", "¿Es para hoy? Se retira en el mostrador.", "", "Abrimos de 8 a 20 🙂"]) {
    assert.equal(dropClosingQuestion(text), text, text);
  }
});

console.log(`\ntone-rules: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);

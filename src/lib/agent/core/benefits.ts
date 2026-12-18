/**
 * Los descuentos y beneficios (Dirección, 17/12): hoja "Descuentos y beneficios".
 *
 * Un beneficio es un descuento que no es una promoción de un producto: el de una tarjeta de un
 * diario, el de una billetera, un cupón, el del pago en efectivo. Cada fila de la hoja es un
 * beneficio con un rubro. La respuesta la arma el código, entera, en los dos modos: el modelo no
 * toca ningún número.
 *
 * Primera versión: se contesta cuando el cliente nombra el beneficio. Se dice qué es, qué días,
 * dónde vale y con qué se suma o no. Si pregunta por un día, primero va si ese día aplica (un
 * beneficio por día no aplica si cae feriado). No se calcula cuánto paga el cliente ni se confirma
 * para una compra en particular: con un producto, un precio o cualquier otra cosa en la misma
 * consulta, esto no contesta. Si pregunta si se suma con algo y la hoja no lo dice, pasa a una persona.
 *
 * PURO.
 */
import { withoutDays, type KnownDay } from "./asked-day";
import { joinNames } from "./branch-list";
import { branchLabel, dateSaid } from "./hours-text";
import { isPlainName } from "./insurer-reply";
import { asksShipping } from "./shipping";

export type BenefitCategory = "medicamentos" | "perfumeria_masiva" | "perfumeria" | "dermocosmetica" | "toda_la_compra";
export type BenefitPlace = "mostrador" | "envio" | "tienda_online";
export type BenefitTarget = "obra_social" | "efectivo" | "promociones";

export interface BenefitRow {
  category: BenefitCategory;
  /** "20", "12,5": un porcentaje sobre el precio de venta al público. Va este o el importe. */
  percent: string | null;
  /** "2000": un importe fijo. */
  amount: string | null;
  excludes: readonly BenefitCategory[];
  /** Lo mínimo que tiene que quedar a cargo del cliente para que aplique. */
  minimum: string | null;
  onePerPurchase: boolean;
  /** Las sucursales donde vale esa fila. Vacía: todas. */
  branchIds: readonly string[];
}
export interface Benefit {
  name: string;
  aliases: readonly string[];
  /** La obra social o el convenio con que está cargado en la hoja "Obras sociales", si lo está. */
  insurerId: string | null;
  /** 1: lunes … 7: domingo. Vacía: todos los días. */
  days: readonly number[];
  places: readonly BenefitPlace[];
  /** Con qué se suma, y con qué no. De lo que no está en ninguna de las dos no se sabe. */
  adds: readonly BenefitTarget[];
  notAdds: readonly BenefitTarget[];
  /** Hasta qué día vale, si la hoja lo dice. */
  until: string | null;
  rows: readonly BenefitRow[];
}

export interface BenefitContext {
  /** La sucursal de la conversación, si se sabe. */
  branchId: string | null;
  /** La que nombra el cliente en esta consulta. */
  namedBranchId: string | null;
  branchNames: Readonly<Record<string, string>>;
  publicBranchIds: readonly string[];
  /** Los días por los que pregunta, ya resueltos. Vacía: ninguno. */
  asked: readonly KnownDay[];
}

const DAYS_SAID = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábados", "domingos"];
const CATEGORY_IN: Record<BenefitCategory, string> = { medicamentos: " en medicamentos", perfumeria_masiva: " en perfumería masiva", perfumeria: " en perfumería", dermocosmetica: " en dermocosmética", toda_la_compra: "" };
const CATEGORY_NAME: Record<BenefitCategory, string> = { medicamentos: "medicamentos", perfumeria_masiva: "perfumería masiva", perfumeria: "perfumería", dermocosmetica: "dermocosmética", toda_la_compra: "toda la compra" };
const PLACES: ReadonlyArray<[BenefitPlace, string]> = [["mostrador", "el mostrador"], ["envio", "envíos"], ["tienda_online", "la tienda online"]];
const TARGETS: ReadonlyArray<[BenefitTarget, string]> = [["obra_social", "al descuento de la obra social"], ["efectivo", "al descuento por efectivo"], ["promociones", "a las promociones"]];

/** "2000" → "$2.000"; "2000,5" → "$2.000,5". */
const money = (written: string): string => { const [whole, cents] = written.replace(".", ",").split(","); return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}${cents === undefined ? "" : `,${cents}`}`; };
const weekdayNumber = (date: string): number => { const n = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)))).getUTCDay(); return n === 0 ? 7 : n; };
const daysSaid = (days: readonly number[]): string => `los ${joinNames([...days].sort((a, b) => a - b).map((d) => DAYS_SAID[d - 1]))}`;

/**
 * Lo que se dice de ese beneficio. `branch`: cambia con la sucursal y no se sabe cuál es: hay que
 * preguntarla. `null`: un nombre de los que cargó una persona no se puede escribir tal cual.
 */
export function benefitText(b: Benefit, c: BenefitContext): { kind: "text"; text: string } | { kind: "branch" } | null {
  if (!isPlainName(b.name) || b.rows.length === 0) return null;
  const nameOf = (id: string): string | null => { const name = Object.hasOwn(c.branchNames, id) ? String(c.branchNames[id]) : ""; return isPlainName(name) ? name : null; };
  const cover = (row: BenefitRow) => (row.branchIds.length === 0 ? [...c.publicBranchIds] : c.publicBranchIds.filter((id) => row.branchIds.includes(id)));
  // Filas con sucursales distintas: el beneficio es distinto según la sucursal (el descuento por efectivo, o un rubro que está solo en algunas).
  const sameCover = (x: BenefitRow, y: BenefitRow) => { const a = cover(x), z = cover(y); return a.length === z.length && a.every((id) => z.includes(id)); };
  const perBranch = b.rows.some((row) => !sameCover(row, b.rows[0]));
  let rows = [...b.rows];
  let at = "", where = "";
  const lead: string[] = [];
  if (perBranch) {
    const branchId = c.namedBranchId ?? c.branchId;
    if (branchId === null) return { kind: "branch" };
    const name = nameOf(branchId);
    if (name === null) return null;
    rows = rows.filter((row) => cover(row).includes(branchId));
    if (rows.length === 0) return { kind: "text", text: `Con ${b.name}, en ${branchLabel(name)} no aplica.` };
    at = `, en ${branchLabel(name)}`;
  } else {
    const inside = c.publicBranchIds.filter((id) => rows.some((row) => cover(row).includes(id)));
    const outside = c.publicBranchIds.filter((id) => !inside.includes(id));
    if (inside.length === 0) return null;
    if (outside.length > 0) {
      const few = outside.length <= 3 && inside.length > outside.length;
      const names = (few ? outside : inside).map(nameOf);
      if (names.some((name) => name === null)) return null;
      where = few ? `, en todas las sucursales menos ${joinNames(names as string[])}` : `, en ${inside.length === 1 ? "la sucursal" : "las sucursales"} ${joinNames(names as string[])}`;
    }
    if (c.namedBranchId !== null && outside.includes(c.namedBranchId)) {
      const name = nameOf(c.namedBranchId);
      if (name === null) return null;
      lead.push(`En ${branchLabel(name)} no vale.`);
    }
  }
  // Si pregunta por un día: si ese día aplica. Uno por día no aplica cuando cae feriado.
  if (b.days.length > 0 && c.asked.length <= 2) {
    for (const day of c.asked) {
      const when = day.offset === 0 ? "Hoy" : day.offset === 1 ? "Mañana" : `El ${day.dayName} ${dateSaid(day.date)}`;
      const itsDay = b.days.includes(weekdayNumber(day.date));
      // Ese día ya no está vigente.
      if (b.until !== null && day.date > b.until) { lead.push(`${when} no aplica: vale hasta el ${dateSaid(b.until)}.`); continue; }
      lead.push(itsDay && !day.holiday ? `${when} aplica.` : itsDay ? `${when} no aplica porque es feriado.` : `${when} no aplica: vale ${daysSaid(b.days)}.`);
    }
  }
  const offers = rows.map((row, i) => (row.percent !== null
    ? `${row.percent}%${i === 0 || rows[i - 1].percent === null ? " de descuento" : ""}${CATEGORY_IN[row.category]}`
    : `${money(row.amount ?? "0")} de descuento${row.category === "toda_la_compra" ? " por compra" : CATEGORY_IN[row.category]}`));
  // El mínimo se dice si es el mismo en todo lo que se ofrece; con mínimos distintos no hay una frase que valga.
  if (rows.some((row) => row.minimum !== rows[0].minimum)) return null;
  const minimum = rows[0].minimum;
  const excludes = [...new Set(rows.flatMap((row) => row.excludes))];
  const inPlaces = PLACES.filter(([place]) => b.places.includes(place)).map(([, said]) => said);
  const notInPlaces = PLACES.filter(([place]) => !b.places.includes(place)).map(([, said]) => said);
  if (inPlaces.length === 0) return null;
  const said = (targets: readonly BenefitTarget[], last: string) => joinNames(TARGETS.filter(([target]) => targets.includes(target)).map(([, text]) => text), last);
  const sentences = [
    ...lead,
    `Con ${b.name}${b.days.length > 0 ? `, ${daysSaid(b.days)}` : ""}${at} tenés ${joinNames(offers)}${rows.some((row) => row.percent !== null) ? ", sobre el precio de venta al público" : ""}`
      + (minimum === null ? "." : ` si lo que queda a tu cargo, después de la obra social, es de ${money(minimum)} o más. Con menos no aplica.`),
    ...(excludes.length > 0 ? [`No incluye ${joinNames(excludes.map((category) => CATEGORY_NAME[category]), "ni")}.`] : []),
    ...(rows.some((row) => row.onePerPurchase) ? ["Es uno por compra."] : []),
    ...(b.days.length > 0 ? ["Si ese día es feriado, no aplica."] : []),
    `${inPlaces.length === 1 ? `Vale solo en ${inPlaces[0]}` : `Vale en ${joinNames(inPlaces, "y en").replace(/, /g, ", en ")}${notInPlaces.length > 0 ? `, no en ${notInPlaces.join(" ni en ")}` : ""}`}${where}.`,
    ...(b.adds.length > 0 ? [`Se suma ${said(b.adds, "y")}.`] : []),
    ...(b.notAdds.length > 0 ? [`No se suma ${said(b.notAdds, "ni")}.`] : []),
    ...(b.until !== null ? [`Vale hasta el ${dateSaid(b.until)}.`] : []),
  ];
  return { kind: "text", text: sentences.join(" ") };
}

const PLACE_NOTICE: Record<BenefitPlace, string> = { mostrador: "comprando en el mostrador", envio: "en pedidos con envío", tienda_online: "en la tienda online" };
/**
 * Un pedido con una modalidad en la que ese beneficio no vale (17/12): "El descuento de X vale solo comprando en el mostrador."
 * El pedido sigue igual. `null`: vale en esa modalidad, o el nombre no se puede escribir tal cual.
 */
export function benefitPlaceNotice(b: Benefit, place: BenefitPlace): string | null {
  const where = PLACES.filter(([p]) => b.places.includes(p)).map(([p]) => PLACE_NOTICE[p]);
  if (b.places.includes(place) || where.length === 0 || !isPlainName(b.name)) return null;
  return `El descuento ${/^(?:pago|descuento)\b/i.test(b.name) ? "por" : "de"} ${b.name} vale solo ${joinNames(where, "o")}.`;
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/[^A-Z0-9%]+/g, " ").trim();
/** Como deja el filtro una obra social nombrada. Cualquier otra marca suya es un dato que no tiene que ver con esto. */
const INSURER_MARK = /\[OBRA SOCIAL\]/g;
const OTHER_MARK = /\[(?!OBRA SOCIAL\])[^\]]*\]/;
const has = (folded: string, words: string) => ` ${folded} `.includes(` ${words} `);
/** El descuento por pagar en efectivo: se reconoce también sin su nombre, con "efectivo" y "descuento" en la misma consulta. */
const isCash = (b: Benefit) => /(?<![A-Z])EFECTIVO(?![A-Z])/.test(fold(b.name));
const SAYS_CASH = /(?<![A-Z])(?:EFECTIVO|CONTADO|CASH)(?![A-Z])/;
const SAYS_DISCOUNT = /(?<![A-Z])(?:DESCUENT[A-Z]*|REBAJ[A-Z]*|BONIFIC[A-Z]*|BENEFICIOS?|POR CIENTO)(?![A-Z])|%/;

/** Los beneficios que nombra ese texto (el que deja el filtro), por su nombre, un alias o la obra social con que están cargados. */
export function benefitsNamed(text: string, benefits: readonly Benefit[], insurerIds: readonly string[]): Benefit[] {
  const folded = fold(text.replace(INSURER_MARK, " "));
  return benefits.filter((b) => (b.insurerId !== null && insurerIds.includes(b.insurerId))
    || [b.name, ...b.aliases].some((name) => fold(name) !== "" && has(folded, fold(name)))
    || (isCash(b) && SAYS_CASH.test(folded) && SAYS_DISCOUNT.test(folded)));
}

/** Las palabras de una consulta por un beneficio, y las que la acompañan sin cambiarla. Con cualquier otra, es otra consulta. */
const ALLOWED = new Set((
  "HOLA BUENAS BUENOS BUEN DIA DIAS TARDE TARDES NOCHE NOCHES COMO ESTAS ESTAN TODO BIEN QUE TAL QUERIA QUISIERA QUIERO CONSULTAR CONSULTARTE CONSULTARLES PREGUNTAR PREGUNTARTE SABER SI EL LOS LA LAS LO LE LES UN UNA CUAL CUALES ES SON ESTA ESTE ESE ESA ESO "
  + "USTEDES UDS VOS DISCULPA DISCULPEN PERDON CONSULTA PREGUNTA POR FAVOR PORFA Y O ME TE SE NOS PODRIAS PODRIAN DECIR DECIRME GRACIAS MUCHAS PARA A AL DE DEL EN CON TAMBIEN ADEMAS FARMACIA TKL OK DALE AH BUENO GENIAL MI TENGO SOY SOCIO SOCIA "
  + "DESCUENTO DESCUENTOS BENEFICIO BENEFICIOS REBAJA TIENEN TENES TIENE HACEN HACE HAY ACEPTAN ACEPTA TRABAJAN TRABAJA TOMAN TOMA RECIBEN TARJETA CLUB CUPON CUPONES VALE VALEN SIRVE SIRVEN APLICA APLICAN FUNCIONA SIGUE VIGENTE USAR USARLO USARLA USO "
  + "CUANTO CUANDO DONDE SUCURSAL SUCURSALES LOCAL LOCALES TODAS TODOS TODA ALGUN ALGUNA CUALQUIER COMPRA COMPRAS SUMA SUMAN SUMAR ACUMULA ACUMULAN ACUMULAR ACUMULABLE COMBINA COMBINAN COMBINAR PUEDE PUEDEN PUEDO JUNTO JUNTOS ENCIMA APARTE "
  + "OBRA SOCIAL OBRAS SOCIALES PREPAGA MUTUAL COBERTURA EFECTIVO CONTADO PROMO PROMOS PROMOCION PROMOCIONES OFERTA OFERTAS PAGO PAGANDO PAGAR PAGAS MEDICAMENTOS REMEDIOS PERFUMERIA DERMOCOSMETICA MOSTRADOR ENVIO ENVIOS DOMICILIO ONLINE TIENDA WEB FERIADO FERIADOS %"
).split(" "));
/** Lo que puede decir una oración que no nombra el beneficio sin ser otra consulta: un saludo, o con qué se suma ("¿y con la obra social?"). */
const AROUND = new Set((
  "HOLA BUENAS BUENOS BUEN DIA DIAS TARDE TARDES NOCHE NOCHES COMO ESTAS ESTAN TODO BIEN QUE TAL QUERIA QUISIERA QUIERO CONSULTAR CONSULTARTE CONSULTARLES PREGUNTAR PREGUNTARTE SABER UNA UN CONSULTA PREGUNTA POR FAVOR PORFA GRACIAS MUCHAS "
  + "DISCULPA DISCULPEN PERDON OK DALE AH BUENO GENIAL Y O SI SE EL LA LOS LAS CON DE DEL A AL EN ME TAMBIEN ADEMAS ES SON MI TENGO APLICA VALE SIRVE DESCUENTO DESCUENTOS SUMA SUMAN SUMAR ACUMULA ACUMULAN ACUMULAR ACUMULABLE COMBINA COMBINAN COMBINAR "
  + "PUEDE PUEDEN PUEDO JUNTO JUNTOS OBRA SOCIAL OBRAS SOCIALES PREPAGA MUTUAL COBERTURA EFECTIVO CONTADO PROMO PROMOS PROMOCION PROMOCIONES OFERTA OFERTAS"
).split(" "));
const COMBINES = /(?<![A-Z])(?:SUMA|SUMAN|SUMAR|ACUMULA|ACUMULAN|ACUMULAR|ACUMULABLE|COMBINA|COMBINAN|COMBINAR|JUNTO|JUNTOS|ADEMAS|ENCIMA|APARTE)(?![A-Z])/;
const SAYS_INSURER = /(?<![A-Z])(?:OBRAS? SOCIAL(?:ES)?|PREPAGA|MUTUAL|COBERTURA)(?![A-Z])/;
const ASKS_TOTAL = /(?<![A-Z])CUANTO (?:ME |TE |SE |NOS )?(?:PAGO|PAGAS|PAGAR|PAGARIA|PAGA|SALE|SALDRIA|CUESTA|QUEDA|QUEDARIA|ES|SERIA)(?![A-Z])/;
const ASKS_PRODUCTS = /(?<![A-Z])(?:QUE|CUALES) (?:MEDICAMENTOS|REMEDIOS|PRODUCTOS|COSAS)(?![A-Z])/;
const SAYS_PROMOTION = /(?<![A-Z])(?:PROMOS?|PROMOCION(?:ES)?|OFERTAS?)(?![A-Z])/;

export interface BenefitTurn {
  benefits: Benefit[];
  /** Con qué pregunta si se suma. Vacía: no lo pregunta. `unknown`: lo pregunta y no se puede saber con qué. */
  targets: BenefitTarget[] | "unknown";
}

/**
 * ¿Lo que está sin contestar es una consulta por un beneficio, y nada más? `texts`: lo que deja el
 * filtro de cada mensaje. `insurerIds`: las obras sociales que nombra. `null`: no nombra ninguno,
 * o trae algo más (un producto, un precio, otra pregunta, un dato personal).
 */
export function readBenefitTurn(texts: readonly string[], o: { benefits: readonly Benefit[]; insurerIds: readonly string[]; branchNames: readonly string[] }): BenefitTurn | null {
  const joined = texts.join(" . ");
  const benefits = benefitsNamed(joined, o.benefits, o.insurerIds);
  if (benefits.length === 0 || OTHER_MARK.test(joined)) return null;
  // Una consulta de envío al lado ("¿hacen envíos y tienen descuento con…?") es otra consulta.
  if (asksShipping(joined)) return null;
  // Cuánto termina pagando, o qué productos entran: eso no lo dice la hoja.
  if (ASKS_TOTAL.test(fold(joined)) || ASKS_PRODUCTS.test(fold(joined))) return null;
  // Oración por oración: lo que queda después de sacar los días, los nombres de los beneficios y los de las sucursales. La que nombra el
  // beneficio puede preguntar por él; las demás solo pueden acompañarla.
  const known = [...benefits.flatMap((b) => [b.name, ...b.aliases]), ...o.branchNames].map(fold).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const sentence of joined.split(/[.?!¿¡\n]+/)) {
    const names = sentence.includes("[OBRA SOCIAL]") || benefitsNamed(sentence, benefits, []).length > 0;
    let rest = ` ${fold(withoutDays(sentence.replace(INSURER_MARK, " ")))} `;
    for (const name of known) rest = rest.split(` ${name} `).join("  ");
    if (rest.split(" ").filter(Boolean).some((word) => !(names ? ALLOWED : AROUND).has(word))) return null;
  }
  const folded = fold(joined.replace(INSURER_MARK, " "));
  const others = o.insurerIds.filter((id) => !benefits.some((b) => b.insurerId === id)).length;
  const cash = benefits.some(isCash);
  // Nombrar con qué lo quiere usar ("¿puedo usarlo con la obra social?") es preguntar si se suma, con o sin el verbo.
  const targets: BenefitTarget[] = [
    ...(others > 0 || SAYS_INSURER.test(folded) ? ["obra_social" as const] : []),
    ...(!cash && SAYS_CASH.test(folded) ? ["efectivo" as const] : []),
    ...(SAYS_PROMOTION.test(folded) ? ["promociones" as const] : []),
  ];
  if (targets.length === 0 && !COMBINES.test(folded)) return { benefits, targets: [] };
  return { benefits, targets: benefits.length > 1 || targets.length === 0 ? "unknown" : targets };
}

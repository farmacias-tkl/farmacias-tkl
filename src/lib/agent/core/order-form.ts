/**
 * La ficha de pedido (Dirección/Supervisión, 13/12).
 *
 * El pedido no es una nota que se escribe una vez: es una ficha que se actualiza durante toda la
 * conversación, con el historial de lo que cambió, cuándo y por qué mensaje. Hay una por
 * conversación y tramo.
 *
 * Cómo se actualiza (decisión del 13/12): cada mensaje se interpreta UNA vez y la ficha cambia
 * solo con lo nuevo. No se recalcula desde todos los mensajes en cada vuelta: una lectura distinta
 * del modelo sobre un mensaje viejo no puede inventar un "cambio". Un cambio importante nace solo
 * de un mensaje nuevo del cliente o del operador. Por eso la ficha se guarda y vuelve a entrar
 * (order-intake.ts lee lo que llegó después de `cursor`).
 *
 * Qué NO tiene:
 *  - Los datos de facturación y de entrega (DNI, afiliado, dirección) están solo como presencia:
 *    "recibido" o falta. El valor no está acá ni va al modelo.
 *  - El token de la credencial no se pide ni se guarda.
 *  - Los comprobantes de SIAF están previstos (varios por conversación) y vacíos: la vinculación
 *    con SIAF es de otra etapa.
 *
 * En las ramas 3 y 4 la ficha no tiene tabla: la guarda quien llama (el simulador y Probar).
 *
 * PURO.
 */
import { isContraceptivePlan, namesContraceptive, PLAN_SHIPPING_NOTE, withContraceptivePlan, withoutContraceptivePlan } from "./plans";
import { DELIVERY_RESULTS, isCoherentDelivery, type DeliveryInfo } from "./geo-locate";
import { coverageLine, isCopyable } from "./insurer-written";
import type { CoverageState } from "./pii-filter";
import type { KnowledgeInsurer } from "./model";
import type { OrderMode } from "./types";

export type FormStatus = "en_armado" | "lista" | "tomada" | "modificada" | "cancelada" | "cerrada";

/**
 * confirmado            lo dijo el cliente, la etiqueta, el menú o el operador.
 * a_confirmar           hay una aclaración para preguntar (hoja "Aclaraciones de productos") y falta la respuesta.
 * falta_confirmar       no se sabe y el agente no lo pregunta: lo confirma el operador.
 * a_confirmar_operador  el cliente contestó algo que no es ninguna de las opciones: va tal cual.
 * no_aplica             no corresponde (la sucursal de retiro, en un envío).
 * no_se_pregunto        "para hoy" y el medio de pago, cuando no hizo falta preguntarlos.
 */
export type FieldState = "confirmado" | "a_confirmar" | "falta_confirmar" | "a_confirmar_operador" | "no_aplica" | "no_se_pregunto";
export type FieldSource = "cliente" | "etiqueta" | "menu" | "operador";
export type EventAuthor = "cliente" | "operador" | "agente" | "menu";

export interface FormField<T> { value: T | null; state: FieldState; source: FieldSource | null; messageId: string | null }

/** Un dato a aclarar de un ítem: qué se pregunta, con qué opciones, y qué contestó el cliente. */
export interface ItemDetail { ask: string; options: string[]; answer: FormField<string> }

export interface FormItem {
  id: number;
  /** El producto como lo escribió el cliente, ya filtrado. */
  product: string;
  /** El nombre con que lo cargó una persona en la hoja de aclaraciones: es el que se usa al preguntar. */
  label: string | null;
  presentation: FormField<string>;
  concentration: FormField<string>;
  quantity: FormField<string>;
  details: ItemDetail[];
  status: "vigente" | "quitado" | "a_confirmar";
  messageId: string | null;
  /** Es un anticonceptivo: lo dice la palabra, o lo reconoció el modelo (17/12). Solo si lo es. */
  contraceptive?: true;
}

export type CommitmentKind = "averiguar" | "confirmar" | "llamar" | "avisar";
export type CommitmentStatus = "pendiente" | "cumplido" | "cancelado" | "pendiente_de_revision";
export interface Commitment { id: number; kind: CommitmentKind; messageId: string | null; at: number; dueAt: number; status: CommitmentStatus }

/** Un cambio: cuándo, por qué mensaje, quién, qué campo y antes → después. De un dato sensible solo dice que se recibió. */
export interface FormEvent { at: number; messageId: string | null; by: EventAuthor; field: string; before: string | null; after: string | null; important: boolean }

/** Un comprobante de SIAF vinculado a la conversación. Previsto; hoy la lista va siempre vacía. */
export interface SiafReceipt { type: string; number: string; date: string; status: string }

export type QuestionKind = "items" | "mode" | "pickup_branch" | "address" | "coverage" | "clarification" | "today" | "payment";
export interface AskedQuestion { kind: QuestionKind; itemId: number | null; detail: number | null; messageId: string | null }

export interface OrderForm {
  version: 1;
  conversationKey: string;
  segmentStartAt: number;
  status: FormStatus;
  /** El último mensaje leído. Lo que llega después es lo nuevo. */
  cursor: string | null;
  /** El cliente pidió algo o dijo que quiere hacer un pedido. */
  started: boolean;
  /** Pidió productos y no se pudieron leer: no se le vuelve a preguntar qué necesita; lo lee el operador. */
  itemsUnread: boolean;
  items: FormItem[];
  nextId: number;
  mode: FormField<OrderMode>;
  branch: FormField<string>;
  coverage: FormField<CoverageState>;
  insurerIds: string[];
  programIds: string[];
  unlistedInsurer: boolean;
  /** Cómo escribió la que no está en la lista (17/12). Falta en las fichas anteriores. */
  writtenInsurer?: string | null;
  /** La que el menú mostró como registrada (17/12). `text` en `null`: no se puede copiar. */
  registeredInsurer?: { text: string | null } | null;
  /** Nombró el plan anticonceptivos, o pidió un anticonceptivo que no se pudo leer como producto (17/12). Solo si pasó. */
  contraceptive?: true;
  prescription: { received: boolean; providers: string[]; attachments: number };
  forToday: FormField<boolean>;
  payment: FormField<string>;
  /** Solo presencia. */
  billing: { dni: boolean; affiliate: boolean; address: boolean };
  /** Del envío, lo que calculó la geolocalización (15/12): zona, sucursal de salida, distancia y tarifa. Ni la dirección ni las coordenadas. */
  delivery?: DeliveryInfo & { messageId: string | null };
  paymentReceipt: boolean;
  receipts: SiafReceipt[];
  /** La pregunta del agente que espera respuesta. */
  asked: AskedQuestion | null;
  /** Lo que ya se preguntó, una entrada por vez que se preguntó. */
  askedKinds: string[];
  /** La oferta de la conversación, si ya se nombró una: es una sola. */
  offer: { key: string; messageId: string | null } | null;
  commitments: Commitment[];
  events: FormEvent[];
  /** Los cierres del menú cuyo pedido ya se leyó. */
  seeded: string[];
  /** Cuándo quedó lista por primera vez: de ahí cuenta la espera al operador (rama 4). */
  readyAt: number | null;
  /** Un operador ya escribió o tiene asignada la conversación. */
  taken: boolean;
  /** Lo que el cliente escribió desde la última respuesta ya se leyó como parte del pedido. */
  turnConsumed: boolean;
}

export interface Meta { at: number; messageId: string | null; by: EventAuthor; /** Cómo se muestra el valor, si no es el valor mismo (el nombre de una sucursal). */ show?: string; /** Y cómo se muestra el que había antes. */ showBefore?: string }

export const COMMITMENT_MINUTES = 15;
/** Tope del historial: de más viejo a más nuevo, se guardan los últimos. */
export const MAX_EVENTS = 200;

const field = <T>(state: FieldState): FormField<T> => ({ value: null, state, source: null, messageId: null });

export function emptyForm(conversationKey: string, segmentStartAt: number): OrderForm {
  return {
    version: 1, conversationKey, segmentStartAt, status: "en_armado", cursor: null, started: false, itemsUnread: false, items: [], nextId: 1,
    mode: field("falta_confirmar"), branch: field("falta_confirmar"), coverage: field("falta_confirmar"), insurerIds: [], programIds: [], unlistedInsurer: false,
    prescription: { received: false, providers: [], attachments: 0 }, forToday: field("no_se_pregunto"), payment: field("no_se_pregunto"),
    billing: { dni: false, affiliate: false, address: false }, paymentReceipt: false, receipts: [], asked: null, askedKinds: [], offer: null, commitments: [], events: [],
    seeded: [], readyAt: null, taken: false, turnConsumed: false,
  };
}

/** La ficha tiene algo de un pedido: productos, una receta, o el cliente dijo que quiere pedir. */
export const hasOrder = (f: OrderForm): boolean => f.started || f.itemsUnread || f.prescription.received || f.items.length > 0;
/** Ya salió de las manos del agente: lista, tomada o modificada. */
const handed = (f: OrderForm): boolean => f.status === "lista" || f.status === "tomada" || f.status === "modificada";
export const isActive = (f: OrderForm): boolean => f.status === "en_armado" || handed(f);

export const MODE_TEXT: Record<OrderMode, string> = { pickup: "retiro en sucursal", delivery: "envío a domicilio" };
const COVERAGE_TEXT: Record<CoverageState, string> = { obra_social: "obra social", particular: "particular" };

function record(f: OrderForm, meta: Meta, fieldName: string, before: string | null, after: string | null, importantIfHanded: boolean): FormEvent {
  const important = importantIfHanded && handed(f);
  const event: FormEvent = { at: meta.at, messageId: meta.messageId, by: meta.by, field: fieldName, before, after, important };
  f.events.push(event);
  if (f.events.length > MAX_EVENTS) f.events.splice(0, f.events.length - MAX_EVENTS);
  if (important) f.status = "modificada";
  return event;
}

type ValueOf = { mode: OrderMode; branch: string; coverage: CoverageState; forToday: boolean; payment: string; dni: true; affiliate: true; address: true };
export type FieldName = keyof ValueOf;

/**
 * Pone un dato de la ficha. Devuelve los eventos que generó (ninguno si ya valía eso). Cambiar la
 * modalidad, la sucursal o la cobertura es importante una vez que la ficha quedó lista o tomada;
 * completarlas por primera vez, no.
 */
export function setField<K extends FieldName>(f: OrderForm, name: K, value: ValueOf[K], source: FieldSource, meta: Meta, state: FieldState = "confirmado"): FormEvent[] {
  const put = <T>(target: FormField<T>, v: T) => { target.value = v; target.state = state; target.source = source; target.messageId = meta.messageId; };
  if (name === "dni" || name === "affiliate" || name === "address") {
    const key = name as "dni" | "affiliate" | "address";
    if (f.billing[key]) return [];
    f.billing[key] = true;
    return [record(f, meta, name === "dni" ? "DNI" : name === "affiliate" ? "afiliado" : "dirección", null, name === "address" ? "recibida" : "recibido", false)];
  }
  if (name === "mode") {
    const v = value as OrderMode;
    if (f.mode.value === v && f.mode.state === state) return [];
    const before = f.mode.value === null ? null : MODE_TEXT[f.mode.value];
    const changed = f.mode.value !== null && f.mode.value !== v;
    put(f.mode, v);
    // Al cambiar la modalidad, lo que dependía de la anterior deja de valer: la dirección, la
    // sucursal y el medio de pago (los de un envío no son los de una sucursal). Se preguntan de nuevo.
    if (changed) {
      f.billing.address = false;
      Reflect.deleteProperty(f, "delivery");
      f.branch = field("falta_confirmar");
      f.payment = field("no_se_pregunto");
      f.askedKinds = f.askedKinds.filter((k) => k !== "payment" && k !== "address" && k !== "pickup_branch" && k !== "plan_branch");
    }
    if (v === "delivery" && f.branch.value === null) f.branch = field("no_aplica");
    if (v === "pickup" && f.branch.state === "no_aplica") f.branch = field("falta_confirmar");
    return [record(f, meta, "modalidad", before, MODE_TEXT[v], before !== null)];
  }
  if (name === "branch") {
    const v = value as string;
    if (f.branch.value === v && f.branch.state === state) return [];
    const before = f.branch.value;
    put(f.branch, v);
    return [record(f, meta, "sucursal", before === null ? null : meta.showBefore ?? before, meta.show ?? v, before !== null)];
  }
  if (name === "coverage") {
    const v = value as CoverageState;
    if (f.coverage.value === v && f.coverage.state === state) return [];
    const before = f.coverage.value === null ? null : COVERAGE_TEXT[f.coverage.value];
    put(f.coverage, v);
    return [record(f, meta, "cobertura", before, COVERAGE_TEXT[v], before !== null)];
  }
  if (name === "forToday") {
    const v = value as boolean;
    if (f.forToday.value === v && f.forToday.state === state) return [];
    const before = f.forToday.value === null ? null : f.forToday.value ? "sí" : "no";
    put(f.forToday, v);
    return [record(f, meta, "lo necesita para hoy", before, v ? "sí" : "no", false)];
  }
  const v = value as string;
  if (f.payment.value === v && f.payment.state === state) return [];
  const before = f.payment.value;
  put(f.payment, v);
  return [record(f, meta, "medio de pago preferido", before, v, false)];
}

/** Llegó una receta: el link de una plataforma (se anota el dominio configurado, nunca el link) o un adjunto. */
export function notePrescription(f: OrderForm, got: { providers: readonly string[]; attachments: number }, meta: Meta): FormEvent[] {
  const fresh = got.providers.filter((p) => !f.prescription.providers.includes(p));
  if (fresh.length === 0 && got.attachments === 0) return [];
  f.prescription.received = true;
  f.prescription.providers = [...f.prescription.providers, ...fresh].sort();
  f.prescription.attachments += got.attachments;
  return [record(f, meta, "receta", null, "recibida", false)];
}

/**
 * Las obras sociales que nombró el cliente. Si ya había otras, las nuevas las reemplazan: es un
 * cambio, con su aviso si el pedido ya pasó. `name`: cómo se muestra cada una.
 */
export function setInsurers(f: OrderForm, ids: readonly string[], name: (id: string) => string, meta: Meta): FormEvent[] {
  const next = [...new Set(ids)].sort();
  if (next.join("|") === f.insurerIds.join("|")) return [];
  const before = f.insurerIds;
  f.insurerIds = next;
  if (before.length === 0 || next.length === 0) return [];
  return [record(f, meta, "obra social", before.map(name).join(", "), next.map(name).join(", "), true)];
}

/** El plan anticonceptivos con que se toma el pedido, si es ese. */
export const planOf = (f: OrderForm): string | null => (f.coverage.value === "obra_social" ? f.insurerIds.find(isContraceptivePlan) ?? null : null);

/**
 * El plan anticonceptivos (17/12): con un anticonceptivo en el pedido, la obra social es el plan;
 * si lo saca, vuelve a ser la común. El plan se retira solo en las sucursales que lo atienden: otra
 * que haya elegido deja de valer y se le pregunta de nuevo, salvo que el pedido ya lo tenga un operador.
 */
export function settlePlan(f: OrderForm, insurers: readonly KnowledgeInsurer[], accepting: (insurerId: string) => readonly string[], name: (insurerId: string) => string, branchName: (id: string) => string, meta: Meta): FormEvent[] {
  if (!isActive(f)) return [];
  const contraceptive = f.contraceptive === true || f.items.some((i) => i.contraceptive === true && i.status !== "quitado");
  const events = setInsurers(f, contraceptive ? withContraceptivePlan(f.insurerIds, insurers) : withoutContraceptivePlan(f.insurerIds), name, meta);
  const plan = planOf(f), branch = f.branch.value;
  if (plan === null || branch === null || f.mode.value !== "pickup" || f.taken) return events;
  const at = accepting(plan);
  if (at.includes(branch)) return events;
  // No se sabe dónde se atiende, o está suspendido: la sucursal queda escrita, sin confirmar, y lo ve una persona.
  if (at.length === 0) { if (f.branch.state === "confirmado") f.branch = { ...f.branch, state: "falta_confirmar" }; return events; }
  f.branch = field("falta_confirmar");
  return [...events, record(f, meta, "sucursal", branchName(branch), PENDING, true)];
}

/**
 * Las aclaraciones pendientes de cada ítem, puestas al día con la hoja de ahora. Lo que la ficha
 * traía (el nombre del producto para preguntar, las opciones) no vale por sí solo: una ficha
 * puede venir de afuera, y la hoja puede haber cambiado. Lo ya contestado se conserva.
 */
export function refreshClarifications(f: OrderForm, lookup: (product: string) => ItemClarification | null): void {
  for (const item of f.items) {
    const clarification = lookup(item.product);
    const answered = item.details.filter((d) => d.answer.state !== "a_confirmar");
    if (clarification === null) { item.label = null; item.details = answered; continue; }
    item.label = clarification.product;
    item.details = clarification.questions.slice(0, 2).map((q) => {
      const kept = answered.find((d) => d.ask === q.ask);
      return kept ? { ...kept, options: [...q.options] } : { ask: q.ask, options: [...q.options], answer: field<string>("a_confirmar") };
    });
  }
}

export function noteReceipt(f: OrderForm, meta: Meta): FormEvent[] {
  if (f.paymentReceipt) return [];
  f.paymentReceipt = true;
  return [record(f, meta, "comprobante de pago", null, "recibido", false)];
}

/** El pedido pasó al equipo: lo cerró el menú, o el agente terminó de tomarlo. */
export function markReady(f: OrderForm, meta: Meta): FormEvent[] {
  if (f.status !== "en_armado") return [];
  const event = record(f, meta, "pedido", null, meta.by === "menu" ? "cerrado por el menú" : "pasado al equipo", false);
  f.status = "lista";
  f.readyAt = meta.at;
  f.asked = null;
  return [event];
}

/** Un operador escribió o tiene la conversación: el pedido es suyo. La pregunta que hubiera pendiente ya no vale. */
export function markTaken(f: OrderForm, meta: Meta): FormEvent[] {
  f.asked = null;
  if (f.taken || !hasOrder(f) || !isActive(f)) return [];
  f.taken = true;
  const event = record(f, meta, "pedido", null, "tomado por un operador", false);
  if (f.status !== "modificada") f.status = "tomada";
  return [event];
}

/** Después de avisar un cambio, la ficha vuelve a su estado: lista, o tomada si ya hay un operador. */
export function settleModified(f: OrderForm): void {
  if (f.status === "modificada") f.status = f.taken ? "tomada" : "lista";
}

// ── Ítems ──────────────────────────────────────────────────────────────────────────────

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Las piezas de un texto: palabras y números, separados aunque vengan pegados ("x10" es "x" y "10"; "7,5" es un número). */
const tokens = (text: string): string[] => fold(text).match(/\p{Nd}+(?:[.,]\p{Nd}+)?|\p{L}+/gu) ?? [];
const NEGATES = /(?<!\p{L})(?:no|ni|tampoco|menos|salvo|excepto)(?!\p{L})/iu;

/**
 * Qué opción eligió el cliente con ese texto. Vale la que tiene todas sus piezas en el texto, o
 * las que la distinguen de las demás ("10" para "x10" frente a "x20"). Si no es ninguna, o son
 * varias, o niega algo, no se elige: `null`.
 */
export function matchOption(text: string, options: readonly string[]): string | null {
  if (NEGATES.test(fold(text))) return null;
  const said = new Set(tokens(text));
  const parts = options.map(tokens);
  const found = options.filter((_, i) => {
    const own = parts[i].filter((t) => !parts.some((other, j) => j !== i && other.includes(t)));
    return parts[i].length > 0 && ((own.length > 0 && own.every((t) => said.has(t))) || parts[i].every((t) => said.has(t)));
  });
  return found.length === 1 ? found[0] : null;
}

export interface ItemInput { product: string; quantity: string | null; presentation: string | null; concentration: string | null; contraceptive?: boolean }
/** La aclaración de la hoja para ese producto, como la da el conocimiento. */
export interface ItemClarification { key: string; product: string; questions: ReadonlyArray<{ ask: string; options: readonly string[] }> }

const stated = (value: string | null, missing: FieldState, messageId: string | null): FormField<string> =>
  (value === null ? field(missing) : { value, state: "confirmado", source: "cliente", messageId });

/**
 * Suma un ítem. Con el producto en la hoja de aclaraciones, lo que falta queda "a confirmar"
 * hasta la respuesta, salvo lo que el cliente ya escribió; si no está, "falta confirmar" y no se pregunta.
 */
export function addItem(f: OrderForm, input: ItemInput, clarification: ItemClarification | null, meta: Meta, status: FormItem["status"] = "vigente"): FormItem {
  const said = [input.product, input.presentation ?? "", input.concentration ?? ""].join(" ");
  const details: ItemDetail[] = (clarification?.questions ?? []).map((q) => {
    const chosen = matchOption(said, q.options);
    return { ask: q.ask, options: [...q.options], answer: chosen === null ? field("a_confirmar") : { value: chosen, state: "confirmado", source: "cliente", messageId: meta.messageId } };
  });
  const item: FormItem = {
    id: f.nextId++, product: input.product, label: clarification?.product ?? null,
    presentation: stated(input.presentation, details.length > 0 ? "a_confirmar" : "falta_confirmar", meta.messageId),
    concentration: stated(input.concentration, "falta_confirmar", meta.messageId),
    quantity: stated(input.quantity, "falta_confirmar", meta.messageId),
    details, status, messageId: meta.messageId, ...(input.contraceptive ?? namesContraceptive(input.product) ? { contraceptive: true as const } : {}),
  };
  f.items.push(item);
  record(f, meta, "ítem agregado", null, input.product, true);
  return item;
}

const ITEM_FIELD_LABEL = { quantity: "cantidad", presentation: "presentación", concentration: "concentración" } as const;

export function setItemField(f: OrderForm, itemId: number, name: keyof typeof ITEM_FIELD_LABEL, value: string, meta: Meta): FormEvent[] {
  const item = f.items.find((i) => i.id === itemId);
  if (!item || (item[name].value === value && item[name].state === "confirmado")) return [];
  const before = item[name].value;
  item[name] = { value, state: "confirmado", source: meta.by === "operador" ? "operador" : "cliente", messageId: meta.messageId };
  return [record(f, meta, `${ITEM_FIELD_LABEL[name]} de ${item.product}`, before, value, true)];
}

/** La respuesta a una aclaración: una de las opciones (confirmado) o lo que escribió, tal cual (a confirmar por el operador). */
export function setDetail(f: OrderForm, itemId: number, detail: number, value: string, state: "confirmado" | "a_confirmar_operador", meta: Meta): FormEvent[] {
  const target = f.items.find((i) => i.id === itemId)?.details[detail];
  const item = f.items.find((i) => i.id === itemId);
  if (!item || !target || (target.answer.value === value && target.answer.state === state)) return [];
  const before = target.answer.value;
  target.answer = { value, state, source: "cliente", messageId: meta.messageId };
  // Completar lo que faltaba no es un cambio importante; cambiar una respuesta ya dada, sí.
  return [record(f, meta, `${target.ask} de ${item.product}`, before, value, before !== null)];
}

/** Quitar un ítem no lo borra: queda marcado, con su evento. */
export function removeItem(f: OrderForm, itemId: number, meta: Meta): FormEvent[] {
  const item = f.items.find((i) => i.id === itemId);
  if (!item || item.status === "quitado") return [];
  item.status = "quitado";
  return [record(f, meta, "ítem quitado", item.product, null, true)];
}

// ── Qué falta ──────────────────────────────────────────────────────────────────────────

export interface MissingContext {
  /** El Call Center no está atendiendo ahora. */
  closed: boolean;
  /** Cuántos medios de pago hay cargados para esa modalidad. */
  paymentMethods: number;
  /** Cuántas sucursales se pueden nombrar al preguntar dónde retira. */
  branches: number;
}

export type MissingStep =
  | { kind: Exclude<QuestionKind, "clarification"> }
  | { kind: "clarification"; itemId: number; detail: number }
  /** No falta nada: el pedido pasa al equipo. */
  | { kind: "complete" }
  /** Falta un dato que ya se preguntó: no se pregunta dos veces, pasa a una persona. */
  | { kind: "stuck" };

export const detailKey = (itemId: number, detail: number) => `clarification:${itemId}:${detail}`;
/** Cuántas veces, como mucho, se hace una pregunta obligatoria. Las demás ("para hoy", el medio de pago, una aclaración), una. */
export const MAX_ASKS = 2;

/** Lo próximo que falta, de a una cosa. El código decide qué falta; el modelo no participa. */
export function missingStep(f: OrderForm, ctx: MissingContext): MissingStep {
  const asked = (kind: string) => f.askedKinds.includes(kind);
  // Una pregunta obligatoria se puede repetir una vez, si en el medio el cliente escribió otra cosa. Dos, no.
  const required = (kind: Exclude<QuestionKind, "clarification">): MissingStep => (f.askedKinds.filter((k) => k === kind).length >= MAX_ASKS ? { kind: "stuck" } : { kind });
  // Con el plan anticonceptivos, la pregunta por la sucursal es otra: nombra las que lo atienden. Se cuenta aparte.
  const plan = planOf(f) !== null;
  const pickupBranch = (): MissingStep => (plan ? (f.askedKinds.filter((k) => k === "plan_branch").length >= MAX_ASKS ? { kind: "stuck" } : { kind: "pickup_branch" }) : required("pickup_branch"));
  // Lo que venía del menú ya está en manos del equipo: solo quedan las aclaraciones de los productos.
  if (f.status === "en_armado") {
    const listed = f.items.some((i) => i.status !== "quitado");
    if (!listed && !f.prescription.received && !f.itemsUnread) return required("items");
    if (f.mode.value === null) return required("mode");
    // Fuera de horario, si lo necesita hoy se le nombran las sucursales abiertas: se pregunta antes de la sucursal.
    if (ctx.closed && f.forToday.state === "no_se_pregunto" && !asked("today")) return { kind: "today" };
    if (f.mode.value === "pickup" && f.branch.state !== "confirmado") return ctx.branches > 0 ? pickupBranch() : { kind: "stuck" };
    if (f.mode.value === "delivery" && !f.billing.address) return required("address");
    if (f.coverage.value === null) return required("coverage");
  }
  // Pasado el pedido, el cliente cambió la modalidad: lo que dependía de la anterior dejó de valer y se pregunta de nuevo.
  else if (f.mode.source === "cliente") {
    if (f.mode.value === "pickup" && f.branch.state !== "confirmado" && ctx.branches > 0) return pickupBranch();
    if (f.mode.value === "delivery" && !f.billing.address) return required("address");
  }
  // Pasado el pedido, la sucursal que había no atiende el plan: también se le pregunta.
  else if (plan && f.mode.value === "pickup" && f.branch.state !== "confirmado" && ctx.branches > 0) return pickupBranch();
  for (const item of f.items) {
    if (item.status === "quitado") continue;
    const detail = item.details.findIndex((d, i) => d.answer.state === "a_confirmar" && !asked(detailKey(item.id, i)));
    // Una pregunta por mensaje: la segunda va después de la respuesta a la primera.
    if (detail !== -1) return { kind: "clarification", itemId: item.id, detail };
  }
  if (f.status !== "en_armado") return { kind: "complete" };
  // "Para hoy": en un envío, o si el chat está fuera de horario. El medio de pago: en un envío, si hay entre qué elegir.
  if (f.forToday.state === "no_se_pregunto" && !asked("today") && (f.mode.value === "delivery" || ctx.closed)) return { kind: "today" };
  if (f.payment.state === "no_se_pregunto" && !asked("payment") && f.mode.value === "delivery" && ctx.paymentMethods >= 2) return { kind: "payment" };
  return { kind: "complete" };
}

// ── Compromisos del operador ─────────────────────────────────────────────────────────────

const COMMITMENT_WORDS: Array<[CommitmentKind, RegExp]> = [
  ["averiguar", /(?<!\p{L})(?:(?:te|les|lo|la)\s+)?(?:averiguo|averiguamos|consulto|consultamos|chequeo|chequeamos|verifico|verificamos|reviso|revisamos)(?!\p{L})|(?<!\p{L})me\s+fijo(?!\p{L})/iu],
  ["confirmar", /(?<!\p{L})(?:te|les|se)\s+(?:lo\s+|la\s+)?confirm(?:o|amos)(?!\p{L})/iu],
  ["llamar", /(?<!\p{L})(?:te|los|las|lo|la)\s+llam(?:o|amos)(?!\p{L})/iu],
  ["avisar", /(?<!\p{L})(?:te|les)\s+(?:avis(?:o|amos)|digo|decimos|cuento|contamos|escrib(?:o|imos))(?!\p{L})/iu],
];
/** Qué promete ese mensaje del operador ("ahora te averiguo", "en un rato te confirmo"), si promete algo. */
export const commitmentKind = (text: string): CommitmentKind | null => COMMITMENT_WORDS.find(([, rx]) => rx.test(text))?.[0] ?? null;

const commitmentLabel = (kind: CommitmentKind) => `compromiso del operador (${kind})`;

export function addCommitment(f: OrderForm, kind: CommitmentKind, meta: Meta): Commitment {
  const c: Commitment = { id: f.nextId++, kind, messageId: meta.messageId, at: meta.at, dueAt: meta.at + COMMITMENT_MINUTES * 60_000, status: "pendiente" };
  f.commitments.push(c);
  record(f, meta, commitmentLabel(kind), null, "pendiente", false);
  return c;
}

/** Los compromisos que vencieron pasan a "pendiente de revisión", una vez. Devuelve los eventos, que son para avisar. */
export function tickCommitments(f: OrderForm, now: number): FormEvent[] {
  const events: FormEvent[] = [];
  for (const c of f.commitments) {
    if (c.status !== "pendiente" || c.dueAt > now) continue;
    c.status = "pendiente_de_revision";
    const event: FormEvent = { at: now, messageId: c.messageId, by: "agente", field: commitmentLabel(c.kind), before: "pendiente", after: "pendiente de revisión", important: true };
    f.events.push(event);
    events.push(event);
  }
  return events;
}

/** El operador contestó (cumplido), o el pedido se canceló o el cliente desistió (cancelado). */
export function settleCommitments(f: OrderForm, status: "cumplido" | "cancelado", meta: Meta): void {
  for (const c of f.commitments) {
    if (c.status !== "pendiente" && c.status !== "pendiente_de_revision") continue;
    const before = c.status === "pendiente" ? "pendiente" : "pendiente de revisión";
    c.status = status;
    f.events.push({ at: meta.at, messageId: meta.messageId, by: meta.by, field: commitmentLabel(c.kind), before, after: status, important: false });
  }
}

export function cancelForm(f: OrderForm, meta: Meta): FormEvent[] {
  if (f.status === "cancelada") return [];
  // Con el pedido ya pasado es un cambio importante, con su aviso. Durante el armado no hay a quién avisarle todavía.
  const event = record(f, meta, "pedido", null, "cancelado por el cliente", true);
  f.status = "cancelada";
  f.asked = null;
  settleCommitments(f, "cancelado", meta);
  return [event];
}

// ── Avisos y nota ─────────────────────────────────────────────────────────────────────

const line = (e: FormEvent) => (e.before !== null && e.after !== null ? `${e.field}: ${e.before} → ${e.after}` : `${e.field}: ${e.after ?? e.before ?? ""}`);

/** El aviso para el operador: uno solo, con los cambios importantes. Sin cambios importantes, `null`: no se escribe nada. */
export function eventsNotice(events: readonly FormEvent[]): string | null {
  const important = events.filter((e) => e.important);
  return important.length === 0 ? null : ["Cambios en el pedido:", ...important.map((e) => `- ${line(e)}`)].join("\n");
}

const STATUS_TEXT: Record<FormStatus, string> = {
  en_armado: "en armado", lista: "lista", tomada: "tomada por un operador", modificada: "modificada después de lista", cancelada: "cancelada", cerrada: "cerrada",
};
export const PENDING = "falta confirmar";
const COMMITMENT_STATUS: Record<CommitmentStatus, string> = { pendiente: "pendiente", cumplido: "cumplido", cancelado: "cancelado", pendiente_de_revision: "pendiente de revisión" };

export interface NoteDeps {
  insurerName(id: string): string | null;
  branchName(id: string): string | null;
  /** El link al recorrido en el mapa, desde la sucursal de salida hasta la dirección de ese mensaje. `null`: no se puede armar. */
  route?(originBranchId: string, messageId: string | null): string | null;
  /** El pedido o la consulta es con el plan anticonceptivos, y se trabaja (17/12). */
  planShipping?: boolean;
}

/** Lo del envío, para el operador. Al cliente no se le dice: el costo lo confirma una persona. */
function deliveryLines(d: NonNullable<OrderForm["delivery"]>, deps: NoteDeps): string[] {
  const plan = deps.planShipping === true;
  if (d.result === "fuera_de_zona") return ["Envío: la dirección está fuera de zona de envío."];
  if (d.result === "ambigua") return ["Envío: hay más de un lugar con esa dirección. Falta confirmar el barrio o la localidad."];
  if (d.result === "sin_servicio") return ["Envío: el servicio de mapas no respondió. No se pudo ubicar la dirección."];
  if (d.result === "no_ubicada" || d.zone === null || d.originBranchId === null) return ["Envío: no se pudo ubicar la dirección en el mapa."];
  const name = deps.branchName(d.originBranchId);
  const origin = name === null ? "una sucursal sin nombre cargado" : `TKL ${name.replace(/^tkl\s+/i, "")}`;
  const km = d.km === null ? null : `Distancia en ${d.line === true ? "línea recta" : "auto"}: ${String(d.km).replace(".", ",")} km.`;
  const fare = d.result === "ok" && d.fare !== null ? `Tarifa de la planilla${plan ? ", si es fuera de CABA" : ""}: $${d.fare.toLocaleString("es-AR")}, a confirmar por el operador.`
    : d.result === "duda" ? (d.line === true ? "Está en la franja de duda de la tarifa (por la línea recta no se sabe de qué lado del límite cae el recorrido): la define el operador." : "Está en el margen de duda de la tarifa: la define el operador.")
    : d.result === "sin_tarifa" ? "La zona no tiene tarifa cargada." : null;
  // Con el cálculo del costo apagado queda solo la zona: no hubo una distancia que calcular.
  const line = [`Envío: zona ${d.zone}, sale de ${origin}.`, ...(d.zoneOnly === true ? [] : km === null || fare === null ? ["No se pudo calcular la distancia."] : [km, fare])].join(" ");
  const route = deps.route?.(d.originBranchId, d.messageId) ?? null;
  return route === null ? [line] : [line, `Recorrido: ${route}`];
}

/** La nota de una consulta por el costo de un envío, sin un pedido (17/12). La dirección no se copia: está en la conversación. */
export function renderShippingNote(f: OrderForm, deps: NoteDeps): string {
  return ["Consulta de costo de envío.", `Dirección: ${f.billing.address ? "recibida, en la conversación" : "falta confirmarla con el cliente"}`,
    ...(f.billing.address && f.delivery ? deliveryLines(f.delivery, deps) : []), ...(deps.planShipping === true ? [PLAN_SHIPPING_NOTE] : [])].join("\n");
}

/** La ficha, como una sola nota para el operador. Misma ficha, mismo texto. */
export function renderFormNote(f: OrderForm, deps: NoteDeps): string {
  const text = (x: FormField<string>) => (x.state === "confirmado" && x.value !== null ? x.value
    : x.state === "a_confirmar_operador" && x.value !== null ? `"${x.value}" (a confirmar por el operador)`
    : x.state === "a_confirmar" ? "a confirmar" : x.state === "no_se_pregunto" ? "no se preguntó" : PENDING);
  const lines = ["Ficha del pedido, armada por el agente. Revisar contra la conversación.", `Estado: ${STATUS_TEXT[f.status]}`];
  lines.push(`Modalidad: ${f.mode.value === null ? PENDING : MODE_TEXT[f.mode.value]}`);
  if (f.mode.value === "delivery") {
    lines.push(`Dirección: ${f.billing.address ? "recibida" : "falta"}`);
    if (f.billing.address && f.delivery) lines.push(...deliveryLines(f.delivery, deps));
    if (deps.planShipping === true) lines.push(PLAN_SHIPPING_NOTE);
  }
  else if (f.branch.state !== "no_aplica") {
    const name = f.branch.value === null ? null : deps.branchName(f.branch.value);
    lines.push(`Sucursal: ${f.branch.value === null ? PENDING : name === null ? "sucursal sin nombre cargado" : f.branch.state === "confirmado" ? name : `${name} (${PENDING})`}`);
  }
  const names = (ids: readonly string[]) => ids.map((id) => deps.insurerName(id)).filter((n): n is string => n !== null);
  const coverage = [
    coverageLine({ value: f.coverage.value, names: names(f.insurerIds), unlisted: f.unlistedInsurer, written: f.writtenInsurer ?? null, registered: f.registeredInsurer ?? null, hasPrescription: f.prescription.received, pending: PENDING, plan: f.insurerIds.length > 0 && f.insurerIds.every(isContraceptivePlan) }),
    ...(names(f.programIds).length > 0 ? [`programa de descuento (nombró: ${names(f.programIds).join(" / ")})`] : []),
  ];
  lines.push(`Cobertura: ${coverage.join(" — ")}`);
  if (f.items.length === 0) lines.push(f.prescription.received && !f.itemsUnread ? "Pedido: según la receta." : `Pedido: ${PENDING}. Leer la conversación.`);
  else {
    lines.push("Pedido:");
    f.items.forEach((item, i) => {
      const parts = [item.product];
      if (item.details.length > 0) {
        for (const d of item.details) parts.push(`${d.ask}: ${text(d.answer)}`);
        if (item.presentation.value !== null && !item.details.some((d) => d.answer.value === item.presentation.value)) parts.push(`presentación: ${item.presentation.value}`);
      } else parts.push(`presentación: ${text(item.presentation)}`);
      if (item.concentration.value !== null) parts.push(`concentración: ${item.concentration.value}`);
      parts.push(`cantidad: ${text(item.quantity)}`);
      const mark = item.status === "quitado" ? " — quitado por el cliente" : item.status === "a_confirmar" ? ` — puede ser una corrección: ${PENDING}` : "";
      lines.push(`${i + 1}. ${parts.join(" · ")}${mark}`);
    });
    if (f.itemsUnread) lines.push("Hay productos, o una baja o un cambio, que el agente no pudo leer: revisar la conversación.");
  }
  if (f.prescription.received) {
    const what = [...f.prescription.providers.map((p) => p || "link recibido"), ...(f.prescription.attachments > 0 ? [`${f.prescription.attachments} ${f.prescription.attachments === 1 ? "adjunto" : "adjuntos"}`] : [])];
    lines.push(`Receta: recibida${what.length > 0 ? ` (${what.join(" / ")})` : ""}`);
  }
  lines.push(`Lo necesita para hoy: ${f.forToday.value === null ? (f.forToday.state === "no_se_pregunto" ? "no se preguntó" : PENDING) : f.forToday.value ? "sí" : "no"}`);
  lines.push(`Medio de pago preferido: ${text(f.payment)}`);
  if (f.billing.dni) lines.push("DNI: recibido");
  if (f.billing.affiliate) lines.push("Afiliado: recibido");
  if (f.paymentReceipt) lines.push("Comprobante de pago: recibido");
  const open = f.commitments.filter((c) => c.status === "pendiente" || c.status === "pendiente_de_revision");
  if (open.length > 0) lines.push(`Compromisos del operador: ${open.map((c) => `${c.kind} (${COMMITMENT_STATUS[c.status]})`).join(", ")}`);
  const changes = f.events.filter((e) => e.important && !e.field.startsWith("compromiso"));
  if (changes.length > 0) lines.push("Cambios después de pasado el pedido:", ...changes.slice(-10).map((e) => `- ${line(e)}`));
  return lines.join("\n");
}

// ── La ficha que vuelve de afuera ──────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const STATUSES: readonly string[] = ["en_armado", "lista", "tomada", "modificada", "cancelada", "cerrada"];
const STATES: readonly string[] = ["confirmado", "a_confirmar", "falta_confirmar", "a_confirmar_operador", "no_aplica", "no_se_pregunto"];
const short = (v: unknown, max = 300): v is string => typeof v === "string" && v.length <= max;
const optional = (v: unknown, max = 300): v is string | null => v === null || short(v, max);
/** Tiene esas claves y ninguna más. */
const exact = (v: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const FORM_KEYS = [
  "version", "conversationKey", "segmentStartAt", "status", "cursor", "started", "itemsUnread", "items", "nextId", "mode", "branch", "coverage", "insurerIds", "programIds", "unlistedInsurer",
  "prescription", "forToday", "payment", "billing", "paymentReceipt", "receipts", "asked", "askedKinds", "offer", "commitments", "events", "seeded", "readyAt", "taken", "turnConsumed",
];
const isField = (v: unknown, value: (x: unknown) => boolean): boolean =>
  isObject(v) && exact(v, ["value", "state", "source", "messageId"]) && (v.value === null || value(v.value)) && STATES.includes(v.state as string) && (v.source === null || ["cliente", "etiqueta", "menu", "operador"].includes(v.source as string)) && optional(v.messageId, 100);
const strings = (v: unknown, max: number, each = 300): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => short(x, each));

/**
 * Una ficha que vuelve de afuera (la pantalla de Probar la manda de vuelta en cada mensaje): se
 * acepta solo si tiene exactamente la forma de una ficha. Lo que no, se descarta y se empieza de nuevo.
 */
export function parseOrderForm(v: unknown): OrderForm | null {
  if (!isObject(v)) return null;
  // Lo del envío es optativo: una ficha de antes de la geolocalización no lo trae.
  const { delivery, writtenInsurer, registeredInsurer, contraceptive, ...rest } = v;
  if (contraceptive !== undefined && contraceptive !== true) return null;
  if (registeredInsurer !== undefined && registeredInsurer !== null && !(isObject(registeredInsurer) && exact(registeredInsurer, ["text"])
    && (registeredInsurer.text === null || (typeof registeredInsurer.text === "string" && isCopyable(registeredInsurer.text))))) return null;
  if (writtenInsurer !== undefined && writtenInsurer !== null && !(typeof writtenInsurer === "string" && isCopyable(writtenInsurer))) return null;
  // `sheet`, también optativo: la fila de la zona y el margen de duda con que se decidió la tarifa. Solo números.
  const isSheet = (x: unknown): boolean => isObject(x) && exact(x, ["fare", "doubtKm"]) && typeof x.doubtKm === "number" && Number.isFinite(x.doubtKm)
    && (x.fare === null || (isObject(x.fare) && exact(x.fare, ["limitKm", "upTo", "beyond"]) && [x.fare.limitKm, x.fare.upTo, x.fare.beyond].every((n) => typeof n === "number" && Number.isFinite(n))));
  if (delivery !== undefined && !(isObject(delivery) && (delivery.line === undefined || delivery.line === true) && (delivery.sheet === undefined || isSheet(delivery.sheet))
    && (delivery.zoneOnly === undefined || (delivery.zoneOnly === true && delivery.result === "sin_distancia"))
    && exact(Object.fromEntries(Object.entries(delivery).filter(([key]) => key !== "line" && key !== "sheet" && key !== "zoneOnly")), ["result", "zone", "originBranchId", "km", "fare", "messageId"]) && (DELIVERY_RESULTS as readonly unknown[]).includes(delivery.result)
    && optional(delivery.zone, 120) && optional(delivery.originBranchId, 64) && optional(delivery.messageId, 100)
    && [delivery.km, delivery.fare].every((n) => n === null || typeof n === "number") && isCoherentDelivery(delivery as unknown as DeliveryInfo))) return null;
  if (!exact(rest, FORM_KEYS) || v.version !== 1 || !short(v.conversationKey) || typeof v.segmentStartAt !== "number" || !STATUSES.includes(v.status as string)) return null;
  const isText = (x: unknown) => short(x);
  if (!optional(v.cursor, 100) || typeof v.started !== "boolean" || typeof v.itemsUnread !== "boolean" || typeof v.nextId !== "number" || typeof v.paymentReceipt !== "boolean") return null;
  if (!isField(v.mode, (x) => x === "pickup" || x === "delivery") || !isField(v.branch, isText) || !isField(v.coverage, (x) => x === "obra_social" || x === "particular")) return null;
  if (!isField(v.forToday, (x) => typeof x === "boolean") || !isField(v.payment, isText)) return null;
  if (!strings(v.insurerIds, 50) || !strings(v.programIds, 50) || typeof v.unlistedInsurer !== "boolean" || !strings(v.askedKinds, 200) || !strings(v.seeded, 50)) return null;
  const p = v.prescription, b = v.billing;
  if (!isObject(p) || !exact(p, ["received", "providers", "attachments"]) || typeof p.received !== "boolean" || !strings(p.providers, 20) || typeof p.attachments !== "number") return null;
  if (!isObject(b) || !exact(b, ["dni", "affiliate", "address"]) || typeof b.dni !== "boolean" || typeof b.affiliate !== "boolean" || typeof b.address !== "boolean") return null;
  if (!Array.isArray(v.receipts) || v.receipts.length !== 0) return null;
  const asked = v.asked;
  if (asked !== null && !(isObject(asked) && exact(asked, ["kind", "itemId", "detail", "messageId"]) && short(asked.kind, 30) && (asked.itemId === null || typeof asked.itemId === "number") && (asked.detail === null || typeof asked.detail === "number") && optional(asked.messageId, 100))) return null;
  if (v.offer !== null && !(isObject(v.offer) && exact(v.offer, ["key", "messageId"]) && short(v.offer.key) && optional(v.offer.messageId, 100))) return null;
  if (v.readyAt !== null && typeof v.readyAt !== "number") return null;
  if (typeof v.taken !== "boolean" || typeof v.turnConsumed !== "boolean") return null;
  const items = v.items;
  if (!Array.isArray(items) || items.length > 60 || !items.every((i) => isObject(i) && exact(i, ["id", "product", "label", "presentation", "concentration", "quantity", "details", "status", "messageId", ...(i.contraceptive === true ? ["contraceptive"] : [])]) && typeof i.id === "number" && short(i.product) && optional(i.label) && optional(i.messageId, 100)
    && ["vigente", "quitado", "a_confirmar"].includes(i.status as string) && isField(i.presentation, isText) && isField(i.concentration, isText) && isField(i.quantity, isText)
    && Array.isArray(i.details) && i.details.length <= 2 && i.details.every((d) => isObject(d) && exact(d, ["ask", "options", "answer"]) && short(d.ask) && strings(d.options, 10) && isField(d.answer, isText)))) return null;
  const commitments = v.commitments;
  if (!Array.isArray(commitments) || commitments.length > 60 || !commitments.every((c) => isObject(c) && exact(c, ["id", "kind", "messageId", "at", "dueAt", "status"]) && typeof c.id === "number" && ["averiguar", "confirmar", "llamar", "avisar"].includes(c.kind as string)
    && optional(c.messageId, 100) && typeof c.at === "number" && typeof c.dueAt === "number" && ["pendiente", "cumplido", "cancelado", "pendiente_de_revision"].includes(c.status as string))) return null;
  const events = v.events;
  if (!Array.isArray(events) || events.length > MAX_EVENTS || !events.every((e) => isObject(e) && exact(e, ["at", "messageId", "by", "field", "before", "after", "important"]) && typeof e.at === "number" && optional(e.messageId, 100) && ["cliente", "operador", "agente", "menu"].includes(e.by as string)
    && short(e.field) && optional(e.before) && optional(e.after) && typeof e.important === "boolean")) return null;
  return JSON.parse(JSON.stringify(v)) as OrderForm;
}

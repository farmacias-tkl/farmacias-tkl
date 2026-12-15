/**
 * La lista PROPIA de las compuertas del agente (plan, 6.4.1).
 *
 * El tablero cuenta reclamos; la compuerta decide si el agente puede intervenir. No usan la
 * misma regla a propósito: la compuerta es la regla del tablero MÁS la vieja de palabras de
 * queja sueltas, que el tablero dejó de usar el 24/11. Un falso positivo solo deriva a una
 * persona; un falso negativo deja un reclamo en manos del agente.
 *
 * Por eso esta lista está copiada acá y no importada del tablero: un cambio en el conteo del
 * tablero no angosta la compuerta sin que nadie lo decida. Una prueba compara las dos listas y
 * falla si se separan (gate-patterns.test.ts): quien cambia el tablero decide a conciencia qué
 * hace la compuerta. La compuerta solo se amplía; sacarle una palabra es una decisión de Dirección.
 *
 * Las expresiones están en la notación de Postgres, la misma del tablero, y se traducen con
 * pg-regex.ts. Que la traducción da lo mismo que Postgres se prueba contra una base local
 * (gates-equivalence.smoke.ts).
 *
 * Cada entrada es `all` (se cumplen todas en el MISMO mensaje) y `none` (no se cumple ninguna).
 * Son palabras de queja y textos fijos del menú: no hay datos de clientes.
 *
 * Sin dependencias: el núcleo no importa nada del Call Center.
 */

export interface MessagePattern {
  all: readonly string[];
  none?: readonly string[];
}

/** La regla del tablero desde el 24/11: un problema propio con un pedido, un pago, una entrega o la atención. */
export const BOARD_CLAIM_PATTERNS = {
  DEMORA: [{ all: ["sigo esperando|hace (rato|horas|d[ií]as) (que )?(espero|escrib|mand)|nadie (me )?(responde|contesta|atiende)|no me (responden|contestan|respondieron|contestaron|atienden)"] }],
  SIN_NOVEDADES: [{ all: ["sin novedad|no tengo novedad|pedido[^|]{0,40}novedad"] }],
  INCORRECTO: [
    { all: ["\\mincorrect[oa]s?\\M|me (mandaron|enviaron|trajeron|dieron) (otro|otra|mal|de menos)|no es (lo|el|la) que ped[ií]|\\mfalt[oó] (un|una|el|la|los|las)\\M|vino (mal|otro|otra|rot)|se olvidaron|falta[^|]{0,30}en (el|mi) pedido"] },
    { all: ["\\mequivocad[oa]s?\\M"], none: ["\\mme (hab[ií]a |he )?equivo(qu|c)|\\m(estaba|estoy|estuve) equivocad|\\mmi error\\M"] },
    { all: ["\\mvencid[oa]s?\\M"], none: ["\\?", "\\m(recetas?|[oó]rden(es)?|descuentos?|cup[oó]n|promo|promoci[oó]n|autorizaci[oó]n)\\M"] },
  ],
  FACTURA: [{ all: ["\\mfactura", "no me lleg|todav[ií]a|sigo esperando|\\mfalta\\M|novedad|a[uú]n no|nunca"] }],
  PRECIO: [{ all: ["me cobraron (de )?m[aá]s|me cobraron mal|no me (hicieron|aplicaron|tomaron) el descuento"] }],
  PAGO: [{ all: ["cobraron dos veces|doble cobro|no me (lleg[oóa]|hicieron|devolvieron|acreditaron) (la |el )?(devoluci[oó]n|reintegro|reembolso|plata|dinero)|me debitaron"] }],
  TRATO: [{ all: ["mala atenci[oó]n|maltrat|mal trato|falta de respeto|verg[uü]enza|p[eé]sim|desastre|inacept|una burla"] }],
  OTROS: [{ all: ["\\m(reclamo|queja|denuncia|defensa del consumidor|libro de quejas)\\M"] }],
  ENVIO_NO_LLEGO: [
    {
      all: [
        "(no (me )?(lleg[oó]|llegaron)|sigo esperando|nunca (vino|((me|nos) )?(lleg[oó]|llegaron))|todav[ií]a no (lleg[oó]|vino|lo recib))",
        "\\m(pedido|env[ií]o|medicamentos?|remedios?|moto|cadete|repartidor|delivery|pastillas?|comprimidos?|productos?|compras?|paquetes?|cosas|ampollas?|cajas?|insulinas?|leches?|pañales|lo que ped[ií])\\M",
      ],
      none: ["mail|correo|confirmaci[oó]n|n[uú]mero de pedido|no llego a|si lleg[oó]"],
    },
    // Sin decir qué, pero diciendo cuándo: "no me llegaron hoy", "todavía no llegó" (15/12). Una pregunta no es un
    // reclamo, y lo que no llegó puede ser la factura o una devolución, que tienen su motivo.
    {
      all: ["(no (me )?(lleg[oó]|llegaron) (hoy|ayer|todav[ií]a|a[uú]n|nunca)|(hoy|ayer|todav[ií]a|a[uú]n) no (me )?(lleg[oó]|llegaron))"],
      none: ["mail|correo|confirmaci[oó]n|n[uú]mero de pedido|no llego a|si lleg[oó]|\\?|factura|devoluci[oó]n|reintegro|reembolso"],
    },
    { all: ["\\mnunca vino\\M"] },
  ],
  ENVIO_ENTREGA: [
    { all: ["(mandaron|enviaron|llevaron|mand[oó]|envi[oó])[^|]{0,40}\\ma otr[oa] (direcci[oó]n|domicilio)"] },
    { all: ["(domicilio|direcci[oó]n) (anterior|viej[oa]|equivocad[oa])"] },
    {
      all: ["(repartidor|cadete|moto|delivery)[^|]{0,40}(se fue|no (vino|pas[oó]))"],
      none: ["mando una moto|mandar una moto|moto de uber|mi moto|una moto a retirar"],
    },
  ],
  WEB_SIN_CONFIRMACION: [{
    all: ["no (me )?lleg[oó][^|]{0,30}(mail|correo|confirmaci[oó]n|n[uú]mero de pedido)|(mail|correo|confirmaci[oó]n)[^|]{0,30}(no (me )?lleg|nunca (me )?lleg)|no tengo (el )?n[uú]mero de pedido|solo tengo el pago"],
    none: ["no llego a"],
  }],
  WEB_PAGINA: [{
    all: ["(p[aá]gina|\\mweb\\M|sitio|tienda online|carrito)[^|]{0,60}(no me deja|error|no (puedo|pude|funciona|anda|carga))|no (puedo|pude) pagar|cobraron dos veces|doble cobro|cup[oó]n[^|]{0,30}no (funciona|anda|aplica)"],
  }],
} as const satisfies Record<string, readonly MessagePattern[]>;

export type BoardClaimMotive = keyof typeof BOARD_CLAIM_PATTERNS;
export const BOARD_CLAIM_MOTIVES = Object.keys(BOARD_CLAIM_PATTERNS) as BoardClaimMotive[];

/**
 * "No me llegó nada", sin decir qué. Solo no alcanza: cuenta como envío que no llegó si en la
 * misma conversación el cliente eligió envío a domicilio y no hay un reclamo de confirmación
 * de la tienda online. Es una regla de dos mensajes distintos.
 */
export const NOTHING_ARRIVED: readonly MessagePattern[] = [{
  all: ["no (me )?lleg[oó] (nada|ning[uú]n)|(a[uú]n|todav[ií]a|ayer) no (me )?lleg[oó]"],
  none: ["mail|correo|confirmaci[oó]n|n[uú]mero de pedido|no llego a"],
}];

/** Opción del menú con la que el cliente elige envío a domicilio. El mensaje es exactamente este texto. */
export const HOME_DELIVERY_OPTION = "A mi domicilio";
/** Opción del menú con la que el cliente elige retirar en una sucursal. */
export const PICKUP_OPTION = "Retiro en sucursal";

/**
 * La regla vieja de palabras de queja sueltas, tal como estaba en el tablero hasta el 24/11
 * (commit c2adbd5, versión anterior). Solo los motivos que eran más amplios que los de hoy; los
 * demás no cambiaron. No se usa para contar nada: solo ensancha la compuerta.
 */
export const LEGACY_CLAIM_PATTERNS = {
  DEMORA_SUELTA: [{ all: ["\\m(demora(n|ron)?|tarda(n|ron)?|sigo esperando|hace (rato|horas|d[ií]as) (que )?(espero|escrib|mand)|nadie (me )?(responde|contesta|atiende)|no me (responden|contestan|respondieron|contestaron|atienden))\\M"] }],
  INCORRECTO_SUELTO: [{ all: ["\\m(equivocad[oa]s?|incorrect[oa]s?|vencid[oa]s?)\\M|me (mandaron|enviaron|trajeron|dieron) (otro|otra|mal|de menos)|no es (lo|el|la) que ped[ií]|\\mfalt[oó] (un|una|el|la|los|las)\\M|vino (mal|otro|otra|rot)"] }],
  STOCK: [{ all: ["no (hay|tienen|ten[ií]an|queda) stock|sin stock|\\men falta\\M|no (lo|la|los|las) tienen"] }],
  PRECIO_SUELTO: [{ all: ["me cobraron (de )?m[aá]s|m[aá]s caro|no me (hicieron|aplicaron|tomaron) el descuento|no (me )?(lo |la )?cubre|\\mcobertura\\M[^|]{0,40}(100|no |deber)|deber[ií]a (ser|salir|tener)"] }],
  PAGO_SUELTO: [{ all: ["\\m(devoluci[oó]n|devolver|devuelvan|reintegro|reembolso|debitaron)\\M"] }],
} as const satisfies Record<string, readonly MessagePattern[]>;

export type LegacyClaimMotive = keyof typeof LEGACY_CLAIM_PATTERNS;
export const LEGACY_CLAIM_MOTIVES = Object.keys(LEGACY_CLAIM_PATTERNS) as LegacyClaimMotive[];

/**
 * El cliente pide urgencia o avisa que se va, en un mensaje todavía sin respuesta. Es la regla
 * del tablero, con dos diferencias (Dirección/Supervisión, 14/12): "¿hay alguien?" no es una
 * urgencia sino una insistencia (el agente le repite el aviso de la espera), y "lo necesito ya" sí lo es.
 */
export const URGENT_REGEX = "urgente|si no (me )?llaman|a otro lado|otra farmacia|puede alguien|nadie responde|l[oa]s? necesito ya";

/** Insistencia: después del cierre del menú, 2 mensajes o más separados por MÁS de 10 minutos, sin respuesta. */
export const INSISTING = { minMessages: 2, minMinutesApart: 10 } as const;

/**
 * Compuerta 14: una consulta de envío cuya respuesta depende del recorrido (cuánto sale, si
 * llegan, cuándo llega). Lista aprobada por Dirección el 07/12. No incluye la opción "A mi
 * domicilio" del menú, que es un botón, ni el envío que no llegó, que ya deriva por reclamo.
 */
export const SHIPPING_QUERY_PATTERNS = {
  COSTO: [
    "cu[aá]nto (sale|cuesta|cobran|est[aá]|es)[^|]{0,30}(env[ií]o|delivery|cadete|moto)",
    "(costo|precio|valor) del? (env[ií]o|delivery)",
    "env[ií]o[^|]{0,20}(gratis|sin cargo|bonificado)",
  ],
  ALCANCE: [
    "(hacen|tienen|hay|realizan) (env[ií]os?|delivery|reparto)",
    "(llegan|env[ií]an|mandan|llevan|reparten|entregan) (a|hasta|en|por)\\M",
    "zona de (env[ií]o|entrega|reparto|cobertura)",
    "a domicilio",
  ],
  PLAZO: [
    "(cu[aá]ndo|a qu[eé] hora|en cu[aá]nto)[^|]{0,30}(llega|llegar[ií]a|lo traen|lo mandan|lo env[ií]an|entregan)",
    "cu[aá]nto (tarda|demora)[^|]{0,30}(env[ií]o|pedido|delivery|llegar)",
    "(llega|lo traen|lo mandan) (hoy|ma[nñ]ana|en el d[ií]a)",
  ],
} as const satisfies Record<string, readonly string[]>;

// ── Textos fijos del menú ────────────────────────────────────────────────────────────

/** Con esto empieza el mensaje con el que el menú pasa la conversación a una persona. */
export const MENU_CLOSING_PREFIX = "✅ ¡Listo!";
/** Opción del menú con la que el cliente inicia un pedido. El mensaje es exactamente este texto. */
export const MENU_ORDER_OPTION = "Pedir medicamentos";
/** Pregunta del menú que solo aparece dentro del recorrido de pedido. */
export const MENU_ORDER_FLOW_FRAGMENT = "cobertura médica o lo abonás";
/**
 * Opciones con las que el cliente sale del recorrido de pedido o vuelve a empezar el menú. Un
 * pedido elegido ANTES de una de estas quedó abandonado: no es el del cierre que venga después.
 */
export const MENU_LEAVE_ORDER_OPTIONS = ["Volver al menú", "Asesor", "Tienda online", "Suc. y Horarios"] as const;

/**
 * Etiqueta con la que cualquier operador frena al agente en una conversación (plan, 2.5). Es
 * fija a propósito: si fuera parte de la configuración, una configuración vacía o con otro
 * nombre dejaría al operador sin freno.
 */
export const PAUSE_LABEL = "ia_pausa";

// ── Receta y pago ────────────────────────────────────────────────────────────────────

/**
 * Dominios de las plataformas de receta electrónica, como fragmentos de expresión. Es el valor
 * por defecto de la configuración del agente. Se mira solo el dominio: el link nunca se abre.
 * Son los siete del tablero más PAMI, que el plan (6.6) cuenta entre los ocho y al tablero le
 * falta.
 */
export const DEFAULT_PRESCRIPTION_DOMAINS: readonly string[] = [
  "qbitos\\.com", "meducar\\.com", "misrx\\.com\\.ar", "receto\\.com\\.ar", "drapp\\.la", "rcta\\.me",
  "consultoriodigital[0-9]*\\.osde\\.com\\.ar",
  "pami\\.org\\.ar",
];

/** La expresión del link de receta, con la misma forma que la del tablero. */
export function prescriptionLinkRegex(domains: readonly string[]): string {
  return `https?://[^[:space:]/]*(${domains.join("|")})`;
}

/**
 * El dominio de una plataforma de receta nombrado sin "https://". El tablero no lo cuenta; la
 * compuerta sí, porque solo se amplía.
 */
export function prescriptionMentionRegex(domains: readonly string[]): string {
  return `\\m(${domains.join("|")})`;
}

/** Link de pago de Mercado Pago: hay una venta en curso. Vale con o sin "https://". */
export const PAYMENT_LINK_REGEX = "\\m(mpago\\.(la|li)|mercadopago\\.com)";

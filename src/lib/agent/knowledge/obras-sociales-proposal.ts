/**
 * Propuesta de obras sociales por sucursal, armada desde las ventas de SIAF.
 *
 * Sale una fila por cada combinación de sucursal, código y nombre tal como figura en SIAF. La
 * plataforma NO une nada: ni por código (cada sucursal tiene su propia tabla de obras sociales)
 * ni por nombre parecido. Solo ordena las filas para que los nombres iguales queden juntos; la
 * unión la decide quien revisa, escribiendo el mismo identificador en las filas.
 *
 * "Se trabaja" se propone en "sí" cuando hubo al menos un día con venta positiva. Si no, queda
 * vacío: una fila puede existir solo por la devolución de una venta anterior.
 *
 * PURO: no consulta la base ni guarda nada. Recibe los días de venta ya leídos.
 */
import { piiKind } from "./pii";
import { normalizeName } from "./schema";

/** Las obras sociales de un día de ventas de una sucursal, tal como están guardadas. */
export interface SalesDay { branchId: string; day: string; obrasSociales: unknown }

export interface SiafProposalRow {
  branchId: string;
  /** Vacío si no se puede mostrar: demasiado largo, o con forma de teléfono, correo o documento. */
  codigo: string;
  /** Vacío si no se puede mostrar, o si quedó cortado por una coma: hay que escribirlo a mano. */
  nombre: string;
  /** `true` si hubo algún día con venta positiva; `null` si hay que decidirlo a mano. */
  seTrabaja: true | null;
  /** `null` cuando los importes guardados no son confiables (nombre cortado por una coma). */
  tickets: number | null;
  diasConVenta: number;
  ultimoDia: string;
  avisos: string[];
}

export interface SiafProposal {
  /** Las filas de los códigos que juntan el 95% de los tickets, y las de nombre incompleto. */
  principales: SiafProposalRow[];
  resto: SiafProposalRow[];
  /** Filas de ventas sin código o sin nombre: no están en la propuesta. */
  filasIlegibles: number;
  codigosPrincipales: number;
  codigosTotales: number;
}

/** Parte de los tickets que tienen que juntar los códigos que van primero. */
const MAIN_SHARE = 0.95;
/** Lo mismo que exige el documento del conocimiento para una fila de SIAF. */
const CODE = /^[A-Za-z0-9._ -]{1,32}$/;
const MAX_NAME = 120;
const MAX_CODE = 32;

interface Entry {
  branchId: string; codigo: string; nombre: string; damaged: boolean;
  tickets: number; ultimoDia: string;
  /** Venta bruta de cada día: un día cuenta una sola vez aunque traiga dos filas. */
  brutoByDay: Map<string, number>;
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "");
const number = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildSiafProposal(days: SalesDay[], branches: Array<{ id: string; name: string }>): SiafProposal {
  const branchName = new Map(branches.map((b) => [b.id, b.name]));
  const entries = new Map<string, Entry>();
  let filasIlegibles = 0;

  for (const d of days) {
    if (!branchName.has(d.branchId) || d.obrasSociales === null || d.obrasSociales === undefined) continue;
    if (!Array.isArray(d.obrasSociales)) { filasIlegibles++; continue; }
    for (const raw of d.obrasSociales) {
      const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const codigo = text(o?.codigo);
      const stored = text(o?.nombre);
      // Un nombre con una coma quedó guardado hasta la coma, con la comilla de apertura, y con
      // los importes corridos de columna. Ver el punto 4.3 de la Fase A.
      const damaged = stored.startsWith("\"");
      const nombre = stored.replace(/^"+|"+$/g, "").trim();
      if (!codigo || !nombre) { filasIlegibles++; continue; }
      // Un nombre cortado que empieza igual no es "Particular": le falta la otra mitad.
      if (!damaged && normalizeName(nombre) === "PARTICULAR") continue;
      const key = JSON.stringify([d.branchId, codigo, nombre, damaged]);
      const e = entries.get(key) ?? { branchId: d.branchId, codigo, nombre, damaged, tickets: 0, ultimoDia: d.day, brutoByDay: new Map<string, number>() };
      e.tickets += number(o!.tickets);
      e.brutoByDay.set(d.day, (e.brutoByDay.get(d.day) ?? 0) + number(o!.ventas_bruto));
      if (d.day > e.ultimoDia) e.ultimoDia = d.day;
      entries.set(key, e);
    }
  }

  // Los códigos que van primero: los de más tickets, hasta juntar el 95%. Las filas de nombre
  // incompleto no cuentan, porque su cantidad de tickets no es la real.
  const ticketsByCode = new Map<string, number>();
  for (const e of entries.values()) {
    if (!e.damaged) ticketsByCode.set(e.codigo, (ticketsByCode.get(e.codigo) ?? 0) + Math.max(0, e.tickets));
  }
  const ranked = [...ticketsByCode].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]));
  const total = ranked.reduce((sum, [, t]) => sum + t, 0);
  const main = new Set<string>();
  let accumulated = 0;
  for (const [codigo, tickets] of ranked) {
    if (total > 0 && accumulated >= total * MAIN_SHARE) break;
    main.add(codigo);
    accumulated += tickets;
  }

  // Un mismo código con más de un nombre en la misma sucursal.
  const namesByBranchCode = new Map<string, Set<string>>();
  for (const e of entries.values()) {
    const key = JSON.stringify([e.branchId, e.codigo]);
    namesByBranchCode.set(key, (namesByBranchCode.get(key) ?? new Set()).add(e.nombre));
  }

  const principales: SiafProposalRow[] = [], resto: SiafProposalRow[] = [];
  const ordered = [...entries.values()].sort((a, b) =>
    byText(normalizeName(a.nombre), normalizeName(b.nombre))
    || byText(branchName.get(a.branchId)!, branchName.get(b.branchId)!) || byText(a.branchId, b.branchId)
    || byText(a.codigo, b.codigo) || byText(a.nombre, b.nombre) || Number(a.damaged) - Number(b.damaged));
  for (const e of ordered) {
    const diasConVenta = [...e.brutoByDay.values()].filter((bruto) => bruto > 0).length;
    // Lo que tiene forma de dato personal, o no entra en una celda de la planilla, no se escribe.
    const showName = e.nombre.length <= MAX_NAME && !/\p{Cc}/u.test(e.nombre) && piiKind(e.nombre) === null;
    const showCode = e.codigo.length <= MAX_CODE && !/\p{Cc}/u.test(e.codigo) && piiKind(e.codigo) === null;
    const avisos: string[] = [];
    if (e.damaged) avisos.push(showName ? `nombre incompleto, empieza con "${e.nombre}": escribir el nombre completo` : "nombre incompleto: escribir el nombre completo");
    else {
      if (diasConVenta === 0) avisos.push("sin ningún día con venta positiva");
      if (diasConVenta === 1) avisos.push("un solo día con venta");
      if (e.tickets < 3) avisos.push("menos de 3 tickets");
    }
    if (namesByBranchCode.get(JSON.stringify([e.branchId, e.codigo]))!.size > 1) avisos.push("este código figura con otro nombre en la sucursal: revisar si es la misma");
    if (!e.damaged && !showName) avisos.push("el nombre no se muestra (es muy largo o tiene forma de teléfono, correo o documento): escribirlo a mano");
    if (!showCode) avisos.push("el código no se muestra (es muy largo o tiene forma de teléfono o documento): escribirlo a mano");
    else if (!CODE.test(e.codigo)) avisos.push("la carga va a rechazar este código tal como está");
    const row: SiafProposalRow = {
      branchId: e.branchId, codigo: showCode ? e.codigo : "", nombre: e.damaged || !showName ? "" : e.nombre,
      seTrabaja: !e.damaged && diasConVenta > 0 ? true : null,
      tickets: e.damaged ? null : e.tickets, diasConVenta, ultimoDia: e.ultimoDia, avisos,
    };
    (e.damaged || main.has(e.codigo) ? principales : resto).push(row);
  }
  return { principales, resto, filasIlegibles, codigosPrincipales: main.size, codigosTotales: ticketsByCode.size };
}

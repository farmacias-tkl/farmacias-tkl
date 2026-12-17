/**
 * Importación de la planilla del conocimiento, en dos pasos:
 *
 *  1. Vista previa. Lee el archivo, lo valida y lo compara con la versión vigente. No guarda nada.
 *  2. Confirmación. Recibe el mismo archivo otra vez, con la huella y la versión de base que
 *     devolvió la vista previa. Lee y valida todo de nuevo; si el contenido no es el mismo, no
 *     guarda.
 *
 * El archivo nunca se guarda. La autorización la aplica quien llama.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { buildSiafProposal, type SalesDay } from "./obras-sociales-proposal";
import { promotionOfferText } from "./offer-text";
import { sectionsDenyingInsurer } from "./denial";
import { overlappingPromotions } from "./promo-overlap";
import {
  SECTION_NAMES, activePromotions, arDayISO, branchCoverage, buildDocument, contentHash, diffContent,
  type BranchCoverage, type KnowledgeContent, type KnowledgeDocument, type SectionName,
} from "./schema";
import { KnowledgeInvalidError, confirmKnowledgeVersion, loadCurrentKnowledge, type ConfirmResult } from "./service";
import { SHEETS, buildTemplateWorkbook, formatIssue, importWorkbook, specialDays, upcomingHolidays, type ImportCounts, type TemplateBranch } from "./workbook";

/**
 * Tope del detalle de la vista previa, en caracteres. La vista previa muestra TODAS las entradas
 * que cambian, con su antes y su después: nada se confirma sin haberse podido revisar. Si no
 * entra en una respuesta, la carga se rechaza y hay que dividirla.
 */
const MAX_DETAIL_CHARS = 3_000_000;
/** Días hacia atrás en que se cuentan las ventas para decidir qué sucursales entran en la planilla. */
const SALES_WINDOW_DAYS = 90;

export interface EntryChange { key: string; before: unknown | null; after: unknown | null }
export interface SheetChanges {
  section: SectionName;
  sheet: string;
  total: number;
  added: number;
  changed: number;
  removed: number;
  /** Todas las entradas que cambian, se agregan o se quitan. */
  detail: EntryChange[];
}

export type KnowledgePreview =
  | { ok: false; errors: string[]; totalErrors: number }
  | {
    ok: true;
    /** Día (hora de Argentina) con que se leyó la planilla. Va de vuelta en la confirmación. */
    day: string;
    /** Versión contra la que se comparó. `null` si todavía no hay ninguna. */
    baseNumber: number | null;
    /** Huella del contenido: va de vuelta en la confirmación. */
    hash: string;
    /** El contenido es el mismo que el vigente: no hay nada para confirmar. */
    noChanges: boolean;
    warnings: string[];
    changes: SheetChanges[];
    coverage: Array<BranchCoverage & { name: string }>;
    /** Promociones vigentes hoy, con el texto tal como lo armaría el código. */
    promotions: Array<{ id: string; hasta: string; text: string }>;
  };

/**
 * Sucursales que entran en la planilla: las activas con ventas en los últimos 90 días. Son las
 * que atienden público; el depósito, la administración o el call center no entran.
 */
async function sellingBranches(prisma: PrismaClient, today: string): Promise<TemplateBranch[]> {
  const since = new Date(`${addDays(today, -SALES_WINDOW_DAYS)}T00:00:00.000Z`);
  const until = new Date(`${today}T00:00:00.000Z`);
  // Un día cuenta si tuvo tickets y venta positiva: un día solo con devoluciones no.
  const withSales = await prisma.salesSnapshot.findMany({
    where: { snapshotDate: { gt: since, lte: until }, receipts: { gt: 0 }, totalSales: { gt: 0 } }, distinct: ["branchId"], select: { branchId: true },
  });
  return prisma.branch.findMany({
    where: { active: true, id: { in: withSales.map((s) => s.branchId) } }, select: { id: true, name: true }, orderBy: { name: "asc" },
  });
}

/**
 * Las obras sociales de cada día de venta de esas sucursales, en la misma ventana de 90 días.
 * De cada venta se lee solo la lista de obras sociales: lo demás (los vendedores, los importes
 * del día) no sale de la base. Solo cuentan las ventas que vinieron de SIAF. Es una lectura; no
 * guarda nada.
 */
async function salesDays(prisma: PrismaClient, branchIds: string[], today: string): Promise<SalesDay[]> {
  if (branchIds.length === 0) return [];
  return prisma.$queryRaw<SalesDay[]>(Prisma.sql`
    SELECT "branchId", to_char("snapshotDate", 'YYYY-MM-DD') AS "day", "rawData"->'obras_sociales' AS "obrasSociales"
    FROM "SalesSnapshot"
    WHERE "snapshotDate" > ${addDays(today, -SALES_WINDOW_DAYS)}::date AND "snapshotDate" <= ${today}::date
      AND "branchId" IN (${Prisma.join(branchIds)})
      AND "dataSource" = 'siaf'
    ORDER BY "branchId", "snapshotDate"`);
}

/**
 * La planilla modelo, con las sucursales, los feriados que vienen y la propuesta de obras
 * sociales por sucursal armada desde las ventas.
 */
export async function templateWorkbook(prisma: PrismaClient, now: Date): Promise<Buffer> {
  const today = arDayISO(now);
  const branches = await sellingBranches(prisma, today);
  const siaf = buildSiafProposal(await salesDays(prisma, branches.map((b) => b.id), today), branches);
  return buildTemplateWorkbook({ branches, today, siaf });
}

/**
 * El día con que se lee la planilla en la confirmación es el de la vista previa: así un
 * reintento después de medianoche (o de fin de mes) da el mismo contenido. Solo se acepta el
 * día de hoy o el de ayer.
 */
export function confirmDay(previewDay: string, now: Date): string | null {
  const today = arDayISO(now);
  return previewDay === today || previewDay === addDays(today, -1) ? previewDay : null;
}

const sheetOf = (section: SectionName) => SHEETS.find((d) => d.section === section)!.name;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function addDays(dayISO: string, days: number): string {
  return new Date(new Date(`${dayISO}T00:00:00.000Z`).getTime() + days * 86400000).toISOString().slice(0, 10);
}

function buildWarnings(content: KnowledgeContent, counts: ImportCounts, changes: SheetChanges[], names: Map<string, string>, today: string): string[] {
  const w: string[] = [];
  const name = (id: string) => names.get(id) ?? id;
  const coverage = branchCoverage(content);

  if (counts.sucursalesSinMarcar > 0) w.push(`${plural(counts.sucursalesSinMarcar, "sucursal no dice", "sucursales no dicen")} si atiende público: no se importan.`);
  const noAddress = coverage.filter((c) => !c.direccion);
  if (noAddress.length > 0) w.push(`Atienden público y no tienen dirección: ${noAddress.map((c) => name(c.branchId)).join(", ")}.`);
  const noHours = coverage.filter((c) => c.horarios === "falta");
  if (noHours.length > 0) w.push(`Atienden público y no tienen horario: ${noHours.map((c) => name(c.branchId)).join(", ")}.`);
  const someHours = coverage.filter((c) => c.horarios === "incompleto");
  if (someHours.length > 0) w.push(`Les falta el horario de algún día: ${someHours.map((c) => name(c.branchId)).join(", ")}.`);

  const publicBranches = coverage.map((c) => c.branchId);
  const loaded = new Set(content.feriados.map((f) => `${f.fecha}/${f.branchId}`));
  const holidays = upcomingHolidays(today).filter((h) => publicBranches.some((b) => !loaded.has(`${h.date}/${b}`)));
  if (holidays.length > 0) w.push(`${plural(holidays.length, "feriado no tiene", "feriados no tienen")} dato para alguna sucursal. En esos días el agente deriva.`);

  // Un día que no es feriado (17/12): vale a propósito para un cierre anticipado, y también puede ser una fecha mal escrita.
  const special = specialDays(content, publicBranches, today);
  if (special.length > 0) {
    const said = (date: string) => date.split("-").reverse().join("/");
    const usual = special.filter((d) => d.missing.length > 0).map((d) => `${d.missing.map(name).join(", ")} (${said(d.date)})`);
    w.push(`Feriados tiene ${special.length === 1 ? "un día que no es feriado nacional" : `${special.length} días que no son feriado nacional`}: ${special.map((d) => said(d.date)).join(", ")}. `
      + `${special.length === 1 ? "Ese día" : "Esos días"} vale el horario cargado ahí.${usual.length > 0 ? ` Sin fila, con su horario de siempre: ${usual.join("; ")}.` : ""} Si la fecha está mal, corregila.`);
  }

  if (counts.siafSinDecidir > 0) w.push(`${plural(counts.siafSinDecidir, "fila", "filas")} de "Obras sociales en SIAF" sin obra social o sin "se trabaja": no se importan.`);
  if (counts.promocionesConMesPorDefecto > 0) w.push(`${plural(counts.promocionesConMesPorDefecto, "promoción", "promociones")} sin fechas: se les puso el mes en curso completo.`);
  const expired = content.promociones.filter((p) => p.hasta < today);
  if (expired.length > 0) w.push(`${plural(expired.length, "promoción ya está vencida", "promociones ya están vencidas")}: ${expired.map((p) => p.id).join(", ")}.`);
  const soon = content.promociones.filter((p) => p.hasta >= today && p.hasta <= addDays(today, 7));
  if (soon.length > 0) w.push(`${plural(soon.length, "promoción vence", "promociones vencen")} en los próximos siete días: ${soon.map((p) => p.id).join(", ")}.`);

  // Dos promociones del mismo producto y canal con fechas que se pisan (13/12, M7): no frena la carga, avisa. Las vencidas no cuentan.
  const overlapping = overlappingPromotions(content.promociones.filter((p) => p.hasta >= today));
  if (overlapping.length > 0) {
    const shown = overlapping.slice(0, 10).map(([a, b]) => `${a} y ${b}`).join("; ");
    w.push(`${plural(overlapping.length, "par de promociones se superpone", "pares de promociones se superponen")} (mismo producto y canal, con fechas que se pisan): ${shown}${overlapping.length > 10 ? "; y más" : ""}. El agente puede informar cualquiera de las dos: revisá si es a propósito.`);
  }

  // Un texto para el cliente que dice que no se trabaja con una obra social (13/12): no frena la carga, avisa.
  const denying = sectionsDenyingInsurer(content);
  if (denying.length > 0) w.push(`Hay un texto que dice que no se trabaja con una obra social ("no hay convenio", "no trabajamos con…") en: ${denying.map((s) => `"${sheetOf(s)}"`).join(", ")}. El agente nunca le dice eso a un cliente: revisalo.`);

  if (counts.hojasDesconocidas > 0) w.push(`${plural(counts.hojasDesconocidas, "hoja", "hojas")} que la plataforma no conoce: se ignoran.`);
  if (counts.columnasDesconocidas > 0) w.push(`${plural(counts.columnasDesconocidas, "columna", "columnas")} que la plataforma no conoce: se ignoran.`);
  for (const c of changes) {
    if (c.removed > 0) w.push(`"${c.sheet}": ${plural(c.removed, "entrada desaparece", "entradas desaparecen")} respecto de la versión vigente.`);
  }
  return w;
}

function buildChanges(base: KnowledgeDocument | null, content: KnowledgeContent): SheetChanges[] {
  const diff = diffContent(base, content);
  const next = buildDocument(content, base, 1);
  return SECTION_NAMES.map((section) => {
    const before = new Map((base?.sections[section] ?? []).map((e) => [e.key, e.value as unknown]));
    const after = new Map(next.sections[section].map((e) => [e.key, e.value as unknown]));
    const d = diff[section];
    const detail: EntryChange[] = [
      ...d.changed.map((key) => ({ key, before: before.get(key) ?? null, after: after.get(key) ?? null })),
      ...d.added.map((key) => ({ key, before: null, after: after.get(key) ?? null })),
      ...d.removed.map((key) => ({ key, before: before.get(key) ?? null, after: null })),
    ];
    return {
      section, sheet: sheetOf(section), total: content[section].length,
      added: d.added.length, changed: d.changed.length, removed: d.removed.length, detail,
    };
  });
}

const TOO_MANY_CHANGES = "Son demasiados cambios para revisarlos en una sola carga. Agregá primero una parte de las filas nuevas, confirmá, y después el resto, sin sacar lo que ya está cargado.";

/** ¿El detalle de los cambios entra en una vista previa? Si no, nadie pudo revisarlo. */
function reviewable(changes: SheetChanges[]): boolean {
  return JSON.stringify(changes).length <= MAX_DETAIL_CHARS;
}

/** El conocimiento guardado no se puede leer: no hay contra qué comparar. */
const BROKEN_CURRENT = "El conocimiento vigente no se puede leer. Avisá a soporte antes de cargar una versión nueva.";

export async function previewKnowledgeImport(prisma: PrismaClient, file: Uint8Array, now: Date): Promise<KnowledgePreview> {
  const today = arDayISO(now);
  const branches = await sellingBranches(prisma, today);
  const imported = importWorkbook(file, { branches, today });
  if (!imported.ok) return { ok: false, errors: imported.issues.map(formatIssue), totalErrors: imported.totalIssues };

  let current;
  try {
    current = await loadCurrentKnowledge(prisma);
  } catch (e) {
    if (e instanceof KnowledgeInvalidError) return { ok: false, errors: [BROKEN_CURRENT], totalErrors: 1 };
    throw e;
  }
  const { content, counts } = imported;
  const names = new Map(branches.map((b) => [b.id, b.name]));
  const changes = buildChanges(current?.document ?? null, content);
  const hash = contentHash(content);
  if (!reviewable(changes)) return { ok: false, errors: [TOO_MANY_CHANGES], totalErrors: 1 };
  return {
    ok: true,
    day: today,
    baseNumber: current?.number ?? null,
    hash,
    noChanges: current !== null && current.contentHash === hash,
    warnings: buildWarnings(content, counts, changes, names, today),
    changes,
    coverage: branchCoverage(content).map((c) => ({ ...c, name: names.get(c.branchId) ?? c.branchId })),
    promotions: activePromotions(content, now).map((p) => ({ id: p.id, hasta: p.hasta, text: promotionOfferText(p, now) })),
  };
}

export type ConfirmImportResult = ConfirmResult | { ok: false; code: "invalid_file"; errors: string[]; totalErrors: number };

/**
 * Confirma una importación. El archivo se lee y se valida de nuevo: lo que se guarda es lo que
 * sale de esta lectura, y solo si su huella es la que mostró la vista previa.
 */
export async function confirmKnowledgeImport(
  prisma: PrismaClient,
  input: { file: Uint8Array; actorUserId: string; baseNumber: number | null; expectedHash: string; /** El día que devolvió la vista previa. */ day: string },
): Promise<ConfirmImportResult> {
  const branches = await sellingBranches(prisma, input.day);
  const imported = importWorkbook(input.file, { branches, today: input.day });
  if (!imported.ok) return { ok: false, code: "invalid_file", errors: imported.issues.map(formatIssue), totalErrors: imported.totalIssues };
  // Lo mismo que exige la vista previa: no se guarda una carga cuyo detalle no se pudo mostrar.
  // Si la vigente no se puede leer, lo frena la confirmación.
  const current = await loadCurrentKnowledge(prisma).catch((e) => { if (e instanceof KnowledgeInvalidError) return null; throw e; });
  if (!reviewable(buildChanges(current?.document ?? null, imported.content))) {
    return { ok: false, code: "invalid_file", errors: [TOO_MANY_CHANGES], totalErrors: 1 };
  }
  return confirmKnowledgeVersion(prisma, {
    actorUserId: input.actorUserId, baseNumber: input.baseNumber, expectedHash: input.expectedHash, content: imported.content,
  });
}

/**
 * Conocimiento de prueba. TODO INVENTADO: sucursales, direcciones, obras sociales, productos
 * y promociones no existen. Lo usan las pruebas y, más adelante, el simulador.
 */
import type { KnowledgeContent } from "./schema";

export const BRANCH_A = "suc-inventada-a";
export const BRANCH_B = "suc-inventada-b";
/** No atiende público: no entra en horarios ni en promociones. */
export const BRANCH_DEPOSITO = "suc-inventada-deposito";

/** Lunes a viernes con ese horario, sábado de 9 a 13 y domingo cerrado. `days` limita hasta qué día hay fila. */
const week = (branchId: string, from: string, to: string, days = 7): KnowledgeContent["horarios"] =>
  [1, 2, 3, 4, 5, 6, 7].slice(0, days).map((dia) => ({
    branchId, dia, franjas: dia <= 5 ? [{ from, to }] : dia === 6 ? [{ from: "09:00", to: "13:00" }] : [],
  }));

export function sampleContent(): KnowledgeContent {
  return {
    sucursales: [
      { branchId: BRANCH_A, atiendePublico: true, direccion: "Calle Inventada 100", localidad: "Ciudad Inventada", referencia: null },
      { branchId: BRANCH_B, atiendePublico: true, direccion: "Avenida Ficticia 200", localidad: "Ciudad Inventada", referencia: "Frente a la plaza" },
      { branchId: BRANCH_DEPOSITO, atiendePublico: false, direccion: null, localidad: null, referencia: null },
    ],
    // La sucursal B no tiene fila para el domingo: sin dato.
    horarios: [...week(BRANCH_A, "08:00", "20:00"), ...week(BRANCH_B, "09:00", "13:00", 6)],
    feriados: [
      { fecha: "2026-12-25", branchId: BRANCH_A, franjas: [] },
      { fecha: "2026-12-25", branchId: BRANCH_B, franjas: [{ from: "09:00", to: "13:00" }] },
    ],
    obrasSociales: [
      { id: "os-alfa", nombre: "Obra Social Alfa", tipo: "obra_social", estado: "se_trabaja", nota: "Pedir credencial" },
      { id: "os-beta", nombre: "Obra Social Beta", estado: "suspendida", nota: null },
    ],
    obrasSocialesAlias: [
      { obraSocialId: "os-alfa", alias: "Alfa Salud" },
    ],
    obrasSocialesSiaf: [
      { branchId: BRANCH_A, codigoSiaf: "001", nombreSiaf: "O.S. ALFA", obraSocialId: "os-alfa", seTrabaja: true },
      { branchId: BRANCH_B, codigoSiaf: "014", nombreSiaf: "ALFA OBRA SOCIAL", obraSocialId: "os-alfa", seTrabaja: true },
      { branchId: BRANCH_A, codigoSiaf: "002", nombreSiaf: "BETA", obraSocialId: "os-beta", seTrabaja: true },
    ],
    obrasSocialesManual: [
      { branchId: BRANCH_B, obraSocialId: "os-beta", seTrabaja: false },
    ],
    envios: [
      { regla: "informacion_general", valor: null, texto: "Hacemos envíos a domicilio. El costo lo confirma el operador." },
      { regla: "punto_de_salida", valor: BRANCH_A, texto: null },
      { regla: "sucursales_de_despacho", valor: `${BRANCH_A}, ${BRANCH_B}`, texto: null },
      { regla: "tarifa1_limite_km", valor: "3", texto: null },
      { regla: "tarifa1_importe", valor: "1000", texto: null },
    ],
    retiro: [
      { branchId: "todas", texto: "Se retira en el mostrador con el número de pedido." },
    ],
    servicios: [
      { branchId: BRANCH_A, servicio: "Toma de presión", disponible: true, diasHorarios: "Lunes a viernes por la mañana", condiciones: null },
    ],
    tiendaOnline: [
      { tema: "como_se_paga", texto: "Se paga al finalizar la compra en el sitio.", url: null, whatsapp: null, correo: null, atencion: null },
      { tema: "direccion_del_sitio", texto: null, url: "https://tienda-inventada.example/compras", whatsapp: null, correo: null, atencion: null },
      // El contacto de la tienda es del negocio, no de un cliente. Inventado.
      { tema: "whatsapp_de_atencion", texto: null, url: null, whatsapp: "+5491155550100", correo: null, atencion: { desde: 1, hasta: 5, abre: "10:30", cierra: "17:30" } },
      { tema: "correo_de_atencion", texto: null, url: null, whatsapp: null, correo: "tienda@tienda-inventada.example", atencion: null },
    ],
    mediosDePago: [
      { medio: "Tarjeta de débito", valeEn: ["sucursal", "envio"], condiciones: null },
    ],
    promociones: [
      { id: "2026-12-a", ean: "7790000000017", producto: "Crema Inventada 50 g", oferta: "2x1", canal: "ambos", desde: "2026-12-01", hasta: "2026-12-31", condiciones: null, equivaleA: ["Crema Ficticia 50 g"] },
      { id: "2026-12-b", ean: null, producto: "Shampoo Inventado 400 ml", oferta: "30%", canal: "online", desde: "2026-12-10", hasta: "2026-12-20", condiciones: "Hasta 2 unidades", equivaleA: [] },
    ],
    promocionesPorSucursal: [
      { branchId: BRANCH_A, tienePromociones: true, texto: null },
      { branchId: BRANCH_B, tienePromociones: false, texto: "Esta sucursal no tiene las promociones de la cadena. Podés retirar en otra." },
    ],
    atencionCallCenter: [],
    horarioPedidos: [],
    zonasEnvio: [],
    enviosDiasEspeciales: [],
    beneficios: [],
    aclaracionesProductos: [],
  };
}

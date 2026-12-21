/**
 * POST /api/call-center/search
 *
 * Cierra lo que se busca en la bandeja para que la dirección no lleve el nombre ni el teléfono de un
 * cliente (inbox-search.ts). No consulta nada ni guarda nada. Acceso: el mismo que la bandeja.
 */
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { handleSearch } from "@/lib/call-center/inbox-search";
import { canViewCallCenter } from "@/lib/permissions";

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "No autenticado" }, { status: 401 });
  if (!canViewCallCenter(session.user)) return NextResponse.json({ error: "Sin permisos" }, { status: 403 });
  return handleSearch(req);
}

"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { INBOX_RETURN_KEY, inboxReturnFromStored } from "@/lib/call-center/inbox-return";

/**
 * "Volver a la bandeja": a la lista como estaba en esta pestaña (estado, operador, búsqueda,
 * orden y página). Entrando directo a la conversación, a la bandeja sin filtros.
 */
export default function BackToInbox() {
  const [href, setHref] = useState("/call-center");
  useEffect(() => {
    try { setHref(inboxReturnFromStored(window.sessionStorage.getItem(INBOX_RETURN_KEY))); } catch { /* queda /call-center */ }
  }, []);
  return (
    <Link href={href} className="inline-flex min-h-[36px] items-center text-xs font-medium text-gray-500 hover:text-gray-800">
      ← Volver a la bandeja
    </Link>
  );
}

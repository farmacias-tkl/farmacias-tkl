"use client";

import { useEffect } from "react";
import { INBOX_RETURN_KEY } from "@/lib/call-center/inbox-return";

/**
 * Deja guardado en la pestaña cómo está la bandeja (estado, operador, búsqueda, orden y página),
 * para que "Volver a la bandeja" de una conversación la reponga. No dibuja nada.
 */
export default function RememberInbox({ href }: { href: string }) {
  useEffect(() => {
    try { window.sessionStorage.setItem(INBOX_RETURN_KEY, href); } catch { /* sin almacenamiento: se vuelve a la bandeja sin filtros */ }
  }, [href]);
  return null;
}

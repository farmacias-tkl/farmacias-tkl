"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { INBOX_RETURN_KEY, inboxReturnFor, storedIsFromAnotherUser } from "@/lib/call-center/inbox-return";

/**
 * "Volver a la bandeja": a la lista como estaba cuando se abrió esta conversación desde ella
 * (estado, operador, búsqueda, orden y página). Entrando de otra forma (Métricas, un enlace),
 * a la bandeja sin filtros. Lo guardado por otro usuario en esta pestaña se borra.
 */
export default function BackToInbox({ userId, conversationId }: { userId: string; conversationId: string }) {
  const [href, setHref] = useState("/call-center");
  useEffect(() => {
    try {
      const stored = window.sessionStorage.getItem(INBOX_RETURN_KEY);
      if (storedIsFromAnotherUser(stored, userId)) window.sessionStorage.removeItem(INBOX_RETURN_KEY);
      setHref(inboxReturnFor(stored, { userId, conversationId }));
    } catch { /* queda /call-center */ }
  }, [userId, conversationId]);
  return (
    <Link href={href} className="inline-flex min-h-[36px] items-center text-xs font-medium text-gray-500 hover:text-gray-800">
      ← Volver a la bandeja
    </Link>
  );
}

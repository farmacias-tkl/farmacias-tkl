const { PHASE_PRODUCTION_BUILD } = require("next/constants");

/** @type {import('next').NextConfig} */
const nextConfig = {
  // La barra final la saca el middleware, que limpia antes lo buscado en la bandeja (src/lib/callback-url.ts,
  // pathToReturn). La redirección propia de Next corre antes que el middleware y repetiría la consulta tal cual.
  skipTrailingSlashRedirect: true,
  experimental: {
    serverComponentsExternalPackages: ["@prisma/client", "bcryptjs"],
  },
};

// Al compilar para producción se comprueba la huella del filtro de datos personales del agente.
// Si alguien cambió el filtro o el control final y no actualizó la huella, el build no sale:
// si saliera, una prueba de fuga aprobada con el filtro anterior seguiría valiendo.
// En desarrollo no se comprueba (para eso está fingerprint.test.ts). La comprobación se carga
// recién en el build: al servir lo ya compilado no hace falta que esté la carpeta scripts.
module.exports = (phase) => {
  if (phase === PHASE_PRODUCTION_BUILD) require("./scripts/filter-fingerprint").assertFilterFingerprint();
  return nextConfig;
};

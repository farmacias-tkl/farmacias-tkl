const { PHASE_PRODUCTION_BUILD } = require("next/constants");
const filterFingerprint = require("./scripts/filter-fingerprint");

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ["@prisma/client", "bcryptjs"],
  },
};

// Al compilar para producción se comprueba la huella del filtro de datos personales del agente.
// Si alguien cambió el filtro o el control final y no actualizó la huella, el build no sale:
// si saliera, una prueba de fuga aprobada con el filtro anterior seguiría valiendo.
// En desarrollo no se comprueba (para eso está fingerprint.test.ts).
module.exports = (phase) => {
  if (phase === PHASE_PRODUCTION_BUILD) filterFingerprint.assertFilterFingerprint();
  return nextConfig;
};

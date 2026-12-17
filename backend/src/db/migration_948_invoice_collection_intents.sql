-- Apply this file explicitly in a transaction before deploying the application.
-- Installations predating consolidated payments may lack the movement link.
ALTER TABLE nl_pagos ADD COLUMN IF NOT EXISTS movimiento_id INTEGER REFERENCES nl_fin_movimientos(id);

-- Only widen older columns. Keep any pre-existing TEXT or larger VARCHAR definitions.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'nl_fin_movimientos'
                 AND column_name = 'beneficiario' AND character_maximum_length < 220) THEN
        ALTER TABLE nl_fin_movimientos ALTER COLUMN beneficiario TYPE VARCHAR(220);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'nl_fin_movimientos'
                 AND column_name = 'sustento_emisor_razon_social' AND character_maximum_length < 220) THEN
        ALTER TABLE nl_fin_movimientos ALTER COLUMN sustento_emisor_razon_social TYPE VARCHAR(220);
    END IF;
END $$;

-- Only an explicit Caja confirmation creates an intent. Never backfill historical documents.
CREATE TABLE IF NOT EXISTS nl_intentos_cobro_fiscal (
    comprobante_id INTEGER PRIMARY KEY REFERENCES nl_comprobantes(id) ON DELETE CASCADE,
    usuario_id INTEGER NOT NULL REFERENCES nl_usuarios(id),
    sesion_id INTEGER NOT NULL REFERENCES nl_fin_sesiones_caja(id),
    datos JSONB NOT NULL,
    creado_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completado_at TIMESTAMPTZ
);
ALTER TABLE nl_intentos_cobro_fiscal ADD COLUMN IF NOT EXISTS revision_requerida_at TIMESTAMPTZ;

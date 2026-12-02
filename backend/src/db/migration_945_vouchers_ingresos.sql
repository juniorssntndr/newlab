ALTER TABLE nl_fin_movimientos ADD COLUMN IF NOT EXISTS voucher_archivo_url TEXT;
ALTER TABLE nl_pagos ADD COLUMN IF NOT EXISTS voucher_archivo_url TEXT;

UPDATE nl_fin_movimientos
SET voucher_archivo_url = sustento_archivo_url,
    sustento_archivo_url = NULL
WHERE tipo = 'ingreso'
  AND voucher_archivo_url IS NULL
  AND sustento_archivo_url ~* '^(/uploads/|https?://[^/]+/storage/v1/object/public/[^/]+/sustentos/)sustento-[a-z0-9_-]+[.](jpe?g|png|webp|gif|avif|bmp|heic|heif|tiff?)$';

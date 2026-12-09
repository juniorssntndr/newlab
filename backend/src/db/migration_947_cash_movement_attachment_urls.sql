ALTER TABLE nl_fin_movimientos ADD COLUMN IF NOT EXISTS attachment_urls TEXT[];
ALTER TABLE nl_pagos ADD COLUMN IF NOT EXISTS attachment_urls TEXT[];

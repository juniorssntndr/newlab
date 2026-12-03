CREATE TABLE IF NOT EXISTS nl_comprobante_archivos (
    comprobante_id INTEGER PRIMARY KEY REFERENCES nl_comprobantes(id) ON DELETE CASCADE,
    xml_base64 TEXT,
    cdr_zip_base64 TEXT
);

export const fiscalIssueDate = (value) => {
    const date = String(value ?? '').match(/^\d{4}-\d{2}-\d{2}(?=$|T)/)?.[0];
    if (!date) return '';
    const time = Date.parse(`${date}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? date : '';
};

export const parseFiscalReceiptNumber = (value) => {
    const match = String(value ?? '').trim().toUpperCase().match(/^([FB][A-Z0-9]{3})\s*-\s*(\d{1,8})$/);
    const correlativo = Number(match?.[2]);
    return match && correlativo > 0 ? { serie: match[1], correlativo } : null;
};

export const isFiscalDigest = (value) => {
    const digest = String(value ?? '').trim();
    return [28, 44, 64, 88].includes(digest.length) && /^[A-Za-z0-9+/]+={0,2}$/.test(digest);
};

export const fiscalPrintIssue = ({ comprobante, emisor, lineas = [], assets } = {}) => {
    if (assets?.isDemoAsset) return 'Este comprobante corresponde a una emisión de demostración.';
    if (comprobante?.aceptacion_fiscal_confirmada !== true) return 'La impresión fiscal requiere un comprobante con aceptación registrada.';
    if (!isFiscalDigest(comprobante.hash_cpe)) return 'Falta el valor resumen del XML firmado.';
    if (!fiscalIssueDate(comprobante.fecha_emision) || !/^\d{11}$/.test(emisor?.ruc ?? '') ||
        !parseFiscalReceiptNumber(`${comprobante.serie}-${comprobante.correlativo}`)) {
        return 'Faltan datos fiscales de emisión.';
    }

    const cents = (amount) => amount == null || amount === '' ? NaN : Math.round(Number(amount) * 100);
    const total = cents(comprobante.total_venta);
    const hasValidLines = lineas.length > 0 && lineas.every(({ descripcion, cantidad, precio_unitario, subtotal }) =>
        Boolean(descripcion?.trim()) && Number(cantidad) > 0 && cents(precio_unitario) >= 0 && cents(subtotal) >= 0 &&
        cents(Number(cantidad) * Number(precio_unitario)) === cents(subtotal));
    if (!hasValidLines || lineas.reduce((sum, item) => sum + cents(item.subtotal), 0) !== total ||
        cents(comprobante.total_gravada) + cents(comprobante.total_igv) !== total) {
        return 'Las líneas disponibles no coinciden con los importes fiscales.';
    }
    return '';
};

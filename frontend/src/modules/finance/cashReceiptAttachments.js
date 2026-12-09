export const MAX_CASH_ATTACHMENTS = 10;

export const getPastedImages = (clipboardData) => {
    const files = Array.from(clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'));
    if (files.length) return files;
    return Array.from(clipboardData?.items ?? [])
        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter(Boolean);
};

export const getCashAttachmentUrls = (movement) => {
    if (Array.isArray(movement.attachment_urls)) return movement.attachment_urls;

    const legacyUrl = movement.tipo === 'egreso'
        ? movement.sustento_archivo_url
        : movement.voucher_archivo_url || (
            movement.origen !== 'pago_pedido' && movement.categoria_gasto !== 'cobro_pedido'
                ? movement.sustento_archivo_url
                : null
        );
    return legacyUrl ? [legacyUrl] : [];
};

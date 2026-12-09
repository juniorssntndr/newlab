import { apiClient } from '../../../services/http/apiClient.js';
import { parseFiscalReceiptNumber } from '../fiscalPrint.js';

export const fetchBillingPreview = async ({ orderId, headers }) => {
    const data = await apiClient(`/facturacion/${orderId}`, {
        headers
    });

    return Array.isArray(data) ? data : [];
};

export const fetchComprobantePrint = ({ id, headers }) =>
    apiClient(`/facturacion/comprobantes/${id}/print`, { headers });

export const downloadFiscalArchive = async ({ id, type }) => {
    const { base64, filename } = await apiClient(`/facturacion/comprobantes/${id}/archivos/${type}`);
    const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: type === 'xml' ? 'application/xml' : 'application/zip' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const findFiscalComprobante = async ({ number, headers }) => {
    const reference = parseFiscalReceiptNumber(number);
    if (!reference) return null;
    const { serie, correlativo } = reference;
    const response = await apiClient('/facturacion', { query: { serie, correlativo, limit: 1 }, headers });
    return (response?.data || []).find((row) => row.serie === serie && Number(row.correlativo) === correlativo) || null;
};

export const createInvoice = ({ orderId, payload, headers }) => apiClient(`/facturacion/${orderId}/emitir`, {
    method: 'POST',
    headers,
    body: payload
});

export const previewInvoice = ({ orderId, payload, headers }) => apiClient(`/facturacion/${orderId}/previsualizar`, {
    method: 'POST',
    headers,
    body: payload
});

export const annulInvoice = ({ invoiceId, payload, headers }) => apiClient(`/facturacion/${invoiceId}/anular`, {
    method: 'POST',
    headers,
    body: payload
});

export const createCreditNote = ({ invoiceId, payload, headers }) => apiClient(`/facturacion/${invoiceId}/nota-credito`, {
    method: 'POST',
    headers,
    body: payload
});

export const fetchEmpresaFiscal = async ({ headers }) => {
    const res = await apiClient('/facturacion/empresa', { headers });
    return res?.data || res || null;
};

export const syncInvoice = ({ invoiceId, headers }) => apiClient(`/facturacion/${invoiceId}/sincronizar`, {
    method: 'POST',
    headers
});


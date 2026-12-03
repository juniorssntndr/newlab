const isEnabled = (value) => ['true', '1', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
const limaDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit'
});

export const fiscalIssueDay = (timestamp) => limaDate.format(new Date(timestamp));

export const isApisperuMock = () => isEnabled(process.env.APISPERU_MOCK)
    || String(process.env.ENTORNO ?? '').trim().toLowerCase() === 'demo';

export function requireProductionIssuer({ token, entorno }) {
    const credential = String(token ?? '').trim();
    const environment = String(entorno ?? '').trim().toLowerCase();
    if (isApisperuMock() || !['produccion', 'nubefact_produccion'].includes(environment)
        || !credential || credential.toUpperCase() === 'TU_TOKEN_AQUI') {
        throw Object.assign(new Error('Configura el emisor de APIsPERU en producción con una credencial válida y desactiva la simulación.'), {
            code: 'BILLING_PROVIDER_CONFIG',
            status: 503
        });
    }
    return credential;
}

export const hasDemoInvoiceEvidence = (row) => /^DEMO-/i.test(row?.external_id ?? '')
    || [row?.pdf_url, row?.xml_url, row?.cdr_url].some((url) => /\/demo\/|demo\.apisperu/i.test(url ?? ''));

export const hasFiscalAcceptance = (row) => row?.estado_sunat === 'aceptado'
    && String(row.cdr_code ?? '').trim() === '0'
    && !hasDemoInvoiceEvidence(row);

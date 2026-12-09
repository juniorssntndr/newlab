import { requireProductionIssuer } from './fiscalInvoicePolicy.js';

const APISPERU_BASE = process.env.APISPERU_BASE_URL || 'https://facturacion.apisperu.com/api/v1';

const apiHeaders = (token) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
});

const parseJsonSafely = async (response) => {
    try {
        return await response.json();
    } catch (_error) {
        return { message: 'Respuesta no JSON de APISPERU' };
    }
};

const callApisperu = async ({ token, method, path, body }) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Number(process.env.APISPERU_TIMEOUT_MS || 20000));
    let response;
    try {
        response = await fetch(`${APISPERU_BASE}${path}`, {
            method,
            headers: apiHeaders(token),
            body: body ? JSON.stringify(body) : undefined,
            signal: controller.signal
        });
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error('APISPERU no respondio dentro del tiempo esperado');
        }
        throw new Error('No se pudo conectar con APISPERU');
    } finally {
        clearTimeout(timeout);
    }

    const data = await parseJsonSafely(response);
    if (!response.ok) {
        const detail = Array.isArray(data?.errors)
            ? data.errors.map((entry) => `[${entry.code}] ${entry.description}`).join(' | ')
            : (data?.message || JSON.stringify(data));
        throw new Error(`APISPERU/SUNAT: ${detail}`);
    }

    return data;
};

const callPhase2Apisperu = async ({ token, entorno = process.env.ENTORNO, ...request }) => callApisperu({
    ...request,
    token: requireProductionIssuer({ token, entorno })
});

export const makeApisperuAdapter = () => ({
    assertInvoiceConfiguration: requireProductionIssuer,
    sendInvoice: async ({ token, payload, entorno }) => {
        const credential = requireProductionIssuer({ token, entorno });

        return callApisperu({
            token: credential,
            method: 'POST',
            path: '/invoice/send',
            body: payload
        });
    },
    getInvoiceStatus: async ({ token, tipoComprobante, serie, correlativo, ruc, entorno }) => {
        const credential = requireProductionIssuer({ token, entorno });

        const params = new URLSearchParams({
            tipo: String(tipoComprobante),
            serie: String(serie),
            numero: String(correlativo)
        });
        if (ruc) params.set('ruc', String(ruc));

        return callApisperu({
            token: credential,
            method: 'GET',
            path: `/invoice/status?${params.toString()}`
        });
    },
    sendCreditNote: ({ token, entorno, payload }) => callPhase2Apisperu({
        token, entorno, method: 'POST', path: '/note/send', body: payload
    }),
    sendVoided: ({ token, entorno, payload }) => callPhase2Apisperu({
        token, entorno, method: 'POST', path: '/voided/send', body: payload
    }),
    getVoidedStatus: ({ token, entorno, ticket, ruc }) => callPhase2Apisperu({
        token,
        entorno,
        method: 'GET',
        path: `/voided/status?ticket=${encodeURIComponent(ticket)}&ruc=${encodeURIComponent(ruc)}`
    }),
    sendSummary: ({ token, entorno, payload }) => callPhase2Apisperu({
        token, entorno, method: 'POST', path: '/summary/send', body: payload
    }),
    getSummaryStatus: ({ token, entorno, ticket, ruc }) => callPhase2Apisperu({
        token,
        entorno,
        method: 'GET',
        path: `/summary/status?ticket=${encodeURIComponent(ticket)}&ruc=${encodeURIComponent(ruc)}`
    })
});

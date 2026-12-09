import test from 'node:test';
import assert from 'node:assert/strict';

import { mapDraftToApisperuPayload } from '../../../infrastructure/apisperu/mappers/toProvider.js';
import { mapIssueResponseToBillingResult, mapStatusResponseToBillingResult } from '../../../infrastructure/apisperu/mappers/fromProvider.js';
import { makeApisperuBillingAcl } from '../infrastructure/adapters/apisperuBillingAcl.js';
import { makeApisperuAdapter } from '../../../infrastructure/apisperu/apisperuAdapter.js';
import {
    draftFixture,
    draftWithoutReceptorFixture,
    snapshotFixture,
    issuerFixture,
    issueProviderResponseFixture,
    statusProviderResponseFixture
} from './fixtures/billingAclFixtures.js';

const acceptedReceipt = {
    success: true,
    cdrResponse: { id: 'F001-123', code: '0', accepted: true }
};

test('maps domain draft to APISPERU payload contract', () => {
    const payload = mapDraftToApisperuPayload({
        draft: draftFixture,
        snapshot: snapshotFixture,
        issuer: issuerFixture,
        tipoComprobante: '01'
    });

    assert.equal(payload.tipoDoc, '01');
    assert.equal(payload.serie, 'F001');
    assert.equal(payload.client.numDoc, snapshotFixture.customerDocument);
    assert.equal(payload.client.rznSocial, snapshotFixture.customerName);
    assert.equal(payload.company.ruc, issuerFixture.ruc);
    assert.equal(payload.details.length, 1);
    assert.equal(payload.details[0].descripcion, draftFixture.lines[0].description);
    assert.equal(payload.mtoImpVenta, 118);
    assert.equal(payload.legends[0].code, '1000');
});

test('issues with the Lima calendar date when UTC has already advanced', () => {
    const result = mapDraftToApisperuPayload({
        draft: { ...draftFixture, issueDateIso: '2026-03-21T02:00:00.000Z' },
        snapshot: snapshotFixture,
        issuer: issuerFixture,
        tipoComprobante: '01'
    });
    assert.equal(result.fechaEmision, '2026-03-20T00:00:00-05:00');
});

test('preserves issue/status metadata without treating code-only responses as accepted', () => {
    const issueResult = mapIssueResponseToBillingResult({ providerResponse: issueProviderResponseFixture });
    const statusResult = mapStatusResponseToBillingResult({ providerResponse: statusProviderResponseFixture });

    assert.equal(issueResult.invoiceStatus, 'GENERATED');
    assert.equal(issueResult.sunatTicket, 'TICKET-123');
    assert.equal(issueResult.pdfUrl, 'https://cdn.example.com/invoice.pdf');
    assert.equal(statusResult.invoiceStatus, 'GENERATED');
    assert.equal(statusResult.xmlUrl, 'https://cdn.example.com/invoice.xml');
});

test('maps the documented APISPERU invoice response including hash and CDR', () => {
    const result = mapIssueResponseToBillingResult({
        reference: { serie: 'F001', correlativo: 123 },
        providerResponse: {
            xml: 'PHhtbD48L3htbD4=',
            hash: 'CPE-HASH-123',
            sunatResponse: {
                success: true,
                cdrZip: 'UEsDBA==',
                cdrResponse: {
                    id: 'F001-123',
                    code: 0,
                    accepted: true,
                    description: 'La Factura numero F001-123 ha sido aceptada'
                }
            }
        }
    });

    assert.equal(result.invoiceStatus, 'SENT');
    assert.equal(result.hash, 'CPE-HASH-123');
    assert.equal(result.cdrCode, '0');
    assert.equal(result.xmlBase64, 'PHhtbD48L3htbD4=');
    assert.equal(result.cdrZipBase64, 'UEsDBA==');
    assert.match(result.cdrDescription, /aceptada/);
});

test('maps a SUNAT rejection as rejected instead of generated', () => {
    const result = mapIssueResponseToBillingResult({
        providerResponse: {
            sunatResponse: {
                success: false,
                cdrResponse: {
                    code: '2335',
                    description: 'El documento fue rechazado'
                }
            }
        }
    });

    assert.equal(result.invoiceStatus, 'REJECTED');
    assert.equal(result.cdrCode, '2335');
});

test('requires a CDR before reporting fiscal acceptance', () => {
    const issue = (sunatResponse) => mapIssueResponseToBillingResult({ providerResponse: { sunatResponse } });
    const sync = (providerResponse) => mapStatusResponseToBillingResult({ providerResponse });

    assert.equal(issue({ success: true }).invoiceStatus, 'GENERATED');
    assert.equal(issue({ success: true, cdrResponse: { id: 'DEMO-123', code: 0 } }).invoiceStatus, 'GENERATED');
    assert.equal(issue({ success: false, error: { code: 'HTTP' } }).invoiceStatus, 'GENERATED');
    assert.equal(sync({ estadoCpe: 'aceptado' }).invoiceStatus, 'GENERATED');
    assert.equal(sync({ success: true, cdrResponse: { code: 0 } }).invoiceStatus, 'GENERATED');
    assert.equal(mapStatusResponseToBillingResult({
        providerResponse: { success: true, cdrResponse: { id: 'F001-45', code: 0 } },
        reference: { serie: 'F001', correlativo: 46 }
    }).invoiceStatus, 'GENERATED');
});

test('fails closed for emission and synchronization with unsafe issuer configuration', async (t) => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('Unsafe issuer must not call APISPERU'));
    const adapter = makeApisperuAdapter();
    for (const issuer of [
        { token: undefined, entorno: 'produccion' },
        { token: ' TU_TOKEN_AQUI ', entorno: 'produccion' },
        { token: 'test-credential', entorno: 'beta' }
    ]) {
        await assert.rejects(adapter.sendInvoice(issuer), { code: 'BILLING_PROVIDER_CONFIG' });
        await assert.rejects(adapter.getInvoiceStatus(issuer), { code: 'BILLING_PROVIDER_CONFIG' });
    }
});

test('ACL issues invoice via receptor en draft (sin re-fetch de snapshot)', async () => {
    let snapshotFetchCount = 0;
    const billingRepository = {
        getOrderSnapshot: async () => { snapshotFetchCount++; return snapshotFixture; },
        resolveInvoiceSeries: async () => ({ serie: 'F001', tipoComprobante: '01' }),
        getIssuerConfig: async () => issuerFixture,
        getInvoiceProviderReference: async () => ({
            invoiceId: '55',
            tipoComprobante: '01',
            serie: 'F001',
            correlativo: '123'
        })
    };

    const calls = [];
    const apisperuAdapter = {
        sendInvoice: async (input) => {
            calls.push({ type: 'send', input });
            return { sunatResponse: acceptedReceipt };
        },
        getInvoiceStatus: async (input) => {
            calls.push({ type: 'status', input });
            return acceptedReceipt;
        },
        sendCreditNote: async () => ({}),
        sendVoided: async () => ({}),
        getVoidedStatus: async () => ({}),
        sendSummary: async () => ({}),
        getSummaryStatus: async () => ({})
    };

    const acl = makeApisperuBillingAcl({ billingRepository, apisperuAdapter });

    // Con receptor en draft: getOrderSnapshot NO debe llamarse
    const issueResult = await acl.issueComprobante(draftFixture);
    assert.equal(issueResult.invoiceStatus, 'SENT');
    assert.equal(snapshotFetchCount, 0, 'getOrderSnapshot no debe llamarse cuando draft.receptor está presente');
    assert.equal(calls[0].input.payload.client.numDoc, draftFixture.receptor.documento);
    assert.equal(calls[0].input.payload.client.rznSocial, draftFixture.receptor.razonSocial);

    // Sincronización de estado funciona normalmente
    const statusResult = await acl.getComprobanteStatus('55');
    assert.equal(statusResult.invoiceStatus, 'SENT');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].input.payload.serie, 'F001');
    assert.equal(calls[1].input.correlativo, '123');
    assert.equal(calls[1].input.ruc, issuerFixture.ruc);
});

test('ACL issues invoice sin receptor en draft (usa getOrderSnapshot como fallback)', async () => {
    let snapshotFetchCount = 0;
    const billingRepository = {
        getOrderSnapshot: async () => { snapshotFetchCount++; return snapshotFixture; },
        resolveInvoiceSeries: async () => ({ serie: 'F001', tipoComprobante: '01' }),
        getIssuerConfig: async () => issuerFixture,
        getInvoiceProviderReference: async () => null
    };

    const apisperuAdapter = {
        sendInvoice: async () => ({ sunatResponse: acceptedReceipt }),
        getInvoiceStatus: async () => statusProviderResponseFixture,
        sendCreditNote: async () => ({}),
        sendVoided: async () => ({}),
        getVoidedStatus: async () => ({}),
        sendSummary: async () => ({}),
        getSummaryStatus: async () => ({})
    };

    const acl = makeApisperuBillingAcl({ billingRepository, apisperuAdapter });
    const issueResult = await acl.issueComprobante(draftWithoutReceptorFixture);
    assert.equal(issueResult.invoiceStatus, 'SENT');
    assert.equal(snapshotFetchCount, 1, 'getOrderSnapshot debe llamarse cuando no hay receptor en draft');
});

test('ACL usa seriesResolution de opts cuando se provee (evita resolveInvoiceSeries extra)', async () => {
    let seriesResolveCalls = 0;
    const billingRepository = {
        getOrderSnapshot: async () => null,
        resolveInvoiceSeries: async () => { seriesResolveCalls++; return { serie: 'F001', tipoComprobante: '01' }; },
        getIssuerConfig: async () => issuerFixture,
        getInvoiceProviderReference: async () => null
    };

    const apisperuAdapter = {
        sendInvoice: async () => issueProviderResponseFixture,
        getInvoiceStatus: async () => statusProviderResponseFixture,
        sendCreditNote: async () => ({}),
        sendVoided: async () => ({}),
        getVoidedStatus: async () => ({}),
        sendSummary: async () => ({}),
        getSummaryStatus: async () => ({})
    };

    const acl = makeApisperuBillingAcl({ billingRepository, apisperuAdapter });
    await acl.issueComprobante(draftFixture, { seriesResolution: { serie: 'F001', tipoComprobante: '01' } });
    assert.equal(seriesResolveCalls, 0, 'resolveInvoiceSeries no debe llamarse cuando opts.seriesResolution está presente');
});

test('ACL throws when repository cannot resolve order snapshot (draft sin receptor)', async () => {
    const acl = makeApisperuBillingAcl({
        billingRepository: {
            getOrderSnapshot: async () => null,
            resolveInvoiceSeries: async () => ({ serie: 'F001', tipoComprobante: '01' }),
            getIssuerConfig: async () => issuerFixture,
            getInvoiceProviderReference: async () => null
        },
        apisperuAdapter: {
            sendInvoice: async () => issueProviderResponseFixture,
            getInvoiceStatus: async () => statusProviderResponseFixture,
            sendCreditNote: async () => ({}),
            sendVoided: async () => ({}),
            getVoidedStatus: async () => ({}),
            sendSummary: async () => ({}),
            getSummaryStatus: async () => ({})
        }
    });

    // Sin receptor en draft, el ACL intenta getOrderSnapshot → null → lanza error
    await assert.rejects(
        () => acl.issueComprobante(draftWithoutReceptorFixture),
        /No se encontro el pedido para emitir comprobante/
    );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBillingService } from '../application/services/billingService.js';
import { makeBillingPgRepository } from '../infrastructure/repositories/billingPgRepository.js';
import { snapshotFixture, issuerFixture } from './fixtures/billingAclFixtures.js';

test('inserts an invoice before linking all its orders and commits them together', async () => {
    const writes = [];
    const connection = {
        async query(sql, params) {
            const statement = sql.trim();
            if (statement.startsWith('SELECT')) return { rows: [] };
            const table = statement.match(/^INSERT INTO (\w+)/)?.[1];
            writes.push(table || statement);
            if (table === 'nl_correlativos') {
                assert.deepEqual(params, ['01', 'F001']);
                return { rows: [{ ultimo_correlativo: 1 }] };
            }
            if (table === 'nl_comprobantes') return { rows: [{ id: 501, correlativo: 1 }] };
            if (table === 'nl_comprobante_pedidos') {
                assert.deepEqual(params, [501, [100, 101]]);
            }
            return { rows: [] };
        },
        release() {
            writes.push('release');
        }
    };
    const repository = makeBillingPgRepository({ pool: { connect: async () => connection } });
    const result = await repository.saveDraft({
        orderId: '100',
        serie: 'F001',
        subtotal: { amount: 200 },
        igv: { amount: 36 },
        total: { amount: 236 }
    }, { tipoComprobante: '01', orderIds: [101, 100] });
    assert.deepEqual(result, { draftId: '501', correlativo: '1' });
    assert.deepEqual(writes, ['BEGIN', 'nl_correlativos', 'nl_comprobantes', 'nl_comprobante_pedidos', 'COMMIT', 'release']);
});

test('BillingService Idempotency: does not call provider or burn correlativo when already issued', async () => {
    let issueCalls = 0;
    const mockBillingRepository = {
        async getOrderSnapshot(orderId) {
            return {
                ...snapshotFixture,
                orderId: String(orderId),
                status: 'APPROVED',
                paymentStatus: 'PAID',
                lines: [
                    {
                        sku: 'SRV001',
                        description: 'Corona zirconio',
                        qty: 1,
                        unitPrice: { amount: 100, currency: 'PEN' },
                        taxRate: 0.18
                    }
                ],
                total: { amount: 118, currency: 'PEN' }
            };
        },
        async resolveInvoiceSeries() {
            return { tipoComprobante: '01', serie: 'F001' };
        },
        async saveDraft(draft, options) {
            // Simulate existing accepted invoice in database for this order
            return {
                draftId: '999',
                correlativo: '100',
                serie: 'F001',
                tipoComprobante: '01',
                reused: true,
                alreadyIssued: true,
                invoiceRecord: {
                    id: 999,
                    correlativo: 100,
                    serie: 'F001',
                    tipo_comprobante: '01',
                    estado_sunat: 'aceptado',
                    xml_url: 'https://facturacion.apisperu.com/xml/F001-100.xml',
                    pdf_url: 'https://facturacion.apisperu.com/pdf/F001-100.pdf',
                    cdr_url: 'https://facturacion.apisperu.com/cdr/F001-100.cdr',
                    hash_cpe: 'hash123',
                    cdr_code: '0',
                    cdr_description: 'La Factura F001-100 ha sido aceptada'
                }
            };
        },
        async markInvoiceResult() {}
    };

    const mockBillingProviderAcl = {
        async issueComprobante() {
            issueCalls++;
            throw new Error('Should NOT be called for already issued invoice!');
        },
        async getComprobanteStatus() {}
    };

    const billingService = makeBillingService({
        billingRepository: mockBillingRepository,
        billingProviderAcl: mockBillingProviderAcl
    });

    const result = await billingService.createInvoice({
        orderId: '100',
        customerDocument: '20123456789',
        customerName: 'Clinica Test SAC',
        status: 'APPROVED',
        paymentStatus: 'PAID',
        lines: [
            {
                sku: 'SRV001',
                description: 'Corona zirconio',
                qty: 1,
                unitPrice: { amount: 100, currency: 'PEN' },
                taxRate: 0.18
            }
        ],
        total: { amount: 118, currency: 'PEN' }
    }, { idempotencyKey: 'retry-key-1' });

    assert.equal(issueCalls, 0, 'issueComprobante must NOT be called');
    assert.equal(result.invoiceId, '999');
    assert.equal(result.invoiceStatus, 'SENT');
    assert.equal(result.xmlUrl, 'https://facturacion.apisperu.com/xml/F001-100.xml');
    assert.equal(result.pdfUrl, 'https://facturacion.apisperu.com/pdf/F001-100.pdf');
    assert.equal(result.cdrUrl, 'https://facturacion.apisperu.com/cdr/F001-100.cdr');
});

test('BillingService Idempotency: reuses existing correlativo when retrying unconfirmed draft', async () => {
    let issueCalls = 0;
    let issuedCorrelativo = null;

    const mockBillingRepository = {
        async getOrderSnapshot(orderId) {
            return {
                ...snapshotFixture,
                orderId: String(orderId),
                status: 'APPROVED',
                paymentStatus: 'PAID',
                lines: [
                    {
                        sku: 'SRV001',
                        description: 'Corona zirconio',
                        qty: 1,
                        unitPrice: { amount: 100, currency: 'PEN' },
                        taxRate: 0.18
                    }
                ],
                total: { amount: 118, currency: 'PEN' }
            };
        },
        async resolveInvoiceSeries() {
            return { tipoComprobante: '01', serie: 'F001' };
        },
        async saveDraft(draft, options) {
            // Reused draft with existing correlativo 105 (no new correlativo generated)
            return {
                draftId: '555',
                correlativo: '105',
                serie: 'F001',
                tipoComprobante: '01',
                reused: true,
                alreadyIssued: false
            };
        },
        async markInvoiceResult() {}
    };

    const mockBillingProviderAcl = {
        async issueComprobante(draft) {
            issueCalls++;
            issuedCorrelativo = draft.correlativo;
            return {
                invoiceId: '555',
                invoiceStatus: 'SENT',
                pdfUrl: 'https://facturacion.apisperu.com/demo.pdf'
            };
        },
        async getComprobanteStatus() {}
    };

    const billingService = makeBillingService({
        billingRepository: mockBillingRepository,
        billingProviderAcl: mockBillingProviderAcl
    });

    const result = await billingService.createInvoice({
        orderId: '100',
        customerDocument: '20123456789',
        customerName: 'Clinica Test SAC',
        status: 'APPROVED',
        paymentStatus: 'PAID',
        lines: [
            {
                sku: 'SRV001',
                description: 'Corona zirconio',
                qty: 1,
                unitPrice: { amount: 100, currency: 'PEN' },
                taxRate: 0.18
            }
        ],
        total: { amount: 118, currency: 'PEN' }
    }, { idempotencyKey: 'retry-key-pending' });

    assert.equal(issueCalls, 1);
    assert.equal(issuedCorrelativo, '105', 'Must reuse correlativo 105 instead of burning a new one');
    assert.equal(result.invoiceId, '555');
    assert.equal(result.invoiceStatus, 'SENT');
});

test('a concurrent retry uses the existing folio without sending another invoice', async () => {
    const snapshot = {
        ...snapshotFixture,
        status: 'APPROVED',
        paymentStatus: 'PAID',
        lines: [{ sku: 'ZR-1', description: 'Corona de zirconia monolítica', qty: 1, unitPrice: { amount: 100, currency: 'PEN' }, taxRate: 0.18 }],
        total: { amount: 118, currency: 'PEN' }
    };
    let claimed = false;
    let calls = 0;
    let writes = 0;
    const billingRepository = {
        getOrderSnapshot: async () => snapshot,
        resolveInvoiceSeries: async () => ({ serie: 'F001', tipoComprobante: '01' }),
        saveDraft: async () => ({ draftId: '555', correlativo: '105' }),
        claimInvoiceDispatch: async () => {
            if (claimed) return false;
            claimed = true;
            return true;
        },
        markInvoiceResult: async () => { writes++; }
    };
    const billingProviderAcl = {
        issueComprobante: async (draft, { claimDispatch }) => {
            if (!await claimDispatch()) return { dispatchSkipped: true };
            assert.equal(draft.correlativo, '105');
            calls++;
            return { invoiceStatus: 'SENT', cdrCode: '0' };
        },
        getComprobanteStatus: async () => ({ invoiceStatus: 'GENERATED' })
    };
    const service = makeBillingService({ billingRepository, billingProviderAcl });
    const options = { idempotencyKey: 'same-order-payment-invoice' };
    const results = await Promise.all([service.createInvoice(snapshot, options), service.createInvoice(snapshot, options)]);
    assert.equal(calls, 1);
    assert.equal(writes, 1);
    assert.deepEqual(results.map(({ invoiceId }) => invoiceId), ['555', '555']);
    assert.deepEqual(results.map(({ invoiceStatus }) => invoiceStatus).sort(), ['GENERATED', 'SENT']);
});

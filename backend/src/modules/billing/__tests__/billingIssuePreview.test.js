import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvoiceSnapshot, makeBillingService } from '../application/services/billingService.js';
import { mapDraftToApisperuPayload } from '../../../infrastructure/apisperu/mappers/toProvider.js';
import { splitTotalIntoTax } from '../../pricing/pricingCanonical.js';
import { snapshotFixture } from './fixtures/billingAclFixtures.js';
import facturacionRoutes from '../../../routes/facturacion.js';

test('preview shows both canonical products and stale revisions cannot reserve or dispatch', async () => {
    const orders = [
        ['100', 'ZIR-1', 'Corona de zirconia monolítica', 750],
        ['101', 'GUI-1', 'Guía quirúrgica 3D', 600]
    ].map(([orderId, sku, description, amount]) => ({
        ...snapshotFixture,
        orderId,
        status: 'APPROVED',
        paymentStatus: 'PAID',
        total: { amount, currency: 'PEN' },
        lines: [{ sku, description, qty: 1, unitPrice: { amount: splitTotalIntoTax(amount).subtotal, currency: 'PEN' }, taxRate: 0.18 }]
    }));
    const input = buildInvoiceSnapshot({ snapshots: orders, billingData: { mtoImpVenta: 1350 } });
    const issuer = { entorno: 'produccion', ruc: '20616033973', razonSocial: 'AFINIX DENTAL LAB S.A.C.', direccionFiscal: 'Calle Piura 316, Mariano Melgar, Arequipa.', ubigeo: '040109' };
    const effects = [];
    const service = makeBillingService({
        now: () => new Date('2026-12-06T14:00:00Z'),
        billingRepository: {
            getOrderSnapshot: async () => null,
            resolveInvoiceSeries: async () => ({ tipoComprobante: '01', serie: 'F001' }),
            saveDraft: async () => { effects.push('reserve'); return { draftId: '9', correlativo: '123' }; },
            markInvoiceResult: async () => { effects.push('persist'); }
        },
        billingProviderAcl: {
            prepareInvoice: async (draft) => ({ issuer, payload: mapDraftToApisperuPayload({ issuer, draft, snapshot: input, tipoComprobante: '01' }) }),
            issueComprobante: async (draft, { prepared }) => {
                effects.push('dispatch');
                assert.equal(draft.correlativo, '123');
                assert.deepEqual(prepared.payload.details.map(({ descripcion }) => descripcion), orders.map(({ lines }) => lines[0].description));
                return { invoiceStatus: 'SENT', cdrCode: '0' };
            },
            getComprobanteStatus: async () => null
        }
    });
    const options = { tipoComprobante: '01', orderIds: [100, 101] };
    const preview = await service.createInvoice(input, { ...options, previewOnly: true });
    assert.deepEqual(preview.lines.map(({ description, total }) => [description, total]), [
        ['Corona de zirconia monolítica', 750], ['Guía quirúrgica 3D', 600]
    ]);
    assert.deepEqual([preview.base, preview.igv, preview.total], [1144.07, 205.93, 1350]);
    assert.deepEqual(effects, []);
    const changed = { ...input, lines: [{ ...input.lines[0], description: 'Corona provisional PMMA' }, input.lines[1]] };
    await assert.rejects(service.createInvoice(changed, { ...options, previewRevision: preview.revision }), { code: 'BILLING_PREVIEW_STALE', status: 409 });
    assert.deepEqual(effects, []);
    await service.createInvoice(input, { ...options, previewRevision: preview.revision });
    assert.deepEqual(effects, ['reserve', 'dispatch', 'persist']);
});

test('response-loss replay returns the exact already-dispatched folio without issuing again', async () => {
    const handler = facturacionRoutes.stack.find(({ route }) => route?.path === '/:pedidoId/emitir').route.stack[0].handle;
    const previewRevision = 'a'.repeat(64);
    const idempotencyKey = '773ade4c-3402-4143-81f3-448dd0c6cae0';
    const row = { id: 9, serie: 'F001', correlativo: 123, estado_sunat: 'aceptado', cdr_code: '0' };
    let reads = 0;
    let status;
    let body;
    await handler({
        user: { tipo: 'admin' },
        params: { pedidoId: '100' },
        body: { tipoComprobante: '01', orderIds: [101, 100], previewRevision, idempotencyKey },
        app: { locals: { pool: { query: async (sql, args) => {
            reads++;
            assert.match(sql, /c\.sent_at IS NOT NULL/);
            assert.deepEqual(args, [`${idempotencyKey}:${previewRevision}`, 100, '01', [100, 101]]);
            return { rows: [row] };
        } } } }
    }, { status(code) { status = code; return this; }, json(data) { body = data; } }, assert.ifError);
    assert.equal(reads, 1);
    assert.equal(status, 200);
    assert.deepEqual(body, { ...row, aceptacion_fiscal_confirmada: true });
});

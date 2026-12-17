import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { acceptedInvoiceCdr } from '../../../infrastructure/apisperu/invoiceCdr.js';
import { makeApisperuBillingAcl } from '../infrastructure/adapters/apisperuBillingAcl.js';
import { findCollectibleInvoice } from '../infrastructure/repositories/collectibleInvoice.js';
import { makeFinancePgRepository } from '../../finance/infrastructure/repositories/financePgRepository.js';
import { draftFixture, issuerFixture } from './fixtures/billingAclFixtures.js';

const reference = {
    serie: 'F001', correlativo: 123, tipoComprobante: '01',
    issuerRuc: issuerFixture.ruc, recipientRuc: draftFixture.receptor.documento
};
const ubl = 'urn:oasis:names:specification:ubl:schema:xsd:';
const party = (tag, doc) => `<a:${tag}><a:PartyIdentification><b:ID>${doc}</b:ID></a:PartyIdentification></a:${tag}>`;
const xml = `<ApplicationResponse xmlns="${ubl}ApplicationResponse-2" xmlns:a="${ubl}CommonAggregateComponents-2" xmlns:b="${ubl}CommonBasicComponents-2">
<b:ID>900</b:ID>${party('SenderParty','20131312955')}${party('ReceiverParty',reference.issuerRuc)}
<a:DocumentResponse><a:Response><b:ReferenceID>F001-123</b:ReferenceID><b:ResponseCode>0</b:ResponseCode>
<b:Description>Aceptada</b:Description></a:Response><a:DocumentReference><b:ID>F001-123</b:ID></a:DocumentReference>
${party('RecipientParty','6-' + reference.recipientRuc)}</a:DocumentResponse></ApplicationResponse>`;
const zip = content => {
    const file = new JSZip();
    file.folder('dummy');
    return file.file('R-' + reference.issuerRuc + '-01-F001-123.xml', content).generateAsync({ type: 'base64', compression: 'DEFLATE' });
};
const archive = await zip(xml);
const acl = (response, overrides = {}) => {
    const unexpected = async () => assert.fail('Unexpected provider or repository operation');
    return makeApisperuBillingAcl({
        billingRepository: {
            getIssuerConfig: async () => ({ ...issuerFixture, entorno: 'produccion' }),
            getInvoiceProviderReference: async () => ({ ...reference, archive, ...overrides }),
            getOrderSnapshot: unexpected, resolveInvoiceSeries: async () => reference
        },
        apisperuAdapter: {
            sendInvoice: response ? async () => response : unexpected, getInvoiceStatus: unexpected,
            sendCreditNote: unexpected, sendVoided: unexpected, getVoidedStatus: unexpected,
            sendSummary: unexpected, getSummaryStatus: unexpected
        }
    });
};

test('archived provider CDR recovers the same invoice without a request or a new dispatch', async () => {
    assert.equal((await acl().getComprobanteStatus(1)).invoiceStatus, 'SENT');
    for (const override of [{ externalOrDemo: true }, { cdrConflict: true }, { ticket: 'F001-456' }]) {
        assert.equal((await acl(null, override).getComprobanteStatus(1)).invoiceStatus, 'GENERATED');
    }
});

test('provider XML substitutes missing accepted flag but never overrides an explicit conflict', async () => {
    const receipt = { success: true, cdrZip: archive, cdrResponse: { id: 'F001-123', code: 0 } };
    const issue = response => acl(response).issueComprobante(draftFixture);
    assert.equal((await issue({ sunatResponse: receipt })).invoiceStatus, 'SENT');
    const positive = { ...receipt, cdrResponse: { ...receipt.cdrResponse, accepted: true } };
    for (const response of [
        { sunatResponse: positive, error: {} }, { sunatResponse: positive, success: false },
        { sunatResponse: { ...receipt, success: false } },
        { sunatResponse: { ...receipt, cdrResponse: { ...receipt.cdrResponse, accepted: false } } },
        { sunatResponse: positive, links: { xml: 'https://demo.apisperu.test/demo/x' } }
    ]) assert.equal((await issue(response)).invoiceStatus, 'GENERATED');
});

test('incorrect or ambiguous archive evidence cannot confirm an invoice', async () => {
    for (const content of [
        xml.replace('F001-123','F001-124'), xml.replace(reference.issuerRuc,'20123456789'),
        xml.replace(reference.recipientRuc,'20999999999'), xml.replace('20131312955','20999999999'),
        xml.replace('>0<','>1<'), xml.replace('<a:Response>', '<a:Response><b:ResponseCode>0</b:ResponseCode>'),
        '<!DOCTYPE x>' + xml, xml.replace('Aceptada','a'.repeat(300000))
    ]) assert.equal(await acceptedInvoiceCdr({ ...reference, archive: await zip(content) }), null);
});

test('collection rechecks the exact accepted and unpaid invoice under a transaction lock', async () => {
    const row = { id: 12, tipo_comprobante: '01', estado_sunat: 'aceptado', cdr_code: '0', serie: 'F001', correlativo: 123 };
    const request = { orderIds: [4, 2, 1, 3], recipient: reference.recipientRuc, total: 700, invoiceId: 12 };
    const db = { query: async (sql, values) => {
        assert.match(sql, /FOR UPDATE OF c/);
        assert.deepEqual(values, [[1,2,3,4], reference.recipientRuc, 700, 12, '01']);
        return { rows: [row] };
    } };
    assert.equal((await findCollectibleInvoice(db, request)).id, 12);
    row.pago_id = 23;
    assert.equal(await findCollectibleInvoice(db, request), null);
    row.pago_id = null;
    row.estado_sunat = 'generado';
    assert.equal(await findCollectibleInvoice(db, request), null);
});

test('collection refuses disguised invoice IDs and either discount alias before writing payments', async () => {
    for (const [type, extra] of [['00', {}], ['03', {}], ['01', { descuento: 5 }], ['01', { descuento: 0, descuento_aplicado: 5 }]]) {
        const statements = [];
        const client = { release() {}, query: async sql => {
            statements.push(sql);
            if (sql.includes('FROM nl_fin_cuentas')) return { rows: [{ id: 1 }] };
            if (sql.includes('FROM nl_comprobantes')) {
                assert.match(sql, /FOR UPDATE OF c/);
                return { rows: [{ id: 12, tipo_comprobante: '01', estado_sunat: 'aceptado', cdr_code: '0', serie: 'F001', correlativo: 123 }] };
            }
            assert.doesNotMatch(sql, /INSERT|UPDATE|COMMIT/);
            return { rows: [] };
        } };
        const repo = makeFinancePgRepository({ pool: { connect: async () => client } });
        const result = await repo.registerConsolidatedPayment({ actorUserId: 1, consolidatedInput: {
            totalCobrado: 118, orderPayments: [{ orderId: 100, monto: 118, ...extra }],
            comprobante: { comprobanteId: 12, tipo_comprobante: type, serie: 'F001', numero: 'F001-00000123', docIdentidad: reference.recipientRuc }
        } });
        assert.ok(result.validationError);
        assert.equal(statements.at(-1), 'ROLLBACK');
    }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mapIssueResponseToBillingResult, mapStatusResponseToBillingResult } from '../../../infrastructure/apisperu/mappers/fromProvider.js';

const reference = { serie: 'F001', correlativo: '00000123' };
const acceptedCdr = { id: 'F001-123', code: '0', accepted: true };
const acceptedReceipt = { success: true, cdrResponse: acceptedCdr };

const cases = [
    ['an affirmative CDR for the exact folio', acceptedReceipt, reference, 'SENT'],
    ['numeric zero from the provider', { ...acceptedReceipt, cdrResponse: { ...acceptedCdr, code: 0 } }, reference, 'SENT'],
    ['explicit non-acceptance and code zero', { ...acceptedReceipt, cdrResponse: { ...acceptedCdr, accepted: false } }, reference, 'GENERATED'],
    ['missing acceptance', { ...acceptedReceipt, cdrResponse: { ...acceptedCdr, accepted: undefined } }, reference, 'GENERATED'],
    ['string acceptance', { ...acceptedReceipt, cdrResponse: { ...acceptedCdr, accepted: 'true' } }, reference, 'GENERATED'],
    ['missing success', { cdrResponse: acceptedCdr }, reference, 'GENERATED'],
    ['explicit unsuccessful response', { success: false, cdrResponse: acceptedCdr }, reference, 'GENERATED'],
    ['conflicting provider error', { ...acceptedReceipt, error: { code: '99' } }, reference, 'GENERATED'],
    ['a malformed CDR code', { ...acceptedReceipt, cdrResponse: { ...acceptedCdr, code: ['0'] } }, reference, 'GENERATED'],
    ['missing invoice reference', acceptedReceipt, undefined, 'GENERATED'],
    ['an explicit nonzero rejection', { success: false, cdrResponse: { ...acceptedCdr, code: '2335', accepted: false } }, reference, 'REJECTED']
];

for (const [label, id] of [
    ['unknown CDR ID', 'TICKET-123'],
    ['malformed CDR ID', 'unrecognized-F001-123'],
    ['missing CDR ID', undefined],
    ['wrong series', 'B001-123'],
    ['wrong number', 'F001-124'],
    ['demo CDR ID', 'DEMO-F001-123']
]) {
    cases.push([label, { ...acceptedReceipt, cdrResponse: { ...acceptedCdr, id } }, reference, 'GENERATED']);
}

for (const [source, map, wrap] of [
    ['issue', mapIssueResponseToBillingResult, (receipt) => ({ sunatResponse: receipt })],
    ['status', mapStatusResponseToBillingResult, (receipt) => receipt]
]) {
    for (const [label, receipt, expectedReference, expectedStatus] of cases) {
        test(`${source} maps ${label} to ${expectedStatus}`, () => {
            const result = map({ providerResponse: wrap(receipt), reference: expectedReference });
            assert.equal(result.invoiceStatus, expectedStatus);
        });
    }
}

test('an unmapped status preserves artifact metadata under the existing archive rules', () => {
    const result = mapIssueResponseToBillingResult({
        providerResponse: {
            xml: 'PHhtbC8+',
            sunatResponse: { ...acceptedReceipt, success: false, cdrZip: 'UEsDBA==' }
        },
        reference
    });
    assert.equal(result.invoiceStatus, 'GENERATED');
    assert.equal(result.xmlBase64, 'PHhtbC8+');
    assert.equal(result.cdrZipBase64, 'UEsDBA==');
});

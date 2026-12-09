import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { getCashAttachmentUrls, getPastedImages } from './cashReceiptAttachments.js';
import { getPreviousCashMonth } from './previousCashMonth.js';

test('pasting keeps all images and does not intercept text or duplicate clipboard items', () => {
    const first = { type: 'image/png' };
    const second = { type: 'image/jpeg' };
    const items = [{ kind: 'file', type: 'image/png', getAsFile: () => first }];
    assert.deepEqual(getPastedImages({ files: [first, { type: 'text/plain' }, second], items }), [first, second]);
    assert.deepEqual(getPastedImages({ items }), [first]);
    assert.deepEqual(getPastedImages({ files: [{ type: 'text/plain' }] }), []);
});

test('saved attachments take precedence without confusing a fiscal PDF with a voucher', () => {
    const urls = ['/uploads/sustento-invoice.pdf', '/uploads/sustento-voucher.webp'];
    assert.deepEqual(getCashAttachmentUrls({ tipo: 'egreso', attachment_urls: urls }), urls);
    assert.deepEqual(getCashAttachmentUrls({ tipo: 'egreso', sustento_archivo_url: urls[0] }), [urls[0]]);
    assert.deepEqual(getCashAttachmentUrls({ tipo: 'ingreso', categoria_gasto: 'cobro_pedido', sustento_archivo_url: '/fiscal.pdf', voucher_archivo_url: urls[1] }), [urls[1]]);
    assert.deepEqual(getCashAttachmentUrls({ tipo: 'ingreso', origen: 'pago_pedido', sustento_archivo_url: '/fiscal.pdf' }), []);
    assert.deepEqual(getCashAttachmentUrls({ tipo: 'ingreso', attachment_urls: [], voucher_archivo_url: urls[1] }), []);
});

test('previous calendar month handles January and leap years in Lima', () => {
    assert.deepEqual(getPreviousCashMonth(new Date('2027-01-08T12:00:00Z')), { from: '2026-12-01', to: '2026-12-31' });
    assert.deepEqual(getPreviousCashMonth(new Date('2024-03-01T12:00:00Z')), { from: '2024-02-01', to: '2024-02-29' });
    assert.deepEqual(getPreviousCashMonth(new Date('2027-01-01T03:00:00Z')), { from: '2026-11-01', to: '2026-11-30' });
});

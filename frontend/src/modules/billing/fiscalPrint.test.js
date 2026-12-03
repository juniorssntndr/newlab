import test from 'node:test';
import assert from 'node:assert/strict';
import { fiscalIssueDate, fiscalPrintIssue, parseFiscalReceiptNumber } from './fiscalPrint.js';

const printData = {
    comprobante: {
        tipo_comprobante: '01', serie: 'F001', correlativo: 51,
        fecha_emision: '2026-12-02T00:00:00.000Z', estado_sunat: 'aceptado',
        aceptacion_fiscal_confirmada: true,
        hash_cpe: '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
        total_gravada: '1144.07', total_igv: '205.93', total_venta: '1350.00',
        receptor_tipo_doc: '6', receptor_documento: '20600823389'
    },
    emisor: { ruc: '20616033973' },
    lineas: [{ descripcion: 'Corona Zirconia', cantidad: 9, precio_unitario: 150, subtotal: 1350 }]
};

test('La emisión fiscal conserva la fecha de calendario y el correlativo', () => {
    assert.equal(fiscalIssueDate(printData.comprobante.fecha_emision), '2026-12-02');
    assert.equal(fiscalIssueDate('2026-02-30'), '');
    assert.deepEqual(parseFiscalReceiptNumber('F001 - 00000051'), { serie: 'F001', correlativo: 51 });
    assert.equal(parseFiscalReceiptNumber('F001-B001-T123'), null);
});

test('La copia local requiere aceptación, resumen del XML y líneas coherentes', () => {
    assert.equal(fiscalPrintIssue(printData), '');
    assert.match(fiscalPrintIssue({ ...printData, assets: { isDemoAsset: true } }), /demostración/i);
    assert.match(fiscalPrintIssue({ ...printData, comprobante: { ...printData.comprobante, aceptacion_fiscal_confirmada: false } }), /aceptación/i);
    assert.match(fiscalPrintIssue({ ...printData, comprobante: { ...printData.comprobante, hash_cpe: '7A80-1354-4800' } }), /XML/);
    assert.match(fiscalPrintIssue({ ...printData, lineas: [{ ...printData.lineas[0], subtotal: 150 }] }), /líneas/);
});

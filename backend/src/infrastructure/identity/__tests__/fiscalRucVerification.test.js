import test from 'node:test';
import assert from 'node:assert/strict';
import { isActiveHabidoRuc, verifyFiscalRuc } from '../../../modules/identity/fiscalRucVerification.js';

const official = {
    documentNumber: '20616033973', razonSocial: 'AFINIX DENTAL LAB S.A.C.',
    estado: 'ACTIVO', condicion: 'HABIDO', direccion: 'Calle Piura 316', ubigeo: '040126',
    departamento: 'AREQUIPA', provincia: 'AREQUIPA', distrito: 'MARIANO MELGAR'
};
const client = { numDoc: '20616033973', rznSocial: 'Afinix  Dental Lab S.A.C.', address: { direccion: 'Otra dirección' } };

test('Factura usa la identidad oficial verificada y admite diferencias de presentación', async () => {
    const result = await verifyFiscalRuc(client, async (ruc) => {
        assert.equal(ruc, official.documentNumber);
        return official;
    });
    assert.equal(result.rznSocial, official.razonSocial);
    assert.equal(result.tipoDoc, '6');
    assert.equal(result.address.direccion, official.direccion);
    assert.equal(result.address.ubigeo, official.ubigeo);
});

test('Factura rechaza datos locales, identidad distinta y estados NO HABIDO o INACTIVO', async () => {
    for (const row of [
        { ...official, source: 'local' },
        { ...official, documentNumber: '20600823389' },
        { ...official, razonSocial: 'Otra empresa S.A.C.' },
        { ...official, condicion: 'NO HABIDO' },
        { ...official, estado: 'INACTIVO' }
    ]) await assert.rejects(verifyFiscalRuc(client, async () => row), { status: 422 });
    assert.equal(isActiveHabidoRuc(' activo ', ' habido '), true);
    assert.equal(isActiveHabidoRuc('ACTIVO', 'NO HABIDO'), false);
    assert.equal(isActiveHabidoRuc('INACTIVO', 'HABIDO'), false);
});

test('RUC inválido no consulta y error del proveedor impide emitir', async () => {
    await assert.rejects(verifyFiscalRuc({ ...client, numDoc: 'X0616033973' }, () => assert.fail()), { status: 400 });
    await assert.rejects(verifyFiscalRuc(client, async () => { throw new Error('Fallo del proveedor'); }), { status: 503 });
});

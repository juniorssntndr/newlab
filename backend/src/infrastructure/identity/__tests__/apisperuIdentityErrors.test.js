import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { apisperuIdentityAdapter as adapter } from '../apisperuIdentityAdapter.js';

test('only an explicit identity miss maps to DOCUMENT_NOT_FOUND', async (t) => {
    const originalToken = process.env.EXTERNAL_API_TOKEN;
    process.env.EXTERNAL_API_TOKEN = 'synthetic-identity-test';
    t.after(() => {
        if (originalToken === undefined) delete process.env.EXTERNAL_API_TOKEN;
        else process.env.EXTERNAL_API_TOKEN = originalToken;
    });
    const cases = [
        [500, { message: 'Ocurrió un Error' }, 'QUOTA_OR_PROVIDER_ERROR'],
        [200, { success: false, message: 'Servicio no disponible' }, 'QUOTA_OR_PROVIDER_ERROR'],
        [200, { success: false }, 'QUOTA_OR_PROVIDER_ERROR'],
        [429, { message: 'Cuota agotada' }, 'QUOTA_OR_PROVIDER_ERROR'],
        [404, { message: 'Endpoint no encontrado' }, 'QUOTA_OR_PROVIDER_ERROR'],
        [200, { success: false, message: 'Datos no encontrados en RENIEC' }, 'DOCUMENT_NOT_FOUND'],
        [404, { message: 'RUC no encontrado' }, 'DOCUMENT_NOT_FOUND'],
        [401, {}, 'TOKEN_MISSING'],
    ];
    const get = t.mock.method(axios, 'get', async () => {
        assert.fail('Unexpected identity request');
    });
    for (const [status, data, code] of cases) {
        get.mock.mockImplementationOnce(async () => {
            if (status === 200) return { data };
            throw { response: { status, data } };
        });
        await assert.rejects(adapter.lookupDni('00001234'), { code });
    }
    assert.equal(get.mock.callCount(), cases.length);
});

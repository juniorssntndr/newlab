import test from 'node:test';
import assert from 'node:assert/strict';

const baseUrl = 'https://billing.example.test/api/v1';
const token = 'adapter-test-token';
const ticket = 'ticket +/&';
const ruc = '20111111111';
const operations = [
    ['sendCreditNote', 'POST', '/note/send', { payload: { tipoDoc: '07' } }],
    ['sendVoided', 'POST', '/voided/send', { payload: { correlativo: '1' } }],
    ['getVoidedStatus', 'GET', '/voided/status?ticket=ticket%20%2B%2F%26&ruc=20111111111', { ticket, ruc }],
    ['sendSummary', 'POST', '/summary/send', { payload: { correlativo: '001' } }],
    ['getSummaryStatus', 'GET', '/summary/status?ticket=ticket%20%2B%2F%26&ruc=20111111111', { ticket, ruc }]
];

const setEnv = (t, values) => {
    const set = (key, value) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    };
    for (const [key, value] of Object.entries(values)) {
        const original = process.env[key];
        t.after(() => set(key, original));
        set(key, value);
    }
};

test('APIsPERU phase-two adapter fails closed and forwards only real provider responses', async (t) => {
    setEnv(t, { APISPERU_BASE_URL: baseUrl, ENTORNO: 'produccion', APISPERU_MOCK: 'false' });
    const { makeApisperuAdapter } = await import('../../../infrastructure/apisperu/apisperuAdapter.js');
    const adapter = makeApisperuAdapter();

    const blocked = [
        ['simulation flag', { APISPERU_MOCK: 'true' }, { token }],
        ['global demo', { ENTORNO: 'demo' }, { token, entorno: 'produccion' }],
        ['explicit issuer demo', {}, { token, entorno: 'demo' }],
        ['missing credential', {}, {}],
        ['blank credential', {}, { token: '  ' }],
        ['placeholder credential', {}, { token: ' tu_token_aqui ' }],
        ['missing environment', { ENTORNO: undefined }, { token }]
    ];
    for (const [label, env, config] of blocked) {
        await t.test(`rejects all five operations without network: ${label}`, async (subtest) => {
            setEnv(subtest, env);
            const fetch = subtest.mock.method(globalThis, 'fetch', async () => {
                assert.fail('Invalid fiscal configuration must not reach fetch');
            });
            for (const [operation, , , input] of operations) {
                await assert.rejects(adapter[operation]({ ...input, ...config }), {
                    code: 'BILLING_PROVIDER_CONFIG',
                    status: 503
                }, operation);
            }
            assert.equal(fetch.mock.callCount(), 0);
        });
    }

    await t.test('production calls the documented v1 endpoints and returns unmodified upstream results', async (subtest) => {
        const upstream = { success: false, error: { code: '99', message: 'Upstream result' } };
        const fetch = subtest.mock.method(globalThis, 'fetch', async () => ({
            ok: true,
            json: async () => upstream
        }));
        for (const [operation, method, path, input] of operations) {
            const callIndex = fetch.mock.callCount();
            assert.deepEqual(await adapter[operation]({ ...input, token: ` ${token} ` }), upstream, operation);
            assert.equal(fetch.mock.callCount(), callIndex + 1, operation);
            const [url, options] = fetch.mock.calls[callIndex].arguments;
            assert.equal(url, baseUrl + path);
            assert.equal(options.method, method);
            assert.equal(options.headers.Authorization, `Bearer ${token}`);
            assert.equal(options.body, JSON.stringify(input.payload));
        }
    });

    await t.test('an explicit production issuer can be used without a process environment', async (subtest) => {
        setEnv(subtest, { ENTORNO: undefined });
        const upstream = { sunatResponse: { success: false } };
        const fetch = subtest.mock.method(globalThis, 'fetch', async () => ({
            ok: true,
            json: async () => upstream
        }));
        assert.deepEqual(await adapter.sendCreditNote({ token, entorno: 'produccion', payload: {} }), upstream);
        assert.equal(fetch.mock.callCount(), 1);
    });
});

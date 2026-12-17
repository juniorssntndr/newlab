import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCollectionIntent } from '../infrastructure/repositories/collectionIntent.js';
import { runBillingPassiveSyncCycle, syncOrRetryComprobante } from '../application/services/billingPassiveWorker.js';
import { findCollectibleInvoice } from '../infrastructure/repositories/collectibleInvoice.js';

const actor = { id: 8, tipo: 'operador' };
const request = {
    sessionId: 31, cuenta_id: 2, tipo_fondo: 'banco', metodo: 'yape_plin', fecha_pago: '2026-12-16',
    totalCobrado: 90, orderPayments: [{ orderId: 101, monto: 90 }]
};
const parse = changes => parseCollectionIntent({ ...request, ...changes }, actor, [101]);

test('only an authorized, exact and balanced payment request can be persisted', () => {
    assert.equal(parse({}).actorId, 8);
    assert.equal(parse({ referencia: 'a'.repeat(120) }).referencia.length, 120);
    assert.equal(parse({ referencia: 'a'.repeat(121) }), null);
    assert.equal(parseCollectionIntent(request, { id: 8, tipo: 'tecnico' }, [101]), null);
    for (const changes of [
        { sessionId: null }, { metodo: 'efectivo' }, { totalCobrado: 100 },
        { orderPayments: [{ orderId: 102, monto: 90 }] },
        { orderPayments: [{ orderId: 101, monto: 90, descuento_aplicado: 5 }] }
    ]) assert.equal(parse(changes), null);
});

test('boleta lookup keeps a DNI distinct from the anonymous document sentinel', async () => {
    for (const recipient of ['12345678', '', null]) {
        const db = { query: async (sql, args) => {
            assert.match(sql, /receptor_documento = \$2/);
            assert.deepEqual(args, [[101], recipient || '00000000', 118, null, '03']);
            return { rows: [{ id: 5, tipo_comprobante: '03', estado_sunat: 'aceptado', cdr_code: '0' }] };
        } };
        assert.equal((await findCollectibleInvoice(db, { type: '03', recipient, total: 118, orderIds: [101] })).id, 5);
    }
});

function scenario({ historical = false, closed = false, reopened = false, previous = 28, fiscal = false, failOnce = false } = {}) {
    const row = {
        id: 5, estado_sunat: 'generado', tipo_comprobante: '03', serie: 'B001', correlativo: 13,
        receptor_documento: '12345678', receptor_razon_social: 'A'.repeat(220), total_venta: '118.00', datos: parse({}), usuario_id: 8,
        sesion_id: 31, actor_state: 'activo', actor_type: 'operador'
    };
    const writes = [];
    const reply = (...rows) => ({ rows });
    const client = {
        release() {},
        async query(sql, args) {
            if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT') return reply();
            if (sql.includes('FROM nl_fin_cuentas')) return reply({ id: 2, activo: true, tipo_cuenta: 'banco' });
            if (sql.includes('SELECT id FROM nl_fin_sesiones_caja')) return closed ? reply() : reply({ id: 31 });
            if (sql.includes('SELECT c.id, c.tipo_comprobante')) {
                assert.match(sql, /FOR UPDATE OF c/);
                assert.deepEqual(args, [[101], '12345678', 118, 5, '03']);
                return reply(row);
            }
            if (sql.includes('FOR SHARE OF s,a')) {
                assert.match(sql, /s.reabierto_at >= i.creado_at/);
                assert.equal(args[4], 5);
                return reopened ? reply() : reply({ id: 31, account_id: 2 });
            }
            if (sql.includes('FROM nl_pedidos')) return reply({ id: 101, clinica_id: 9, total: '118.00' });
            if (sql.includes('FROM nl_pagos')) return reply({ pedido_id: 101, paid: previous, pagado: previous, fiscal });
            if (sql.includes('INSERT INTO nl_fin_movimientos')) {
                if (failOnce) { failOnce = false; throw new Error('simulated interruption'); }
                assert.equal(args[4], row.receptor_razon_social);
                assert.equal(args[12], row.receptor_razon_social);
                writes.push(args[3]);
                return reply({ id: 45 });
            }
            if (sql.includes('INSERT INTO nl_pagos')) {
                assert.equal(args[1], 90);
                return reply({ id: 141 });
            }
            if (sql.includes('SET pago_id')) { row.pago_id = args[0]; return reply(); }
            if (sql.includes('SET completado_at')) return reply();
            assert.fail(sql);
        }
    };
    const pool = {
        connect: async () => client,
        query: async sql => {
            if (sql.includes('SET revision_requerida_at')) row.revision_requerida_at = new Date();
            if (sql.includes('LIMIT 10')) {
                assert.match(sql, /i.revision_requerida_at IS NULL/);
                return row.revision_requerida_at || row.pago_id ? reply() : reply(row);
            }
            return sql.includes('FROM nl_intentos_cobro_fiscal') && (historical || row.pago_id) ? reply() : reply(row);
        }
    };
    const billingModule = { billingAclMode: 'new-acl', billingController: { syncInvoiceStatus: {
        execute: async () => {
            row.estado_sunat = 'aceptado';
            row.cdr_code = '0';
            return { ok: true, data: { invoiceStatus: 'SENT' } };
        }
    } } };
    return {
        writes, sync: () => syncOrRetryComprobante({ pool, billingModule, comprobanteId: 5 }),
        cycle: () => runBillingPassiveSyncCycle({ pool, billingModule })
    };
}

test('late acceptance collects only the remaining balance once, including after a failed attempt', async () => {
    const { sync, writes } = scenario({ failOnce: true });
    await assert.rejects(sync(), /simulated interruption/);
    assert.equal((await sync()).collection, 'collected');
    assert.equal((await sync()).collection, null);
    assert.deepEqual(writes, [90]);
});

test('a reopened session is rejected under lock and leaves the automatic queue until manual review', async () => {
    const { sync, cycle, writes } = scenario({ reopened: true });
    assert.equal((await sync()).collection, 'review');
    assert.equal((await cycle()).processed, 0);
    assert.equal((await sync()).collection, 'review');
    assert.deepEqual(writes, []);
});

test('historical, closed, changed or previously invoiced balances never auto-collect', async () => {
    for (const options of [{ historical: true }, { closed: true }, { previous: 40 }, { fiscal: true }]) {
        const { sync, writes } = scenario(options);
        assert.notEqual((await sync()).collection, 'collected');
        assert.deepEqual(writes, []);
    }
});

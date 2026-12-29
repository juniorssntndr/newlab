import assert from 'node:assert/strict';
import test from 'node:test';
import { makeDashboardController } from './application/controllers/dashboardController.js';
import { makeDashboardService } from './application/services/dashboardService.js';
import { makeDashboardPgRepository } from './infrastructure/repositories/dashboardPgRepository.js';

const history = [
    { periodo: '2026-12-01', pedidos: '3', generado: '1180.50', nuevos_clientes: '1' },
    { periodo: '2027-01-01', pedidos: '0', generado: '0', nuevos_clientes: '0' }
];

async function loadStats(tipo) {
    const pool = {
        async query(sql) {
            if (sql.includes('WITH meses AS')) {
                assert.match(sql, /SUM\(total\) as generado/);
                assert.match(sql, /FROM nl_pedidos\s+WHERE estado <> 'anulado'/);
                assert.match(sql, /created_at AT TIME ZONE 'America\/Lima'/);
                assert.doesNotMatch(sql, /nl_pagos|fecha_pago|nl_pedido_items/);
                return { rows: history };
            }
            if (sql.includes('SELECT COUNT(*)') && sql.includes('FROM nl_clinicas')) {
                return { rows: [{ count: '0' }] };
            }
            return { rows: [] };
        }
    };
    const dashboardRepository = makeDashboardPgRepository({ pool });
    const dashboardService = makeDashboardService({ dashboardRepository });
    const controller = makeDashboardController({ dashboardService });
    return controller.getStats({ user: { tipo } }, {
        set: (key, value) => {
            assert.equal(key, 'Cache-Control');
            assert.match(value, /no-store/);
        },
        json: data => data
    }, error => { throw error; });
}

test('commercial totals keep registration month, decimal precision and empty months', async () => {
    for (const role of ['admin', 'socio']) {
        const stats = await loadStats(role);
        assert.deepEqual(stats.historico_operativo_12m, [
            { periodo: '2026-12-01', pedidos: 3, generado: 1180.50, nuevos_clientes: 1 },
            { periodo: '2027-01-01', pedidos: 0, generado: 0, nuevos_clientes: 0 }
        ]);
    }
});

test('non-financial roles receive counts without commercial totals', async () => {
    for (const role of ['tecnico', 'operador', 'cliente', undefined]) {
        const stats = await loadStats(role);
        assert.deepEqual(stats.historico_operativo_12m.map(row => row.pedidos), [3, 0]);
        assert.ok(stats.historico_operativo_12m.every(row => !Object.hasOwn(row, 'generado')));
    }
});

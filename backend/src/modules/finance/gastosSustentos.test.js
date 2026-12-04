import test from 'node:test';
import assert from 'node:assert/strict';
import { createMovimientoFinancieroSchema, updateIncomeVoucherSchema } from '../../validation/schemas.js';
import { makeFinanceController } from './application/controllers/financeController.js';
import { makeFinanceService } from './application/services/financeService.js';
import { makeFinancePgRepository } from './infrastructure/repositories/financePgRepository.js';

test('Expense category details use exact, dated and stable pages without changing the default movement query', async () => {
    const queries = [];
    const pool = { query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [] };
    } };
    const financeService = makeFinanceService({ financeRepository: makeFinancePgRepository({ pool }) });
    const controller = makeFinanceController({ financeService });
    const list = (query) => controller.listMovimientos(
        { user: { tipo: 'operador' }, query },
        { json: (rows) => rows },
        (error) => { throw error; }
    );

    await list({ tipo: 'egreso', categoria_gasto: 'sin_categoria', from: '2026-11-01', to: '2026-11-30', limit: '101', offset: '100' });
    assert.match(queries[0].sql, /COALESCE\(NULLIF\(m\.categoria_gasto, ''\), 'sin_categoria'\) = \$2/);
    assert.match(queries[0].sql, /m\.tipo = \$1.*m\.fecha_movimiento >= \$3::date AND m\.fecha_movimiento <= \$4::date/);
    assert.match(queries[0].sql, /ORDER BY m\.fecha_movimiento DESC, m\.created_at DESC, m\.id DESC, m\.origen DESC\s+LIMIT \$5 OFFSET \$6/);
    assert.deepEqual(queries[0].params, ['egreso', 'sin_categoria', '2026-11-01', '2026-11-30', 101, 100]);

    await list({ limit: '500', offset: '100' });
    assert.match(queries[1].sql, /ORDER BY m\.fecha_movimiento DESC, m\.created_at DESC\s+LIMIT \$1$/);
    assert.deepEqual(queries[1].params, [500]);
});

test('Actualiza el voucher de un ingreso en la tabla de su origen', async () => {
    const queries = [];
    const pool = { query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [{ id: 42, voucher_archivo_url: params[1] }] };
    } };
    const service = makeFinanceService({ financeRepository: makeFinancePgRepository({ pool }) });
    const voucher = '/uploads/sustento-1732190000-voucher.webp';
    const update = (tipo, movementId, body) => service.updateIncomeVoucher({ user: { tipo }, movementId, body });

    assert.equal(updateIncomeVoucherSchema.safeParse({ origen: 'otro', voucher_archivo_url: voucher }).success, false);
    assert.equal(updateIncomeVoucherSchema.safeParse({ origen: 'movimiento', voucher_archivo_url: 'javascript:alert(1)' }).success, false);
    assert.equal(updateIncomeVoucherSchema.safeParse({ origen: 'movimiento', voucher_archivo_url: '/uploads/sustento-malicioso.html' }).success, false);
    assert.equal(updateIncomeVoucherSchema.safeParse({
        origen: 'pago_pedido',
        voucher_archivo_url: 'https://proyecto.supabase.co/storage/v1/object/public/uploads/sustentos/sustento-1732190000-voucher.pdf'
    }).success, true);
    const body = updateIncomeVoucherSchema.parse({ origen: 'movimiento', voucher_archivo_url: voucher });
    assert.equal((await update('cliente', '42', body)).status, 403);
    assert.equal((await update('operador', 'incorrecto', body)).status, 400);
    assert.equal(queries.length, 0);

    assert.equal((await update('operador', '42', body)).data.voucher_archivo_url, voucher);
    assert.match(queries[0].sql, /UPDATE nl_fin_movimientos\s+SET voucher_archivo_url = \$2\s+WHERE id = \$1 AND tipo = 'ingreso'/);
    assert.equal((await update('socio', '42', { ...body, origen: 'pago_pedido' })).status, 200);
    assert.match(queries[1].sql, /UPDATE nl_pagos\s+SET voucher_archivo_url = \$2\s+WHERE id = \$1 AND movimiento_id IS NULL/);
    assert.deepEqual(queries.map(({ params }) => params), [[42, voucher], [42, voucher]]);

    pool.query = async () => ({ rows: [] });
    assert.equal((await update('admin', '42', body)).status, 404);
});

test('Gastos y Sustentos: Permite gasto con sustento fiscal válido', () => {
    const payload = {
        tipo: 'egreso',
        tipo_fondo: 'banco',
        monto: 250.50,
        categoria_gasto: 'materiales',
        grupo_gasto: 'costo_directo',
        beneficiario: 'Dental Supplies Perú S.A.C.',
        sustento_tipo: 'fiscal',
        sustento_comprobante_tipo: 'factura',
        sustento_emisor_doc: '20601234567',
        sustento_emisor_razon_social: 'Dental Supplies Perú S.A.C.',
        sustento_serie: 'F001',
        sustento_numero: '00004589',
        sustento_fecha_emision: '2026-09-01',
        descripcion: 'Compra de fresas CAD/CAM'
    };

    const parsed = createMovimientoFinancieroSchema.safeParse(payload);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.sustento_tipo, 'fiscal');
    assert.equal(parsed.data.sustento_serie, 'F001');
});

test('Gastos y Sustentos: Permite gasto con sustento simple (recibo/foto)', () => {
    const payload = {
        tipo: 'egreso',
        tipo_fondo: 'caja',
        monto: 45.00,
        categoria_gasto: 'movilidad',
        grupo_gasto: 'operativo',
        sustento_tipo: 'simple',
        sustento_nota: 'Recibo simple de mensajería Express #451',
        descripcion: 'Envío de paquete a clínica'
    };

    const parsed = createMovimientoFinancieroSchema.safeParse(payload);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.sustento_tipo, 'simple');
    assert.equal(parsed.data.monto, 45);
});

test('Gastos y Sustentos: Permite gasto sin sustento SOLO si incluye observación explicativa', () => {
    const payloadWithObs = {
        tipo: 'egreso',
        tipo_fondo: 'caja',
        monto: 15.00,
        categoria_gasto: 'otros',
        grupo_gasto: 'operativo',
        sustento_tipo: 'ninguno',
        sustento_observacion: 'Pasajes en mototaxi para entrega urgente sin comprobante',
        descripcion: 'Pasajes urgentes'
    };

    const parsedValid = createMovimientoFinancieroSchema.safeParse(payloadWithObs);
    assert.equal(parsedValid.success, true);
    assert.equal(parsedValid.data.sustento_tipo, 'ninguno');

    const payloadWithoutObs = {
        tipo: 'egreso',
        tipo_fondo: 'caja',
        monto: 15.00,
        categoria_gasto: 'otros',
        grupo_gasto: 'operativo',
        sustento_tipo: 'ninguno',
        sustento_observacion: ''
    };

    const parsedInvalid = createMovimientoFinancieroSchema.safeParse(payloadWithoutObs);
    assert.equal(parsedInvalid.success, false);
    assert.match(parsedInvalid.error.issues[0].message, /observación explicativa es obligatoria/i);
});

test('Gastos y Sustentos: Permite adjuntar y actualizar sustento_archivo_url en movimientos pasados', () => {
    const pastMovementPayload = {
        tipo: 'egreso',
        tipo_fondo: 'caja',
        fecha_movimiento: '2026-11-15',
        monto: 120.00,
        categoria_gasto: 'materiales',
        grupo_gasto: 'costo_directo',
        beneficiario: 'Distribuidora Dental',
        sustento_tipo: 'simple',
        sustento_numero: 'B001-000492',
        sustento_archivo_url: '/uploads/sustentos/sustento-1732190000-factura.webp',
        descripcion: 'Compra de fresas de zirconio del 15 de noviembre'
    };

    const parsed = createMovimientoFinancieroSchema.safeParse(pastMovementPayload);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.sustento_archivo_url, '/uploads/sustentos/sustento-1732190000-factura.webp');
    assert.equal(parsed.data.fecha_movimiento, '2026-11-15');
});

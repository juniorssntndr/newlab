import { cashAttachmentUrlsSchema } from '../../../../validation/schemas.js';

const cents = amount => Math.round(Number(amount) * 100);
const validAmount = amount => typeof amount === 'number' && amount > 0 && Number.isSafeInteger(cents(amount)) && cents(amount) / 100 === amount;
const positiveId = id => Number.isSafeInteger(id) && id > 0;

export function parseCollectionIntent(input, user, ids) {
    if (!['admin', 'operador', 'socio'].includes(user?.tipo) || !positiveId(Number(user.id))) return null;
    const { sessionId, orderPayments, totalCobrado, tipo_fondo, metodo, cuenta_id, fecha_pago, referencia } = input ?? {};
    const attachments = cashAttachmentUrlsSchema.safeParse(input?.attachment_urls ?? []);
    if (!positiveId(sessionId) || !Array.isArray(orderPayments) || orderPayments.length !== ids.length
        || new Set(orderPayments.map(p => p?.orderId)).size !== ids.length
        || !orderPayments.every(p => ids.includes(p?.orderId) && validAmount(p.monto) && !p.descuento && !p.descuento_aplicado)
        || !validAmount(totalCobrado) || cents(totalCobrado) !== orderPayments.reduce((sum, p) => sum + cents(p.monto), 0)
        || (tipo_fondo === 'caja' ? metodo !== 'efectivo' : tipo_fondo !== 'banco' || !['transferencia','tarjeta','yape_plin'].includes(metodo))
        || (cuenta_id != null && !positiveId(cuenta_id)) || !/^\d{4}-\d{2}-\d{2}$/.test(fecha_pago)
        || (referencia != null && (typeof referencia !== 'string' || referencia.length > 120)) || !attachments.success) return null;
    return {
        actorId: Number(user.id), sessionId, totalCobrado, tipo_fondo, metodo, cuenta_id: cuenta_id ?? null, fecha_pago,
        referencia: referencia ?? null, attachment_urls: attachments.data,
        orderPayments: orderPayments.map(({ orderId, monto }) => ({ orderId, monto })).sort((a,b) => a.orderId - b.orderId)
    };
}

// Take locks in a stable order before reading payment sums in a new READ COMMITTED statement.
export async function inspectCollection(db, intent, { lock = false, invoiceId = null } = {}) {
    const session = await db.query(
        `SELECT s.id, a.id AS account_id FROM nl_fin_sesiones_caja s
         CROSS JOIN nl_fin_cuentas a
         WHERE s.id = $1 AND s.estado = 'abierta' AND s.fecha = $2::date
           AND s.fecha = (NOW() AT TIME ZONE 'America/Lima')::date
           AND a.activo AND a.tipo_cuenta = $3 AND ($4::integer IS NULL OR a.id = $4)
           AND NOT EXISTS (
               SELECT 1 FROM nl_intentos_cobro_fiscal i
               WHERE i.comprobante_id = $5 AND i.sesion_id = s.id AND s.reabierto_at >= i.creado_at
           )
         ORDER BY a.id LIMIT 1 ${lock ? 'FOR SHARE OF s,a' : ''}`,
        [intent.sessionId, intent.fecha_pago, intent.tipo_fondo, intent.cuenta_id, invoiceId]
    );
    if (!session.rows.length) return null;
    const ids = intent.orderPayments.map(payment => payment.orderId);
    const { rows } = await db.query(
        `SELECT id, total, clinica_id FROM nl_pedidos WHERE id = ANY($1::int[]) AND estado <> 'cancelado'
         ORDER BY id ${lock ? 'FOR UPDATE' : ''}`, [ids]
    );
    if (rows.length !== ids.length || new Set(rows.map(row => row.clinica_id)).size !== 1) return null;
    const paid = await db.query(
        `SELECT p.pedido_id, SUM(p.monto) AS paid,
                BOOL_OR(m.sustento_comprobante_tipo IN ('01','03') OR m.sustento_tipo = 'fiscal'
                    OR p.notas ILIKE '%[Factura %' OR p.notas ILIKE '%[Boleta %'
                    OR EXISTS (SELECT 1 FROM nl_comprobantes c WHERE c.pago_id = p.id AND c.estado_sunat <> 'anulado')) AS fiscal
         FROM nl_pagos p LEFT JOIN nl_fin_movimientos m ON m.id = p.movimiento_id
         WHERE p.pedido_id = ANY($1::int[]) GROUP BY p.pedido_id`, [ids]
    );
    const prior = new Map(paid.rows.map(p => [Number(p.pedido_id), p]));
    let total = 0;
    for (const row of rows) {
        const payment = intent.orderPayments.find(p => p.orderId === Number(row.id));
        const previous = prior.get(Number(row.id));
        const advance = cents(previous?.paid ?? 0);
        if (!payment || previous?.fiscal || advance < 0 || cents(row.total) - advance !== cents(payment.monto)) return null;
        total += cents(row.total);
    }
    return { total: total / 100, accountId: Number(session.rows[0].account_id) };
}

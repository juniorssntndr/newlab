import { hasFiscalAcceptance } from '../../../../infrastructure/apisperu/fiscalInvoicePolicy.js';
import { resumeInvoiceCollection } from './resumeInvoiceCollection.js';
﻿import { logger } from '../../../../lib/logger.js';
import { consultarEstadoSunat } from '../../../../services/apisperu.js';

export const syncOrRetryComprobante = async ({ pool, billingModule, comprobanteId }) => {
    const id = Number(comprobanteId);
    if (!id || isNaN(id)) throw new Error('ID de comprobante inválido');

    const compRes = await pool.query(
        `SELECT c.*, p.id as pedido_id, p.total as pedido_total, p.subtotal as pedido_subtotal
         FROM nl_comprobantes c
         LEFT JOIN nl_pedidos p ON p.id = c.pedido_id
         WHERE c.id = $1 LIMIT 1`,
        [id]
    );

    if (compRes.rows.length === 0) {
        throw new Error(`Comprobante ${id} no encontrado.`);
    }

    const comp = compRes.rows[0];

    const accepted = async () => ({
        comprobanteId: id, status: 'aceptado', collection: await resumeInvoiceCollection(pool, id)
    });
    if (hasFiscalAcceptance(comp)) {
        return comp.pago_id ? { comprobanteId: id, status: 'aceptado', collection: null } : accepted();
    }
    if (comp.estado_sunat === 'anulado') {
        return { comprobanteId: id, status: comp.estado_sunat };
    }

    let result;
    if (billingModule?.billingController && billingModule.billingAclMode === 'new-acl') {
        const response = await billingModule.billingController.syncInvoiceStatus.execute(
            { requestId: `passive-sync-${id}`, actorId: 'system-passive-worker' },
            { params: { comprobanteId: String(id) } }
        );
        if (!response.ok) {
            throw Object.assign(new Error(response.errorMessage), { status: response.status, code: response.errorCode });
        }
        result = response.data;
    } else {
        result = await consultarEstadoSunat(pool, id);
    }

    if (result.invoiceStatus === 'SENT') return accepted();
    return {
        comprobanteId: id,
        status: { SENT: 'aceptado', REJECTED: 'rechazado' }[result.invoiceStatus] || 'generado',
        message: result.cdrDescription || 'Pendiente de confirmacion por SUNAT.'
    };
};

export const runBillingPassiveSyncCycle = async ({ pool, billingModule }) => {
    try {
        // Seleccionamos comprobantes en 'generado' o 'error' de hasta 3 días (plazo legal de SUNAT)
        const pendingRows = await pool.query(
            `SELECT c.id FROM nl_comprobantes c
             WHERE (estado_sunat IN ('generado', 'error')
               AND (sent_at IS NOT NULL OR estado_sunat = 'error')
               AND created_at >= NOW() - INTERVAL '3 days')
                OR (c.estado_sunat = 'aceptado' AND c.pago_id IS NULL
                    AND COALESCE(c.accepted_at, c.updated_at, c.created_at) <= NOW() - INTERVAL '1 minute'
                    AND EXISTS (SELECT 1 FROM nl_intentos_cobro_fiscal i
                        JOIN nl_fin_sesiones_caja s ON s.id = i.sesion_id
                        WHERE i.comprobante_id = c.id AND i.completado_at IS NULL AND i.revision_requerida_at IS NULL
                          AND (s.reabierto_at IS NULL OR s.reabierto_at < i.creado_at)
                          AND s.estado = 'abierta' AND s.fecha = (NOW() AT TIME ZONE 'America/Lima')::date))
             ORDER BY c.updated_at ASC, c.id
             LIMIT 10`
        );

        if (pendingRows.rows.length === 0) {
            return { processed: 0, accepted: 0, failed: 0 };
        }

        logger.info('billing_passive_worker_cycle_started', {
            count: pendingRows.rows.length
        });

        let accepted = 0;
        let failed = 0;

        for (const row of pendingRows.rows) {
            try {
                const res = await syncOrRetryComprobante({ pool, billingModule, comprobanteId: row.id });
                if (res.status === 'aceptado') accepted++;
            } catch (err) {
                failed++;
            }
        }

        logger.info('billing_passive_worker_cycle_finished', {
            processed: pendingRows.rows.length,
            accepted,
            failed
        });

        return { processed: pendingRows.rows.length, accepted, failed };
    } catch (cycleError) {
        logger.error('billing_passive_worker_error', {
            error: cycleError.message
        });
        return { error: cycleError.message };
    }
};

/**
 * Inicia el cron en segundo plano de despacho pasivo
 */
export const startBillingPassiveWorker = ({ pool, billingModule, intervalMs = 300000 }) => {
    let isProcessing = false;

    const timer = setInterval(async () => {
        if (isProcessing) return;
        isProcessing = true;
        try {
            await runBillingPassiveSyncCycle({ pool, billingModule });
        } catch (err) {
            logger.error('billing_worker_tick_error', { error: err.message });
        } finally {
            isProcessing = false;
        }
    }, intervalMs);

    // Evitar que el timer bloquee la finalización limpia del proceso Node
    if (timer.unref) timer.unref();

    return {
        stop: () => clearInterval(timer),
        runNow: () => runBillingPassiveSyncCycle({ pool, billingModule })
    };
};

import { makeFinanceService } from '../../../finance/application/services/financeService.js';
import { makeFinancePgRepository } from '../../../finance/infrastructure/repositories/financePgRepository.js';
import { hasFiscalAcceptance } from '../../../../infrastructure/apisperu/fiscalInvoicePolicy.js';
import { parseCollectionIntent } from '../../infrastructure/repositories/collectionIntent.js';

export async function resumeInvoiceCollection(pool, invoiceId) {
    const { rows: [row] } = await pool.query(
        `SELECT c.*, i.datos, i.sesion_id, i.usuario_id, i.revision_requerida_at, u.tipo AS actor_type, u.estado AS actor_state
         FROM nl_intentos_cobro_fiscal i JOIN nl_comprobantes c ON c.id = i.comprobante_id
         JOIN nl_usuarios u ON u.id = i.usuario_id
         WHERE c.id = $1 AND i.completado_at IS NULL AND c.pago_id IS NULL`, [invoiceId]
    );
    if (!row || !hasFiscalAcceptance(row)) return null;
    if (row.revision_requerida_at) return 'review';
    // A failed business precondition needs a cashier, not an endless worker retry.
    // Transient DB exceptions still propagate, so the next cycle can retry safely.
    const requireReview = async () => {
        const { rows } = await pool.query(
            `UPDATE nl_intentos_cobro_fiscal i SET revision_requerida_at = NOW()
             WHERE i.comprobante_id = $1 AND i.completado_at IS NULL
               AND EXISTS (SELECT 1 FROM nl_comprobantes c WHERE c.id = i.comprobante_id AND c.pago_id IS NULL)
             RETURNING i.comprobante_id`, [invoiceId]
        );
        return rows.length ? 'review' : null;
    };
    const user = { id: Number(row.usuario_id), tipo: row.actor_type };
    if (!Array.isArray(row.datos?.orderPayments)) return requireReview();
    const intent = parseCollectionIntent(row.datos, user, row.datos.orderPayments.map(p => p?.orderId));
    if (!intent || row.actor_state !== 'activo' || intent.sessionId !== Number(row.sesion_id)
        || !intent.cuenta_id || row.datos.actorId !== user.id) return requireReview();
    const finance = makeFinanceService({ financeRepository: makeFinancePgRepository({ pool }) });
    const result = await finance.registerConsolidatedPayment({
        user, body: {
            ...intent, beneficiario: row.receptor_razon_social,
            comprobante: {
                comprobanteId: row.id, tipo_comprobante: row.tipo_comprobante, serie: row.serie,
                numero: row.serie + '-' + String(row.correlativo).padStart(8, '0'),
                totalFiscal: Number(row.total_venta), docIdentidad: row.receptor_documento,
                razonSocial: row.receptor_razon_social, pdfUrl: row.pdf_url
            }
        }
    });
    return result.ok ? 'collected' : requireReview();
}

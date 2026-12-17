import { hasFiscalAcceptance } from '../../../../infrastructure/apisperu/fiscalInvoicePolicy.js';

// The preview is advisory. Recheck under a row lock in the payment transaction.
export async function findCollectibleInvoice(db, { orderIds, recipient, total, invoiceId, type = '01' }) {
    if (!['01', '03'].includes(type)) return null;
    const ids = orderIds.map(Number).sort((a, b) => a - b);
    if (!ids.length || new Set(ids).size !== ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return null;
    const { rows } = await db.query(
        `SELECT c.id, c.tipo_comprobante, c.serie, c.correlativo, c.estado_sunat, c.cdr_code, c.external_id,
                c.pdf_url, c.xml_url, c.cdr_url, c.pago_id
         FROM nl_comprobantes c
         WHERE c.tipo_comprobante = $5 AND c.estado_sunat = 'aceptado' AND c.pago_id IS NULL
           AND c.receptor_documento = $2 AND c.total_venta = $3::numeric
           AND ($4::integer IS NULL OR c.id = $4)
           AND ARRAY(SELECT cp.pedido_id FROM nl_comprobante_pedidos cp
                     WHERE cp.comprobante_id = c.id ORDER BY cp.pedido_id) = $1::integer[]
           AND NOT EXISTS (SELECT 1 FROM nl_notas_credito nc WHERE nc.comprobante_id = c.id
                           AND nc.estado_sunat IN ('generado', 'aceptado'))
         LIMIT 2 ${invoiceId ? 'FOR UPDATE OF c' : ''}`,
        [ids, recipient, total, invoiceId ?? null, type]
    );
    if (rows.length !== 1 || rows[0].tipo_comprobante !== type || rows[0].pago_id != null || !hasFiscalAcceptance(rows[0])) return null;
    const { id, serie, correlativo, pdf_url } = rows[0];
    return { id, serie, correlativo, pdf_url, aceptacion_fiscal_confirmada: true };
}

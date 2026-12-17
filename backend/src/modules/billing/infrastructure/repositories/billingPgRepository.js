import { InvoiceStatus, OrderStatus, PaymentStatus } from '@newlab/contracts';
import { inspectCollection } from './collectionIntent.js';
import { splitTotalIntoTax } from '../../../pricing/pricingCanonical.js';
import { fiscalIssueDay, hasDemoInvoiceEvidence, hasFiscalAcceptance } from '../../../../infrastructure/apisperu/fiscalInvoicePolicy.js';

const IGV_RATE = 0.18;

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const normalizeDoc = (doc) => String(doc || '').replace(/\D/g, '');

const mapOrderStatus = (rawStatus) => {
    const status = String(rawStatus || '').toLowerCase();
    if (status === 'cancelado') return OrderStatus.CANCELLED;
    if (status === 'facturado' || status === 'billed') return OrderStatus.BILLED;
    if (status === 'aprobado' || status === 'en_produccion' || status === 'terminado' || status === 'enviado') {
        return OrderStatus.APPROVED;
    }

    return OrderStatus.PENDING;
};

const mapPaymentStatus = ({ total, paidAmount }) => {
    const safeTotal = Number(total) || 0;
    const safePaid = Number(paidAmount) || 0;
    if (safePaid <= 0) return PaymentStatus.UNPAID;
    if (safePaid >= safeTotal) return PaymentStatus.PAID;
    return PaymentStatus.PARTIAL;
};

const inferTipoComprobante = (serie = '') => {
    const normalizedSerie = String(serie).trim().toUpperCase();
    if (normalizedSerie.startsWith('F')) return '01';
    if (normalizedSerie.startsWith('B')) return '03';
    return '03';
};

const mapInvoiceStatusToSunatState = (invoiceStatus) => {
    switch (invoiceStatus) {
        case InvoiceStatus.SENT:
            return 'aceptado';
        case InvoiceStatus.REJECTED:
            return 'rechazado';
        case InvoiceStatus.DRAFT:
            return 'generado';
        case InvoiceStatus.GENERATED:
        default:
            return 'generado';
    }
};

const getActiveIssuer = async (db) => {
    const issuerResult = await db.query(
        `SELECT id, ruc, razon_social, nombre_comercial, direccion_fiscal, ubigeo,
                token_apisperu, entorno, serie_factura, serie_boleta
         FROM nl_empresas
         WHERE activo = TRUE
         ORDER BY id ASC
         LIMIT 1`
    );

    if (issuerResult.rows.length === 0) {
        throw new Error('No hay empresa emisora activa configurada para facturacion.');
    }

    const issuer = issuerResult.rows[0];
    return {
        id: issuer.id,
        ruc: issuer.ruc,
        razonSocial: issuer.razon_social,
        nombreComercial: issuer.nombre_comercial || issuer.razon_social,
        direccionFiscal: issuer.direccion_fiscal,
        ubigeo: issuer.ubigeo,
        token: issuer.token_apisperu,
        entorno: issuer.entorno,
        serieFactura: issuer.serie_factura || 'F001',
        serieBoleta: issuer.serie_boleta || 'B001'
    };
};

const reserveCorrelative = async (client, tipoComprobante, serie) => {
    const result = await client.query(
        `INSERT INTO nl_correlativos (tipo_comprobante, serie, ultimo_correlativo)
         VALUES ($1, $2, 1)
         ON CONFLICT (tipo_comprobante, serie) DO UPDATE
         SET ultimo_correlativo = nl_correlativos.ultimo_correlativo + 1,
             updated_at = NOW()
         RETURNING ultimo_correlativo`,
        [tipoComprobante, serie]
    );
    return Number(result.rows[0].ultimo_correlativo);
};

export const makeBillingPgRepository = ({ pool }) => ({
    registerSolInvoice: async ({ movementId, correlativo, issueDate, cents, recipient }) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const movement = await client.query(
                `SELECT monto FROM nl_fin_movimientos
                 WHERE id = $1 AND tipo = 'ingreso' AND categoria_gasto = 'cobro_pedido' FOR UPDATE`,
                [movementId]
            );
            if (!movement.rows[0] || Math.round(Number(movement.rows[0].monto) * 100) !== cents) {
                throw Object.assign(new Error('El total de la factura SOL debe coincidir con el cobro registrado.'), { status: 422 });
            }
            const payments = await client.query(
                'SELECT id, pedido_id FROM nl_pagos WHERE movimiento_id = $1 ORDER BY pedido_id, id',
                [movementId]
            );
            const orderIds = [...new Set(payments.rows.map(({ pedido_id }) => Number(pedido_id)))];
            if (!orderIds.length) {
                throw Object.assign(new Error('El cobro no tiene pedidos vinculados.'), { status: 422 });
            }
            for (const orderId of orderIds) {
                await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`billing_order_lock_${orderId}`]);
            }
            const existing = await client.query(
                `SELECT c.id, c.pago_id, c.serie, c.correlativo, c.estado_sunat
                 FROM nl_comprobantes c
                 WHERE (c.tipo_comprobante = '01' AND c.serie = 'E001' AND c.correlativo = $1)
                    OR (c.estado_sunat <> 'anulado' AND (
                        c.pedido_id = ANY($2::int[]) OR EXISTS (
                            SELECT 1 FROM nl_comprobante_pedidos cp WHERE cp.comprobante_id = c.id AND cp.pedido_id = ANY($2::int[])
                        )
                    ))`,
                [correlativo, orderIds]
            );
            if (existing.rows.length) {
                const [row] = existing.rows;
                const samePayment = payments.rows.some(({ id }) => id === row.pago_id);
                if (existing.rows.length === 1 && samePayment && row.serie === 'E001' && row.correlativo === correlativo
                    && row.estado_sunat === 'registrado_sol') {
                    await client.query('COMMIT');
                    return row;
                }
                throw Object.assign(new Error('El folio o los pedidos ya tienen un comprobante. Concilia el registro existente.'), { status: 409 });
            }
            const { total, subtotal, igv } = splitTotalIntoTax(cents / 100);
            const { rows: [invoice] } = await client.query(
                `INSERT INTO nl_comprobantes (pedido_id, pago_id, tipo_comprobante, serie, correlativo,
                    fecha_emision, total_venta, total_gravada, total_igv, estado_sunat,
                    receptor_tipo_doc, receptor_documento, receptor_razon_social)
                 VALUES ($1, $2, '01', 'E001', $3, $4::date, $5, $6, $7, 'registrado_sol', '6', $8, $9)
                 ON CONFLICT (tipo_comprobante, serie, correlativo) DO NOTHING RETURNING *`,
                [orderIds[0], payments.rows[0].id, correlativo, issueDate, total, subtotal, igv, recipient.numDoc, recipient.rznSocial]
            );
            if (!invoice) throw Object.assign(new Error('Ese folio de SOL ya está registrado.'), { status: 409 });
            await client.query(
                `INSERT INTO nl_comprobante_pedidos (comprobante_id, pedido_id)
                 SELECT $1, pedido_id FROM unnest($2::int[]) AS pedidos(pedido_id)`,
                [invoice.id, orderIds]
            );
            await client.query('COMMIT');
            return invoice;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    getOrderSnapshot: async (orderId) => {
        const orderResult = await pool.query(
            `SELECT p.id, p.estado, p.total, p.paciente_nombre,
                    c.ruc as clinica_ruc,
                    c.dni as clinica_dni,
                    c.razon_social as clinica_razon_social,
                    c.ubigeo as clinica_ubigeo,
                    c.direccion as clinica_direccion
             FROM nl_pedidos p
             LEFT JOIN nl_clinicas c ON c.id = p.clinica_id
             WHERE p.id = $1
             LIMIT 1`,
            [orderId]
        );

        if (orderResult.rows.length === 0) {
            return null;
        }

        const order = orderResult.rows[0];

        const [itemsResult, paymentsResult] = await Promise.all([
            pool.query(
                `SELECT i.id, i.producto_id, pr.nombre AS producto_nombre, i.cantidad, i.precio_unitario, i.subtotal
                 FROM nl_pedido_items i
                 LEFT JOIN nl_productos pr ON pr.id = i.producto_id
                 WHERE i.pedido_id = $1
                 ORDER BY i.id ASC`,
                [orderId]
            ),
            pool.query(
                'SELECT COALESCE(SUM(monto), 0) as paid_amount FROM nl_pagos WHERE pedido_id = $1',
                [orderId]
            )
        ]);

        const customerDocument = normalizeDoc(order.clinica_ruc || order.clinica_dni || '00000000');
        const rawTotal = Number(order.total);
        const hasOrderTotal = Number.isFinite(rawTotal) && rawTotal > 0;

        let lines;
        let totalAmount;

        if (hasOrderTotal) {
            totalAmount = roundMoney(rawTotal);
            const { subtotal: canonicalSubtotal } = splitTotalIntoTax(totalAmount);
            const totalQty = itemsResult.rows.reduce((sum, it) => sum + (Number(it.cantidad) || 1), 0);
            lines = itemsResult.rows.map((item) => {
                const qty = Number(item.cantidad) || 1;
                const lineShare = totalQty > 0 ? qty / totalQty : 1;
                const netAmount = roundMoney(canonicalSubtotal * lineShare);
                const netUnitPrice = qty > 0 ? roundMoney(netAmount / qty) : 0;
                return {
                    sku: item.producto_id ? String(item.producto_id) : `ITEM-${item.id}`,
                    description: item.producto_nombre || 'Servicio dental',
                    qty,
                    unitPrice: {
                        amount: netUnitPrice,
                        currency: 'PEN'
                    },
                    taxRate: IGV_RATE
                };
            });
        } else {
            lines = itemsResult.rows.map((item) => {
                const qty = Number(item.cantidad) || 1;
                const itemSubtotal = Number(item.subtotal) || 0;
                const fallbackUnitPrice = qty > 0 ? itemSubtotal / qty : 0;

                return {
                    sku: item.producto_id ? String(item.producto_id) : `ITEM-${item.id}`,
                    description: item.producto_nombre || 'Servicio dental',
                    qty,
                    unitPrice: {
                        amount: roundMoney(Number(item.precio_unitario) || fallbackUnitPrice),
                        currency: 'PEN'
                    },
                    taxRate: IGV_RATE
                };
            });

            totalAmount = roundMoney(lines.reduce((sum, line) => {
                const net = (Number(line.unitPrice?.amount) || 0) * (Number(line.qty) || 0);
                return sum + net + (net * (Number(line.taxRate) || 0));
            }, 0));
        }

        return {
            orderId: String(order.id),
            customerDocument,
            customerName: order.clinica_razon_social || order.paciente_nombre || 'CLIENTE VARIOS',
            status: mapOrderStatus(order.estado),
            paymentStatus: mapPaymentStatus({
                total: totalAmount,
                paidAmount: paymentsResult.rows[0]?.paid_amount
            }),
            customerAddress: {
                ubigeo: order.clinica_ubigeo || undefined,
                direccion: order.clinica_direccion || undefined
            },
            lines,
            total: {
                amount: totalAmount,
                currency: 'PEN'
            }
        };
    },
    resolveInvoiceSeries: async ({ customerDocument, serieHint, tipoComprobante } = {}) => {
        const issuer = await getActiveIssuer(pool);
        if (serieHint) {
            return {
                serie: String(serieHint).trim().toUpperCase(),
                tipoComprobante: inferTipoComprobante(serieHint)
            };
        }

        const normalizedDocument = normalizeDoc(customerDocument);
        const isFactura = tipoComprobante ? tipoComprobante === '01' : normalizedDocument.length === 11;
        return {
            serie: isFactura ? issuer.serieFactura : issuer.serieBoleta,
            tipoComprobante: isFactura ? '01' : '03'
        };
    },
    saveDraft: async (draft, options = {}) => {
        const resolved = await (async () => {
            if (options.tipoComprobante) {
                return { tipoComprobante: options.tipoComprobante, serie: draft.serie };
            }

            return {
                tipoComprobante: inferTipoComprobante(draft.serie),
                serie: draft.serie
            };
        })();

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const orderIds = [...new Set([Number(draft.orderId), ...(options.orderIds ?? [])])].sort((a, b) => a - b);
            for (const orderId of orderIds) {
                await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`billing_order_lock_${orderId}`]);
            }

            const intent = options.collectionIntent;
            if (intent) {
                const current = await inspectCollection(client, intent, { lock: true });
                if (!current || current.total !== draft.total.amount || current.accountId !== intent.cuenta_id) {
                    throw Object.assign(new Error('Cambió la caja o el saldo pendiente. Revise el cobro.'), { status: 409, code: 'COLLECTION_CHANGED' });
                }
            }
            // Check if active comprobante already exists for idempotency key or orderId
            const existing = await client.query(
                `SELECT c.*, COALESCE(ARRAY(
                    SELECT DISTINCT cp.pedido_id FROM nl_comprobante_pedidos cp WHERE cp.comprobante_id = c.id
                ), ARRAY[]::int[]) AS order_ids
                 FROM nl_comprobantes c
                 WHERE c.idempotency_key = $1 OR (
                    c.estado_sunat <> 'anulado' AND (c.pedido_id = ANY($2::int[]) OR EXISTS (
                        SELECT 1 FROM nl_comprobante_pedidos cp WHERE cp.comprobante_id = c.id AND cp.pedido_id = ANY($2::int[])
                    ))
                 )
                 ORDER BY c.created_at DESC`,
                [options.idempotencyKey || null, orderIds]
            );

            if (existing.rows.length > 0) {
                const [row] = existing.rows;
                const linkedOrderIds = new Set([Number(row.pedido_id), ...row.order_ids.map(Number)]);
                if (existing.rows.length > 1 || !options.idempotencyKey || row.idempotency_key !== options.idempotencyKey
                    || Number(row.pedido_id) !== Number(draft.orderId) || row.tipo_comprobante !== resolved.tipoComprobante
                    || linkedOrderIds.size !== orderIds.length || !orderIds.every((id) => linkedOrderIds.has(id))) {
                    throw Object.assign(new Error('Alguno de los pedidos ya tiene un comprobante. Revisa su estado antes de emitir.'), {
                        code: 'BILLING_ORDER_ALREADY_LINKED'
                    });
                }
                await client.query('COMMIT');
                return {
                    draftId: String(row.id),
                    correlativo: String(row.correlativo),
                    serie: row.serie,
                    tipoComprobante: row.tipo_comprobante,
                    reused: true,
                    alreadyIssued: hasFiscalAcceptance(row),
                    invoiceRecord: row
                };
            }

            const correlativoResult = await client.query(
                `INSERT INTO nl_correlativos (tipo_comprobante, serie, ultimo_correlativo)
                 VALUES ($1, $2, 1)
                 ON CONFLICT (tipo_comprobante, serie) DO UPDATE
                 SET ultimo_correlativo = nl_correlativos.ultimo_correlativo + 1,
                     updated_at = NOW()
                 RETURNING ultimo_correlativo`,
                [resolved.tipoComprobante, resolved.serie]
            );
            const correlativo = Number(correlativoResult.rows[0].ultimo_correlativo);
            const issueDate = draft.issueDateIso ? fiscalIssueDay(draft.issueDateIso) : null;
            const receptor = draft.receptor || null;
            const receptorDocumento = receptor?.documento ? String(receptor.documento) : null;
            const insertResult = await client.query(
            `INSERT INTO nl_comprobantes (
                pedido_id,
                tipo_comprobante,
                serie,
                correlativo,
                fecha_emision,
                total_gravada,
                total_igv,
                total_venta,
                estado_sunat,
                idempotency_key,
                receptor_tipo_doc,
                receptor_documento,
                receptor_razon_social,
                receptor_direccion,
                receptor_ubigeo,
                receptor_snapshot_at
            )
            VALUES (
                $1::integer,
                $2::varchar,
                $3::varchar,
                $4::integer,
                COALESCE($5::date, CURRENT_DATE),
                $6::numeric,
                $7::numeric,
                $8::numeric,
                'generado',
                $9::varchar,
                $10::varchar,
                $11::varchar,
                $12::varchar,
                $13::text,
                $14::varchar,
                $15::timestamptz
            )
            RETURNING id, correlativo`,
            [
                Number(draft.orderId),
                resolved.tipoComprobante,
                resolved.serie,
                correlativo,
                issueDate,
                Number(draft.subtotal?.amount) || 0,
                Number(draft.igv?.amount) || 0,
                Number(draft.total?.amount) || 0,
                options.idempotencyKey || null,
                receptor?.tipoDoc ? String(receptor.tipoDoc) : null,
                receptorDocumento,
                receptor?.razonSocial ? String(receptor.razonSocial) : null,
                receptor?.direccion ? String(receptor.direccion) : null,
                receptor?.ubigeo ? String(receptor.ubigeo) : null,
                receptorDocumento ? new Date() : null
            ]
            );
            await client.query(
                `INSERT INTO nl_comprobante_pedidos (comprobante_id, pedido_id)
                 SELECT $1, pedido_id FROM unnest($2::int[]) AS pedidos(pedido_id) ON CONFLICT DO NOTHING`,
                [insertResult.rows[0].id, orderIds]
            );
            if (intent) {
                await client.query(
                    `INSERT INTO nl_intentos_cobro_fiscal (comprobante_id, usuario_id, sesion_id, datos)
                     VALUES ($1, $2, $3, $4::jsonb)`,
                    [insertResult.rows[0].id, intent.actorId, intent.sessionId, JSON.stringify(intent)]
                );
            }
            await client.query('COMMIT');
            return {
                draftId: String(insertResult.rows[0].id),
                correlativo: String(insertResult.rows[0].correlativo)
            };
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    claimInvoiceDispatch: async (invoiceId) => {
        const result = await pool.query(
            `UPDATE nl_comprobantes SET sent_at = NOW()
             WHERE id = $1 AND sent_at IS NULL AND estado_sunat = 'generado'
               AND provider_error IS NULL AND external_id IS NULL AND xml_url IS NULL AND cdr_url IS NULL
             RETURNING id`,
            [Number(invoiceId)]
        );
        return result.rowCount === 1;
    },
    markInvoiceResult: async (invoiceId, result, { xmlBase64, cdrZipBase64, cdrConflict } = {}) => {
        const sunatState = mapInvoiceStatusToSunatState(result.invoiceStatus);

        await pool.query(
            `WITH updated AS (UPDATE nl_comprobantes
             SET estado_sunat = $1::text,
                 external_id = COALESCE($2, external_id),
                 provider_ticket = COALESCE($2, provider_ticket),
                 pdf_url = COALESCE($3, pdf_url),
                 xml_url = COALESCE($4, xml_url),
                 cdr_url = COALESCE($5, cdr_url),
                 hash_cpe = COALESCE($6, hash_cpe),
                 cdr_code = COALESCE($7, cdr_code),
                 cdr_description = COALESCE($8, cdr_description),
                 provider_error = CASE WHEN $12::boolean THEN '{"cdrConflict":true}'::jsonb
                                       WHEN provider_error->>'cdrConflict' = 'true' THEN provider_error END,
                 sent_at = CASE WHEN $1::text IN ('aceptado', 'rechazado') THEN COALESCE(sent_at, NOW()) ELSE sent_at END,
                 accepted_at = CASE WHEN $1::text = 'aceptado' THEN COALESCE(accepted_at, NOW()) ELSE accepted_at END,
                 rejected_at = CASE WHEN $1::text = 'rechazado' THEN COALESCE(rejected_at, NOW()) ELSE rejected_at END,
                 updated_at = NOW()
             WHERE id = $9 AND estado_sunat NOT IN ('anulado', 'registrado_sol')
               AND NOT (estado_sunat = 'aceptado' AND cdr_code IS NOT DISTINCT FROM '0' AND $1 <> 'aceptado')
               AND NOT (estado_sunat = 'rechazado' AND $1 = 'generado')
             RETURNING id)
             INSERT INTO nl_comprobante_archivos (comprobante_id, xml_base64, cdr_zip_base64)
             SELECT id, $10::text, $11::text FROM updated WHERE $10::text IS NOT NULL OR $11::text IS NOT NULL
             ON CONFLICT (comprobante_id) DO UPDATE SET
                xml_base64 = COALESCE(nl_comprobante_archivos.xml_base64, EXCLUDED.xml_base64),
                cdr_zip_base64 = COALESCE(nl_comprobante_archivos.cdr_zip_base64, EXCLUDED.cdr_zip_base64)`,
            [
                sunatState,
                result.sunatTicket || null,
                result.pdfUrl || null,
                result.xmlUrl || null,
                result.cdrUrl || null,
                result.hash || null,
                result.cdrCode || null,
                result.cdrDescription || null,
                Number(invoiceId),
                xmlBase64 || null,
                cdrZipBase64 || null,
                Boolean(cdrConflict)
            ]
        );
    },
    markInvoiceFailure: async (invoiceId, error) => {
        await pool.query(
            `UPDATE nl_comprobantes
             SET estado_sunat = 'error',
                 provider_error = $1::jsonb,
                 updated_at = NOW()
             WHERE id = $2 AND estado_sunat = 'generado'`,
            [JSON.stringify({ message: error?.message || 'Error enviando comprobante' }), Number(invoiceId)]
        );
    },
    getInvoiceFiscalContext: async (invoiceId) => {
        const result = await pool.query(
            `SELECT c.*, p.paciente_nombre,
                    cl.ruc AS cliente_ruc, cl.dni AS cliente_dni,
                    cl.razon_social AS cliente_razon_social,
                    cl.direccion AS cliente_direccion, cl.ubigeo AS cliente_ubigeo,
                    cl.tipo_doc AS cliente_tipo_doc,
                    COALESCE((SELECT SUM(n.monto) FROM nl_notas_credito n
                              WHERE n.comprobante_id = c.id AND n.estado_sunat IN ('generado','aceptado')), 0) AS monto_acreditado
             FROM nl_comprobantes c
             JOIN nl_pedidos p ON p.id = c.pedido_id
             LEFT JOIN nl_clinicas cl ON cl.id = p.clinica_id
             WHERE c.id = $1 LIMIT 1`,
            [Number(invoiceId)]
        );

        const row = result.rows[0] || null;
        if (!row) return null;

        // Prefer persisted receptor snapshot over live clinic JOIN when available
        if (row.receptor_documento) {
            return {
                ...row,
                cliente_ruc: row.receptor_tipo_doc === '6' ? row.receptor_documento : (row.cliente_ruc || null),
                cliente_dni: row.receptor_tipo_doc === '1' ? row.receptor_documento : (row.cliente_dni || null),
                cliente_razon_social: row.receptor_razon_social || row.cliente_razon_social,
                cliente_direccion: row.receptor_direccion || row.cliente_direccion,
                cliente_ubigeo: row.receptor_ubigeo || row.cliente_ubigeo,
                cliente_tipo_doc: row.receptor_tipo_doc || row.cliente_tipo_doc
            };
        }

        return row;
    },
    getCreditNoteByIdempotency: async (key) => {
        const result = await pool.query('SELECT * FROM nl_notas_credito WHERE idempotency_key=$1 LIMIT 1', [key]);
        return result.rows[0] || null;
    },
    saveCreditNoteDraft: async ({ invoiceId, serie, tipoDocRef, motivo, codMotivo, monto, igv, base, idempotencyKey }) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idempotencyKey]);
            const existing = await client.query('SELECT * FROM nl_notas_credito WHERE idempotency_key = $1 LIMIT 1', [idempotencyKey]);
            if (existing.rows.length) {
                await client.query('COMMIT');
                return { ...existing.rows[0], reused: true };
            }
            const correlativo = await reserveCorrelative(client, '07', serie);
            const inserted = await client.query(
                `INSERT INTO nl_notas_credito
                 (comprobante_id, serie, correlativo, tipo_doc_ref, motivo, cod_motivo,
                  monto, igv, base_imponible, estado_sunat, idempotency_key)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'generado',$10) RETURNING *`,
                [invoiceId, serie, correlativo, tipoDocRef, motivo, codMotivo, monto, igv, base, idempotencyKey]
            );
            await client.query('COMMIT');
            return inserted.rows[0];
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    markCreditNoteResult: async (noteId, result) => {
        await pool.query(
            `UPDATE nl_notas_credito SET estado_sunat=$1, hash_cpe=$2, cdr_code=$3,
             cdr_description=$4, provider_error=NULL, updated_at=NOW() WHERE id=$5`,
            [result.accepted ? 'aceptado' : 'rechazado', result.hash || null, result.code || null, result.description || null, noteId]
        );
    },
    markCreditNoteFailure: async (noteId, error) => {
        await pool.query(
            `UPDATE nl_notas_credito SET estado_sunat='error', provider_error=$1::jsonb, updated_at=NOW() WHERE id=$2`,
            [JSON.stringify({ message: error?.message || 'Error enviando nota' }), noteId]
        );
    },
    saveVoidingDraft: async ({ invoiceId, motivo, issueDate, idempotencyKey }) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idempotencyKey]);
            const existing = await client.query('SELECT * FROM nl_comunicaciones_baja WHERE idempotency_key=$1 LIMIT 1', [idempotencyKey]);
            if (existing.rows.length) {
                await client.query('COMMIT');
                return { ...existing.rows[0], reused: true };
            }
            const serieLote = `RA-${issueDate.replaceAll('-', '')}`;
            const correlativo = await reserveCorrelative(client, 'RA', serieLote);
            const inserted = await client.query(
                `INSERT INTO nl_comunicaciones_baja
                 (comprobante_id, correlativo, fecha_generacion, fecha_comunicacion, motivo, idempotency_key)
                 VALUES ($1,$2,$3::date,CURRENT_DATE,$4,$5) RETURNING *`,
                [invoiceId, correlativo, issueDate, motivo, idempotencyKey]
            );
            await client.query('COMMIT');
            return inserted.rows[0];
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    getVoidingByIdempotency: async (key) => {
        const result = await pool.query('SELECT * FROM nl_comunicaciones_baja WHERE idempotency_key=$1 LIMIT 1', [key]);
        return result.rows[0] || null;
    },
    markVoidingSent: async (voidingId, response) => {
        await pool.query(
            `UPDATE nl_comunicaciones_baja SET estado='pendiente', provider_ticket=$1,
             hash_cpe=$2, provider_error=NULL, updated_at=NOW() WHERE id=$3`,
            [response.ticket, response.hash || null, voidingId]
        );
    },
    getVoiding: async (voidingId) => {
        const result = await pool.query('SELECT * FROM nl_comunicaciones_baja WHERE id=$1 LIMIT 1', [voidingId]);
        return result.rows[0] || null;
    },
    markVoidingStatus: async (voiding, result) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(
                `UPDATE nl_comunicaciones_baja SET estado=$1, cdr_code=$2, cdr_description=$3, updated_at=NOW() WHERE id=$4`,
                [result.accepted ? 'aceptado' : result.final ? 'rechazado' : 'pendiente', result.code || null, result.description || null, voiding.id]
            );
            if (result.accepted) {
                await client.query(
                    `UPDATE nl_comprobantes SET estado_sunat='anulado', motivo_anulacion=$1, updated_at=NOW() WHERE id=$2`,
                    [voiding.motivo, voiding.comprobante_id]
                );
            }
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    listBoletasForSummary: async (summaryDate) => {
        const result = await pool.query(
            `SELECT c.*, COALESCE(cl.dni, cl.ruc, '00000000') AS cliente_documento,
                    COALESCE(cl.tipo_doc, '1') AS cliente_tipo_doc
             FROM nl_comprobantes c
             JOIN nl_pedidos p ON p.id=c.pedido_id
             LEFT JOIN nl_clinicas cl ON cl.id=p.clinica_id
             WHERE c.tipo_comprobante='03' AND c.fecha_emision=$1::date
               AND c.estado_sunat='aceptado'
               AND NOT EXISTS (
                 SELECT 1 FROM nl_resumen_diario_items i
                 JOIN nl_resumenes_diarios r ON r.id=i.resumen_id
                 WHERE i.comprobante_id=c.id AND r.estado IN ('generado','pendiente','aceptado')
               ) ORDER BY c.id`,
            [summaryDate]
        );
        return result.rows;
    },
    saveSummaryDraft: async ({ summaryDate, invoiceIds, idempotencyKey }) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idempotencyKey]);
            const existing = await client.query('SELECT * FROM nl_resumenes_diarios WHERE idempotency_key=$1 LIMIT 1', [idempotencyKey]);
            if (existing.rows.length) {
                await client.query('COMMIT');
                return { ...existing.rows[0], reused: true };
            }
            const serieLote = `RC-${summaryDate.replaceAll('-', '')}`;
            const correlativo = await reserveCorrelative(client, 'RC', serieLote);
            const inserted = await client.query(
                `INSERT INTO nl_resumenes_diarios (fecha_resumen, correlativo, idempotency_key)
                 VALUES ($1::date,$2,$3) RETURNING *`,
                [summaryDate, correlativo, idempotencyKey]
            );
            for (const invoiceId of invoiceIds) {
                await client.query(
                    `INSERT INTO nl_resumen_diario_items (resumen_id, comprobante_id, estado_envio) VALUES ($1,$2,'1')`,
                    [inserted.rows[0].id, invoiceId]
                );
            }
            await client.query('COMMIT');
            return inserted.rows[0];
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    getSummaryByIdempotency: async (key) => {
        const result = await pool.query('SELECT * FROM nl_resumenes_diarios WHERE idempotency_key=$1 LIMIT 1', [key]);
        return result.rows[0] || null;
    },
    markSummarySent: async (summaryId, response) => {
        await pool.query(
            `UPDATE nl_resumenes_diarios SET estado='pendiente', provider_ticket=$1,
             hash_cpe=$2, provider_error=NULL, updated_at=NOW() WHERE id=$3`,
            [response.ticket, response.hash || null, summaryId]
        );
    },
    getSummary: async (summaryId) => {
        const result = await pool.query('SELECT * FROM nl_resumenes_diarios WHERE id=$1 LIMIT 1', [summaryId]);
        return result.rows[0] || null;
    },
    markSummaryStatus: async (summaryId, result) => {
        await pool.query(
            `UPDATE nl_resumenes_diarios SET estado=$1, cdr_code=$2, cdr_description=$3, updated_at=NOW() WHERE id=$4`,
            [result.accepted ? 'aceptado' : result.final ? 'rechazado' : 'pendiente', result.code || null, result.description || null, summaryId]
        );
    },
    getIssuerConfig: async () => getActiveIssuer(pool),
    getInvoiceProviderReference: async (invoiceId) => {
        const result = await pool.query(
            `SELECT c.id, tipo_comprobante, serie, correlativo, estado_sunat, external_id, pdf_url, xml_url, cdr_url,
                    receptor_documento, (provider_error->>'cdrConflict' = 'true'
                        OR (tipo_comprobante = '01' AND a.cdr_zip_base64 IS NOT NULL
                            AND (cdr_code <> '0' OR provider_error IS NOT NULL OR rejected_at IS NOT NULL))) AS cdr_conflict,
                    CASE WHEN sent_at IS NOT NULL AND estado_sunat IN ('generado','error')
                              AND (cdr_code IS NULL OR cdr_code = '0') AND provider_error IS NULL
                              AND receptor_tipo_doc = '6' AND rejected_at IS NULL
                         THEN a.cdr_zip_base64 END AS archive
             FROM nl_comprobantes c
             LEFT JOIN nl_comprobante_archivos a ON a.comprobante_id = c.id
             WHERE c.id = $1
             LIMIT 1`,
            [Number(invoiceId)]
        );

        if (result.rows.length === 0) {
            return null;
        }

        const row = result.rows[0];
        return {
            invoiceId: String(row.id),
            archive: row.archive,
            cdrConflict: row.cdr_conflict,
            recipientRuc: row.receptor_documento,
            ticket: row.external_id,
            tipoComprobante: row.tipo_comprobante,
            serie: row.serie,
            correlativo: String(row.correlativo),
            externalOrDemo: row.estado_sunat === 'registrado_sol' || hasDemoInvoiceEvidence(row)
        };
    }
});

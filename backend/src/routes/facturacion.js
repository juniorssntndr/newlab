import { hasFiscalAcceptance } from '../infrastructure/apisperu/fiscalInvoicePolicy.js';
import { Router } from 'express';
import { authenticateToken, forbidRole } from '../middleware/auth.js';
import {
    emitirComprobanteSunat,
    anularComprobante,
    emitirNotaCredito,
    consultarEstadoSunat,
} from '../services/apisperu.js';
import {
    clientToOverridePayload,
    upsertIdentityOverride,
} from '../infrastructure/identity/identityLocalStore.js';
import { writeAuditEvent } from '../services/audit.js';
import { apisperuIdentityAdapter } from '../infrastructure/identity/apisperuIdentityAdapter.js';
import { BillingServiceError, buildInvoiceSnapshot } from '../modules/billing/application/services/billingService.js';
import { makeBillingPgRepository } from '../modules/billing/infrastructure/repositories/billingPgRepository.js';
import { findCollectibleInvoice } from '../modules/billing/infrastructure/repositories/collectibleInvoice.js';
import { inspectCollection, parseCollectionIntent } from '../modules/billing/infrastructure/repositories/collectionIntent.js';
import { FiscalRucError, verifyFiscalRuc } from '../modules/identity/fiscalRucVerification.js';


const defaultFacturacionDeps = {
    emitirComprobanteSunat,
    anularComprobante,
    emitirNotaCredito,
    consultarEstadoSunat,
    lookupRuc: (ruc) => apisperuIdentityAdapter.lookupRuc(ruc)
};

let facturacionDeps = { ...defaultFacturacionDeps };

export const __setFacturacionDepsForTesting = (overrides = {}) => {
    facturacionDeps = {
        ...facturacionDeps,
        ...overrides
    };
};

export const __resetFacturacionDepsForTesting = () => {
    facturacionDeps = { ...defaultFacturacionDeps };
};

const router = Router();
router.use(authenticateToken);
router.use(forbidRole('visitador'));

const getBillingModule = (req) => req.app.locals?.modules?.billing;
const isLegacyBillingMode = (req) => getBillingModule(req)?.billingAclMode !== 'new-acl';

// ─── Helper: Billing roles (Admin, Tecnico, Operador) ─────────────────────────
function requireTecnico(req, res) {
    if (!['admin', 'tecnico', 'operador'].includes(req.user.tipo)) {
        res.status(403).json({ error: 'No tienes permisos para esta operación de facturación.' });
        return false;
    }
    return true;
}

function requireAdminOrTecnico(req, res) {
    if (req.user.tipo !== 'admin' && req.user.tipo !== 'tecnico') {
        res.status(403).json({ error: 'Operación restringida a administradores o técnicos.' });
        return false;
    }
    return true;
}

// ─── Guard: validate clinica access for clients ───────────────────────────────
async function guardClinicaAccess(pool, pedidoId, user, res) {
    if (user.tipo === 'cliente') {
        const { rows } = await pool.query('SELECT clinica_id FROM nl_pedidos WHERE id = $1', [pedidoId]);
        if (rows.length === 0 || Number(rows[0].clinica_id) !== Number(user.clinica_id)) {
            res.status(403).json({ error: 'Acceso denegado a este pedido.' });
            return false;
        }
    }
    return true;
}

router.post('/sol/registrar', async (req, res, next) => {
    if (req.user.tipo !== 'admin') return res.status(403).json({ error: 'Solo administración puede registrar facturas emitidas en SOL.' });
    const { movimientoId, correlativo, fechaEmision, total, receptor } = req.body ?? {};
    const cents = Math.round(Number(total) * 100);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(fechaEmision ?? '') ? new Date(`${fechaEmision}T00:00:00Z`) : null;
    if (!/^\d{1,10}$/.test(movimientoId ?? '') || Number(movimientoId) < 1
        || !/^\d{1,8}$/.test(correlativo ?? '') || Number(correlativo) < 1
        || !date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== fechaEmision
        || !Number.isSafeInteger(cents) || cents < 1
        || !/^\d{11}$/.test(receptor?.numDoc ?? '') || typeof receptor?.rznSocial !== 'string'
        || !receptor.rznSocial.trim() || receptor.rznSocial.trim().length > 220) {
        return res.status(400).json({ error: 'Completa cobro, folio E001, fecha, total y datos del receptor tal como figuran en la factura SOL.' });
    }
    try {
        const invoice = await makeBillingPgRepository({ pool: req.app.locals.pool }).registerSolInvoice({
            movementId: Number(movimientoId),
            correlativo: Number(correlativo),
            issueDate: fechaEmision,
            cents,
            recipient: { ...receptor, rznSocial: receptor.rznSocial.trim() }
        });
        await writeAuditEvent(req, {
            entidad: 'comprobante',
            entidadId: invoice.id,
            accion: 'comprobante_sol_vinculado',
            descripcion: `Factura SOL E001-${invoice.correlativo} vinculada al cobro ${movimientoId}`
        });
        return res.json(invoice);
    } catch (err) {
        next(err);
    }
});

// ─── POST /:pedidoId/emitir ───────────────────────────────────────────────────
const handleFiscalSubmission = (previewOnly) => async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        let { tipoComprobante, billingData } = req.body;
        if (!['01', '03'].includes(tipoComprobante)) {
            return res.status(400).json({ error: 'Tipo de comprobante inválido. Use 01 (Factura) o 03 (Boleta).' });
        }
        const pool = req.app.locals.pool;
        const primaryOrderId = Number(req.params.pedidoId);
        const requestedOrderIds = req.body?.orderIds ?? [];
        if (!Array.isArray(requestedOrderIds) || ![primaryOrderId, ...requestedOrderIds.map(Number)].every((id) => Number.isSafeInteger(id) && id > 0)) {
            return res.status(400).json({ error: 'Los pedidos del comprobante no son válidos.' });
        }
        const orderIdsToCheck = [...new Set([primaryOrderId, ...requestedOrderIds.map(Number)])];
        const { previewRevision } = req.body;
        let { idempotencyKey } = req.body;
        if (!previewOnly && previewRevision != null) {
            if (!/^[a-f0-9]{64}$/.test(previewRevision) || !/^[a-f0-9-]{36}$/i.test(idempotencyKey)) {
                return res.status(400).json({ code: 'BILLING_PREVIEW_INVALID', error: 'Vuelve a revisar el comprobante antes de emitir.' });
            }
            idempotencyKey = `${idempotencyKey}:${previewRevision}`;
            // A lost response must not turn an already dispatched invoice into a fresh submission.
            const { rows: [existing] } = await pool.query(
                `SELECT c.* FROM nl_comprobantes c
                 WHERE c.idempotency_key = $1 AND c.pedido_id = $2 AND c.tipo_comprobante = $3
                   AND c.sent_at IS NOT NULL
                   AND ARRAY(SELECT cp.pedido_id FROM nl_comprobante_pedidos cp
                             WHERE cp.comprobante_id = c.id ORDER BY cp.pedido_id) = $4::integer[]`,
                [idempotencyKey, primaryOrderId, tipoComprobante, [...orderIdsToCheck].sort((a, b) => a - b)]
            );
            if (existing?.estado_sunat === 'rechazado') {
                return res.status(422).json({ error: existing.cdr_description || 'SUNAT rechazó el comprobante.', invoiceId: existing.id });
            }
            if (existing) {
                const accepted = hasFiscalAcceptance(existing);
                return res.status(accepted ? 200 : 202).json({ ...existing, aceptacion_fiscal_confirmada: accepted });
            }
        }

        let collectionIntent;
        if (req.body.collectionIntent != null) {
            collectionIntent = parseCollectionIntent(req.body.collectionIntent, req.user, orderIdsToCheck);
            if (!collectionIntent || (!previewOnly && !previewRevision)) {
                return res.status(400).json({ error: 'Revise los datos del cobro y la sesión de caja.' });
            }
            const current = await inspectCollection(pool, collectionIntent);
            if (!current) return res.status(409).json({ error: 'Revise la sesión, el saldo completo por pedido y si hay adelantos ya facturados.' });
            collectionIntent.cuenta_id = current.accountId;
            billingData = { ...billingData, mtoImpVenta: current.total };
        }
        let verifiedRecipient;
        if (tipoComprobante === '01') {
            let client = billingData?.client;
            if (!billingData) {
                const { rows } = await pool.query(
                    `SELECT c.ruc AS "numDoc", c.razon_social AS "rznSocial"
                     FROM nl_pedidos p JOIN nl_clinicas c ON c.id = p.clinica_id WHERE p.id = $1`,
                    [req.params.pedidoId]
                );
                if (!rows[0]) return res.status(404).json({ error: 'Pedido no encontrado.' });
                client = rows[0];
            }
            try {
                verifiedRecipient = await verifyFiscalRuc(client, facturacionDeps.lookupRuc);
            } catch (error) {
                if (!(error instanceof FiscalRucError)) throw error;
                return res.status(error.status).json({ error: error.message, code: 'FISCAL_RUC_VERIFICATION_FAILED' });
            }
            if (billingData) billingData = { ...billingData, client: verifiedRecipient };
        }

        const sendPreview = async preview => {
            if (!collectionIntent && req.body.forCollection !== true) return res.json(preview);
            const existingInvoice = await findCollectibleInvoice(pool, {
                orderIds: orderIdsToCheck, recipient: preview.receptorDoc, total: preview.total, type: tipoComprobante
            });
            if (!existingInvoice && collectionIntent) {
                const { rows: [linked] } = await pool.query(
                    `SELECT c.serie, c.correlativo FROM nl_comprobantes c
                     WHERE c.estado_sunat <> 'anulado' AND (c.pedido_id = ANY($1::integer[]) OR EXISTS (
                        SELECT 1 FROM nl_comprobante_pedidos cp
                        WHERE cp.comprobante_id = c.id AND cp.pedido_id = ANY($1::integer[])))
                     ORDER BY c.id DESC LIMIT 1`, [orderIdsToCheck]
                );
                if (linked) return res.status(409).json({
                    error: `Ya existe el comprobante ${linked.serie}-${linked.correlativo}. Revise su estado y el cobro en Caja antes de continuar.`
                });
            }
            return res.json({ ...preview, existingInvoice, accountId: collectionIntent?.cuenta_id,
                collectedToday: collectionIntent?.totalCobrado });
        };
        let comprobante;
        if (isLegacyBillingMode(req)) {
            comprobante = await facturacionDeps.emitirComprobanteSunat(pool, req.params.pedidoId, tipoComprobante, billingData, verifiedRecipient, {
                orderIds: orderIdsToCheck, idempotencyKey, previewOnly, previewRevision, collectionIntent
            });
            if (previewOnly) return await sendPreview(comprobante);
        } else {
            const billingModule = getBillingModule(req);
            if (!billingModule?.billingController || !billingModule?.billingRepository) {
                const error = new Error('Modulo de facturacion no disponible');
                error.status = 503;
                throw error;
            }

            const snapshots = await Promise.all(orderIdsToCheck.map((id) => billingModule.billingRepository.getOrderSnapshot(String(id))));
            if (snapshots.some((snapshot) => !snapshot)) {
                return res.status(404).json({ error: 'Alguno de los pedidos no existe.' });
            }
            const snapshot = buildInvoiceSnapshot({ snapshots, billingData });
            if (verifiedRecipient) {
                snapshot.customerDocument = verifiedRecipient.numDoc;
                snapshot.customerName = verifiedRecipient.rznSocial;
                snapshot.customerAddress = verifiedRecipient.address;
            }
            if (previewOnly) {
                return await sendPreview(await billingModule.billingService.createInvoice(snapshot, {
                    tipoComprobante, orderIds: orderIdsToCheck, previewOnly, collectionIntent
                }));
            }

            const result = await billingModule.billingController.createInvoice.execute(
                {
                    requestId: req.requestId,
                    actorId: String(req.user?.id || req.user?.email || 'unknown')
                },
                {
                    params: { pedidoId: req.params.pedidoId },
                    body: {
                        snapshot,
                        tipoComprobante,
                        idempotencyKey,
                        collectionIntent,
                        previewRevision,
                        orderIds: orderIdsToCheck
                    }
                }
            );

            if (!result.ok) {
                return res.status(result.status).json({
                    error: result.errorMessage,
                    code: result.errorCode,
                    cdr_code: result.errorCode,
                    cdr_description: result.errorMessage,
                    details: result.details,
                    requestId: req.requestId || null
                });
            }

            if (result.data.invoiceStatus === 'REJECTED') {
                return res.status(422).json({
                    error: result.data.cdrDescription || 'SUNAT rechazó el comprobante.',
                    code: result.data.cdrCode || 'SUNAT_REJECTED',
                    cdr_code: result.data.cdrCode || null,
                    cdr_description: result.data.cdrDescription || null,
                    invoiceId: result.data.invoiceId,
                    requestId: req.requestId || null
                });
            }

            const persisted = await pool.query('SELECT * FROM nl_comprobantes WHERE id = $1 LIMIT 1', [result.data.invoiceId]);
            comprobante = persisted.rows[0] || result.data;
        }

        if (comprobante?.estado_sunat === 'rechazado') {
            return res.status(422).json({
                error: comprobante.cdr_description || 'SUNAT rechazó el comprobante.',
                cdr_code: comprobante.cdr_code,
                invoiceId: comprobante.id
            });
        }

        // Persistir receptor local solo si no constaba en RENIEC/SUNAT
        try {
            const client = billingData?.client;
            if (client?.numDoc && client?.rznSocial && client?.notInReniec) {
                await upsertIdentityOverride(pool, clientToOverridePayload(client, {
                    notInReniec: true,
                    source: 'billing',
                    createdBy: req.user?.id || null,
                }));
            }
        } catch (persistErr) {
            console.warn('[facturacion] identity override persist skipped:', persistErr.message);
        }

        if (comprobante?.id) {
            await writeAuditEvent(req, {
                entidad: 'comprobante',
                entidadId: comprobante.id,
                accion: hasFiscalAcceptance(comprobante) ? 'comprobante_emitido' : 'comprobante_pendiente',
                descripcion: `Comprobante ${comprobante.serie || ''}-${comprobante.numero || ''} registrado para pedido(s) ${orderIdsToCheck.join(', ')}`,
                metadata: {
                    tipo_comprobante: tipoComprobante,
                    serie: comprobante.serie,
                    numero: comprobante.numero,
                    total: comprobante.total,
                    pedidos_ids: orderIdsToCheck,
                    cliente_doc: billingData?.client?.numDoc || null,
                    cliente_nombre: billingData?.client?.rznSocial || null
                }
            });
        }

        res.status(hasFiscalAcceptance(comprobante) ? 200 : 202).json({
            ...comprobante,
            aceptacion_fiscal_confirmada: hasFiscalAcceptance(comprobante)
        });
    } catch (err) {
        if (err instanceof BillingServiceError) {
            return res.status(err.status).json({ error: err.message, code: err.code });
        }
        console.error('[facturacion] emitir error:', err.message);
        next(err);
    }
};
router.post('/:pedidoId/emitir', handleFiscalSubmission(false));
router.post('/:pedidoId/previsualizar', handleFiscalSubmission(true));

// ─── POST /:comprobanteId/anular ──────────────────────────────────────────────
router.post('/:comprobanteId/anular', async (req, res, next) => {
    try {
        if (!requireAdminOrTecnico(req, res)) return;
        const { motivo } = req.body;
        if (!motivo || motivo.trim().length < 5) {
            return res.status(400).json({ error: 'El motivo de anulación es obligatorio (mín. 5 caracteres).' });
        }
        const pool = req.app.locals.pool;
        if (!isLegacyBillingMode(req)) {
            const result = await getBillingModule(req).billingPhase2Service.requestVoiding(req.params.comprobanteId, {
                motivo: motivo.trim(), idempotencyKey: req.body.idempotencyKey
            });
            await writeAuditEvent(req, {
                entidad: 'comprobante',
                entidadId: req.params.comprobanteId,
                accion: 'comprobante_anulacion_solicitada',
                descripcion: `Solicitud de baja para comprobante ${req.params.comprobanteId}`,
                metadata: { motivo: motivo.trim() }
            });
            return res.status(202).json({ ok: true, baja: result });
        }
        const result = await facturacionDeps.anularComprobante(pool, req.params.comprobanteId, motivo.trim());
        await writeAuditEvent(req, {
            entidad: 'comprobante',
            entidadId: req.params.comprobanteId,
            accion: 'comprobante_anulado',
            descripcion: `Comprobante ${req.params.comprobanteId} anulado`,
            metadata: { motivo: motivo.trim() }
        });
        res.json({ ok: true, comprobante: result });
    } catch (err) {
        console.error('[facturacion] anular error:', err.message);
        next(err);
    }
});

// ─── POST /:comprobanteId/nota-credito ────────────────────────────────────────
router.post('/:comprobanteId/nota-credito', async (req, res, next) => {
    try {
        if (!requireAdminOrTecnico(req, res)) return;
        const { motivo, monto, detalles } = req.body;
        if (!motivo || motivo.trim().length < 5) {
            return res.status(400).json({ error: 'El motivo de la nota de crédito es obligatorio (mín. 5 caracteres).' });
        }
        if (!monto || isNaN(parseFloat(monto)) || parseFloat(monto) <= 0) {
            return res.status(400).json({ error: 'El monto de la nota de crédito debe ser mayor a 0.' });
        }
        const pool = req.app.locals.pool;
        if (!isLegacyBillingMode(req)) {
            const result = await getBillingModule(req).billingPhase2Service.createCreditNote(req.params.comprobanteId, {
                motivo: motivo.trim(), monto, detalles, codMotivo: req.body.codMotivo,
                idempotencyKey: req.body.idempotencyKey
            });
            await writeAuditEvent(req, {
                entidad: 'comprobante',
                entidadId: req.params.comprobanteId,
                accion: 'nota_credito_emitida',
                descripcion: `Nota de crédito para comprobante ${req.params.comprobanteId}`,
                metadata: {
                    motivo: motivo.trim(),
                    monto: parseFloat(monto),
                    codMotivo: req.body.codMotivo || null,
                    status: result.status
                }
            });
            return res.status(result.status === 'aceptado' ? 201 : 422).json({ ok: result.status === 'aceptado', notaCredito: result });
        }
        const result = await facturacionDeps.emitirNotaCredito(pool, req.params.comprobanteId, { motivo: motivo.trim(), monto, detalles });
        await writeAuditEvent(req, {
            entidad: 'comprobante',
            entidadId: req.params.comprobanteId,
            accion: 'nota_credito_emitida',
            descripcion: `Nota de crédito para comprobante ${req.params.comprobanteId}`,
            metadata: {
                motivo: motivo.trim(),
                monto: parseFloat(monto)
            }
        });
        res.json({ ok: true, notaCredito: result });
    } catch (err) {
        console.error('[facturacion] nota-credito error:', err.message);
        next(err);
    }
});


router.get('/bajas/:bajaId/status', async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        const service = getBillingModule(req)?.billingPhase2Service;
        if (!service) return res.status(503).json({ error: 'Módulo de facturación no disponible.' });
        res.json(await service.syncVoidingStatus(req.params.bajaId));
    } catch (error) {
        next(error);
    }
});

router.post('/resumenes-diarios', async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        const service = getBillingModule(req)?.billingPhase2Service;
        if (!service) return res.status(503).json({ error: 'Módulo de facturación no disponible.' });
        const result = await service.createDailySummary(req.body || {});
        res.status(202).json(result);
    } catch (error) {
        next(error);
    }
});

router.get('/resumenes-diarios/:resumenId/status', async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        const service = getBillingModule(req)?.billingPhase2Service;
        if (!service) return res.status(503).json({ error: 'Módulo de facturación no disponible.' });
        res.json(await service.syncSummaryStatus(req.params.resumenId));
    } catch (error) {
        next(error);
    }
});

// ─── GET /empresa ─────────────────────────────────────────────────────────────
router.get('/empresa', async (req, res, next) => {
    try {
        const pool = req.app.locals.pool;
        const { rows } = await pool.query(`
            SELECT 
                id, ruc, razon_social, nombre_comercial, direccion_fiscal, ubigeo,
                entorno, serie_factura, serie_boleta, activo,
                CASE WHEN token_apisperu IS NOT NULL AND length(trim(token_apisperu)) > 10 THEN true ELSE false END AS has_token
            FROM nl_empresas
            WHERE activo = true
            ORDER BY id ASC
            LIMIT 1
        `);

        if (rows.length === 0) {
            return res.status(404).json({ error: 'Empresa emisora no configurada.' });
        }

        res.json({ data: rows[0] });
    } catch (error) {
        next(error);
    }
});

// ─── GET /comprobantes/:id/print ─────────────────────────────────────────────
router.get('/comprobantes/:id/print', async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        const pool = req.app.locals.pool;
        const { id } = req.params;

        const { rows } = await pool.query(`
            SELECT
                c.id, c.tipo_comprobante, c.serie, c.correlativo, c.fecha_emision::text AS fecha_emision,
                c.total_gravada, c.total_igv, c.total_venta,
                c.estado_sunat, c.hash_cpe, c.cdr_code, c.cdr_description, c.external_id,
                c.pdf_url, c.xml_url, c.cdr_url,
                c.receptor_tipo_doc, c.receptor_documento, c.receptor_razon_social,
                c.receptor_direccion, c.receptor_ubigeo,
                c.pedido_id,
                p.id AS p_id, p.paciente_nombre,
                p.clinica_id,
                cl.ruc AS cl_ruc, cl.dni AS cl_dni,
                cl.razon_social AS cl_razon_social,
                cl.direccion AS cl_direccion,
                e.ruc AS e_ruc, e.razon_social AS e_razon_social,
                e.nombre_comercial AS e_nombre_comercial,
                e.direccion_fiscal AS e_direccion_fiscal,
                e.ubigeo AS e_ubigeo,
                e.entorno AS e_entorno
            FROM nl_comprobantes c
            JOIN nl_pedidos p ON p.id = c.pedido_id
            LEFT JOIN nl_clinicas cl ON cl.id = p.clinica_id
            LEFT JOIN nl_empresas e ON e.activo = true
            WHERE c.id = $1
            LIMIT 1
        `, [id]);

        if (rows.length === 0) {
            return res.status(404).json({ error: 'Comprobante no encontrado.' });
        }

        const row = rows[0];

        if (req.user.tipo === 'cliente') {
            if (!req.user.clinica_id || Number(row.clinica_id) !== Number(req.user.clinica_id)) {
                return res.status(403).json({ error: 'Acceso denegado a este comprobante.' });
            }
        }

        const receptor_documento = row.receptor_documento || row.cl_ruc || row.cl_dni || '';
        const receptor_razon_social = row.receptor_razon_social || row.cl_razon_social || '';
        const receptor_direccion = row.receptor_direccion || row.cl_direccion || '';
        const receptor_tipo_doc = row.receptor_tipo_doc || (receptor_documento.length === 11 ? '6' : '1');

        let { rows: itemRows } = await pool.query(`
            SELECT
                COALESCE(NULLIF(TRIM(pr.nombre), ''), NULLIF(TRIM(pi.material), ''), 'Servicio dental') AS descripcion,
                pi.cantidad,
                pi.precio_unitario,
                pi.subtotal,
                p.codigo AS pedido_codigo,
                p.paciente_nombre
            FROM nl_comprobante_pedidos cp
            JOIN nl_pedido_items pi ON pi.pedido_id = cp.pedido_id
            JOIN nl_pedidos p ON p.id = cp.pedido_id
            LEFT JOIN nl_productos pr ON pr.id = pi.producto_id
            WHERE cp.comprobante_id = $1
            ORDER BY cp.pedido_id, pi.id
        `, [id]);

        if (itemRows.length === 0) {
            const fallback = await pool.query(`
                SELECT
                    COALESCE(NULLIF(TRIM(pr.nombre), ''), NULLIF(TRIM(pi.material), ''), 'Servicio dental') AS descripcion,
                    pi.cantidad,
                    pi.precio_unitario,
                    pi.subtotal
                FROM nl_pedido_items pi
                LEFT JOIN nl_productos pr ON pr.id = pi.producto_id
                WHERE pi.pedido_id = $1
                ORDER BY pi.id
            `, [row.pedido_id]);
            itemRows = fallback.rows;
        }

        const isDemoUrl = (url) => {
            if (!url) return false;
            return url.includes('/demo/') || url.includes('demo.apisperu') || url.includes('apisperu.com/demo');
        };

        const isDemoAsset = isDemoUrl(row.pdf_url) || isDemoUrl(row.xml_url) || isDemoUrl(row.cdr_url);

        res.json({
            comprobante: {
                id: row.id,
                tipo_comprobante: row.tipo_comprobante,
                serie: row.serie,
                correlativo: row.correlativo,
                fecha_emision: row.fecha_emision,
                total_gravada: row.total_gravada,
                total_igv: row.total_igv,
                total_venta: row.total_venta,
                estado_sunat: row.estado_sunat,
                aceptacion_fiscal_confirmada: hasFiscalAcceptance(row),
                hash_cpe: row.hash_cpe,
                cdr_code: row.cdr_code,
                cdr_description: row.cdr_description,
                pdf_url: row.pdf_url,
                xml_url: row.xml_url,
                cdr_url: row.cdr_url,
                receptor_tipo_doc,
                receptor_documento,
                receptor_razon_social,
                receptor_direccion,
                receptor_ubigeo: row.receptor_ubigeo || '',
            },
            emisor: {
                ruc: row.e_ruc || '20616033973',
                razon_social: row.e_razon_social || 'AFINIX DENTAL LAB S.A.C.',
                nombre_comercial: row.e_nombre_comercial || 'AFINIX Dental Lab',
                direccion_fiscal: row.e_direccion_fiscal || 'Calle Piura 316, Mariano Melgar, Arequipa',
                ubigeo: row.e_ubigeo || '040109',
                entorno: row.e_entorno || 'demo',
            },
            pedido: {
                id: row.p_id,
                paciente_nombre: row.paciente_nombre,
            },
            lineas: itemRows.map(item => ({
                descripcion: item.descripcion,
                cantidad: Number(item.cantidad),
                precio_unitario: Number(item.precio_unitario),
                subtotal: Number(item.subtotal),
            })),
            assets: {
                pdfIsExternal: !!row.pdf_url,
                xmlIsExternal: !!row.xml_url,
                cdrIsExternal: !!row.cdr_url,
                isDemoAsset,
            },
        });
    } catch (err) {
        console.error('[facturacion] print error:', err.message);
        next(err);
    }
});

router.get('/comprobantes/:id/archivos/:tipo', async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        const { tipo, id } = req.params;
        if (!['xml', 'cdr'].includes(tipo) || !/^\d+$/.test(id)) {
            return res.status(400).json({ error: 'Archivo fiscal inválido.' });
        }
        const { rows } = await req.app.locals.pool.query(
            `SELECT c.serie, c.correlativo,
                    CASE WHEN $2 = 'xml' THEN a.xml_base64 ELSE a.cdr_zip_base64 END AS base64
             FROM nl_comprobante_archivos a
             JOIN nl_comprobantes c ON c.id = a.comprobante_id
             WHERE c.id = $1`,
            [id, tipo]
        );
        const archivo = rows[0];
        if (!archivo?.base64) return res.status(404).json({ error: 'El archivo fiscal todavía no está disponible.' });
        const filename = `${tipo === 'cdr' ? 'R-' : ''}${archivo.serie}-${archivo.correlativo}.${tipo === 'cdr' ? 'zip' : 'xml'}`;
        res.set('Cache-Control', 'no-store').json({ filename, base64: archivo.base64 });
    } catch (err) {
        next(err);
    }
});

// ─── GET /:comprobanteId/status ───────────────────────────────────────────────
router.get('/:comprobanteId/status', async (req, res, next) => {
    try {
        const pool = req.app.locals.pool;

        if (req.user?.tipo === 'cliente') {
            const check = await pool.query(
                `SELECT p.clinica_id 
                 FROM nl_comprobantes c 
                 LEFT JOIN nl_pedidos p ON c.pedido_id = p.id 
                 WHERE c.id = $1`,
                [req.params.comprobanteId]
            );
            if (check.rows.length === 0 || Number(check.rows[0].clinica_id) !== Number(req.user.clinica_id)) {
                return res.status(403).json({ error: 'Acceso denegado a este comprobante.' });
            }
        }

        let result;

        if (isLegacyBillingMode(req)) {
            result = await facturacionDeps.consultarEstadoSunat(pool, req.params.comprobanteId);
        } else {
            const billingModule = getBillingModule(req);
            if (!billingModule?.billingController) {
                const error = new Error('Modulo de facturacion no disponible');
                error.status = 503;
                throw error;
            }

            const syncResult = await billingModule.billingController.syncInvoiceStatus.execute(
                {
                    requestId: req.requestId,
                    actorId: String(req.user?.id || req.user?.email || 'unknown')
                },
                {
                    params: { comprobanteId: req.params.comprobanteId }
                }
            );

            if (!syncResult.ok) {
                return res.status(syncResult.status).json({ error: syncResult.errorMessage, code: syncResult.errorCode });
            }

            result = {
                comprobanteId: req.params.comprobanteId,
                invoiceStatus: syncResult.data.invoiceStatus,
                sunatTicket: syncResult.data.sunatTicket,
                pdfUrl: syncResult.data.pdfUrl,
                xmlUrl: syncResult.data.xmlUrl
            };
        }

        res.json(result);
    } catch (err) {
        next(err);
    }
});

// ─── POST /:comprobanteId/sincronizar ─────────────────────────────────────────
router.post('/:comprobanteId/sincronizar', async (req, res, next) => {
    try {
        if (!requireTecnico(req, res)) return;
        const pool = req.app.locals.pool;
        const billingModule = getBillingModule(req);
        const { syncOrRetryComprobante } = await import('../modules/billing/application/services/billingPassiveWorker.js');
        const result = await syncOrRetryComprobante({
            pool,
            billingModule,
            comprobanteId: req.params.comprobanteId
        });
        res.json(result);
    } catch (err) {
        next(err);
    }
});

// ─── GET /:pedidoId — Comprobantes de un pedido ───────────────────────────────
router.get('/:pedidoId', async (req, res, next) => {
    try {
        const pool = req.app.locals.pool;
        if (!(await guardClinicaAccess(pool, req.params.pedidoId, req.user, res))) return;

        const { rows } = await pool.query(`
            SELECT c.*,
                   json_agg(nc.*) FILTER (WHERE nc.id IS NOT NULL) AS notas_credito
            FROM nl_comprobantes c
            LEFT JOIN nl_notas_credito nc ON nc.comprobante_id = c.id
            WHERE c.pedido_id = $1
            GROUP BY c.id
            ORDER BY c.created_at DESC
        `, [req.params.pedidoId]);
        res.json(rows);
    } catch (err) {
        next(err);
    }
});

// ─── GET / — Historial global paginado con filtros ────────────────────────────
router.get('/', async (req, res, next) => {
    try {
        const pool = req.app.locals.pool;
        const {
            page = 1,
            limit = 20,
            tipo,
            estado,
            clinica_id,
            desde,
            hasta,
            serie,
            correlativo,
            q, // search by serie-correlativo or paciente
        } = req.query;

        const offset = (Math.max(1, parseInt(page)) - 1) * Math.min(100, parseInt(limit));
        const params = [];
        const conditions = [];

        if (req.user.tipo === 'cliente') {
            params.push(req.user.clinica_id);
            conditions.push(`p.clinica_id = $${params.length}`);
        } else if (clinica_id) {
            params.push(clinica_id);
            conditions.push(`p.clinica_id = $${params.length}`);
        }

        if (tipo) {
            params.push(tipo);
            conditions.push(`c.tipo_comprobante = $${params.length}`);
        }
        if (estado) {
            params.push(estado);
            conditions.push(`c.estado_sunat = $${params.length}`);
        }
        if (desde) {
            params.push(desde);
            conditions.push(`c.fecha_emision >= $${params.length}`);
        }
        if (hasta) {
            params.push(hasta);
            conditions.push(`c.fecha_emision <= $${params.length}`);
        }
        if (serie != null || correlativo != null) {
            if (!/^(?:[FB][A-Z0-9]{3}|E001)$/.test(serie ?? '') || !/^\d{1,8}$/.test(correlativo ?? '') || Number(correlativo) < 1) {
                return res.status(400).json({ error: 'Serie o correlativo inválido.' });
            }
            params.push(serie, Number(correlativo));
            conditions.push(`c.serie = $${params.length - 1} AND c.correlativo = $${params.length}`);
        }
        if (q) {
            params.push(`%${q}%`);
            conditions.push(`(
                p.paciente_nombre ILIKE $${params.length}
                OR CONCAT(c.serie,'-',c.correlativo) ILIKE $${params.length}
                OR EXISTS (
                    SELECT 1 FROM nl_comprobante_pedidos cp_q
                    JOIN nl_pedidos p_q ON p_q.id = cp_q.pedido_id
                    WHERE cp_q.comprobante_id = c.id
                      AND (p_q.codigo ILIKE $${params.length} OR p_q.paciente_nombre ILIKE $${params.length})
                )
            )`);
        }

        const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

        const countRes = await pool.query(`
            SELECT COUNT(*) FROM nl_comprobantes c
            JOIN nl_pedidos p ON c.pedido_id = p.id
            LEFT JOIN nl_clinicas cl ON p.clinica_id = cl.id
            ${where}
        `, params);

        params.push(Math.min(100, parseInt(limit)));
        params.push(offset);

        const { rows } = await pool.query(`
            SELECT c.*, c.fecha_emision::text AS fecha_emision,
                   a.xml_base64 IS NOT NULL AS tiene_xml_archivado,
                   a.cdr_zip_base64 IS NOT NULL AS tiene_cdr_archivado,
                   p.codigo AS pedido_codigo,
                   p.paciente_nombre,
                   cl.nombre AS clinica_nombre,
                   (SELECT COUNT(*) FROM nl_notas_credito WHERE comprobante_id = c.id) AS notas_credito_count,
                   (
                       SELECT json_agg(json_build_object('id', cp_p.id, 'codigo', cp_p.codigo, 'paciente_nombre', cp_p.paciente_nombre))
                       FROM nl_comprobante_pedidos cp
                       JOIN nl_pedidos cp_p ON cp_p.id = cp.pedido_id
                       WHERE cp.comprobante_id = c.id
                   ) AS pedidos_vinculados,
                   (
                       SELECT array_agg(cp_p.codigo)
                       FROM nl_comprobante_pedidos cp
                       JOIN nl_pedidos cp_p ON cp_p.id = cp.pedido_id
                       WHERE cp.comprobante_id = c.id
                   ) AS pedidos_codigos
            FROM nl_comprobantes c
            JOIN nl_pedidos p ON c.pedido_id = p.id
            LEFT JOIN nl_clinicas cl ON p.clinica_id = cl.id
            LEFT JOIN nl_comprobante_archivos a ON a.comprobante_id = c.id
            ${where}
            ORDER BY c.fecha_emision DESC, c.created_at DESC
            LIMIT $${params.length - 1} OFFSET $${params.length}
        `, params);

        res.json({
            data: rows.map((row) => ({ ...row, aceptacion_fiscal_confirmada: hasFiscalAcceptance(row) })),
            total: parseInt(countRes.rows[0].count),
            page: parseInt(page),
            limit: parseInt(limit),
            pages: Math.ceil(parseInt(countRes.rows[0].count) / parseInt(limit)),
        });
    } catch (err) {
        next(err);
    }
});

export default router;

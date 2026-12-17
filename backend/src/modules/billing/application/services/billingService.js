import { createHash } from 'node:crypto';
import { billingResultSchema, comprobanteDraftSchema, InvoiceStatus, pedidoBillingSnapshotSchema } from '@newlab/contracts';
import { splitTotalIntoTax } from '../../../pricing/pricingCanonical.js';
import { BillingPreflightValidationError } from '../../domain/billingPreflightValidator.js';

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const ensureMethod = (dependency, methodName, label) => {
    if (!dependency || typeof dependency[methodName] !== 'function') {
        throw new Error(`${label}.${methodName} must be provided`);
    }
};

const assertValidCurrency = (lines, fallbackCurrency) => {
    const lineCurrencies = new Set(lines.map((line) => line?.unitPrice?.currency).filter(Boolean));
    if (!lineCurrencies.size) return fallbackCurrency;
    if (lineCurrencies.size > 1) {
        throw new BillingServiceError('INVALID_SNAPSHOT', 'Snapshot contiene monedas mixtas');
    }

    return lineCurrencies.values().next().value;
};

const normalizeString = (value) => String(value ?? '').trim();
const normalizeDoc = (value) => normalizeString(value).replace(/\D/g, '');
const toCents = (value) => Math.round(Number(value) * 100);

export const buildInvoiceSnapshot = ({ snapshots, billingData }) => {
    const [primary] = snapshots;
    const client = billingData?.client;
    const totalCents = snapshots.reduce((sum, order) => sum + toCents(order.total?.amount), 0);
    if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || snapshots.some(({ lines }) => !lines?.length)) {
        throw new BillingServiceError('INVALID_ORDER_LINES', 'Los pedidos deben tener productos e importes facturables.', 422);
    }
    if (billingData?.mtoImpVenta != null && toCents(billingData.mtoImpVenta) !== totalCents) {
        throw new BillingServiceError('BILLING_TOTAL_MISMATCH', 'El importe de Caja difiere del total de los pedidos. Actualiza los pedidos y vuelve a revisar.', 422);
    }
    return {
        ...primary,
        customerDocument: normalizeDoc(client?.numDoc) || primary.customerDocument,
        customerName: normalizeString(client?.rznSocial) || primary.customerName,
        customerAddress: {
            ubigeo: normalizeString(client?.address?.ubigeo) || primary.customerAddress?.ubigeo,
            direccion: normalizeString(client?.address?.direccion) || primary.customerAddress?.direccion
        },
        lines: snapshots.flatMap(({ lines }) => lines),
        total: { ...primary.total, amount: totalCents / 100 }
    };
};

const buildDraftFromSnapshot = (snapshot, serie, nowDate) => {
    const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
    const currency = assertValidCurrency(lines, snapshot.total?.currency || 'PEN');

    const linesSubtotal = roundMoney(lines.reduce((sum, line) => {
        const qty = Number(line.qty) || 0;
        const unit = Number(line.unitPrice?.amount) || 0;
        return sum + (qty * unit);
    }, 0));

    const linesIgv = roundMoney(lines.reduce((sum, line) => {
        const qty = Number(line.qty) || 0;
        const unit = Number(line.unitPrice?.amount) || 0;
        const taxRate = Number(line.taxRate) || 0;
        return sum + (qty * unit * taxRate);
    }, 0));

    const totalAmount = roundMoney(Number(snapshot.total?.amount) || (linesSubtotal + linesIgv));
    const { total, subtotal, igv } = splitTotalIntoTax(totalAmount);

    const normalizedDoc = String(snapshot.customerDocument || '').replace(/\D/g, '');

    return {
        orderId: snapshot.orderId,
        serie,
        issueDateIso: nowDate.toISOString(),
        subtotal: {
            amount: subtotal,
            currency
        },
        igv: {
            amount: igv,
            currency
        },
        total: {
            amount: total,
            currency
        },
        lines,
        receptor: {
            tipoDoc: normalizedDoc.length === 11 ? '6' : '1',
            documento: snapshot.customerDocument,
            razonSocial: snapshot.customerName,
            direccion: snapshot.customerAddress?.direccion,
            ubigeo: snapshot.customerAddress?.ubigeo
        }
    };
};

const parseContract = (schema, data, code, message) => {
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
        throw new BillingServiceError(code, message, 400, parsed.error.issues);
    }

    return parsed.data;
};

export class BillingServiceError extends Error {
    constructor(code, message, status = 400, details = undefined) {
        super(message);
        this.name = 'BillingServiceError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

const reviewPayload = ({ payload, issuer }, orderIds, intent) => ({
    revision: createHash('sha256').update(JSON.stringify([orderIds.map(Number), issuer.entorno, payload, ...(intent ? [intent] : [])])).digest('hex'),
    tipoComprobante: payload.tipoDoc,
    receptorName: payload.client.rznSocial,
    receptorDoc: payload.client.numDoc,
    receptorAddress: payload.client.address?.direccion,
    base: payload.mtoOperGravadas,
    igv: payload.mtoIGV,
    total: payload.mtoImpVenta,
    lines: payload.details.map((line) => ({
        description: line.descripcion,
        quantity: line.cantidad,
        unitPrice: line.mtoPrecioUnitario,
        total: roundMoney(line.mtoValorVenta + line.igv)
    }))
});

export const makeBillingService = ({ billingRepository, billingProviderAcl, now = () => new Date() }) => {
    ensureMethod(billingRepository, 'getOrderSnapshot', 'billingRepository');
    ensureMethod(billingRepository, 'resolveInvoiceSeries', 'billingRepository');
    ensureMethod(billingRepository, 'saveDraft', 'billingRepository');
    ensureMethod(billingRepository, 'markInvoiceResult', 'billingRepository');
    ensureMethod(billingProviderAcl, 'issueComprobante', 'billingProviderAcl');
    ensureMethod(billingProviderAcl, 'getComprobanteStatus', 'billingProviderAcl');

    return {
        previewDraft: async (orderId) => {
            if (!orderId) {
                throw new BillingServiceError('ORDER_ID_REQUIRED', 'orderId es requerido', 400);
            }

            const snapshotRaw = await billingRepository.getOrderSnapshot(orderId);
            if (!snapshotRaw) {
                throw new BillingServiceError('ORDER_NOT_FOUND', 'Pedido no encontrado para facturacion', 404);
            }

            const snapshot = parseContract(
                pedidoBillingSnapshotSchema,
                snapshotRaw,
                'INVALID_SNAPSHOT',
                'Snapshot de facturacion invalido'
            );

            const seriesResolution = await billingRepository.resolveInvoiceSeries({
                orderId: snapshot.orderId,
                customerDocument: snapshot.customerDocument
            });

            return parseContract(
                comprobanteDraftSchema,
                buildDraftFromSnapshot(snapshot, seriesResolution.serie, now()),
                'INVALID_DRAFT',
                'Borrador de comprobante invalido'
            );
        },
        createInvoice: async (snapshotInput, options = {}) => {
            const snapshot = parseContract(
                pedidoBillingSnapshotSchema,
                snapshotInput,
                'INVALID_SNAPSHOT',
                'Snapshot de facturacion invalido'
            );

            const seriesResolution = await billingRepository.resolveInvoiceSeries({
                orderId: snapshot.orderId,
                customerDocument: snapshot.customerDocument,
                tipoComprobante: options.tipoComprobante
            });

            const draft = parseContract(
                comprobanteDraftSchema,
                buildDraftFromSnapshot(snapshot, seriesResolution.serie, now()),
                'INVALID_DRAFT',
                'Borrador de comprobante invalido'
            );

            const providerHandlesDraftPersistence = Boolean(billingProviderAcl?.handlesDraftPersistence);
            let prepared;
            if (options.previewOnly || options.previewRevision != null) {
                try {
                    prepared = await billingProviderAcl.prepareInvoice(draft, { seriesResolution });
                } catch (error) {
                    if (error instanceof BillingPreflightValidationError) {
                        throw new BillingServiceError('BILLING_PREVIEW_INVALID', error.message, 422);
                    }
                    throw new BillingServiceError('BILLING_PREVIEW_UNAVAILABLE', 'No se pudo preparar la revisión fiscal.', 503);
                }
                const preview = reviewPayload(prepared, options.orderIds ?? [draft.orderId], options.collectionIntent);
                if (options.previewOnly) return preview;
                if (options.previewRevision !== preview.revision) {
                    throw new BillingServiceError('BILLING_PREVIEW_STALE', 'Los datos fiscales cambiaron. Revisa el comprobante nuevamente.', 409);
                }
            }
            await billingProviderAcl.validateInvoiceConfiguration?.();
            let persistedInvoiceId;
            let draftForIssue = draft;

            if (!providerHandlesDraftPersistence) {
                const savedDraft = await billingRepository.saveDraft(draft, {
                    tipoComprobante: seriesResolution.tipoComprobante,
                    idempotencyKey: options.idempotencyKey,
                    collectionIntent: options.collectionIntent,
                    orderIds: options.orderIds
                });
                if (!savedDraft?.draftId) {
                    throw new BillingServiceError('DRAFT_NOT_PERSISTED', 'No se pudo guardar el borrador de facturacion', 500);
                }

                // IDEMPOTENCY: If the invoice was already successfully issued/accepted, return it directly!
                if (savedDraft.alreadyIssued && savedDraft.invoiceRecord) {
                    const row = savedDraft.invoiceRecord;
                    return parseContract(
                        billingResultSchema,
                        {
                            invoiceId: String(row.id),
                            invoiceStatus: InvoiceStatus.SENT,
                            pdfUrl: row.pdf_url || undefined,
                            xmlUrl: row.xml_url || undefined,
                            cdrUrl: row.cdr_url || undefined,
                            hash: row.hash_cpe || undefined,
                            cdrCode: row.cdr_code || undefined,
                            cdrDescription: row.cdr_description || 'Comprobante ya emitido y aceptado previamente'
                        },
                        'INVALID_PROVIDER_RESULT',
                        'Respuesta de facturacion previa invalida'
                    );
                }

                persistedInvoiceId = String(savedDraft.draftId);
                draftForIssue = {
                    ...draft,
                    correlativo: savedDraft.correlativo ? String(savedDraft.correlativo) : draft.correlativo
                };
            }

            let providerResultRaw;
            let dispatchClaimed = false;
            const claimDispatch = persistedInvoiceId && billingRepository.claimInvoiceDispatch
                ? async () => {
                    dispatchClaimed = await billingRepository.claimInvoiceDispatch(persistedInvoiceId);
                    return dispatchClaimed;
                }
                : undefined;
            try {
                providerResultRaw = await billingProviderAcl.issueComprobante(draftForIssue, { seriesResolution, claimDispatch, prepared });
            } catch (error) {
                if (dispatchClaimed && typeof billingRepository.markInvoiceFailure === 'function') {
                    await billingRepository.markInvoiceFailure(persistedInvoiceId, error);
                }
                throw new BillingServiceError(
                    'PROVIDER_DELIVERY_FAILED',
                    error?.message || 'APISPERU no pudo enviar el comprobante',
                    502
                );
            }
            if (providerResultRaw.dispatchSkipped) {
                return { invoiceId: persistedInvoiceId, invoiceStatus: InvoiceStatus.GENERATED };
            }
            const providerResult = parseContract(
                billingResultSchema,
                providerHandlesDraftPersistence
                    ? providerResultRaw
                    : {
                        ...providerResultRaw,
                        invoiceId: persistedInvoiceId
                    },
                'INVALID_PROVIDER_RESULT',
                'Respuesta de facturacion invalida'
            );

            await billingRepository.markInvoiceResult(providerResult.invoiceId, providerResult, providerResultRaw);
            return providerResult;
        },
        syncInvoiceStatus: async (invoiceId) => {
            if (!invoiceId) {
                throw new BillingServiceError('INVOICE_ID_REQUIRED', 'invoiceId es requerido', 400);
            }

            const providerResultRaw = await billingProviderAcl.getComprobanteStatus(invoiceId);
            const providerResult = parseContract(
                billingResultSchema,
                {
                    ...providerResultRaw,
                    invoiceId: String(invoiceId)
                },
                'INVALID_PROVIDER_RESULT',
                'Respuesta de estado SUNAT invalida'
            );

            await billingRepository.markInvoiceResult(providerResult.invoiceId, providerResult, providerResultRaw);
            return providerResult;
        }
    };
};

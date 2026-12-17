import { makeApisperuAdapter } from '../../../../infrastructure/apisperu/apisperuAdapter.js';
import { acceptedInvoiceCdr } from '../../../../infrastructure/apisperu/invoiceCdr.js';
import { requireProductionIssuer } from '../../../../infrastructure/apisperu/fiscalInvoicePolicy.js';
import { mapDraftToApisperuPayload } from '../../../../infrastructure/apisperu/mappers/toProvider.js';
import { mapIssueResponseToBillingResult, mapStatusResponseToBillingResult } from '../../../../infrastructure/apisperu/mappers/fromProvider.js';
import { validateAndReconcileApisperuPayload } from '../../domain/billingPreflightValidator.js';

const pendingConflict = { invoiceStatus: 'GENERATED', cdrConflict: true,
    cdrDescription: 'La respuesta fiscal requiere conciliación manual.' };

async function reconcileResult(result, providerResponse, reference, issuer) {
    if (reference.tipoComprobante !== '01' || result.invoiceStatus === 'REJECTED') return result;
    const receipt = providerResponse?.sunatResponse ?? providerResponse ?? {};
    if (providerResponse?.error != null || providerResponse?.success === false || providerResponse?.errors?.length) {
        return { ...result, ...pendingConflict };
    }
    if (!result.cdrZipBase64) return result;
    const accepted = receipt.cdrResponse?.accepted;
    if (receipt.success !== true || receipt.error != null || receipt.errors?.length
        || (accepted !== undefined && accepted !== true)
        || (result.cdrCode != null && result.cdrCode !== '0')) return { ...result, ...pendingConflict };
    requireProductionIssuer(issuer);
    const evidence = await acceptedInvoiceCdr({
        ...reference, issuerRuc: issuer.ruc, archive: result.cdrZipBase64, ticket: result.sunatTicket
    });
    return { ...result, ...(evidence ?? pendingConflict) };
}

const ensureMethod = (dependency, methodName, label) => {
    if (!dependency || typeof dependency[methodName] !== 'function') {
        throw new Error(`${label}.${methodName} must be provided`);
    }
};

export const makeApisperuBillingAcl = ({
    billingRepository,
    apisperuAdapter = makeApisperuAdapter(),
    toProviderMapper = mapDraftToApisperuPayload,
    issueResultMapper = mapIssueResponseToBillingResult,
    statusResultMapper = mapStatusResponseToBillingResult
}) => {
    ensureMethod(billingRepository, 'getOrderSnapshot', 'billingRepository');
    ensureMethod(billingRepository, 'resolveInvoiceSeries', 'billingRepository');
    ensureMethod(billingRepository, 'getIssuerConfig', 'billingRepository');
    ensureMethod(billingRepository, 'getInvoiceProviderReference', 'billingRepository');
    ensureMethod(apisperuAdapter, 'sendInvoice', 'apisperuAdapter');
    ensureMethod(apisperuAdapter, 'getInvoiceStatus', 'apisperuAdapter');
    ensureMethod(apisperuAdapter, 'sendCreditNote', 'apisperuAdapter');
    ensureMethod(apisperuAdapter, 'sendVoided', 'apisperuAdapter');
    ensureMethod(apisperuAdapter, 'getVoidedStatus', 'apisperuAdapter');
    ensureMethod(apisperuAdapter, 'sendSummary', 'apisperuAdapter');
    ensureMethod(apisperuAdapter, 'getSummaryStatus', 'apisperuAdapter');

    const acl = {
        validateInvoiceConfiguration: async () => {
            if (apisperuAdapter.assertInvoiceConfiguration) {
                apisperuAdapter.assertInvoiceConfiguration(await billingRepository.getIssuerConfig());
            }
        },
        prepareInvoice: async (draft, opts = {}) => {
            const useReceptorFromDraft = Boolean(draft.receptor?.documento);

            const [snapshotFetched, issuer] = await Promise.all([
                useReceptorFromDraft
                    ? Promise.resolve(null)
                    : billingRepository.getOrderSnapshot(draft.orderId),
                billingRepository.getIssuerConfig()
            ]);

            const snapshot = useReceptorFromDraft
                ? {
                    orderId: draft.orderId,
                    customerDocument: draft.receptor.documento,
                    customerName: draft.receptor.razonSocial,
                    customerAddress: {
                        ubigeo: draft.receptor.ubigeo,
                        direccion: draft.receptor.direccion
                    }
                  }
                : snapshotFetched;

            if (!snapshot) {
                throw new Error('No se encontro el pedido para emitir comprobante');
            }

            const seriesResolution = opts?.seriesResolution
                || await billingRepository.resolveInvoiceSeries({
                    orderId: draft.orderId,
                    customerDocument: snapshot.customerDocument,
                    serieHint: draft.serie
                });

            const rawPayload = toProviderMapper({
                draft: {
                    ...draft,
                    serie: seriesResolution.serie
                },
                snapshot,
                issuer,
                tipoComprobante: seriesResolution.tipoComprobante
            });

            // Preflight validation & reconciliation before dispatching to APISPERU
            const payload = validateAndReconcileApisperuPayload(rawPayload);
            return { issuer, payload };
        },
        issueComprobante: async (draft, opts = {}) => {
            const { issuer, payload: preparedPayload } = opts.prepared ?? await acl.prepareInvoice(draft, opts);
            const payload = { ...preparedPayload, correlativo: draft.correlativo };
            if (opts.claimDispatch && !await opts.claimDispatch()) return { dispatchSkipped: true };

            const providerResponse = await apisperuAdapter.sendInvoice({
                token: issuer.token,
                payload,
                entorno: issuer.entorno
            });

            const result = issueResultMapper({ providerResponse, reference: payload });
            return reconcileResult(result, providerResponse, {
                tipoComprobante: payload.tipoDoc, recipientRuc: payload.client.numDoc,
                serie: payload.serie, correlativo: payload.correlativo
            }, issuer);
        },
        getComprobanteStatus: async (invoiceId) => {
            const [reference, issuer] = await Promise.all([
                billingRepository.getInvoiceProviderReference(invoiceId),
                billingRepository.getIssuerConfig()
            ]);

            if (!reference) {
                throw new Error('No se encontro comprobante para sincronizar estado');
            }
            if (reference.cdrConflict) return pendingConflict;
            if (reference.externalOrDemo) {
                return {
                    invoiceStatus: 'GENERATED',
                    cdrDescription: 'El folio requiere conciliación manual por su origen SOL o de demostración.'
                };
            }

            if (reference.archive && reference.tipoComprobante === '01') {
                requireProductionIssuer(issuer);
                const evidence = await acceptedInvoiceCdr({
                    ...reference, issuerRuc: issuer.ruc
                });
                return evidence ?? pendingConflict;
            }
            const providerResponse = await apisperuAdapter.getInvoiceStatus({
                token: issuer.token,
                entorno: issuer.entorno,
                ruc: issuer.ruc,
                tipoComprobante: reference.tipoComprobante,
                serie: reference.serie,
                correlativo: reference.correlativo
            });

            return reconcileResult(statusResultMapper({ providerResponse, reference }), providerResponse, reference, issuer);
        },
        issueCreditNote: async ({ payload }) => {
            const issuer = await billingRepository.getIssuerConfig();
            return apisperuAdapter.sendCreditNote({ token: issuer.token, payload });
        },
        sendVoided: async ({ payload }) => {
            const issuer = await billingRepository.getIssuerConfig();
            return apisperuAdapter.sendVoided({ token: issuer.token, payload });
        },
        getVoidedStatus: async ({ ticket }) => {
            const issuer = await billingRepository.getIssuerConfig();
            return apisperuAdapter.getVoidedStatus({ token: issuer.token, ticket, ruc: issuer.ruc });
        },
        sendSummary: async ({ payload }) => {
            const issuer = await billingRepository.getIssuerConfig();
            return apisperuAdapter.sendSummary({ token: issuer.token, payload });
        },
        getSummaryStatus: async ({ ticket }) => {
            const issuer = await billingRepository.getIssuerConfig();
            return apisperuAdapter.getSummaryStatus({ token: issuer.token, ticket, ruc: issuer.ruc });
        }
    };
    return acl;
};

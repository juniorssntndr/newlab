import { InvoiceStatus } from '@newlab/contracts';

const base64OrUndefined = (value) => typeof value === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : undefined;

const mapInvoiceResponse = ({ providerResponse, reference }) => {
    const receipt = providerResponse?.sunatResponse ?? providerResponse ?? {};
    const cdr = receipt.cdrResponse ?? {};
    const rawCdrCode = cdr.code ?? cdr.responseCode;
    const cdrCode = String(rawCdrCode ?? '').trim();
    const cdrDescription = cdr.description ?? cdr.responseDescription;
    const match = /(?:^|-)([FB][A-Z0-9]{3})-(\d{1,8})$/i.exec(cdr.id ?? '');
    const matchesReference = !reference || !match ||
        (match[1].toUpperCase() === reference.serie && Number(match[2]) === Number(reference.correlativo));
    const hasExactCdrReference = reference && match && cdr.id === `${match[1]}-${match[2]}`
        && matchesReference;
    const demo = /^DEMO-/i.test(cdr.id ?? '')
        || [providerResponse?.links?.xml, providerResponse?.links?.pdf, providerResponse?.links?.cdr]
            .some((url) => /\/demo\/|demo\.apisperu/i.test(url ?? ''));
    let invoiceStatus = InvoiceStatus.GENERATED;
    if (!demo && matchesReference && /^\d+$/.test(cdrCode)) {
        if (cdrCode !== '0') invoiceStatus = InvoiceStatus.REJECTED;
        if (cdrCode === '0' && ['string', 'number'].includes(typeof rawCdrCode) && hasExactCdrReference
            && receipt.success === true && receipt.error == null && cdr.accepted === true) {
            invoiceStatus = InvoiceStatus.SENT;
        }
    }

    return {
        invoiceStatus,
        sunatTicket: String(cdr?.id || providerResponse?.sunatTicket || '').trim() || undefined,
        pdfUrl: providerResponse?.links?.pdf,
        xmlUrl: providerResponse?.links?.xml,
        cdrUrl: providerResponse?.links?.cdr,
        xmlBase64: !demo && matchesReference ? base64OrUndefined(providerResponse?.xml) : undefined,
        cdrZipBase64: !demo && matchesReference ? base64OrUndefined(receipt.cdrZip) : undefined,
        hash: providerResponse?.hash || undefined,
        cdrCode: !demo && matchesReference ? cdrCode || undefined : undefined,
        cdrDescription: cdrDescription ? String(cdrDescription) : undefined
    };
};

export const mapIssueResponseToBillingResult = mapInvoiceResponse;
export const mapStatusResponseToBillingResult = mapInvoiceResponse;

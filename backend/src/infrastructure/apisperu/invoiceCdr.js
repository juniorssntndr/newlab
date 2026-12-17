import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { InvoiceStatus } from '@newlab/contracts';

const ubl = 'urn:oasis:names:specification:ubl:schema:xsd:';
const namespaces = new Map([
    [ubl + 'ApplicationResponse-2', 'ar'],
    [ubl + 'CommonAggregateComponents-2', 'cac'],
    [ubl + 'CommonBasicComponents-2', 'cbc']
]);

// Only provider responses and the original server-side archive are trusted sources.
// This verifies UBL bindings, not an arbitrary uploaded document's signature.
function parseResponse(xml) {
    const parser = new SaxesParser({ xmlns: true });
    const fields = new Map();
    const path = [];
    const invalid = () => { throw new Error('Invalid CDR'); };
    parser.on('doctype', invalid);
    parser.on('cdata', invalid);
    parser.on('opentag', ({ uri, local }) => {
        if (path.length >= 32) invalid();
        path.push(namespaces.get(uri) + ':' + local);
        if (path[0] !== 'ar:ApplicationResponse') invalid();
        const key = path.slice(1).join('/');
        if (path.length === 2 && key === 'cac:DocumentResponse' && fields.has(key)) invalid();
        if (path.at(-2)?.startsWith('cbc:')) invalid();
        if (key.startsWith('cac:DocumentResponse/') || key === 'cac:DocumentResponse'
            || key.includes('Party/cac:PartyIdentification/') || key === 'cbc:ID') {
            if (fields.has(key)) invalid();
            fields.set(key, '');
        }
    });
    parser.on('closetag', () => path.pop());
    parser.on('text', text => {
        const key = path.slice(1).join('/');
        if (fields.has(key)) fields.set(key, fields.get(key) + text);
    });
    parser.write(xml).close();
    return key => fields.get(key)?.trim();
}

function readXml(entry) {
    return new Promise((resolve, reject) => {
        const stream = entry.internalStream('nodebuffer');
        const chunks = [];
        let size = 0;
        stream.on('data', chunk => {
            size += chunk.length;
            if (size > 256 * 1024) {
                stream.pause();
                reject(new Error('Oversized CDR'));
            } else chunks.push(chunk);
        }).on('error', reject).on('end', () => resolve(Buffer.concat(chunks))).resume();
    });
}

export async function acceptedInvoiceCdr({ archive, issuerRuc, recipientRuc, serie, correlativo, ticket }) {
    if (!/^F[A-Z0-9]{3}$/.test(serie) || !/^\d{1,8}$/.test(correlativo) || Number(correlativo) < 1
        || !/^\d{11}$/.test(issuerRuc) || !/^\d{11}$/.test(recipientRuc)
        || typeof archive !== 'string' || archive.length > 128 * 1024) return null;
    try {
        const folio = serie + '-' + Number(correlativo);
        const zip = await JSZip.loadAsync(archive, { base64: true });
        const files = Object.values(zip.files).filter(entry => !entry.dir);
        if (files.length !== 1 || files[0].unsafeOriginalName !== 'R-' + issuerRuc + '-01-' + folio + '.xml') return null;
        const get = parseResponse(new TextDecoder('utf-8', { fatal: true }).decode(await readXml(files[0])));
        const response = 'cac:DocumentResponse/cac:Response/cbc:';
        const party = '/cac:PartyIdentification/cbc:ID';
        if (!/^\d+$/.test(get('cbc:ID')) || (ticket && ticket !== folio && ticket !== get('cbc:ID'))
            || get('cac:SenderParty' + party) !== '20131312955'
            || get('cac:ReceiverParty' + party) !== issuerRuc
            || get('cac:DocumentResponse/cac:RecipientParty' + party) !== '6-' + recipientRuc
            || get('cac:DocumentResponse/cac:DocumentReference/cbc:ID') !== folio
            || get(response + 'ReferenceID') !== folio || get(response + 'ResponseCode') !== '0') return null;
        return { invoiceStatus: InvoiceStatus.SENT, cdrCode: '0', cdrDescription: get(response + 'Description'), sunatTicket: folio };
    } catch {
        return null;
    }
}

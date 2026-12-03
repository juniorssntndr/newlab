const text = (value) => String(value ?? '').trim();
const normalized = (value) => text(value).normalize('NFC').replace(/\s+/g, ' ').toUpperCase();

export const isActiveHabidoRuc = (estado, condicion) => normalized(estado) === 'ACTIVO' && normalized(condicion) === 'HABIDO';

export class FiscalRucError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

export const verifyFiscalRuc = async (client, lookupRuc) => {
    const numDoc = text(client?.numDoc);
    if (!/^\d{11}$/.test(numDoc)) throw new FiscalRucError('Ingresa un RUC de 11 dígitos numéricos.', 400);
    let identity;
    try {
        identity = await lookupRuc(numDoc);
    } catch (error) {
        if (error.code === 'DOCUMENT_NOT_FOUND') throw new FiscalRucError('El RUC no figura en la consulta fiscal.', 422);
        throw new FiscalRucError('La consulta fiscal no está disponible. Intenta nuevamente antes de emitir.', 503);
    }

    const officialName = text(identity?.razonSocial);
    if (!identity || identity.source === 'local' || text(identity.documentNumber) !== numDoc || !officialName) {
        throw new FiscalRucError('La consulta fiscal no confirmó la identidad de este RUC.', 422);
    }
    if (!isActiveHabidoRuc(identity.estado, identity.condicion)) {
        throw new FiscalRucError(`El RUC figura ${text(identity.estado) || 'sin estado'} / ${text(identity.condicion) || 'sin condición'}.`, 422);
    }
    if (normalized(client.rznSocial) !== normalized(officialName)) {
        throw new FiscalRucError('La razón social no coincide con el RUC. Actualiza los datos desde la consulta fiscal.', 422);
    }

    const ubigeo = text(Array.isArray(identity.ubigeo) ? identity.ubigeo[0] : identity.ubigeo);
    return {
        tipoDoc: '6', numDoc, rznSocial: officialName,
        address: {
            ubigeo: /^\d{6}$/.test(ubigeo) ? ubigeo : undefined,
            direccion: text(identity.direccion) || undefined,
            departamento: text(identity.departamento) || undefined,
            provincia: text(identity.provincia) || undefined,
            distrito: text(identity.distrito) || undefined
        }
    };
};

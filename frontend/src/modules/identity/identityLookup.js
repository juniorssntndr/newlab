export const createIdentityLookup = () => {
    let active;
    const cancel = () => active?.abort();
    return {
        cancel,
        start() {
            cancel();
            active = new AbortController();
            return active.signal;
        },
    };
};

export const recipientName = (documentType, data) => documentType === '1'
    ? [data.nombres, data.apellidoPaterno, data.apellidoMaterno].filter(Boolean).join(' ').trim() || data.fullName?.trim()
    : data.razonSocial?.trim();

export const isLocalIdentity = (data) => data.source === 'local' || data.notInReniec === true;

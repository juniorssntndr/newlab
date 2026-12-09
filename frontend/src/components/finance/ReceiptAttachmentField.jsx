import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'react-hot-toast';
import { optimizeImageForUpload } from '../../utils/imageOptimizer.js';
import { uploadSustentoReceipt } from '../../modules/finance/api/financeApi.js';
import { resolveImageUrl } from '../../utils/resolveImageUrl.js';
import { getPastedImages, MAX_CASH_ATTACHMENTS } from '../../modules/finance/cashReceiptAttachments.js';

const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

export default function ReceiptAttachmentField({
    value,
    onChange,
    label = 'Comprobante / Foto del Sustento',
    disabled = false,
    onView,
    pasteFromForm = false,
    onUploadingChange
}) {
    const fileInputRef = useRef(null);
    const pending = useRef([]);
    const running = useRef(false);
    const [isUploading, setIsUploading] = useState(false);

    const uploadFiles = useCallback(async (files) => {
        if (disabled || files.length === 0) return;
        const supported = files.filter((file) => file.type.startsWith('image/') || file.type === 'application/pdf');
        if (supported.length !== files.length) toast.error('Selecciona una imagen o un PDF.');
        if (supported.length === 0) return;

        const slots = MAX_CASH_ATTACHMENTS - value.length - pending.current.length - Number(running.current);
        if (slots < supported.length) toast.error(`Puedes adjuntar hasta ${MAX_CASH_ATTACHMENTS} archivos.`);
        pending.current.push(...supported.slice(0, Math.max(0, slots)));
        if (running.current || pending.current.length === 0) return;

        const input = fileInputRef.current;
        running.current = true;
        setIsUploading(true);
        onUploadingChange?.(true);

        try {
            while (pending.current.length > 0 && input.isConnected) {
                const file = pending.current.shift();
                try {
                    const upload = file.type.startsWith('image/')
                        ? await optimizeImageForUpload(file, { maxWidth: 1600, maxHeight: 1600, quality: 0.85 })
                        : file;
                    if (!input.isConnected) break;
                    const response = await uploadSustentoReceipt({ file: upload });
                    if (!response?.url) throw new Error('No se recibió la URL del comprobante.');
                    if (input.isConnected) {
                        onChange((previous) => previous.includes(response.url) || previous.length >= MAX_CASH_ATTACHMENTS
                            ? previous
                            : [...previous, response.url]);
                    }
                } catch (error) {
                    if (input.isConnected) toast.error(error.message || 'No se pudo subir el comprobante.');
                }
            }
        } finally {
            running.current = false;
            pending.current = [];
            if (input.isConnected) {
                setIsUploading(false);
                onUploadingChange?.(false);
            }
        }
    }, [disabled, onChange, onUploadingChange, value.length]);

    useEffect(() => () => {
        if (running.current) onUploadingChange?.(false);
    }, [onUploadingChange]);

    useEffect(() => {
        if (!pasteFromForm || disabled) return;
        const input = fileInputRef.current;
        const scope = input.closest('[role="dialog"]') ?? input.form;
        if (!scope) return;

        const handlePaste = (event) => {
            if (event.defaultPrevented) return;
            const images = getPastedImages(event.clipboardData);
            if (!images.length) return;
            event.preventDefault();
            void uploadFiles(images);
        };

        scope.addEventListener('paste', handlePaste);
        return () => scope.removeEventListener('paste', handlePaste);
    }, [disabled, pasteFromForm, uploadFiles]);

    return (
        <div className="receipt-attachment-field form-group" style={{ marginBottom: 0 }}>
            <div className="form-label" style={{ marginBottom: '6px' }}>{label}</div>
            <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ACCEPTED_TYPES.join(',')}
                hidden
                disabled={disabled || isUploading}
                onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = '';
                    void uploadFiles(files);
                }}
            />
            {value.length > 0 && (
                <ul aria-label="Adjuntos" style={{ listStyle: 'none', padding: 0, margin: '0 0 8px' }}>
                    {value.map((url, index) => {
                        const isPdf = /\.pdf(?:[?#]|$)/i.test(url);
                        const name = `${isPdf ? 'PDF' : 'Foto'} ${index + 1}`;
                        return (
                            <li key={url} className="receipt-preview-card" style={{
                                display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
                                padding: '6px 8px', marginBottom: '4px', borderRadius: '8px',
                                border: '1px solid var(--color-border)', background: 'var(--color-bg-alt)'
                            }}>
                                <i className={`bi ${isPdf ? 'bi-file-earmark-pdf' : 'bi-image'}`} aria-hidden="true" />
                                <span style={{ flex: '1 1 auto' }}>{name}</span>
                                <button type="button" className="btn btn-secondary btn-xs" aria-label={`Ver ${name}`}
                                    onClick={() => onView ? onView(url) : window.open(resolveImageUrl(url), '_blank', 'noopener,noreferrer')}>
                                    Ver
                                </button>
                                <button type="button" className="btn btn-ghost btn-xs" aria-label={`Quitar ${name}`}
                                    disabled={disabled || isUploading}
                                    onClick={() => onChange((previous) => previous.filter((item) => item !== url))}>
                                    <i className="bi bi-x-lg" aria-hidden="true" />
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
            <button type="button" className="btn btn-secondary"
                style={{ width: '100%', borderStyle: 'dashed', marginTop: '4px' }}
                onClick={() => fileInputRef.current?.click()}
                disabled={disabled || isUploading || value.length >= MAX_CASH_ATTACHMENTS}>
                <i className="bi bi-camera-fill text-primary" aria-hidden="true" />
                {isUploading ? 'Subiendo adjuntos...' : 'Adjuntar Foto / Factura / Voucher'}
            </button>
            {isUploading && <span role="status" className="visually-hidden">Subiendo adjuntos</span>}
        </div>
    );
}

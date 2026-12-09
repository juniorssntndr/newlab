import React, { useId, useState } from 'react';
import { toast } from 'react-hot-toast';
import Modal from '../Modal.jsx';
import ReceiptAttachmentField from './ReceiptAttachmentField.jsx';
import { useUpdateIncomeVoucherMutation } from '../../modules/finance/mutations/useUpdateIncomeVoucherMutation.js';
import { resolveImageUrl } from '../../utils/resolveImageUrl.js';
import { getCashAttachmentUrls } from '../../modules/finance/cashReceiptAttachments.js';

export default function IncomeVoucherModal({ movement, onClose }) {
    const formId = useId();
    const originalUrls = getCashAttachmentUrls({ ...movement, tipo: 'ingreso' });
    const [voucherUrls, setVoucherUrls] = useState(originalUrls);
    const [uploading, setUploading] = useState(false);
    const mutation = useUpdateIncomeVoucherMutation();
    const saving = mutation.isPending;
    const hasChanges = voucherUrls.length !== originalUrls.length || voucherUrls.some((url, index) => url !== originalUrls[index]);
    const canSave = !uploading && !saving && hasChanges;

    const handleSubmit = async (event) => {
        event.preventDefault();
        if (!canSave) return;

        try {
            await mutation.mutateAsync({
                movementId: movement.id,
                payload: {
                    origen: movement.origen,
                    voucher_archivo_url: voucherUrls[0] || null,
                    attachment_urls: voucherUrls
                }
            });
            toast.success(voucherUrls.length ? 'Adjuntos guardados' : 'Adjuntos retirados');
            onClose();
        } catch (error) {
            toast.error(error.message || 'No se pudo guardar el voucher');
        }
    };

    return (
        <Modal
            open
            onClose={() => { if (!saving) onClose(); }}
            title={originalUrls.length ? 'Editar adjuntos del ingreso' : 'Adjuntar voucher al ingreso'}
            subtitle={[movement.beneficiario, movement.sustento_numero || movement.pedido_codigo].filter(Boolean).join(' · ')}
            icon="bi-camera"
            size="sm"
            footer={(
                <div className="modal-footer-actions">
                    <button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>Cancelar</button>
                    <button type="submit" form={formId} className="btn btn-primary" disabled={!canSave}>
                        {saving ? 'Guardando...' : 'Guardar cambios'}
                    </button>
                </div>
            )}
        >
            <form id={formId} onSubmit={handleSubmit}>
                <ReceiptAttachmentField
                    value={voucherUrls}
                    label="Voucher o foto del ingreso"
                    onChange={setVoucherUrls}
                    onView={(url) => window.open(resolveImageUrl(url), '_blank', 'noopener,noreferrer')}
                    onUploadingChange={setUploading}
                    disabled={saving}
                    pasteFromForm
                />
            </form>
        </Modal>
    );
}

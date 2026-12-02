import React, { useId, useState } from 'react';
import { toast } from 'react-hot-toast';
import Modal from '../Modal.jsx';
import ReceiptAttachmentField from './ReceiptAttachmentField.jsx';
import { useUpdateIncomeVoucherMutation } from '../../modules/finance/mutations/useUpdateIncomeVoucherMutation.js';
import { resolveImageUrl } from '../../utils/resolveImageUrl.js';

export default function IncomeVoucherModal({ movement, onClose }) {
    const formId = useId();
    const originalUrl = movement.voucher_archivo_url || '';
    const [voucherUrl, setVoucherUrl] = useState(originalUrl);
    const [uploading, setUploading] = useState(false);
    const mutation = useUpdateIncomeVoucherMutation();
    const saving = mutation.isPending;
    const canSave = !uploading && !saving && voucherUrl !== originalUrl;

    const handleSubmit = async (event) => {
        event.preventDefault();
        if (!canSave) return;

        try {
            await mutation.mutateAsync({
                movementId: movement.id,
                payload: {
                    origen: movement.origen,
                    voucher_archivo_url: voucherUrl || null
                }
            });
            toast.success(voucherUrl ? 'Voucher guardado' : 'Voucher retirado');
            onClose();
        } catch (error) {
            toast.error(error.message || 'No se pudo guardar el voucher');
        }
    };

    return (
        <Modal
            open
            onClose={() => { if (!saving) onClose(); }}
            title={originalUrl ? 'Editar voucher del ingreso' : 'Adjuntar voucher al ingreso'}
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
                    value={voucherUrl}
                    label="Voucher o foto del ingreso"
                    helpText="Adjunta una imagen o un PDF del voucher."
                    onChange={setVoucherUrl}
                    onView={(url) => window.open(resolveImageUrl(url), '_blank', 'noopener,noreferrer')}
                    onUploadingChange={setUploading}
                    disabled={saving}
                    pasteFromForm
                />
            </form>
        </Modal>
    );
}

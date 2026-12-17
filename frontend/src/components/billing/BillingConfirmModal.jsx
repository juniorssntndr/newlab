import React from 'react';
import Modal from '../Modal.jsx';

const fmt = (n) => `S/. ${(parseFloat(n) || 0).toFixed(2)}`;

/**
 * BillingConfirmModal — muestra un resumen del comprobante a emitir y pide
 * confirmación explícita antes de enviar a SUNAT.
 *
 * Props:
 *   open          boolean
 *   onClose       () => void
 *   onConfirm     () => void
 *   tipoComprobante  '01' | '03'
 *   receptorName  string
 *   receptorDoc   string
 *   base          number  (base gravada sin IGV)
 *   igv           number
 *   total         number
 *   confirming    boolean — deshabilita botones mientras la mutation está en vuelo
 */
const BillingConfirmModal = ({
    open,
    onClose,
    onConfirm,
    tipoComprobante = '03',
    receptorName = '',
    receptorDoc = '',
    receptorAddress,
    lines,
    collectedToday,
    existingInvoice,
    base,
    igv,
    total,
    confirming = false,
}) => {
    const esBoleta = tipoComprobante !== '01';
    const tipoLabel = esBoleta ? 'Boleta Electrónica' : 'Factura Electrónica';
    const accentColor = esBoleta ? '#10b981' : 'var(--color-primary)';

    return (
        <Modal
            open={open}
            onClose={confirming ? undefined : onClose}
            title={existingInvoice ? 'Confirmar cobro de comprobante aceptado' : 'Confirmar emisión'}
            size={lines ? 'lg' : undefined}
            footer={
                <>
                    <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={onClose}
                        disabled={confirming}
                    >
                        Volver a editar
                    </button>
                    <button
                        type="button"
                        className="btn btn-primary"
                        onClick={onConfirm}
                        disabled={confirming}
                    >
                        {confirming ? (
                            <>
                                <span
                                    className="spinner"
                                    style={{ width: '1rem', height: '1rem', borderWidth: '2px', display: 'inline-block' }}
                                    aria-hidden="true"
                                />
                                {' '}{existingInvoice ? 'Registrando cobro...' : 'Enviando...'}
                            </>
                        ) : (
                            <>
                                <i className="bi bi-send-check-fill" aria-hidden="true" />
                                {' '}{existingInvoice ? 'Registrar cobro sin emitir' : collectedToday != null ? 'Confirmar emisión y cobro' : 'Confirmar y emitir'}
                            </>
                        )}
                    </button>
                </>
            }
        >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                {/* Tipo de comprobante */}
                <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.75rem',
                    padding: '0.875rem 1rem',
                    borderLeft: `4px solid ${accentColor}`,
                    background: 'var(--color-bg-alt)',
                    borderRadius: '0 8px 8px 0',
                }}>
                    <i className="bi bi-receipt" aria-hidden="true" style={{ color: accentColor, fontSize: '1.25rem' }} />
                    <span style={{ fontWeight: 700, fontSize: '1rem' }}>{tipoLabel}</span>
                </div>

                {/* Datos del receptor */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.9rem' }}>
                        <span style={{ color: 'var(--color-text-secondary)' }}>Receptor</span>
                        <span style={{ fontWeight: 600, textAlign: 'right', maxWidth: '60%' }}>{receptorName || '—'}</span>
                    </div>
                    {receptorDoc && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.9rem' }}>
                            <span style={{ color: 'var(--color-text-secondary)' }}>{esBoleta ? 'DNI / Doc.' : 'RUC'}</span>
                            <span style={{ fontFamily: 'var(--font-mono, monospace)', fontWeight: 600 }}>{receptorDoc}</span>
                        </div>
                    )}
                    {receptorAddress && <div>{receptorAddress}</div>}
                </div>

                {lines && (
                    <table className="data-table" aria-label="Detalle fiscal">
                        <thead>
                            <tr><th scope="col">Producto</th><th scope="col">Cant.</th><th scope="col">P. unit.</th><th scope="col">Importe</th></tr>
                        </thead>
                        <tbody>
                            {lines.map((line, index) => (
                                <tr key={index}>
                                    <td style={{ overflowWrap: 'anywhere' }}>{line.description}</td>
                                    <td>{line.quantity}</td>
                                    <td>S/. {Number(line.unitPrice).toLocaleString('en', { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 6 })}</td>
                                    <td>{fmt(line.total)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}

                {/* Totales */}
                <div style={{
                    borderTop: '1px solid var(--color-border)',
                    borderBottom: '1px solid var(--color-border)',
                    padding: '0.875rem 0',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.5rem',
                }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem', color: 'var(--color-text-secondary)' }}>
                        <span>Base gravada</span>
                        <span>{fmt(base)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem', color: 'var(--color-text-secondary)' }}>
                        <span>IGV (18%)</span>
                        <span>{fmt(igv)}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '1.1rem', fontWeight: 800, marginTop: '0.25rem' }}>
                        <span>Total fiscal</span>
                        <span style={{ color: accentColor }}>{fmt(total)}</span>
                    </div>
                    {collectedToday != null && total > collectedToday && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>Adelantos registrados</span><span>{fmt(total - collectedToday)}</span>
                        </div>
                    )}
                    {collectedToday != null && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>Cobro de hoy</span><span>{fmt(collectedToday)}</span>
                        </div>
                    )}
                </div>

                {/* Aviso */}
                <div style={{
                    display: 'flex',
                    gap: '0.5rem',
                    alignItems: 'flex-start',
                    background: 'rgba(59,130,246,0.07)',
                    borderRadius: '8px',
                    padding: '0.75rem 1rem',
                    fontSize: '0.82rem',
                    color: 'var(--color-text-secondary)',
                    lineHeight: 1.45,
                }}>
                    <i className="bi bi-info-circle-fill" aria-hidden="true" style={{ color: 'var(--color-primary)', marginTop: '1px', flexShrink: 0 }} />
                    <span>
                        {existingInvoice
                            ? `${tipoLabel} ${existingInvoice.serie}-${String(existingInvoice.correlativo).padStart(8, '0')}. Confirme solo si ya recibió el pago. No se emitirá otro comprobante.`
                            : collectedToday != null
                                ? 'Confirme solo si ya recibió el pago. El cobro se registrará al aceptar SUNAT, incluso si se cierra esta pantalla, mientras la sesión y los saldos sigan vigentes.'
                                : 'Al confirmar se enviará el comprobante a SUNAT y se reservará un correlativo. Esta acción no se puede deshacer inmediatamente.'}
                    </span>
                </div>
            </div>
        </Modal>
    );
};

export default BillingConfirmModal;

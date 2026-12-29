import React, { useEffect, useId, useState } from 'react';
import Modal from './Modal';
import FormDatePicker from './FormDatePicker.jsx';
import CustomSelect from './CustomSelect.jsx';
import { toast } from 'react-hot-toast';
import { useFinanceAccountStateQuery } from '../modules/finance/queries/useFinanceAccountStateQuery.js';
import { useRegisterBulkPaymentMutation } from '../modules/finance/mutations/useRegisterBulkPaymentMutation.js';
import { useEmpresaFiscalQuery } from '../modules/billing/queries/useEmpresaFiscalQuery.js';
import { openPendingStatementPrint } from '../utils/pendingStatementPrint.js';
import '../styles/modal-pago-masivo.css';

const formatCurrency = (value) => {
    const number = parseFloat(value || 0);
    if (Number.isNaN(number)) return 'S/. 0.00';
    return `S/. ${number.toFixed(2)}`;
};

const formatDate = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat('es-PE', { dateStyle: 'medium' }).format(date);
};

export const ModalPagoMasivo = ({ clinica, open, onClose, onPaymentSuccess }) => {
    const montoId = useId();
    const metodoId = useId();
    const referenciaId = useId();
    const fechaId = useId();

    const [montoTotal, setMontoTotal] = useState('');
    const [metodo, setMetodo] = useState('transferencia');
    const [referencia, setReferencia] = useState('');
    const [fechaPago, setFechaPago] = useState(new Date().toISOString().split('T')[0]);
    const [notas] = useState('Abono automático por pago masivo');

    const estadoCuentaQuery = useFinanceAccountStateQuery(clinica?.id, { enabled: open && Boolean(clinica?.id) });
    const registerBulkPaymentMutation = useRegisterBulkPaymentMutation();
    const { data: empresaFiscal } = useEmpresaFiscalQuery();

    const estadoCuenta = estadoCuentaQuery.data || null;
    const loading = estadoCuentaQuery.isFetching && !estadoCuenta;
    const submitting = registerBulkPaymentMutation.isPending;

    useEffect(() => {
        if (!open) {
            setMontoTotal('');
            setReferencia('');
            setMetodo('transferencia');
            setFechaPago(new Date().toISOString().split('T')[0]);
        }
    }, [open]);

    useEffect(() => {
        if (open && estadoCuenta) {
            setMontoTotal(estadoCuenta.saldo_total_pendiente > 0 ? estadoCuenta.saldo_total_pendiente : '');
        }
    }, [open, estadoCuenta]);

    useEffect(() => {
        if (open && estadoCuentaQuery.isError) {
            toast.error(estadoCuentaQuery.error?.message || 'Error al cargar estado de cuenta');
        }
    }, [open, estadoCuentaQuery.isError, estadoCuentaQuery.error]);

    const handleSubmit = async (e) => {
        e.preventDefault();

        const montoNum = parseFloat(montoTotal);
        if (isNaN(montoNum) || montoNum <= 0) {
            toast.error('Ingrese un monto válido mayor a 0');
            return;
        }

        if (estadoCuenta && montoNum > estadoCuenta.saldo_total_pendiente) {
            toast.error('El monto no puede superar el total pendiente');
            return;
        }

        try {
            const result = await registerBulkPaymentMutation.mutateAsync({
                clinica_id: clinica.id,
                monto_total: montoNum,
                metodo,
                referencia,
                fecha_pago: fechaPago,
                notas
            });

            toast.success(`Pago masivo registrado. Se cancelaron/abonaron ${result.pagos_registrados.length} pedidos.`, { duration: 4000 });
            if (onPaymentSuccess) onPaymentSuccess();
            onClose();
        } catch (error) {
            toast.error(error?.message || 'Error al procesar pago masivo');
        }
    };

    const getSimulationPreview = () => {
        if (!estadoCuenta || !estadoCuenta.pedidos_pendientes || estadoCuenta.pedidos_pendientes.length === 0) return null;

        const montoInput = parseFloat(montoTotal) || 0;
        if (montoInput <= 0) return null;

        let restante = montoInput;
        let pedidosAfectados = 0;
        let ultimoPedidoParcial = null;

        for (const pd of estadoCuenta.pedidos_pendientes) {
            if (restante <= 0) break;
            const aPagar = Math.min(pd.saldo, restante);
            restante -= aPagar;
            pedidosAfectados++;

            if (aPagar < pd.saldo) {
                ultimoPedidoParcial = { codigo: pd.codigo, saldoAnterior: pd.saldo, saldoNuevo: pd.saldo - aPagar };
            }
        }

        return { pedidosAfectados, ultimoPedidoParcial };
    };

    const simulacion = getSimulationPreview();
    const hasDebt = Boolean(estadoCuenta && estadoCuenta.saldo_total_pendiente > 0);

    return (
        <Modal
            open={open}
            onClose={onClose}
            title={clinica?.nombre ? `Estado de Cuenta: ${clinica.nombre}` : 'Estado de Cuenta'}
            kicker="Cobranzas • Conciliación global"
            subtitle="Liquidación automática en cascada para pedidos pendientes de pago"
            icon="bi-wallet2"
            size="2xl"
            footer={
                <div className="bulk-pay-footer">
                    <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                            const opened = openPendingStatementPrint({
                                clinica: {
                                    ...clinica,
                                    clinica_nombre: estadoCuenta?.clinica_nombre || clinica?.nombre,
                                    clinica_razon_social: estadoCuenta?.clinica_razon_social,
                                    clinica_ruc: estadoCuenta?.clinica_ruc || clinica?.ruc,
                                    clinica_dni: estadoCuenta?.clinica_dni,
                                    clinica_telefono: estadoCuenta?.clinica_telefono || clinica?.telefono,
                                    clinica_direccion: estadoCuenta?.clinica_direccion || clinica?.direccion,
                                    clinica_contacto: estadoCuenta?.clinica_contacto
                                },
                                pedidos: estadoCuenta?.pedidos_pendientes || [],
                                empresaFiscal
                            });
                            if (!opened) {
                                toast.error('No se pudo abrir la ventana de impresión. Verifica el bloqueador de ventanas emergentes.');
                            }
                        }}
                        disabled={loading || !estadoCuenta || !estadoCuenta.pedidos_pendientes?.length}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                    >
                        <i className="bi bi-printer" aria-hidden="true" /> Imprimir Resumen
                    </button>
                    <div className="bulk-pay-footer-actions">
                        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={submitting}>
                            Cancelar
                        </button>
                        <button
                            type="button"
                            className="btn btn-primary"
                            onClick={handleSubmit}
                            disabled={submitting || !estadoCuenta || !hasDebt || !montoTotal}
                        >
                            {submitting ? 'Procesando...' : 'Registrar Pago Global'}
                        </button>
                    </div>
                </div>
            }
        >
            {loading || !estadoCuenta ? (
                <div className="bulk-pay-loading">
                    <div className="spinner" aria-hidden="true" />
                </div>
            ) : (
                <div className="bulk-pay-layout">
                    <section className="bulk-pay-statement" aria-label="Pedidos pendientes">
                        <div className="bulk-pay-summary">
                            <div>
                                <p className="bulk-pay-summary-label">
                                    <i className="bi bi-clock-history" aria-hidden="true" />
                                    Total pendiente
                                </p>
                                <p className={`bulk-pay-summary-amount${hasDebt ? ' is-debt' : ''}`}>
                                    {formatCurrency(estadoCuenta.saldo_total_pendiente)}
                                </p>
                            </div>
                            <div className="bulk-pay-summary-meta">
                                <span className="badge badge-warning">
                                    {estadoCuenta.pedidos_pendientes.length} pedidos pendientes
                                </span>
                            </div>
                        </div>

                        {estadoCuenta.pedidos_pendientes.length > 0 ? (
                            <div className="data-table-wrapper bulk-pay-table-shell">
                                <table className="data-table">
                                    <thead>
                                        <tr>
                                            <th>Pedido</th>
                                            <th>Fecha</th>
                                            <th className="bulk-pay-num">Total</th>
                                            <th className="bulk-pay-num">Saldo pendiente</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {estadoCuenta.pedidos_pendientes.map((pd) => (
                                            <tr key={pd.id}>
                                                <td className="bulk-pay-code">
                                                    <strong>{pd.codigo}</strong>
                                                    {pd.paciente_nombre ? (
                                                        <span className="bulk-pay-order-sub" title={pd.paciente_nombre}>
                                                            {pd.paciente_nombre}
                                                        </span>
                                                    ) : null}
                                                </td>
                                                <td>{formatDate(pd.fecha || pd.fecha_entrega || pd.created_at)}</td>
                                                <td className="bulk-pay-num">{formatCurrency(pd.total)}</td>
                                                <td className="bulk-pay-num is-debt">{formatCurrency(pd.saldo)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        ) : (
                            <div className="bulk-pay-empty">
                                <i className="bi bi-check-circle bulk-pay-empty-icon" aria-hidden="true" />
                                <p className="bulk-pay-empty-text">Esta clínica no tiene pedidos pendientes de pago.</p>
                            </div>
                        )}
                    </section>

                    <section className="bulk-pay-form" aria-label="Registrar cobranza">
                        <h3 className="bulk-pay-form-title">
                            <i className="bi bi-wallet2" aria-hidden="true" />
                            Registrar cobranza
                        </h3>

                        <div className="bulk-pay-fields">
                            <div className="form-group">
                                <label className="form-label" htmlFor={montoId}>
                                    Monto a abonar <span className="bulk-pay-required" aria-hidden="true">*</span>
                                </label>
                                <div className="form-input-box has-prefix">
                                    <span className="form-input-prefix">S/.</span>
                                    <input
                                        id={montoId}
                                        type="number"
                                        className="form-input bulk-pay-amount-input"
                                        value={montoTotal}
                                        onChange={(e) => setMontoTotal(e.target.value)}
                                        min="0.1"
                                        step="0.1"
                                        placeholder="0.00"
                                        disabled={!hasDebt}
                                        autoFocus
                                    />
                                </div>
                            </div>

                            {simulacion ? (
                                <div className="bulk-pay-cascade" role="status">
                                    <p className="bulk-pay-cascade-title">
                                        <i className="bi bi-arrow-repeat" aria-hidden="true" />
                                        Asignación en cascada
                                    </p>
                                    <p className="bulk-pay-cascade-body">
                                        Este pago cancelará/abonará automáticamente{' '}
                                        <strong>{simulacion.pedidosAfectados} pedidos</strong>
                                        {' '}(del más antiguo al más nuevo).
                                    </p>
                                    {simulacion.ultimoPedidoParcial ? (
                                        <p className="bulk-pay-cascade-note">
                                            El pedido {simulacion.ultimoPedidoParcial.codigo} quedará con saldo de{' '}
                                            {formatCurrency(simulacion.ultimoPedidoParcial.saldoNuevo)}.
                                        </p>
                                    ) : null}
                                </div>
                            ) : null}

                            <div className="form-group">
                                <label className="form-label" htmlFor={metodoId}>
                                    Método de pago <span className="bulk-pay-required" aria-hidden="true">*</span>
                                </label>
                                <CustomSelect
                                    id={metodoId}
                                    value={metodo}
                                    onChange={(e, val) => setMetodo(val)}
                                    options={[
                                        { value: 'transferencia', label: 'Transferencia Bancaria', icon: 'bi-bank', dotColor: '#3b82f6' },
                                        { value: 'yape_plin', label: 'Yape / Plin', icon: 'bi-qr-code-scan', dotColor: '#7c3aed' },
                                        { value: 'efectivo', label: 'Efectivo', icon: 'bi-cash-stack', dotColor: '#10b981' },
                                        { value: 'tarjeta', label: 'Tarjeta (POS)', icon: 'bi-credit-card', dotColor: '#0ea5e9' }
                                    ]}
                                />
                            </div>

                            <div className="bulk-pay-fields-row">
                                <div className="form-group">
                                    <label className="form-label" htmlFor={referenciaId}>
                                        Nº Ref. / Operación
                                    </label>
                                    <div className="form-input-box has-lead">
                                        <i className="bi bi-receipt form-input-lead" aria-hidden="true" />
                                        <input
                                            id={referenciaId}
                                            className="form-input"
                                            value={referencia}
                                            onChange={(e) => setReferencia(e.target.value)}
                                            placeholder="Ej: OP-987654"
                                        />
                                    </div>
                                </div>

                                <div className="form-group">
                                    <label className="form-label" htmlFor={fechaId}>
                                        Fecha de pago
                                    </label>
                                    <FormDatePicker
                                        id={fechaId}
                                        value={fechaPago}
                                        onChange={setFechaPago}
                                        aria-label="Fecha de pago"
                                    />
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            )}
        </Modal>
    );
};

/**
 * pendingStatementPrint.js
 * Generador de Resumen de Pedidos Pendientes (A4 imprimible)
 * Marca Oficial: AFINIX Dental Lab (AFINIX DENTAL LAB S.A.C.)
 */
import logoAfinixPrint from '../assets/branding/logo-light.png';

const AFINIX_PAYMENT_ACCOUNTS = {
    titular: 'AFINIX DENTAL LAB S.A.C.',
    plin: '910 707 060',
    banco: 'Interbank',
    cuentaCorriente: '3003008366999',
    cci: '00330000300836699911'
};

const assetAbsUrl = (assetPath) => {
    if (!assetPath) return '';
    if (/^https?:\/\//i.test(assetPath) || /^data:/i.test(assetPath)) return assetPath;
    return `${window.location.origin}${assetPath.startsWith('/') ? '' : '/'}${assetPath}`;
};

const escapeHtml = (value) => {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
};

const formatCurrency = (value) => {
    const number = parseFloat(value || 0);
    if (Number.isNaN(number)) return 'S/. 0.00';
    return `S/. ${number.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const formatDateShort = (value) => {
    if (!value) return '—';
    const raw = String(value);
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T12:00:00` : raw;
    const date = new Date(normalized);
    if (Number.isNaN(date.getTime())) return raw;
    return new Intl.DateTimeFormat('es-PE', { day: '2-digit', month: 'short', year: 'numeric' }).format(date);
};

const formatEmissionDate = () => new Intl.DateTimeFormat('es-PE', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
}).format(new Date());

const formatOrderWorkDetail = (order) => {
    const product = order?.producto_principal || 'Trabajo dental';
    const piezas = Array.isArray(order?.producto_piezas)
        ? order.producto_piezas.filter(Boolean)
        : [];
    const cantidad = parseInt(order?.producto_cantidad || 0, 10);

    if (piezas.length > 0) {
        const label = piezas.length === 1 ? 'Pza.' : 'Pzas.';
        return {
            product,
            meta: `${label} ${piezas.join(', ')}`
        };
    }

    if (cantidad > 0) {
        return {
            product,
            meta: `${cantidad} ${cantidad === 1 ? 'unidad' : 'unidades'}`
        };
    }

    return { product, meta: '' };
};

export const buildPendingStatementHtml = ({
    clinica = {},
    pedidos = [],
    saldosFavor = [],
    empresaFiscal = null
}) => {
    const razonSocialEmisor = empresaFiscal?.razon_social || 'AFINIX DENTAL LAB S.A.C.';
    const rucEmisor = empresaFiscal?.ruc || '20616033973';
    const direccionEmisor = empresaFiscal?.direccion || 'Calle Piura 316, Mariano Melgar, Arequipa.';
    const logoSrc = assetAbsUrl(logoAfinixPrint);

    const clinicName = clinica?.nombre || clinica?.clinica_nombre || 'Cliente';
    const clinicRazonSocial = clinica?.razon_social || clinica?.clinica_razon_social || '';
    const clinicDoc = clinica?.ruc || clinica?.clinica_ruc || clinica?.dni || clinica?.clinica_dni || '';
    const clinicDocLabel = (clinica?.ruc || clinica?.clinica_ruc) ? 'RUC' : 'DNI';
    const clinicPhone = clinica?.telefono || clinica?.clinica_telefono || '';
    const clinicAddress = clinica?.direccion || clinica?.clinica_direccion || '';
    const clinicContact = clinica?.contacto_nombre || clinica?.clinica_contacto || '';

    const normalizedOrders = Array.isArray(pedidos) ? pedidos : [];
    const totalTrabajos = normalizedOrders.reduce((acc, o) => acc + (parseFloat(o.total) || 0), 0);
    const totalAbonado = normalizedOrders.reduce((acc, o) => acc + (parseFloat(o.pagado ?? o.monto_pagado) || 0), 0);
    const totalPendiente = normalizedOrders.reduce((acc, o) => acc + (parseFloat(o.saldo) || 0), 0);
    const totalSaldoFavor = (Array.isArray(saldosFavor) ? saldosFavor : []).reduce(
        (acc, s) => acc + (parseFloat(s.saldo_disponible) || 0),
        0
    );

    const fechaEmision = formatEmissionDate();
    const countLabel = `${normalizedOrders.length} ${normalizedOrders.length === 1 ? 'pedido pendiente' : 'pedidos pendientes'}`;

    const rowsHtml = normalizedOrders.length > 0
        ? normalizedOrders.map((order) => {
            const pagado = parseFloat(order.pagado ?? order.monto_pagado ?? 0) || 0;
            const work = formatOrderWorkDetail(order);
            const fechaDisplay = formatDateShort(order.fecha || order.fecha_entrega || order.created_at);
            const fechaEntregaDisplay = order.fecha_entrega && order.fecha && order.fecha_entrega !== order.fecha
                ? `<div class="cell-sub">Entrega: ${escapeHtml(formatDateShort(order.fecha_entrega))}</div>`
                : '';

            return `
                <tr>
                    <td class="col-code"><strong>${escapeHtml(order.codigo || '—')}</strong></td>
                    <td class="col-date">
                        <div>${escapeHtml(fechaDisplay)}</div>
                        ${fechaEntregaDisplay}
                    </td>
                    <td class="col-patient">${escapeHtml(order.paciente_nombre || '—')}</td>
                    <td class="col-work">
                        <div class="work-name">${escapeHtml(work.product)}</div>
                        ${work.meta ? `<div class="cell-sub">${escapeHtml(work.meta)}</div>` : ''}
                    </td>
                    <td class="col-num">${formatCurrency(order.total)}</td>
                    <td class="col-num col-muted">${formatCurrency(pagado)}</td>
                    <td class="col-num col-pending">${formatCurrency(order.saldo)}</td>
                </tr>
            `;
        }).join('')
        : '<tr><td colspan="7" class="empty-row">No se registran pedidos pendientes de cancelación.</td></tr>';

    const infoBlocks = [
        `<div class="info-block"><div class="ib-label">Clínica / Cliente</div><div class="ib-value">${escapeHtml(clinicName)}</div>${clinicRazonSocial && clinicRazonSocial !== clinicName ? `<div class="ib-sub">${escapeHtml(clinicRazonSocial)}</div>` : ''}</div>`,
        clinicDoc ? `<div class="info-block"><div class="ib-label">${escapeHtml(clinicDocLabel)}</div><div class="ib-value mono">${escapeHtml(clinicDoc)}</div></div>` : '',
        clinicContact ? `<div class="info-block"><div class="ib-label">Contacto</div><div class="ib-value">${escapeHtml(clinicContact)}</div></div>` : '',
        clinicPhone ? `<div class="info-block"><div class="ib-label">Teléfono</div><div class="ib-value">${escapeHtml(clinicPhone)}</div></div>` : '',
        clinicAddress ? `<div class="info-block info-wide"><div class="ib-label">Dirección</div><div class="ib-value">${escapeHtml(clinicAddress)}</div></div>` : ''
    ].filter(Boolean).join('');

    return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<title>Resumen de Pendientes - ${escapeHtml(clinicName)} | AFINIX Dental Lab</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Segoe UI', system-ui, -apple-system, Arial, sans-serif;
    color: #0A1B33;
    background: #FFFFFF;
    font-size: 11px;
    line-height: 1.4;
  }
  .page {
    max-width: 192mm;
    margin: 0 auto;
    padding: 12mm 12mm 14mm;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    padding-bottom: 12px;
    border-bottom: 3px solid #007BFF;
    margin-bottom: 14px;
  }
  .header-brand img {
    height: 46px;
    width: auto;
    display: block;
    object-fit: contain;
    margin-bottom: 5px;
  }
  .brand-legal {
    font-size: 11px;
    font-weight: 800;
    color: #0A1B33;
    letter-spacing: 0.02em;
  }
  .brand-meta {
    font-size: 9.5px;
    color: #64748B;
    margin-top: 1px;
  }
  .header-doc {
    text-align: right;
    flex-shrink: 0;
  }
  .doc-kicker {
    font-size: 9px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: #007BFF;
  }
  .doc-title {
    font-size: 14px;
    font-weight: 800;
    color: #0A1B33;
    letter-spacing: 0.03em;
    margin-top: 2px;
  }
  .doc-date {
    font-size: 9.5px;
    color: #64748B;
    margin-top: 3px;
  }
  .chip {
    display: inline-block;
    margin-top: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    background: #EFF6FF;
    color: #1D4ED8;
    border: 1px solid #BFDBFE;
    font-size: 10px;
    font-weight: 700;
  }
  .section-title {
    font-size: 9.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: #475569;
    margin: 14px 0 8px;
    padding-bottom: 4px;
    border-bottom: 1px solid #D1D9E6;
  }
  .client-card {
    background: #F8FAFC;
    border: 1px solid #E2E8F0;
    border-radius: 8px;
    padding: 10px 14px;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 18px;
  }
  .info-wide {
    grid-column: 1 / -1;
  }
  .ib-label {
    font-size: 8.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #64748B;
  }
  .ib-value {
    font-size: 11.5px;
    font-weight: 600;
    color: #0A1B33;
    margin-top: 1px;
  }
  .ib-sub {
    font-size: 9.5px;
    color: #64748B;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 10.5px;
  }
  thead {
    display: table-header-group;
  }
  thead tr {
    background: #F1F5F9;
    border-top: 1px solid #CBD5E1;
    border-bottom: 2px solid #CBD5E1;
  }
  th {
    padding: 7px 8px;
    text-align: left;
    font-size: 8.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #475569;
  }
  tbody tr {
    page-break-inside: avoid;
    break-inside: avoid;
    border-bottom: 1px solid #E2E8F0;
  }
  tbody tr:nth-child(even) {
    background: #FAFBFD;
  }
  td {
    padding: 7px 8px;
    vertical-align: top;
    color: #0A1B33;
  }
  .col-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    white-space: nowrap;
    width: 82px;
  }
  .col-date {
    white-space: nowrap;
    width: 92px;
  }
  .col-patient {
    font-weight: 600;
    width: 145px;
  }
  .col-work .work-name {
    font-weight: 500;
  }
  .cell-sub {
    font-size: 9px;
    color: #64748B;
    margin-top: 1px;
  }
  .col-num {
    text-align: right;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    width: 78px;
  }
  .col-muted {
    color: #64748B;
  }
  .col-pending {
    font-weight: 700;
    color: #0A1B33;
  }
  .empty-row {
    text-align: center;
    padding: 18px 8px;
    color: #64748B;
  }
  .bottom-grid {
    margin-top: 16px;
    display: grid;
    grid-template-columns: 1.25fr 0.95fr;
    gap: 14px;
    align-items: stretch;
    page-break-inside: avoid;
    break-inside: avoid;
  }
  .payment-box {
    border: 1px solid #D1D9E6;
    border-radius: 10px;
    padding: 11px 14px;
    background: #F8FAFC;
  }
  .payment-box-title {
    font-size: 9.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.09em;
    color: #007BFF;
    margin-bottom: 8px;
  }
  .payment-row {
    display: flex;
    justify-content: space-between;
    gap: 10px;
    padding: 4px 0;
    border-bottom: 1px dashed #E2E8F0;
    font-size: 10px;
  }
  .payment-row:last-of-type {
    border-bottom: none;
  }
  .payment-label {
    color: #475569;
    font-weight: 600;
  }
  .payment-value {
    color: #0A1B33;
    font-weight: 700;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    text-align: right;
  }
  .payment-note {
    margin-top: 7px;
    font-size: 9px;
    color: #64748B;
    line-height: 1.35;
  }
  .totals-box {
    border: 1px solid #D1D9E6;
    border-radius: 10px;
    overflow: hidden;
    background: #F8FAFC;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .totals-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 14px;
    font-size: 11px;
    border-bottom: 1px solid #E2E8F0;
    font-variant-numeric: tabular-nums;
  }
  .totals-row .t-label {
    color: #475569;
    font-weight: 500;
  }
  .totals-row .t-val {
    font-weight: 600;
    color: #0A1B33;
  }
  .totals-row.is-credit .t-val {
    color: #047857;
  }
  .totals-row.is-grand {
    border-bottom: none;
    background: rgba(0, 123, 255, 0.09);
    padding: 11px 14px;
    font-size: 13.5px;
    font-weight: 800;
    color: #007BFF;
  }
  .totals-row.is-grand .t-label,
  .totals-row.is-grand .t-val {
    color: #007BFF;
    font-weight: 800;
  }
  .footer {
    margin-top: 20px;
    padding-top: 10px;
    border-top: 1px dashed #CBD5E1;
    text-align: center;
    font-size: 9px;
    color: #64748B;
  }
  @page {
    size: A4;
    margin: 8mm;
  }
  @media print {
    body {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .page {
      padding: 4mm 4mm 6mm;
      max-width: none;
    }
  }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    <div class="header-brand">
      <img src="${escapeHtml(logoSrc)}" alt="AFINIX Dental Lab" />
      <div class="brand-legal">${escapeHtml(razonSocialEmisor)}</div>
      <div class="brand-meta">RUC: ${escapeHtml(rucEmisor)} &bull; ${escapeHtml(direccionEmisor)}</div>
    </div>
    <div class="header-doc">
      <div class="doc-kicker">Estado de Cuenta</div>
      <div class="doc-title">RESUMEN DE PENDIENTES</div>
      <div class="doc-date">Emitido: ${escapeHtml(fechaEmision)}</div>
      <span class="chip">${escapeHtml(countLabel)}</span>
    </div>
  </div>

  <div class="client-card">
    ${infoBlocks}
  </div>

  <div class="section-title">Detalle de pedidos pendientes de cancelación</div>
  <table>
    <thead>
      <tr>
        <th>Pedido</th>
        <th>Fecha</th>
        <th>Paciente</th>
        <th>Trabajo / Detalle</th>
        <th class="col-num">Total</th>
        <th class="col-num">Abonado</th>
        <th class="col-num">Pendiente</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>

  <div class="bottom-grid">
    <div class="payment-box">
      <div class="payment-box-title">Medios de pago oficiales</div>
      <div class="payment-row">
        <span class="payment-label">Titular</span>
        <span class="payment-value" style="font-family:inherit">${escapeHtml(AFINIX_PAYMENT_ACCOUNTS.titular)}</span>
      </div>
      <div class="payment-row">
        <span class="payment-label">Plin Empresa</span>
        <span class="payment-value">${escapeHtml(AFINIX_PAYMENT_ACCOUNTS.plin)}</span>
      </div>
      <div class="payment-row">
        <span class="payment-label">${escapeHtml(AFINIX_PAYMENT_ACCOUNTS.banco)} — Cta. Corriente</span>
        <span class="payment-value">${escapeHtml(AFINIX_PAYMENT_ACCOUNTS.cuentaCorriente)}</span>
      </div>
      <div class="payment-row">
        <span class="payment-label">${escapeHtml(AFINIX_PAYMENT_ACCOUNTS.banco)} — CCI</span>
        <span class="payment-value">${escapeHtml(AFINIX_PAYMENT_ACCOUNTS.cci)}</span>
      </div>
      <div class="payment-note">
        Por favor comparta la constancia de transferencia o Plin por WhatsApp para registrar su abono y actualizar sus pedidos pendientes.
      </div>
    </div>

    <div class="totals-box">
      <div>
        <div class="totals-row">
          <span class="t-label">Total de trabajos (${normalizedOrders.length})</span>
          <span class="t-val">${formatCurrency(totalTrabajos)}</span>
        </div>
        <div class="totals-row">
          <span class="t-label">Total abonado</span>
          <span class="t-val">${formatCurrency(totalAbonado)}</span>
        </div>
        ${totalSaldoFavor > 0 ? `
        <div class="totals-row is-credit">
          <span class="t-label">Saldo a favor disponible</span>
          <span class="t-val">${formatCurrency(totalSaldoFavor)}</span>
        </div>` : ''}
      </div>
      <div class="totals-row is-grand">
        <span class="t-label">Total pendiente</span>
        <span class="t-val">${formatCurrency(totalPendiente)}</span>
      </div>
    </div>
  </div>

  <div class="footer">
    Documento informativo de verificación previo al pago &nbsp;&middot;&nbsp; No válido como comprobante de pago tributario &nbsp;&middot;&nbsp; ${escapeHtml(razonSocialEmisor)} &nbsp;&middot;&nbsp; ${escapeHtml(fechaEmision)}
  </div>
</div>
<script>
  window.onload = function () {
    setTimeout(function () { window.print(); }, 150);
  };
<\/script>
</body>
</html>`;
};

export const openPendingStatementPrint = ({
    clinica,
    pedidos,
    saldosFavor = [],
    empresaFiscal = null
}) => {
    const html = buildPendingStatementHtml({ clinica, pedidos, saldosFavor, empresaFiscal });
    const printWindow = window.open('', 'PRINT_PENDING_STATEMENT', 'height=920,width=860');
    if (!printWindow) {
        return false;
    }
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();
    return true;
};

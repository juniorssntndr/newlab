import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAuth } from '../state/AuthContext.jsx';
import OrderWizardShell from '../components/orders/wizard/OrderWizardShell.jsx';
import OrderWizardTimeline from '../components/orders/wizard/OrderWizardTimeline.jsx';
import OrderTeethStep from '../components/orders/wizard/OrderTeethStep.jsx';
import OrderIntakeStep from '../components/orders/wizard/OrderIntakeStep.jsx';
import { AFINIX_LAB_ADDRESS } from '../constants/labInfo.js';
import OrderSelectedProductCard from '../components/orders/wizard/OrderSelectedProductCard.jsx';
import DeliveryDateCoordModal from '../components/orders/wizard/DeliveryDateCoordModal.jsx';
import ProductCatalogCard from '../components/orders/ProductCatalogCard.jsx';
import CustomSelect from '../components/CustomSelect.jsx';
import QuickClinicModal from '../components/orders/QuickClinicModal.jsx';
import { useCreateOrderMutation } from '../modules/orders/mutations/useCreateOrderMutation.js';
import { useOrderComposerState } from '../modules/orders/composer/useOrderComposerState.js';
import { fetchVisibleCatalog, peekVisibleCatalog } from '../modules/orders/catalog/visibleCatalogCache.js';
import { apiClient } from '../services/http/apiClient.js';
import { isClientRole, isTechnicianRole, isVisitorRole } from '../utils/accessControl.js';
import {
    applyExpressSurcharge,
    expressSurchargeAmount,
    formatObservacionesWithIntake,
    ORDER_EXPRESS_SURCHARGE_RATE,
    ORDER_INTAKE_DEFAULT,
} from '../modules/orders/wizard/orderWizardConstants.js';
import {
    clearOrderWizardDraft,
    readOrderWizardDraft,
    saveOrderWizardDraft,
} from '../modules/orders/wizard/orderWizardDraft.js';
import { buildItemSelection, getToothRole } from '../utils/odontograma.js';

const formatDateForInput = (date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const formatDeliveryLabel = (isoDate) => {
    if (!isoDate) return '—';
    const [year, month, day] = String(isoDate).split('-').map(Number);
    if (!year || !month || !day) return isoDate;
    const date = new Date(year, month - 1, day);
    const label = date.toLocaleDateString('es-PE', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
    });
    return label.charAt(0).toUpperCase() + label.slice(1);
};

const formatDeliveryShort = (isoDate) => {
    if (!isoDate) return '';
    const [year, month, day] = String(isoDate).split('-').map(Number);
    if (!year || !month || !day) return String(isoDate);
    return new Date(year, month - 1, day).toLocaleDateString('es-PE', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
    });
};

const calculateEstimatedDeliveryDate = (product, isUrgent) => {
    if (!product) return '';
    const rawDays = Number(product.tiempo_estimado_dias);
    const baseDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.trunc(rawDays) : 5;
    const estimatedDays = isUrgent ? Math.max(1, Math.floor(baseDays / 2)) : baseDays;
    const deliveryDate = new Date();
    deliveryDate.setDate(deliveryDate.getDate() + estimatedDays);
    return formatDateForInput(deliveryDate);
};

const NuevoPedido = () => {
    const { getHeaders, user, refreshUser } = useAuth();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const isClient = isClientRole(user);
    const canSetAgreedPrice = ['admin', 'socio', 'operador'].includes(user?.tipo);
    const preselectProductId = searchParams.get('productoId');
    const warmCatalog = peekVisibleCatalog();
    const startsOnProductPicker = !preselectProductId;

    useEffect(() => {
        if (isTechnicianRole(user) || isVisitorRole(user)) {
            navigate('/pedidos', { replace: true });
        }
    }, [user, navigate]);

    const [clinicas, setClinicas] = useState([]);
    const [quickClinicModalOpen, setQuickClinicModalOpen] = useState(false);
    const [productos, setProductos] = useState(() => warmCatalog?.products || []);
    const [categorias, setCategorias] = useState(() => warmCatalog?.categories || []);
    const [categoryFilter, setCategoryFilter] = useState('all');
    const [productSearch, setProductSearch] = useState('');
    const [form, setForm] = useState({
        clinica_id: user?.clinica_id || '',
        paciente_nombre: '',
        paciente_sexo: '',
        paciente_edad: '',
        fecha_entrega: '',
        observaciones: '',
    });
    const [intakeMode, setIntakeMode] = useState(ORDER_INTAKE_DEFAULT);
    const [intakeNote, setIntakeNote] = useState('');
    const [isExpressOrder, setIsExpressOrder] = useState(false);
    const [error, setError] = useState('');
    const [patientAdvanceAttempted, setPatientAdvanceAttempted] = useState(false);
    const [saving, setSaving] = useState(false);
    /** @type {['paciente'|'piezas'|'confirmar', Function]} */
    const [macroStep, setMacroStep] = useState('paciente');
    const [pickingProduct, setPickingProduct] = useState(startsOnProductPicker);
    const [appliedProductId, setAppliedProductId] = useState(null);
    const [catalogReady, setCatalogReady] = useState(() => Boolean(warmCatalog));
    const [coordinatingDelivery, setCoordinatingDelivery] = useState(false);

    const createOrderMutation = useCreateOrderMutation();
    const {
        items,
        total,
        selectedItem,
        selectedItemId,
        addProduct,
        selectItem,
        updateItemField,
        updateDentalSelection,
    } = useOrderComposerState();

    const daysForProduct = (product, urgent) => {
        if (!product) return null;
        const rawDays = Number(product.tiempo_estimado_dias);
        const baseDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.trunc(rawDays) : 5;
        return urgent ? Math.max(1, Math.floor(baseDays / 2)) : baseDays;
    };

    const productForUi = useMemo(() => {
        const productId = selectedItem?.producto_id || selectedItem?.product?.id || selectedItem?.id;
        const fromCatalog = productos.find((item) => String(item.id) === String(productId));
        return fromCatalog || selectedItem?.product || selectedItem || null;
    }, [productos, selectedItem]);

    const allowsExpress = Boolean(productForUi?.permite_express);

    useEffect(() => {
        if (!allowsExpress && isExpressOrder) {
            setIsExpressOrder(false);
        }
    }, [allowsExpress, isExpressOrder]);

    const standardDays = daysForProduct(productForUi || items[0], false);
    const urgentDays = daysForProduct(productForUi || items[0], true);
    const displayDays = isExpressOrder ? urgentDays : standardDays;
    const productPrice = Number(productForUi?.precio_base ?? selectedItem?.precio_unitario ?? 0);
    const expressSurcharge = expressSurchargeAmount(productPrice, isExpressOrder);
    const displayUnitPrice = applyExpressSurcharge(productPrice, isExpressOrder);

    const location = useLocation();
    const incomingCoupon = location.state?.cupon || searchParams.get('cupon') || '';

    // Estado del cupón de descuento en checkout
    const [couponInput, setCouponInput] = useState(() => incomingCoupon || '');
    const [appliedCoupon, setAppliedCoupon] = useState(null);
    const [validatingCoupon, setValidatingCoupon] = useState(false);
    const [couponError, setCouponError] = useState('');
    const [couponEditorOpen, setCouponEditorOpen] = useState(() => Boolean(incomingCoupon));
    const [agreedPriceDraft, setAgreedPriceDraft] = useState(null);
    const couponRemoveRef = useRef(null);
    const couponInputRef = useRef(null);
    const couponToggleRef = useRef(null);
    const couponRequestRef = useRef(false);
    const couponFocusRequestedRef = useRef(false);

    useEffect(() => {
        if (incomingCoupon) {
            setCouponInput(incomingCoupon);
            setCouponEditorOpen(true);
            toast.success(`¡Cupón ${incomingCoupon} de campaña precargado!`, { icon: '🎟️', id: `cupon-campana-${incomingCoupon}` });
        }
    }, [incomingCoupon]);

    useEffect(() => {
        if (couponEditorOpen && macroStep === 'confirmar' && couponFocusRequestedRef.current) {
            couponInputRef.current?.focus();
            couponFocusRequestedRef.current = false;
        }
    }, [couponEditorOpen, macroStep]);

    useEffect(() => {
        if (appliedCoupon) couponRemoveRef.current?.focus();
    }, [appliedCoupon]);

    const closeCouponEditor = () => {
        if (couponRequestRef.current) return;
        setCouponEditorOpen(false);
        couponToggleRef.current?.focus();
    };

    useEffect(() => {
        const pending = sessionStorage.getItem('afinix_pending_coupon');
        if (pending) {
            setCouponInput(pending);
            setCouponEditorOpen(true);
            sessionStorage.removeItem('afinix_pending_coupon');
        }
    }, []);

    const baseProductTotal = useMemo(() => {
        return Number(total || 0);
    }, [total]);

    const expressSurchargeTotal = useMemo(() => {
        if (!isExpressOrder || baseProductTotal <= 0) return 0;
        return Number((baseProductTotal * ORDER_EXPRESS_SURCHARGE_RATE).toFixed(2));
    }, [baseProductTotal, isExpressOrder]);

    const discountAmount = useMemo(() => {
        if (!appliedCoupon || baseProductTotal <= 0) return 0;
        if (appliedCoupon.tipo === 'porcentaje') {
            let calc = (baseProductTotal * Number(appliedCoupon.valor)) / 100;
            if (appliedCoupon.tope_descuento_maximo && calc > Number(appliedCoupon.tope_descuento_maximo)) {
                calc = Number(appliedCoupon.tope_descuento_maximo);
            }
            return Math.min(calc, baseProductTotal);
        }
        return Math.min(Number(appliedCoupon.valor), baseProductTotal);
    }, [appliedCoupon, baseProductTotal]);

    const baseOrderTotal = useMemo(() => {
        return Number((baseProductTotal + expressSurchargeTotal).toFixed(2));
    }, [baseProductTotal, expressSurchargeTotal]);

    const editingAgreedPrice = canSetAgreedPrice && agreedPriceDraft?.itemId === selectedItemId;
    const agreedPriceText = editingAgreedPrice ? agreedPriceDraft.amount : '';
    const agreedUnitPrice = Number(agreedPriceText.trim().replace(',', '.'));
    const agreedPriceValid = /^\d+(?:[.,]\d{1,2})?$/.test(agreedPriceText.trim())
        && agreedUnitPrice > 0 && agreedUnitPrice <= 100000;
    const billableUnits = items.reduce((count, item) => count + item.cantidad, 0);
    const displayTotal = editingAgreedPrice && agreedPriceValid
        ? Math.round(agreedUnitPrice * billableUnits * 100) / 100
        : Math.max(0, Number((baseProductTotal - discountAmount + expressSurchargeTotal).toFixed(2)));

    const handleApplyCoupon = async () => {
        if (editingAgreedPrice || !couponInput.trim() || couponRequestRef.current) return;
        couponRequestRef.current = true;
        setValidatingCoupon(true);
        setCouponError('');
        try {
            const res = await apiClient.post('/marketing/cupones/validar', {
                codigo: couponInput.trim(),
                clinica_id: form.clinica_id || user?.clinica_id,
                subtotal: baseProductTotal
            }, { headers: getHeaders() });

            const payload = res?.data !== undefined ? res.data : res;

            if (payload?.valido) {
                setAppliedCoupon(payload.descuento);
                setCouponError('');
                toast.success(`¡Cupón ${payload.descuento.codigo} aplicado!`);
            } else {
                setCouponError(payload?.error || 'Cupón inválido');
                toast.error(payload?.error || 'Cupón inválido');
            }
        } catch (err) {
            const msg = err.response?.data?.error || 'Error al validar cupón';
            setCouponError(msg);
            toast.error(msg);
        } finally {
            couponRequestRef.current = false;
            setValidatingCoupon(false);
        }
    };

    const handleRemoveCoupon = () => {
        setAppliedCoupon(null);
        setCouponInput('');
        setCouponError('');
        toast('Cupón removido', { icon: 'ℹ️' });
    };
    const priceLabel = productPrice > 0 ? `S/. ${displayUnitPrice.toFixed(2)}` : null;
    const etaLabel = displayDays
        ? `Entrega: ${displayDays} día${displayDays === 1 ? '' : 's'}${form.fecha_entrega ? ` · ${formatDeliveryShort(form.fecha_entrega)}` : ''}`
        : null;
    const priceNote = isExpressOrder && expressSurcharge > 0
        ? `Incluye recargo express +${Math.round(ORDER_EXPRESS_SURCHARGE_RATE * 100)}% (S/. ${expressSurcharge.toFixed(2)})`
        : null;

    const goToProductSelection = () => {
        setPickingProduct(true);
        setMacroStep('paciente');
    };

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            try {
                const catalogPromise = fetchVisibleCatalog(getHeaders);
                const clinicsPromise = isClient
                    ? Promise.resolve([])
                    : apiClient('/clinicas', { headers: getHeaders() });
                const [{ products, categories }, clinics] = await Promise.all([
                    catalogPromise,
                    clinicsPromise,
                ]);
                if (cancelled) return;
                setProductos(products);
                setCategorias(categories);
                setClinicas(Array.isArray(clinics) ? clinics : []);
                setCatalogReady(true);
            } catch (err) {
                if (!cancelled) setError(err.message || 'No se pudo cargar el catálogo');
            }
        };
        load();
        return () => {
            cancelled = true;
        };
    }, [getHeaders, isClient]);

    // Clínica del cliente: no esperar /clinicas (evita flash "Tu clínica")
    useEffect(() => {
        if (!user?.clinica_id) return;
        setForm((prev) => (
            String(prev.clinica_id) === String(user.clinica_id)
                ? prev
                : { ...prev, clinica_id: user.clinica_id }
        ));
    }, [user?.clinica_id]);

    const handleQuickClinicCreated = (newClinic) => {
        if (!newClinic?.id) return;
        setClinicas((prev) => [newClinic, ...prev.filter((c) => String(c.id) !== String(newClinic.id))]);
        setForm((prev) => ({ ...prev, clinica_id: String(newClinic.id) }));
    };

    // Rescatar dirección del consultorio si la sesión local aún no la traía en memoria
    useEffect(() => {
        if (isClient && user && !user.clinica_direccion && typeof refreshUser === 'function') {
            refreshUser().catch(() => {});
        }
    }, [isClient, user?.id, user?.clinica_direccion, refreshUser]);

    useEffect(() => {
        const draft = readOrderWizardDraft();
        if (!draft) return;
        if (draft.form) {
            setForm((prev) => ({
                ...prev,
                ...draft.form,
                clinica_id: user?.clinica_id || draft.form.clinica_id || prev.clinica_id,
            }));
        }
        if (draft.intakeMode) setIntakeMode(draft.intakeMode);
        if (typeof draft.intakeNote === 'string') setIntakeNote(draft.intakeNote);
        if (typeof draft.isExpressOrder === 'boolean') setIsExpressOrder(draft.isExpressOrder);
    }, [user?.clinica_id]);



    useEffect(() => {
        if (!preselectProductId || productos.length === 0) return;
        if (String(appliedProductId) === String(preselectProductId)) return;

        const product = productos.find((item) => String(item.id) === String(preselectProductId));
        if (!product) return;

        const itemId = addProduct(product);
        selectItem(itemId);
        if (isExpressOrder) updateItemField(itemId, 'es_urgente', true);
        setAppliedProductId(String(product.id));
        setMacroStep('paciente');
        setPickingProduct(false);
        clearOrderWizardDraft();
    }, [
        preselectProductId,
        productos,
        appliedProductId,
        addProduct,
        selectItem,
        isExpressOrder,
        updateItemField,
    ]);

    useEffect(() => {
        if (!catalogReady || preselectProductId) return;
        if (items.length > 0) return;
        setPickingProduct(true);
    }, [catalogReady, preselectProductId, items.length]);

    useEffect(() => {
        if (!selectedItemId && items.length > 0) {
            selectItem(items[0].id);
        }
    }, [items, selectedItemId, selectItem]);

    const selectedClinic = useMemo(
        () => clinicas.find((clinic) => String(clinic.id) === String(form.clinica_id)) || null,
        [clinicas, form.clinica_id]
    );
    const clinicDisplayName = selectedClinic?.nombre || user?.clinica_nombre || '';
    const awaitingPreselectedProduct = Boolean(preselectProductId) && !selectedItem;
    const productCardLoading = !catalogReady || awaitingPreselectedProduct;

    const clinicOptions = useMemo(() => {
        return (clinicas || []).map((clinic) => ({
            value: String(clinic.id),
            label: clinic.nombre,
            icon: 'bi-hospital',
        }));
    }, [clinicas]);

    const filteredProductos = useMemo(() => {
        const query = productSearch.trim().toLowerCase();
        return productos.filter((product) => {
            const byCat = categoryFilter === 'all'
                || String(product.categoria_id) === String(categoryFilter);
            const byQuery = !query
                || product.nombre?.toLowerCase().includes(query)
                || product.categoria_nombre?.toLowerCase().includes(query);
            return byCat && byQuery;
        });
    }, [productos, categoryFilter, productSearch]);

    const estimatedDeliveryDate = useMemo(() => {
        const selectedProduct = productForUi || items[0]?.product || items[0] || null;
        return calculateEstimatedDeliveryDate(selectedProduct, isExpressOrder);
    }, [productForUi, items, isExpressOrder]);

    useEffect(() => {
        setForm((prev) => {
            if (!estimatedDeliveryDate) return prev;
            // Solo autoajusta si no hay fecha o si quedó por debajo del mínimo del lab.
            if (!prev.fecha_entrega || prev.fecha_entrega < estimatedDeliveryDate) {
                return { ...prev, fecha_entrega: estimatedDeliveryDate };
            }
            return prev;
        });
    }, [estimatedDeliveryDate]);

    const isCoordinatedDelivery = Boolean(
        estimatedDeliveryDate
        && form.fecha_entrega
        && form.fecha_entrega > estimatedDeliveryDate
    );

    const setDeliveryDate = (nextDate) => {
        const safeDate = estimatedDeliveryDate && nextDate && nextDate < estimatedDeliveryDate
            ? estimatedDeliveryDate
            : nextDate;
        setForm((prev) => ({ ...prev, fecha_entrega: safeDate || estimatedDeliveryDate || '' }));
    };

    const needsDental = !!selectedItem?.requiresDentalSelection;

    const checklistItems = useMemo(() => {
        const productDone = items.length > 0;
        const stepOrder = { paciente: 0, piezas: 1, confirmar: 2 };
        // En picker de producto aún no hay paso activo en la guía.
        const currentIndex = pickingProduct ? -1 : (stepOrder[macroStep] ?? 0);

        const statusFor = (stepKey) => {
            const stepIndex = stepOrder[stepKey];
            if (stepIndex < currentIndex) return 'done';
            if (stepIndex === currentIndex) return 'current';
            return 'pending';
        };

        const piezasDetail = (() => {
            if (needsDental) {
                const teethCount = selectedItem?.piezas_dentales?.length || 0;
                let teeth = 'Sin piezas aún';
                if (teethCount > 0) {
                    const modo = selectedItem?.modo_odontograma || selectedItem?.product?.modo_odontograma;
                    if (modo === 'arcada') {
                        teeth = `${selectedItem.cantidad || 1} arcada(s)`;
                    } else if (modo === 'guia_quirurgica') {
                        teeth = `${teethCount} sitio(s) · ${selectedItem.cantidad || 1} guía(s)`;
                    } else {
                        teeth = `${teethCount} pieza(s)`;
                    }
                }
                return selectedItem?.color_vita ? `${teeth} · ${selectedItem.color_vita}` : teeth;
            }
            return selectedItem?.color_vita || 'Sin tono aún';
        })();

        return [
            {
                id: 'paciente',
                label: 'Paciente y prioridad',
                description: 'Datos del caso y entrega estándar o express.',
                detail: productDone
                    ? (form.paciente_nombre?.trim() || selectedItem?.nombre || 'Producto listo')
                    : 'Elige un producto primero',
                status: statusFor('paciente'),
            },
            {
                id: 'piezas',
                label: needsDental ? 'Piezas e indicaciones' : 'Tono e indicaciones',
                description: needsDental
                    ? 'Selecciona las piezas en el odontograma.'
                    : 'Define tono e instrucciones del trabajo.',
                detail: piezasDetail,
                status: statusFor('piezas'),
            },
            {
                id: 'confirmar',
                label: 'Confirmar e ingreso',
                description: 'Revisa el resumen y cómo llega el caso al lab.',
                detail: intakeMode || 'Pendiente de coordinar',
                status: statusFor('confirmar'),
            },
        ];
    }, [
        items.length,
        form.paciente_nombre,
        needsDental,
        selectedItem,
        macroStep,
        pickingProduct,
        intakeMode,
    ]);

    const closeWizard = () => navigate('/pedidos');

    const goBack = () => {
        setError('');
        if (pickingProduct) {
            if (items.length > 0) {
                setPickingProduct(false);
                return;
            }
            closeWizard();
            return;
        }
        if (macroStep === 'confirmar') {
            setMacroStep('piezas');
            return;
        }
        if (macroStep === 'piezas') {
            setMacroStep('paciente');
            return;
        }
        closeWizard();
    };

    const handleProductPick = (producto) => {
        const itemId = addProduct(producto);
        selectItem(itemId);
        if (isExpressOrder) updateItemField(itemId, 'es_urgente', true);
        setError('');
        setPickingProduct(false);
        setMacroStep('paciente');
    };

    const patientAge = String(form.paciente_edad ?? '').trim();
    const patientAgeValid = /^\d{1,3}$/.test(patientAge) && Number(patientAge) <= 120;
    const patientNameValid = Boolean(form.paciente_nombre?.trim());
    const patientSexValid = ['femenino', 'masculino'].includes(form.paciente_sexo);
    const patientClinicValid = Boolean(form.clinica_id);
    const patientNameInvalid = patientAdvanceAttempted && !patientNameValid;
    const patientSexInvalid = patientAdvanceAttempted && !patientSexValid;
    const patientAgeInvalid = patientAdvanceAttempted && !patientAgeValid;
    const patientClinicInvalid = patientAdvanceAttempted && !patientClinicValid;
    const showPatientError = patientNameInvalid || patientSexInvalid || patientAgeInvalid || patientClinicInvalid;

    const continueFromPaciente = () => {
        if (!patientClinicValid || !patientNameValid || !patientSexValid || !patientAgeValid) {
            setPatientAdvanceAttempted(true);
            const firstInvalidId = !patientClinicValid
                ? 'wizard-clinica'
                : !patientNameValid
                    ? 'wizard-paciente'
                    : !patientSexValid
                        ? 'wizard-paciente-sexo-femenino'
                        : 'wizard-paciente-edad';
            requestAnimationFrame(() => document.getElementById(firstInvalidId)?.focus());
            return;
        }
        if (!items.length) {
            setError('Elige un producto para continuar.');
            goToProductSelection();
            return;
        }
        setPatientAdvanceAttempted(false);
        setError('');
        setMacroStep('piezas');
    };

    const continueFromTeeth = () => {
        if (needsDental && (!selectedItem?.piezas_dentales || selectedItem.piezas_dentales.length < 1)) {
            setError('Selecciona al menos un diente.');
            return;
        }
        const modo = selectedItem?.modo_odontograma || selectedItem?.product?.modo_odontograma;
        const toneRequired = modo !== 'arcada' && modo !== 'guia_quirurgica';
        if (toneRequired && !String(selectedItem?.color_vita || '').trim()) {
            setError('Elige un tono para continuar.');
            return;
        }
        setError('');
        setMacroStep('confirmar');
    };

    const handleSubmit = async () => {
        if (editingAgreedPrice && !agreedPriceValid) {
            setError('Ingresa un precio acordado válido con hasta dos decimales.');
            return;
        }
        if (!form.clinica_id || !form.paciente_nombre || !form.fecha_entrega || items.length === 0) {
            setError('Completa clínica, paciente, fecha de entrega y al menos un producto.');
            return;
        }
        if (items.some((item) => item.requiresDentalSelection && (!item.piezas_dentales || item.piezas_dentales.length === 0))) {
            setError('Cada ítem clínico debe tener al menos una pieza seleccionada.');
            return;
        }
        if (!intakeMode) {
            setError('Elige cómo llegará el caso al laboratorio.');
            return;
        }

        setSaving(true);
        setError('');
        try {
            const observaciones = formatObservacionesWithIntake(
                intakeMode,
                [intakeNote, form.observaciones].filter(Boolean).join('\n')
            );
            const pedido = await createOrderMutation.mutateAsync({
                ...form,
                observaciones,
                es_urgente: isExpressOrder,
                descuento_codigo: editingAgreedPrice ? null : appliedCoupon?.codigo ?? null,
                ...(editingAgreedPrice && { precio_unitario_acordado: agreedUnitPrice }),
                items: items.map((item) => {
                    const baseUnit = Number(item.precio_unitario || item.precio_base || 0);
                    return {
                        ...item,
                        es_urgente: isExpressOrder,
                        precio_unitario: applyExpressSurcharge(baseUnit, isExpressOrder),
                    };
                }),
            });
            navigate(`/pedidos/${pedido.id}`);
        } catch (submitError) {
            setError(submitError.message);
        } finally {
            setSaving(false);
        }
    };

    const stepTitle = (() => {
        if (pickingProduct) return 'Producto';
        if (macroStep === 'confirmar') return 'Confirmar pedido';
        if (macroStep === 'piezas') return needsDental ? null : 'Tono e instrucciones';
        return null;
    })();

    const showChecklist = !pickingProduct;

    return (
        <OrderWizardShell
            macroStep={macroStep}
            title={stepTitle}
            subtitle={null}
            onBack={goBack}
            onClose={closeWizard}
        >
            {error ? (
                <div className="login-error order-composer-error-banner" role="alert" aria-live="assertive">
                    <i className="bi bi-exclamation-circle" aria-hidden="true"></i> {error}
                </div>
            ) : null}

            <div className={`order-wizard-layout${showChecklist ? '' : ' is-full'}`}>
                {showChecklist ? (
                    <aside className="order-wizard-aside desktop-only" aria-label="Progreso del caso">
                        <OrderWizardTimeline
                            items={checklistItems}
                            title="Caso rápido"
                            subtitle="Completa el pedido en 3 pasos claros."
                        />
                    </aside>
                ) : null}

                <section className="order-wizard-main">
                    {pickingProduct ? (
                        <div className="order-wizard-card">
                            <div className="order-wizard-product-toolbar productos-filters-row">
                                <div className="search-box productos-search-box">
                                    <i className="bi bi-search"></i>
                                    <input
                                        className="form-input"
                                        placeholder="Buscar producto..."
                                        value={productSearch}
                                        onChange={(e) => setProductSearch(e.target.value)}
                                        disabled={!catalogReady}
                                    />
                                </div>
                                <div className="productos-filter-chips" role="group" aria-label="Filtrar por categoría">
                                    <button
                                        type="button"
                                        className={`btn btn-sm pedidos-filter-chip${categoryFilter === 'all' ? ' is-active' : ''}`}
                                        onClick={() => setCategoryFilter('all')}
                                        disabled={!catalogReady}
                                    >
                                        Todos
                                    </button>
                                    {categorias.map((cat) => (
                                        <button
                                            key={cat.id}
                                            type="button"
                                            className={`btn btn-sm pedidos-filter-chip${String(categoryFilter) === String(cat.id) ? ' is-active' : ''}`}
                                            onClick={() => setCategoryFilter(String(categoryFilter) === String(cat.id) ? 'all' : String(cat.id))}
                                            disabled={!catalogReady}
                                        >
                                            {cat.nombre}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            {!catalogReady ? (
                                <div className="order-wizard-product-grid catalog-products-grid" aria-busy="true" aria-label="Cargando catálogo">
                                    {[1, 2, 3, 4, 5, 6].map((i) => (
                                        <div key={i} className="skeleton catalog-product-skeleton" />
                                    ))}
                                </div>
                            ) : filteredProductos.length === 0 ? (
                                <p className="order-wizard-empty-hint">No hay productos visibles para mostrar.</p>
                            ) : (
                                <div className="order-wizard-product-grid catalog-products-grid">
                                    {filteredProductos.map((product) => (
                                        <ProductCatalogCard
                                            key={product.id}
                                            producto={product}
                                            ctaLabel="Seleccionar"
                                            ctaIcon="bi-check2-circle"
                                            onOrder={() => handleProductPick(product)}
                                        />
                                    ))}
                                </div>
                            )}
                        </div>
                    ) : null}

                    {!pickingProduct && macroStep === 'paciente' ? (
                        <div className="order-wizard-card order-wizard-card-paciente">
                            {selectedItem ? (
                                <OrderSelectedProductCard
                                    product={productForUi}
                                    variant="featured"
                                    onChange={goToProductSelection}
                                    priceLabel={priceLabel}
                                    etaLabel={etaLabel}
                                    priceNote={priceNote}
                                />
                            ) : productCardLoading ? (
                                <OrderSelectedProductCard loading variant="featured" />
                            ) : (
                                <OrderSelectedProductCard
                                    empty
                                    variant="featured"
                                    emptyHint="Selecciona un producto del catálogo"
                                    emptyActionLabel="Elegir producto"
                                    onEmptyAction={() => setPickingProduct(true)}
                                />
                            )}

                            <div className="order-wizard-paciente-body">
                                <div className="order-wizard-paciente-fields">
                                    {!isClient ? (
                                        <div className={`form-group order-wizard-clinic-field${patientClinicInvalid ? ' is-invalid' : ''}`}>
                                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                                                <label className="form-label" htmlFor="wizard-clinica" style={{ margin: 0 }}>
                                                    <i className="bi bi-hospital" aria-hidden="true" style={{ marginRight: '0.4rem', color: 'var(--color-primary)' }}></i>
                                                    <span>Clínica <span className="order-wizard-required" aria-hidden="true">*</span></span>
                                                </label>
                                                {!user?.clinica_id && (
                                                    <button
                                                        type="button"
                                                        className="btn btn-ghost btn-xs"
                                                        onClick={() => setQuickClinicModalOpen(true)}
                                                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', color: 'var(--color-primary, #0284c7)', fontWeight: 650, fontSize: '0.8rem', padding: '0.15rem 0.5rem' }}
                                                    >
                                                        <i className="bi bi-plus-circle-fill" />
                                                        <span>+ Nueva Clínica / Doctor</span>
                                                    </button>
                                                )}
                                            </div>
                                            <CustomSelect
                                                id="wizard-clinica"
                                                options={clinicOptions}
                                                value={form.clinica_id ? String(form.clinica_id) : ''}
                                                onChange={(_, val) => setForm((prev) => ({ ...prev, clinica_id: val }))}
                                                placeholder="Seleccionar clínica..."
                                                searchable
                                                disabled={Boolean(user?.clinica_id)}
                                            />
                                        </div>
                                    ) : null}

                                    <div className="form-group order-wizard-paciente-name-field">
                                        <label className="form-label order-wizard-paciente-label" htmlFor="wizard-paciente">
                                            <i className="bi bi-person" aria-hidden="true"></i>
                                            <span>Nombre del paciente <span className="order-wizard-required" aria-hidden="true">*</span></span>
                                        </label>
                                        <input
                                            id="wizard-paciente"
                                            className="form-input order-wizard-paciente-control"
                                            value={form.paciente_nombre}
                                            onChange={(e) => setForm((prev) => ({ ...prev, paciente_nombre: e.target.value }))}
                                            placeholder="Nombre del paciente"
                                            autoComplete="name"
                                            required
                                            aria-required="true"
                                            aria-invalid={patientNameInvalid}
                                            aria-describedby={patientNameInvalid ? 'wizard-paciente-error' : undefined}
                                        />
                                    </div>

                                    <div className="order-wizard-paciente-meta-row">
                                        <div className="form-group">
                                            <span className="form-label order-wizard-paciente-label" id="wizard-paciente-sexo-label">
                                                <i className="bi bi-gender-ambiguous" aria-hidden="true"></i>
                                                <span>Sexo <span className="order-wizard-required" aria-hidden="true">*</span></span>
                                            </span>
                                            <div className="order-wizard-sexo-toggle" role="group" aria-labelledby="wizard-paciente-sexo-label" aria-invalid={patientSexInvalid} aria-describedby={patientSexInvalid ? 'wizard-paciente-error' : undefined}>
                                                <button
                                                    id="wizard-paciente-sexo-femenino"
                                                    type="button"
                                                    className={`order-wizard-sexo-btn${form.paciente_sexo === 'femenino' ? ' is-active' : ''}`}
                                                    onClick={() => setForm((prev) => ({ ...prev, paciente_sexo: prev.paciente_sexo === 'femenino' ? '' : 'femenino' }))}
                                                    aria-pressed={form.paciente_sexo === 'femenino'}
                                                    aria-label="Femenino"
                                                    aria-invalid={patientSexInvalid}
                                                    aria-describedby={patientSexInvalid ? 'wizard-paciente-error' : undefined}
                                                >
                                                    <i className="bi bi-gender-female" aria-hidden="true"></i>
                                                    <span className="order-wizard-sexo-text-full">Femenino</span>
                                                    <span className="order-wizard-sexo-text-short">F</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className={`order-wizard-sexo-btn${form.paciente_sexo === 'masculino' ? ' is-active' : ''}`}
                                                    onClick={() => setForm((prev) => ({ ...prev, paciente_sexo: prev.paciente_sexo === 'masculino' ? '' : 'masculino' }))}
                                                    aria-pressed={form.paciente_sexo === 'masculino'}
                                                    aria-label="Masculino"
                                                    aria-invalid={patientSexInvalid}
                                                    aria-describedby={patientSexInvalid ? 'wizard-paciente-error' : undefined}
                                                >
                                                    <i className="bi bi-gender-male" aria-hidden="true"></i>
                                                    <span className="order-wizard-sexo-text-full">Masculino</span>
                                                    <span className="order-wizard-sexo-text-short">M</span>
                                                </button>
                                            </div>
                                        </div>

                                        <div className="form-group">
                                            <label className="form-label order-wizard-paciente-label" htmlFor="wizard-paciente-edad">
                                                <i className="bi bi-calendar2-week" aria-hidden="true"></i>
                                                <span>Edad <span className="order-wizard-required" aria-hidden="true">*</span></span>
                                            </label>
                                            <input
                                                id="wizard-paciente-edad"
                                                type="number"
                                                min="0"
                                                max="120"
                                                className="form-input order-wizard-paciente-control"
                                                value={form.paciente_edad}
                                                onChange={(e) => setForm((prev) => ({ ...prev, paciente_edad: e.target.value }))}
                                                placeholder="Ej. 34"
                                                inputMode="numeric"
                                                required
                                                aria-required="true"
                                                aria-invalid={patientAgeInvalid}
                                                aria-describedby={patientAgeInvalid ? 'wizard-paciente-error' : undefined}
                                            />
                                        </div>
                                    </div>
                                    {showPatientError ? (
                                        <div id="wizard-paciente-error" className="order-wizard-paciente-error" role="alert">
                                            <i className="bi bi-exclamation-circle" aria-hidden="true"></i>
                                            Introduce los datos para continuar.
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <div className="order-wizard-paciente-footer">
                                {allowsExpress ? (
                                    <div className="order-wizard-urgency-block">
                                        <button
                                            type="button"
                                            className={`order-wizard-express${isExpressOrder ? ' is-on' : ''}`}
                                            onClick={() => setIsExpressOrder((prev) => !prev)}
                                            aria-pressed={isExpressOrder}
                                            aria-label={
                                                isExpressOrder
                                                    ? `Pedido Express activo (Entrega hoy), +${Math.round(ORDER_EXPRESS_SURCHARGE_RATE * 100)}%`
                                                    : `Activar Pedido Express (Entrega hoy), +${Math.round(ORDER_EXPRESS_SURCHARGE_RATE * 100)}%`
                                            }
                                        >
                                            <div className="order-wizard-express-main">
                                                <div className="order-wizard-express-copy">
                                                    <strong>
                                                        <i className="bi bi-lightning-charge-fill" aria-hidden="true"></i>
                                                        Entrega Mismo Día (Express)
                                                    </strong>
                                                    <span className="order-wizard-express-badge">
                                                        +{Math.round(ORDER_EXPRESS_SURCHARGE_RATE * 100)}%
                                                    </span>
                                                    {productPrice > 0 ? (
                                                        <span className="order-wizard-express-price">
                                                            {isExpressOrder
                                                                ? `S/. ${applyExpressSurcharge(productPrice, true).toFixed(2)}`
                                                                : `S/. ${productPrice.toFixed(2)} → ${applyExpressSurcharge(productPrice, true).toFixed(2)}`}
                                                        </span>
                                                    ) : null}
                                                </div>
                                                <div className="order-wizard-express-subtitle">
                                                    Fabricación prioritaria para entrega garantizada en el mismo día.
                                                </div>
                                            </div>
                                            <span
                                                className="order-wizard-express-switch"
                                                role="presentation"
                                                aria-hidden="true"
                                            >
                                                <span className="order-wizard-express-knob"></span>
                                            </span>
                                        </button>
                                    </div>
                                ) : null}
                                <button
                                    type="button"
                                    className="btn btn-primary order-wizard-paciente-cta"
                                    onClick={continueFromPaciente}
                                >
                                    Continuar a piezas
                                </button>
                            </div>
                        </div>
                    ) : null}

                    {!pickingProduct && macroStep === 'piezas' && selectedItem ? (
                        <OrderTeethStep
                            product={productForUi || selectedItem.product || selectedItem}
                            selection={selectedItem}
                            productLabel={selectedItem.nombre || 'Trabajo'}
                            showOdontogram={needsDental}
                            colorVita={selectedItem.color_vita || ''}
                            guiaColor={selectedItem.guia_color || 'vita'}
                            notes={selectedItem.notas || ''}
                            onColorChange={(value) => updateItemField(selectedItem.id, 'color_vita', value)}
                            onGuiaColorChange={(value) => updateItemField(selectedItem.id, 'guia_color', value)}
                            onNotesChange={(value) => updateItemField(selectedItem.id, 'notas', value)}
                            onChange={(dentalData) => updateDentalSelection(selectedItem.id, dentalData)}
                            onClear={() => updateDentalSelection(selectedItem.id, buildItemSelection([], false))}
                            onContinue={continueFromTeeth}
                        />
                    ) : null}

                    {!pickingProduct && macroStep === 'confirmar' ? (
                        <div className="order-wizard-card order-wizard-confirm">
                            <section
                                className="order-wizard-confirm-section order-wizard-confirm-ingreso"
                                aria-label="Ingreso del caso"
                            >
                                <OrderIntakeStep
                                    compact
                                    value={intakeMode}
                                    onChange={setIntakeMode}
                                    note={intakeNote}
                                    onNoteChange={setIntakeNote}
                                    title="¿Cómo llegará el caso?"
                                    labAddress={user?.laboratorio_direccion || AFINIX_LAB_ADDRESS}
                                    clinicAddress={
                                        selectedClinic?.direccion
                                        || user?.clinica_direccion
                                        || ''
                                    }
                                    patientName={form.paciente_nombre}
                                    productName={selectedItem?.nombre || productForUi?.nombre || ''}
                                />
                            </section>

                            <section
                                className="order-wizard-confirm-section order-wizard-confirm-datos"
                                aria-label="Datos del caso"
                            >
                                <h3 className="order-wizard-confirm-section-title">Resumen del caso</h3>
                                <div className="order-wizard-confirm-stack">
                                    <div className="order-wizard-confirm-stat order-wizard-confirm-stat-paciente">
                                        <div className="order-wizard-confirm-stat-copy">
                                            <span className="order-wizard-confirm-label">
                                                <i className="bi bi-person" aria-hidden="true"></i>
                                                Paciente
                                            </span>
                                            <div className="order-wizard-confirm-patient-row">
                                                <strong>{form.paciente_nombre}</strong>
                                                {(form.paciente_sexo || form.paciente_edad) && (
                                                    <span className="order-wizard-confirm-meta-badge">
                                                        {form.paciente_sexo && (
                                                            <i className={`bi ${form.paciente_sexo === 'femenino' ? 'bi-gender-female' : 'bi-gender-male'}`} aria-hidden="true" />
                                                        )}
                                                        {[
                                                            form.paciente_sexo ? (form.paciente_sexo === 'femenino' ? 'Femenino' : 'Masculino') : null,
                                                            form.paciente_edad ? `${form.paciente_edad} años` : null
                                                        ].filter(Boolean).join(' · ')}
                                                    </span>
                                                )}
                                            </div>
                                            {!isClient && selectedClinic?.nombre && (
                                                <div className="order-wizard-confirm-clinic-row">
                                                    <i className="bi bi-hospital" aria-hidden="true" />
                                                    <span>{selectedClinic.nombre}</span>
                                                </div>
                                            )}
                                        </div>
                                    </div>

                                    <ul className="order-wizard-confirm-items">
                                        {items.map((item) => {
                                            const teeth = Array.isArray(item.piezas_dentales) ? item.piezas_dentales : [];
                                            const tone = String(item.color_vita || '').trim();
                                            return (
                                                <li key={item.id} className="order-wizard-confirm-item is-text-only">
                                                    <div className="order-wizard-confirm-item-main">
                                                        <strong>{item.nombre}</strong>
                                                        <div className="order-wizard-confirm-clinical">
                                                            {teeth.length > 0 ? (
                                                                <div
                                                                    className={[
                                                                        'order-wizard-confirm-teeth',
                                                                        teeth.length > 24 ? 'is-dense-xl' : '',
                                                                        teeth.length > 16 && teeth.length <= 24 ? 'is-dense-lg' : '',
                                                                        teeth.length > 8 && teeth.length <= 16 ? 'is-dense-md' : '',
                                                                    ].filter(Boolean).join(' ')}
                                                                    data-count={teeth.length}
                                                                    aria-label="Piezas seleccionadas"
                                                                >
                                                                    {teeth.map((tooth) => {
                                                                        const role = getToothRole(tooth, item);
                                                                        const roleLabel = role === 'pilar' ? 'Pilar' : role === 'pontico' ? 'Póntico' : 'Unitaria';
                                                                        return (
                                                                            <span
                                                                                key={`${item.id}-${tooth}`}
                                                                                className={`order-wizard-confirm-tooth is-${role}`}
                                                                                title={`Pieza ${tooth} (${roleLabel})`}
                                                                            >
                                                                                {tooth}
                                                                            </span>
                                                                        );
                                                                    })}
                                                                </div>
                                                            ) : (
                                                                <span className="order-wizard-confirm-qty">{item.cantidad} u.</span>
                                                            )}
                                                            {tone ? (
                                                                <span className="order-wizard-confirm-tone">
                                                                    Tono {tone}
                                                                </span>
                                                            ) : null}
                                                        </div>
                                                    </div>
                                                </li>
                                            );
                                        })}
                                    </ul>

                                    <div className="order-wizard-confirm-stat order-wizard-confirm-stat-entrega">
                                        <div className="order-wizard-confirm-stat-copy order-wizard-confirm-entrega">
                                            <span className="order-wizard-confirm-label">
                                                <i className="bi bi-calendar3" aria-hidden="true"></i>
                                                Entrega
                                            </span>
                                            <div className="order-wizard-confirm-date-row">
                                                <strong className="order-wizard-confirm-date-value">
                                                    {formatDeliveryLabel(form.fecha_entrega || estimatedDeliveryDate)}
                                                </strong>
                                                <button
                                                    type="button"
                                                    className="order-wizard-confirm-coord-icon"
                                                    onClick={() => setCoordinatingDelivery(true)}
                                                    title="Coordinar otra fecha"
                                                    aria-label="Coordinar otra fecha"
                                                >
                                                    <i className="bi bi-pencil-square" aria-hidden="true"></i>
                                                </button>
                                            </div>
                                            {isExpressOrder || isCoordinatedDelivery ? (
                                                <em className="order-wizard-confirm-meta">
                                                    {[
                                                        isExpressOrder
                                                            ? `Express · +${Math.round(ORDER_EXPRESS_SURCHARGE_RATE * 100)}%`
                                                            : null,
                                                        isCoordinatedDelivery ? 'Coordinada' : null,
                                                    ].filter(Boolean).join(' · ')}
                                                </em>
                                            ) : null}
                                        </div>
                                    </div>

                                    <div className="order-wizard-confirm-stat is-total order-wizard-confirm-stat-total">
                                        <div className="order-confirm-header-row">
                                            <span className="order-wizard-confirm-label">
                                                <i className="bi bi-cash-stack" aria-hidden="true"></i>
                                                Total a Pagar
                                            </span>

                                            {editingAgreedPrice ? null : appliedCoupon ? (
                                                <div className="order-confirm-coupon-applied-chip">
                                                    <i className="bi bi-tag-fill" aria-hidden="true"></i>
                                                    <span className="order-confirm-coupon-code">{appliedCoupon.codigo}</span>
                                                    <span className="order-confirm-coupon-saving">· -S/. {discountAmount.toFixed(2)}</span>
                                                    <button
                                                        ref={couponRemoveRef}
                                                        type="button"
                                                        className="order-confirm-coupon-remove-btn"
                                                        onClick={() => {
                                                            handleRemoveCoupon();
                                                            setCouponEditorOpen(true);
                                                            requestAnimationFrame(() => couponInputRef.current?.focus());
                                                        }}
                                                        title="Quitar cupón"
                                                        aria-label="Quitar cupón"
                                                    >
                                                        <i className="bi bi-x-lg" aria-hidden="true"></i>
                                                        <span>Quitar</span>
                                                    </button>
                                                </div>
                                            ) : !couponEditorOpen ? (
                                                <button
                                                    ref={couponToggleRef}
                                                    type="button"
                                                    className="order-confirm-coupon-action order-confirm-coupon-action--sm"
                                                    aria-expanded={false}
                                                    aria-controls="order-confirm-coupon-editor"
                                                    disabled={validatingCoupon}
                                                    onClick={() => {
                                                        couponFocusRequestedRef.current = true;
                                                        setCouponEditorOpen(true);
                                                    }}
                                                >
                                                    <i className="bi bi-tag" aria-hidden="true"></i>
                                                    Aplicar cupón
                                                </button>
                                            ) : (
                                                <button
                                                    type="button"
                                                    className="order-confirm-coupon-action order-confirm-coupon-action--sm"
                                                    onClick={closeCouponEditor}
                                                >
                                                    Cerrar
                                                </button>
                                            )}
                                        </div>

                                        <div className="order-confirm-price-row">
                                            <div className="order-confirm-price">
                                                <strong className="order-wizard-confirm-total-value" aria-live={editingAgreedPrice ? 'polite' : undefined}>
                                                    {editingAgreedPrice && !agreedPriceValid ? '—' : `S/. ${displayTotal.toFixed(2)}`}
                                                </strong>
                                                {appliedCoupon || editingAgreedPrice ? (
                                                    <del className="order-confirm-original-price">
                                                        S/. {baseOrderTotal.toFixed(2)}
                                                    </del>
                                                ) : null}
                                            </div>
                                            {validatingCoupon ? (
                                                <span className="order-confirm-validating-tag" role="status" aria-live="polite">
                                                    <i className="bi bi-arrow-repeat spin" aria-hidden="true"></i> Validando…
                                                </span>
                                            ) : null}
                                        </div>

                                        {!editingAgreedPrice && !appliedCoupon && couponEditorOpen ? (
                                            <div id="order-confirm-coupon-editor" className="order-confirm-coupon-editor">
                                                <div className="order-confirm-coupon-controls">
                                                    <input
                                                        ref={couponInputRef}
                                                        id="order-confirm-coupon-code"
                                                        type="text"
                                                        className="form-input"
                                                        placeholder="Ingresa tu código"
                                                        value={couponInput}
                                                        aria-invalid={Boolean(couponError)}
                                                        aria-describedby={couponError ? 'order-confirm-coupon-error' : undefined}
                                                        onChange={(event) => {
                                                            setCouponInput(event.target.value.toUpperCase());
                                                            setCouponError('');
                                                        }}
                                                        onKeyDown={(event) => {
                                                            if (event.key === 'Enter') {
                                                                event.preventDefault();
                                                                handleApplyCoupon();
                                                            } else if (event.key === 'Escape') {
                                                                event.preventDefault();
                                                                closeCouponEditor();
                                                            }
                                                        }}
                                                        disabled={validatingCoupon}
                                                    />
                                                    <button
                                                        type="button"
                                                        className="order-confirm-coupon-action"
                                                        onClick={handleApplyCoupon}
                                                        disabled={validatingCoupon || !couponInput.trim()}
                                                    >
                                                        {validatingCoupon ? 'Validando…' : 'Aplicar'}
                                                    </button>
                                                </div>
                                                {couponError ? (
                                                    <p id="order-confirm-coupon-error" className="order-confirm-coupon-error" role="alert">
                                                        {couponError}
                                                    </p>
                                                ) : null}
                                            </div>
                                        ) : null}

                                        {canSetAgreedPrice && selectedItem && !appliedCoupon && (
                                            <div className="order-confirm-coupon-editor">
                                                <button
                                                    type="button"
                                                    className="order-confirm-coupon-action order-confirm-coupon-action--sm"
                                                    aria-expanded={editingAgreedPrice}
                                                    aria-controls={editingAgreedPrice ? 'order-agreed-price-editor' : undefined}
                                                    disabled={saving || validatingCoupon}
                                                    onClick={() => {
                                                        setAgreedPriceDraft(editingAgreedPrice ? null : {
                                                            itemId: selectedItemId,
                                                            amount: (billableUnits ? baseOrderTotal / billableUnits : productPrice).toFixed(2)
                                                        });
                                                        setCouponEditorOpen(false);
                                                    }}
                                                >
                                                    <i className="bi bi-pencil" aria-hidden="true"></i>
                                                    {editingAgreedPrice ? 'Usar precio de catálogo' : 'Editar precio de este pedido'}
                                                </button>
                                                {editingAgreedPrice && (
                                                    <div id="order-agreed-price-editor" className="form-group">
                                                        <label className="form-label" htmlFor="order-agreed-unit-price">Precio final acordado por unidad (S/)</label>
                                                        <input
                                                            id="order-agreed-unit-price"
                                                            className="form-input"
                                                            type="text"
                                                            inputMode="decimal"
                                                            value={agreedPriceText}
                                                            aria-describedby="order-agreed-unit-help"
                                                            aria-invalid={!agreedPriceValid}
                                                            disabled={saving}
                                                            onChange={(event) => setAgreedPriceDraft({ itemId: selectedItemId, amount: event.target.value })}
                                                        />
                                                        <small id="order-agreed-unit-help">
                                                            {billableUnits} {billableUnits === 1 ? 'unidad facturable' : 'unidades facturables'}. El precio incluye cualquier recargo y se aplica solo a este pedido, sin cupón.
                                                            {!agreedPriceValid && ' Ingresa un monto mayor que cero, hasta S/ 100 000 y con máximo dos decimales.'}
                                                        </small>
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                </div>

                                {selectedItem ? (
                                    <div className="order-wizard-confirm-instructions-row">
                                        <span className="order-wizard-confirm-instructions-label">
                                            <i className="bi bi-chat-left-text" aria-hidden="true"></i>
                                            Instrucciones:
                                        </span>
                                        <input
                                            id="order-confirm-notes"
                                            className="form-input order-wizard-confirm-instructions-input"
                                            placeholder="Indicaciones para el laboratorio (opcional)..."
                                            value={selectedItem.notas || ''}
                                            onChange={(event) => updateItemField(selectedItem.id, 'notas', event.target.value)}
                                            aria-label="Instrucciones para el laboratorio"
                                        />
                                    </div>
                                ) : null}
                            </section>

                            <button
                                type="button"
                                className="btn btn-primary order-wizard-confirm-cta"
                                onClick={handleSubmit}
                                disabled={saving || !intakeMode || (editingAgreedPrice && !agreedPriceValid)}
                            >
                                {saving ? 'Creando...' : 'Crear pedido'}
                            </button>

                            <DeliveryDateCoordModal
                                open={coordinatingDelivery}
                                onClose={() => setCoordinatingDelivery(false)}
                                minDate={estimatedDeliveryDate}
                                value={form.fecha_entrega || estimatedDeliveryDate}
                                onConfirm={(nextDate) => {
                                    setDeliveryDate(nextDate);
                                    setCoordinatingDelivery(false);
                                }}
                                onUseEstimated={() => {
                                    setDeliveryDate(estimatedDeliveryDate);
                                    setCoordinatingDelivery(false);
                                }}
                            />
                        </div>
                    ) : null}
                </section>
            </div>
            <QuickClinicModal
                open={quickClinicModalOpen}
                onClose={() => setQuickClinicModalOpen(false)}
                onCreated={handleQuickClinicCreated}
                headers={getHeaders()}
            />
        </OrderWizardShell>
    );
};

export default NuevoPedido;

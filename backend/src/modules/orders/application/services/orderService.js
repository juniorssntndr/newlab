import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../../../../config/env.js';
import { getIgvFactor } from '../../../../config/env.js';
import { splitTotalIntoTax } from '../../../pricing/pricingCanonical.js';
import { sendPushNotificationToMany } from '../../../notifications/pushNotificationService.js';
import { makeOrderRepeatService } from './orderRepeatService.js';
import { canManageOrderRepeats } from '../../domain/orderRepeat.js';
import { uploadOrderApprovalHtml, checkOrderApprovalFileExists } from '../../../../services/storage.js';
import { makeOrderViewerService } from './orderViewerService.js';
import { makeShortLinkPgRepository } from '../../infrastructure/repositories/shortLinkPgRepository.js';

export const makeOrderService = ({ orderRepository, repeatRepository, pool, shortLinkRepository: explicitShortLinkRepo }) => {
    const statusFlow = ['pendiente', 'en_diseno', 'esperando_aprobacion', 'en_produccion', 'terminado', 'enviado'];
    const igvFactor = getIgvFactor();
    const shortLinkRepository = explicitShortLinkRepo || makeShortLinkPgRepository({ pool });

    const isValidMeetUrl = (value) => {
        try {
            const parsed = new URL(value);
            return parsed.protocol === 'https:' && parsed.hostname === 'meet.google.com';
        } catch {
            return false;
        }
    };

    const notifyLabAdmins = async (type, title, message, link) => {
        const admins = await orderRepository.getActiveLabUsers();
        for (const admin of admins) {
            await orderRepository.addNotification({
                userId: admin.id,
                type,
                title,
                message,
                link
            });
        }
        if (pool && admins.length > 0) {
            sendPushNotificationToMany({
                pool,
                userIds: admins.map((a) => a.id),
                payload: {
                title,
                body: message,
                url: link,
                icon: '/icon-192x192.png',
                badge: '/icon-32x32.png'
            }
            }).catch(() => {});
        }
    };

    const notifyClinicUsers = async (clinicId, type, title, message, link) => {
        const users = await orderRepository.getActiveClinicUsers({ clinicId });
        for (const user of users) {
            await orderRepository.addNotification({
                userId: user.id,
                type,
                title,
                message,
                link
            });
        }
        if (pool && users.length > 0) {
            sendPushNotificationToMany({
                pool,
                userIds: users.map((u) => u.id),
                payload: {
                title,
                body: message,
                url: link,
                icon: '/icon-192x192.png',
                badge: '/icon-32x32.png'
            }
            }).catch(() => {});
        }
    };

    return {
    ...makeOrderRepeatService({ repeatRepository }),
    ...makeOrderViewerService({ orderRepository }),
    listOrders: async ({ user, filters }) => {
        if (user?.tipo === 'visitador') return { ok: false, type: 'FORBIDDEN', error: 'No autorizado' };
        const { rows, total } = await orderRepository.listOrders({ user, filters });
        return {
            ok: true,
            type: 'SUCCESS',
            data: {
                rows,
                total
            }
        };
    },
    getOrderDetail: async ({ user, orderId }) => {
        if (user?.tipo === 'visitador') return { ok: false, type: 'FORBIDDEN', error: 'No autorizado' };
        const order = await orderRepository.getOrderBaseById({ orderId });

        if (!order) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (user?.tipo === 'cliente') {
            const canAccess = !!user?.clinica_id && Number(user.clinica_id) === Number(order.clinica_id);
            if (!canAccess) {
                return {
                    ok: false,
                    type: 'FORBIDDEN',
                    error: 'No autorizado'
                };
            }
        }

        const [items, timeline, rawApprovals, files, relatedOrders, repeatPhotos] = await Promise.all([
            orderRepository.listOrderItems({ orderId }),
            orderRepository.listOrderTimeline({ orderId }),
            orderRepository.listOrderApprovals({ orderId }),
            orderRepository.listOrderFiles({ orderId }),
            repeatRepository.listRelated(orderId),
            canManageOrderRepeats(user) ? repeatRepository.listPhotos(orderId) : []
        ]);

        const approvals = await Promise.all((rawApprovals || []).map(async (approval) => {
            const archivoDisponible = await checkOrderApprovalFileExists(approval.link_exocad, orderId);
            return {
                ...approval,
                archivo_disponible: archivoDisponible
            };
        }));

        return {
            ok: true,
            type: 'SUCCESS',
            data: {
                ...order,
                items,
                timeline,
                aprobaciones: approvals,
                archivos: files,
                relatedOrders,
                repeatPhotos
            }
        };
    },
    createOrder: async ({ user, actorUserId, body }) => {
        let { clinica_id, paciente_nombre, fecha_entrega, items, discountCode, descuento_codigo } = body || {};
        const agreedUnitPrice = body?.precio_unitario_acordado;
        const hasAgreedPrice = agreedUnitPrice !== undefined;
        const canSetAgreedPrice = ['admin', 'socio', 'operador'].includes(user?.tipo);
        const effectiveDiscountCode = descuento_codigo || discountCode || null;

        if (hasAgreedPrice && !canSetAgreedPrice) {
            return { ok: false, type: 'FORBIDDEN', error: 'Solo el equipo autorizado puede acordar el precio de un pedido' };
        }
        if (hasAgreedPrice && effectiveDiscountCode) {
            return { ok: false, type: 'BAD_REQUEST', error: 'Elige un precio acordado o un cupón para este pedido' };
        }

        if (user?.tipo === 'cliente') {
            if (!user.clinica_id) {
                return {
                    ok: false,
                    type: 'FORBIDDEN',
                    error: 'Usuario cliente sin clínica asociada'
                };
            }
            clinica_id = user.clinica_id;
        }

        if (!clinica_id || !paciente_nombre || !fecha_entrega) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Clínica, paciente y fecha de entrega son requeridos'
            };
        }

        // Single-Product Rule (mandated by AGENTS.md: Un Solo Producto por Orden)
        if (!Array.isArray(items) || items.length === 0) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'El pedido debe incluir al menos un producto técnico'
            };
        }
        const productIds = new Set(items.map(it => it.producto_id).filter(Boolean));
        if (productIds.size > 1) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Una orden técnica solo puede contener un único tipo de producto (Un Solo Producto por Orden)'
            };
        }

        const isExpress = Boolean(body?.es_urgente || body?.es_express || items?.some(it => it.es_urgente || it.es_express));

        if ((hasAgreedPrice || !canSetAgreedPrice) && items.some((item) => !item.producto_id)) {
            return { ok: false, type: 'BAD_REQUEST', error: 'Selecciona un producto del catálogo' };
        }

        if (hasAgreedPrice) {
            items = items.map((item) => ({ ...item, precio_base: agreedUnitPrice, precio_unitario: agreedUnitPrice }));
        } else if (!canSetAgreedPrice) {
            const prodRes = await pool.query('SELECT id, precio_base FROM nl_productos WHERE id = $1', [items[0].producto_id]);
            if (prodRes.rows.length === 0) {
                return { ok: false, type: 'BAD_REQUEST', error: 'El producto seleccionado no está en el catálogo' };
            }
            const officialBasePrice = Number(prodRes.rows[0].precio_base) || 0;
            items = items.map((item) => ({
                ...item,
                es_urgente: isExpress,
                precio_base: officialBasePrice,
                precio_unitario: isExpress ? Math.round(officialBasePrice * 1.25 * 100) / 100 : officialBasePrice
            }));
        }

        // Canonical pricing calculation
        const totalBase = items.reduce((sum, it) => {
            const q = Number(it.cantidad) || 1;
            const bp = Number(it.precio_base) || (isExpress ? Number(it.precio_unitario) / 1.25 : Number(it.precio_unitario)) || 0;
            return sum + (bp * q);
        }, 0);
        const totalExpress = isExpress && !hasAgreedPrice ? Math.round(totalBase * 0.25 * 100) / 100 : 0;
        const initialTotal = Math.round((totalBase + totalExpress) * 100) / 100;
        const { total, subtotal, igv } = splitTotalIntoTax(initialTotal);

        const created = await orderRepository.createOrder({
            orderInput: { ...body, clinica_id, items, descuento_codigo: effectiveDiscountCode, es_urgente: isExpress },
            totals: { total, subtotal, igv },
            actorUserId
        });

        // Side effects
        const cleanObs = String(body?.observaciones || '')
            .replace(/^\[INGRESO:(digital|envio|recoleccion)\]\s*/i, '')
            .trim();
        const itemNotes = (Array.isArray(items) ? items : [])
            .map((it) => String(it?.notas || '').trim())
            .filter(Boolean);
        const cleanIndications = [...new Set([cleanObs, ...itemNotes].filter(Boolean))].join('\n');
        const initialTimelineComment = cleanIndications
            ? `Pedido creado\nIndicaciones: ${cleanIndications}`
            : 'Pedido creado';

        await orderRepository.addTimelineEntry({
            orderId: created.pedido.id,
            previousStatus: null,
            nextStatus: 'pendiente',
            userId: actorUserId,
            comment: initialTimelineComment
        });

        await notifyLabAdmins(
            'nuevo_pedido',
            'Nuevo Pedido Recibido',
            `Pedido ${created.pedido.codigo} de ${paciente_nombre}`,
            `/pedidos/${created.pedido.id}`
        );

        return {
            ok: true,
            type: 'CREATED',
            data: {
                ...created.pedido,
                totals: created.totals || { total, subtotal, igv }
            },
            meta: {
                total: created.totals?.total ?? total,
                precio_unitario_acordado: agreedUnitPrice,
                clinica_id,
                paciente_nombre,
                codigo: created.pedido.codigo
            }
        };
    },
    updateOrderStatus: async ({ user, orderId, body, file }) => {
        if (user?.tipo === 'cliente') {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        let { estado, sub_estado, comentario, responsable_id, link_exocad, forzar } = body || {};
        if (!estado) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Estado es requerido'
            };
        }

        if (!statusFlow.includes(estado)) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: `Estado "${estado}" no válido`
            };
        }

        const current = await orderRepository.getOrderBaseById({ orderId });
        if (!current) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        const currentIdx = statusFlow.indexOf(current.estado);
        const nextIdx = statusFlow.indexOf(estado);
        const isSameState = nextIdx === currentIdx;

        if (current.estado === 'enviado') {
            return { ok: false, type: 'BAD_REQUEST', error: 'Un pedido enviado no retrocede. Crea una repetición vinculada.' };
        }

        if (isSameState && !(estado === 'esperando_aprobacion' && (link_exocad || file))) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'El pedido ya está en ese estado'
            };
        }

        const validTransitions = {
            pendiente: ['en_diseno'],
            en_diseno: ['esperando_aprobacion'],
            esperando_aprobacion: ['en_produccion', 'en_diseno'],
            en_produccion: ['esperando_aprobacion', 'terminado'],
            terminado: ['enviado']
        };

        const isProductionToApproval = current.estado === 'en_produccion' && estado === 'esperando_aprobacion';
        let effectiveComment = typeof comentario === 'string' ? comentario.trim() : '';
        if (isProductionToApproval && !effectiveComment) {
            effectiveComment = 'Prueba clínica intermedia enviada a aprobación';
        }

        if (file && !link_exocad) {
            const approvals = await orderRepository.listOrderApprovals({ orderId });
            const nextVersion = (approvals?.length || 0) + 1;
            link_exocad = await uploadOrderApprovalHtml({ file, orderId, version: nextVersion });
        }

        if (nextIdx > currentIdx) {
            const isForced = !!forzar && estado === 'en_produccion' && ['en_diseno', 'esperando_aprobacion'].includes(current.estado);
            if (!validTransitions[current.estado]?.includes(estado) && !isForced) {
                return {
                    ok: false,
                    type: 'BAD_REQUEST',
                    error: `Transición de "${current.estado}" a "${estado}" no permitida`
                };
            }
            if (estado === 'esperando_aprobacion' && !link_exocad) {
                const existingApprovals = await orderRepository.listOrderApprovals({ orderId });
                const hasExisting = existingApprovals && existingApprovals.some((a) => a.link_exocad && a.archivo_disponible !== false);
                if (!hasExisting) {
                    return {
                        ok: false,
                        type: 'BAD_REQUEST',
                        error: 'Para pasar a esperando aprobación se requiere adjuntar el archivo HTML o link del visor 3D'
                    };
                }
            }

            if (isForced && (!effectiveComment || !effectiveComment.trim())) {
                return {
                    ok: false,
                    type: 'BAD_REQUEST',
                    error: 'Motivo es requerido para forzar avance'
                };
            }
        } else if (nextIdx < currentIdx) {
            if (!isProductionToApproval && (!effectiveComment || !effectiveComment.trim())) {
                return {
                    ok: false,
                    type: 'BAD_REQUEST',
                    error: 'Motivo es requerido para retroceder estado'
                };
            }
        }

        const updated = await orderRepository.updateOrderStatus({
            orderId,
            estado,
            sub_estado,
            responsable_id
        });

        if (updated.notFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (updated.sentOrder) {
            return { ok: false, type: 'CONFLICT', error: 'El pedido ya fue enviado. Crea una repetición vinculada.' };
        }

        // If transitioning to "esperando_aprobacion", create approval link if provided or reuse existing on production trial iteration
        if (estado === 'esperando_aprobacion') {
            if (link_exocad) {
                await orderRepository.createOrderApprovalLink({
                    orderId,
                    link_exocad
                });
            } else if (isProductionToApproval) {
                const existingApprovals = await orderRepository.listOrderApprovals({ orderId });
                const latestApproval = existingApprovals?.[0];
                if (latestApproval?.link_exocad) {
                    await orderRepository.createOrderApprovalLink({
                        orderId,
                        link_exocad: latestApproval.link_exocad
                    });
                }
            }
        }

        // Add timeline entry
        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: updated.previousOrder.estado,
            nextStatus: estado,
            userId: user.id,
            comment: effectiveComment || (isSameState ? 'Actualización de diseño' : `Cambio a ${estado}`)
        });

        // Notifications
        const clientNotifMap = {
            en_diseno: { tipo: 'estado_diseno', titulo: 'Pedido en Diseño', mensaje: `Tu pedido ${current.codigo} ha comenzado el proceso de diseño.` },
            esperando_aprobacion: isProductionToApproval
                ? { tipo: 'aprobacion', titulo: '⭐ Prueba clínica lista para aprobación', mensaje: `Pedido ${current.codigo} tiene una prueba clínica lista para que la revises.` }
                : { tipo: 'aprobacion', titulo: '⭐ Diseño listo para aprobar', mensaje: `Pedido ${current.codigo} tiene un diseño listo para que lo revises.` },
            en_produccion: { tipo: 'estado_produccion', titulo: 'Pedido en Producción', mensaje: `Tu pedido ${current.codigo} ha pasado a la etapa de producción.` },
            terminado: { tipo: 'estado_terminado', titulo: '✅ Pedido Terminado', mensaje: `Tu pedido ${current.codigo} está listo. Pronto será enviado.` },
            enviado: { tipo: 'enviado', titulo: '🚀 Pedido Enviado', mensaje: `Tu pedido ${current.codigo} ha sido enviado. ¡Gracias por confiar en nosotros!` }
        };

        const notifInfo = clientNotifMap[estado];
        if (notifInfo) {
            await notifyClinicUsers(current.clinica_id, notifInfo.tipo, notifInfo.titulo, notifInfo.mensaje, `/pedidos/${orderId}`);
        }

        return {
            ok: true,
            type: 'SUCCESS',
            data: updated.pedido,
            meta: {
                estado_anterior: updated.previousOrder.estado,
                estado_nuevo: estado,
                comentario: effectiveComment || null,
                forzar: !!forzar
            }
        };
    },
    createOrderApprovalLink: async ({ user, orderId, body, file }) => {
        if (user?.tipo === 'cliente') {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        let link_exocad = body?.link_exocad?.trim();
        const comentario = body?.comentario?.trim();

        if (file) {
            const approvals = await orderRepository.listOrderApprovals({ orderId });
            const nextVersion = (approvals?.length || 0) + 1;
            link_exocad = await uploadOrderApprovalHtml({ file, orderId, version: nextVersion });
        }

        if (!link_exocad) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Archivo HTML del visor 3D o link es requerido'
            };
        }

        const order = await orderRepository.getOrderBaseById({ orderId });
        if (!order) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (order.estado === 'enviado') {
            return { ok: false, type: 'BAD_REQUEST', error: 'El pedido ya fue enviado. Publica el diseño en una repetición vinculada.' };
        }

        const result = await orderRepository.createOrderApprovalLink({
            orderId,
            link_exocad
        });

        if (result.notFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        const initialStatus = order.estado;
        const isTransition = initialStatus !== 'esperando_aprobacion';
        if (isTransition) {
            await orderRepository.updateOrderStatus({
                orderId,
                estado: 'esperando_aprobacion'
            });
            await notifyClinicUsers(
                order.clinica_id,
                'aprobacion',
                initialStatus === 'en_produccion' ? '⭐ Prueba clínica lista para aprobación' : '⭐ Diseño listo para aprobar',
                initialStatus === 'en_produccion'
                    ? `Pedido ${order.codigo} tiene una nueva prueba clínica lista para que la revises.`
                    : `Pedido ${order.codigo} tiene un nuevo diseño 3D listo para que lo revises.`,
                `/pedidos/${orderId}`
            );
        }

        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: initialStatus,
            nextStatus: 'esperando_aprobacion',
            userId: user.id,
            comment: comentario || (initialStatus === 'en_produccion' ? 'Prueba clínica intermedia enviada a aprobación' : (isTransition ? 'Diseño enviado a aprobación' : 'Nueva versión de diseño 3D subida'))
        });

        return {
            ok: true,
            type: 'CREATED',
            data: result.approval
        };
    },
    uploadOrderFile: async ({ user, orderId, fileInput }) => {
        const order = await orderRepository.getOrderBaseById({ orderId });
        if (!order) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (user?.tipo === 'cliente') {
            const canAccess = !!user?.clinica_id && Number(user.clinica_id) === Number(order.clinica_id);
            if (!canAccess) {
                return {
                    ok: false,
                    type: 'FORBIDDEN',
                    error: 'No autorizado'
                };
            }
        }

        if (!fileInput?.url) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Imagen requerida'
            };
        }

        const type = ['color', 'caso', 'final', 'otro', 'stl', 'doc'].includes(fileInput.type) ? fileInput.type : 'otro';
        const created = await orderRepository.addOrderFile({
            orderId,
            type,
            url: fileInput.url,
            originalName: fileInput.originalName,
            mimeType: fileInput.mimeType,
            sizeBytes: fileInput.sizeBytes,
            uploadedBy: user.id
        });

        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: null,
            nextStatus: null,
            userId: user.id,
            comment: `Imagen agregada al caso: ${type}`
        });

        return {
            ok: true,
            type: 'CREATED',
            data: created
        };
    },    updateOrderResponsible: async ({ user, orderId, body }) => {
        if (user?.tipo === 'cliente') {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        const { responsable_id, comentario } = body || {};
        const result = await orderRepository.updateOrderResponsible({
            orderId,
            responsable_id
        });

        if (result.invalidResponsible) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Responsable no valido'
            };
        }

        if (result.notFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: null,
            nextStatus: null,
            userId: user.id,
            comment: comentario || `Responsable asignado: ${result.pedido.responsable_id || 'Ninguno'}`
        });

        return {
            ok: true,
            type: 'SUCCESS',
            data: result.pedido
        };
    },
    updateOrderDeliveryDate: async ({ user, orderId, body }) => {
        if (user?.tipo === 'cliente') {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        const { fecha_entrega, comentario } = body || {};
        if (!fecha_entrega) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Fecha de entrega requerida'
            };
        }

        const result = await orderRepository.updateOrderDeliveryDate({
            orderId,
            fecha_entrega
        });

        if (result.notFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        const matchFecha = String(fecha_entrega).match(/^(\d{4})-(\d{2})-(\d{2})/);
        const dateForFormat = matchFecha ? new Date(Number(matchFecha[1]), Number(matchFecha[2]) - 1, Number(matchFecha[3])) : new Date(fecha_entrega);
        const fechaFormateada = Number.isNaN(dateForFormat.getTime())
            ? fecha_entrega
            : dateForFormat.toLocaleDateString('es-PE', {
                day: '2-digit',
                month: 'short',
                year: 'numeric'
            });

        await notifyClinicUsers(
            result.pedido.clinica_id,
            'fecha_actualizada',
            '📅 Fecha de entrega actualizada',
            `La fecha de entrega de ${result.pedido.codigo} fue actualizada al ${fechaFormateada}.`,
            `/pedidos/${result.pedido.id}`
        );

        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: null,
            nextStatus: null,
            userId: user.id,
            comment: comentario || `Nueva fecha de entrega: ${fechaFormateada}`
        });

        return {
            ok: true,
            type: 'SUCCESS',
            data: result.pedido
        };
    },
    respondOrderApproval: async ({ user, orderId, approvalId, body }) => {
        if (user?.tipo !== 'cliente') {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        const { estado, comentario_cliente, request_meet } = body || {};
        if (!['aprobado', 'ajuste_solicitado'].includes(estado)) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Estado de aprobacion no valido'
            };
        }

        const comentarioCliente = typeof comentario_cliente === 'string' ? comentario_cliente.trim() : '';
        if (estado === 'ajuste_solicitado' && !comentarioCliente) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Comentario de ajustes requerido'
            };
        }

        const order = await orderRepository.getOrderBaseById({ orderId });
        if (!order) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        const canAccess = !!user?.clinica_id && Number(user.clinica_id) === Number(order.clinica_id);
        if (!canAccess) {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        if (['terminado', 'enviado', 'anulado'].includes(order.estado)) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'El pedido ya fue finalizado o enviado. Esta revisión no puede modificarse.'
            };
        }

        const result = await orderRepository.respondOrderApproval({
            orderId,
            approvalId,
            estado,
            comentarioCliente,
            requestMeet: estado === 'ajuste_solicitado' && !!request_meet,
            actorUserId: user.id
        });

        if (result.notFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (result.alreadyResponded) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Esta revisión de diseño ya fue respondida previamente'
            };
        }

        if (result.approvalNotFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Aprobacion no encontrada'
            };
        }

        // Notifications
        if (estado === 'aprobado') {
            await notifyLabAdmins(
                'aprobacion_aprobada',
                '✅ Diseño Aprobado',
                `El Dr(a). aprobó el diseño 3D del pedido ${result.pedido.codigo}`,
                `/pedidos/${result.pedido.id}`
            );
        } else if (estado === 'ajuste_solicitado') {
            await notifyLabAdmins(
                'ajuste_solicitado',
                '⚠️ Ajustes Solicitados',
                `El Dr(a). solicitó ajustes en el diseño del pedido ${result.pedido.codigo}`,
                `/pedidos/${result.pedido.id}`
            );
        }

        // Reconcile client pending approval notifications for this order
        if (typeof orderRepository.markOrderNotificationsRead === 'function') {
            await orderRepository.markOrderNotificationsRead({
                orderId,
                types: ['aprobacion']
            });
        }

        const initialStatus = order.estado;
        let nextStatus = initialStatus;
        if (initialStatus === 'esperando_aprobacion') {
            if (estado === 'aprobado') {
                nextStatus = 'en_produccion';
            } else if (estado === 'ajuste_solicitado') {
                nextStatus = 'en_diseno';
            }
        }

        if (nextStatus !== initialStatus) {
            await orderRepository.updateOrderStatus({ orderId, estado: nextStatus });
        }

        // Add timeline entry
        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: initialStatus,
            nextStatus,
            userId: user.id,
            comment: `Diseño ${estado === 'aprobado' ? 'APROBADO' : 'CON AJUSTES'}. ${comentarioCliente}`
        });

        return {
            ok: true,
            type: 'SUCCESS',
            data: result.approval
        };
    },
    updateApprovalMeetLink: async ({ user, orderId, approvalId, body }) => {
        if (user?.tipo === 'cliente') {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'No autorizado'
            };
        }

        const meetUrl = typeof body?.meet_url === 'string' ? body.meet_url.trim() : '';
        const meetScheduledAt = body?.meet_scheduled_at || null;

        if (!meetUrl || !isValidMeetUrl(meetUrl)) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Ingresa un link válido de Google Meet'
            };
        }

        if (meetScheduledAt && Number.isNaN(new Date(meetScheduledAt).getTime())) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'Fecha de Meet no válida'
            };
        }

        const result = await orderRepository.setApprovalMeetLink({
            orderId,
            approvalId,
            meetUrl,
            meetScheduledAt,
            actorUserId: user.id
        });

        if (result.notFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (result.approvalNotFound) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Aprobación no encontrada'
            };
        }

        await notifyClinicUsers(
            result.pedido.clinica_id,
            'meet_disponible',
            'Meet disponible',
            `El laboratorio agregó el link de Meet para ${result.pedido.codigo}`,
            `/pedidos/${result.pedido.id}`
        );

        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: result.pedido.estado,
            nextStatus: result.pedido.estado,
            userId: user.id,
            comment: `Meet agendado para revisión del diseño.`
        });

        return {
            ok: true,
            type: 'SUCCESS',
            data: result.approval
        };
    },
    getOrderMagicLink: async ({ user, orderId }) => {
        if (user?.tipo === 'cliente') {
            return { ok: false, type: 'FORBIDDEN', error: 'No autorizado' };
        }

        const order = await orderRepository.getOrderBaseById({ orderId });
        if (!order) {
            return { ok: false, type: 'NOT_FOUND', error: 'Pedido no encontrado' };
        }

        if (!order.clinica_id) {
            return { ok: false, type: 'BAD_REQUEST', error: 'El pedido no tiene clínica asociada' };
        }

        let clientUser = await orderRepository.findClientUserByClinicId({ clinicaId: order.clinica_id });
        if (!clientUser) {
            clientUser = await orderRepository.autoProvisionClientUser({ clinicaId: order.clinica_id });
        }

        if (!clientUser) {
            return { ok: false, type: 'INTERNAL_ERROR', error: 'No se pudo vincular o generar el acceso del cliente' };
        }

        const JWT_SECRET = getJwtSecret();
        const magicToken = jwt.sign(
            {
                typ: 'magic-link',
                userId: clientUser.id,
                orderId: String(orderId),
                clinicaId: order.clinica_id,
                redirect: `/pedidos/${orderId}`
            },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        const trackingToken = jwt.sign(
            {
                typ: 'order-tracking',
                orderId: String(orderId),
                clinicaId: order.clinica_id
            },
            JWT_SECRET,
            { expiresIn: '30d' }
        );

        let shortTrackingCode = null;
        if (pool?.query) {
            try {
                shortTrackingCode = await shortLinkRepository.getOrCreateShortLink({
                    orderId,
                    clinicaId: order.clinica_id,
                    tipo: 'tracking'
                });
            } catch {
                // fallback silencioso a token JWT
            }
        }

        const trackingUrlPath = shortTrackingCode
            ? `/t/${shortTrackingCode}`
            : `/t/${encodeURIComponent(trackingToken)}`;

        return {
            ok: true,
            type: 'SUCCESS',
            data: {
                token: magicToken,
                orderId,
                clientName: clientUser.nombre,
                urlPath: `/acceso?token=${encodeURIComponent(magicToken)}`,
                trackingToken,
                shortTrackingCode,
                trackingUrlPath
            }
        };
    },
    getOrderTrackingLink: async ({ user, orderId }) => {
        if (user?.tipo === 'cliente') {
            return { ok: false, type: 'FORBIDDEN', error: 'No autorizado' };
        }

        const order = await orderRepository.getOrderBaseById({ orderId });
        if (!order) {
            return { ok: false, type: 'NOT_FOUND', error: 'Pedido no encontrado' };
        }

        if (!order.clinica_id) {
            return { ok: false, type: 'BAD_REQUEST', error: 'El pedido no tiene clínica asociada' };
        }

        const JWT_SECRET = getJwtSecret();
        const trackingToken = jwt.sign(
            {
                typ: 'order-tracking',
                orderId: String(orderId),
                clinicaId: order.clinica_id
            },
            JWT_SECRET,
            { expiresIn: '30d' }
        );

        let shortCode = null;
        if (pool?.query) {
            try {
                shortCode = await shortLinkRepository.getOrCreateShortLink({
                    orderId,
                    clinicaId: order.clinica_id,
                    tipo: 'tracking'
                });
            } catch {
                // fallback silencioso a token JWT
            }
        }

        const trackingUrlPath = shortCode
            ? `/t/${shortCode}`
            : `/t/${encodeURIComponent(trackingToken)}`;

        return {
            ok: true,
            type: 'SUCCESS',
            data: {
                token: shortCode || trackingToken,
                shortCode,
                trackingToken,
                orderId,
                clientName: order.clinica_contacto_nombre || order.clinica_nombre || 'Doctor',
                urlPath: trackingUrlPath,
                trackingUrlPath
            }
        };
    },
    requestDesign: async ({ user, orderId }) => {
        const order = await orderRepository.getOrderBaseById({ orderId });
        if (!order) {
            return {
                ok: false,
                type: 'NOT_FOUND',
                error: 'Pedido no encontrado'
            };
        }

        if (user?.tipo === 'cliente') {
            const canAccess = !!user?.clinica_id && Number(user.clinica_id) === Number(order.clinica_id);
            if (!canAccess) {
                return {
                    ok: false,
                    type: 'FORBIDDEN',
                    error: 'No autorizado'
                };
            }
        }

        const recipients = await orderRepository.getDesignNotificationRecipients({
            responsibleId: order.responsable_id
        });

        const title = `📐 Solicitud de diseño 3D - ${order.codigo}`;
        const patientName = order.paciente_nombre ? ` (Paciente: ${order.paciente_nombre})` : '';
        const message = `El cliente solicitó el diseño 3D para el pedido ${order.codigo}${patientName}.`;
        const link = `/pedidos/${orderId}`;

        for (const recipient of recipients) {
            await orderRepository.addNotification({
                userId: recipient.id,
                type: 'solicitud_diseno',
                title,
                message,
                link
            });
        }

        if (pool && recipients.length > 0) {
            sendPushNotificationToMany({
                pool,
                userIds: recipients.map((r) => r.id),
                payload: {
                    title,
                    body: message,
                    url: link,
                    icon: '/icon-192x192.png',
                    badge: '/icon-32x32.png',
                    tag: `design-request-${orderId}`
                }
            }).catch(() => {});
        }

        await orderRepository.addTimelineEntry({
            orderId,
            previousStatus: null,
            nextStatus: null,
            userId: user.id,
            comment: `Cliente solicitó el diseño 3D interactivo`
        });

        return {
            ok: true,
            type: 'SUCCESS',
            data: { message: 'Solicitud de diseño enviada al diseñador y administradores' }
        };
    },
    deleteOrder: async ({ user, orderId }) => {
        const isAdmin = user?.tipo === 'admin' || user?.rol === 'admin';
        if (!isAdmin) {
            return {
                ok: false,
                type: 'FORBIDDEN',
                error: 'Solo los administradores pueden eliminar pedidos.'
            };
        }

        const parsedId = parseInt(orderId, 10);
        if (!parsedId || Number.isNaN(parsedId)) {
            return {
                ok: false,
                type: 'BAD_REQUEST',
                error: 'ID de pedido inválido.'
            };
        }

        const result = await orderRepository.deleteOrder({ orderId: parsedId });
        if (!result.ok) {
            const typeMap = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 403: 'FORBIDDEN' };
            return {
                ok: false,
                type: typeMap[result.status] || 'INTERNAL_ERROR',
                error: result.error || 'No se pudo eliminar el pedido.'
            };
        }

        return {
            ok: true,
            type: 'SUCCESS',
            data: result.data
        };
    }
    };
};

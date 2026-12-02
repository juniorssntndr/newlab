import bcrypt from 'bcryptjs';
import { splitTotalIntoTax } from '../../../pricing/pricingCanonical.js';
export const makeOrderPgRepository = ({ pool }) => ({
    pool,
    listOrders: async ({ user, filters = {} }) => {
        const params = [];
        let query = `SELECT p.*, c.nombre as clinica_nombre, u.nombre as responsable_nombre,
                 (
                   SELECT pr.nombre
                   FROM nl_pedido_items pi
                   JOIN nl_productos pr ON pi.producto_id = pr.id
                   WHERE pi.pedido_id = p.id
                   ORDER BY pi.id ASC
                   LIMIT 1
                 ) as producto_principal,
                 (
                   SELECT pr.image_url
                   FROM nl_pedido_items pi
                   JOIN nl_productos pr ON pi.producto_id = pr.id
                   WHERE pi.pedido_id = p.id
                   ORDER BY pi.id ASC
                   LIMIT 1
                 ) as producto_image_url,
                 (
                   SELECT pi.material
                   FROM nl_pedido_items pi
                   WHERE pi.pedido_id = p.id
                   ORDER BY pi.id ASC
                   LIMIT 1
                 ) as producto_material,
                 (
                   SELECT NULLIF(TRIM(pi.color_vita), '')
                   FROM nl_pedido_items pi
                   WHERE pi.pedido_id = p.id
                   ORDER BY pi.id ASC
                   LIMIT 1
                 ) as producto_color,
                 (
                   SELECT pi.piezas_dentales
                   FROM nl_pedido_items pi
                   WHERE pi.pedido_id = p.id
                   ORDER BY pi.id ASC
                   LIMIT 1
                 ) as producto_piezas,
                 (
                   SELECT COUNT(*)::int
                   FROM nl_pedido_items pi
                   WHERE pi.pedido_id = p.id
                 ) as items_count,
                 COUNT(*) OVER() as total_count
                 FROM nl_pedidos p
                 LEFT JOIN nl_clinicas c ON p.clinica_id = c.id
                 LEFT JOIN nl_usuarios u ON p.responsable_id = u.id
                 WHERE 1=1`;

        if (user?.tipo === 'cliente') {
            if (!user.clinica_id) {
                return { rows: [], total: 0 };
            }
            params.push(user.clinica_id);
            query += ` AND p.clinica_id = $${params.length}`;
        } else if (filters.clinica_id) {
            params.push(filters.clinica_id);
            query += ` AND p.clinica_id = $${params.length}`;
        }
        if (filters.filtro === 'retrasados' || filters.estado === 'retrasados') {
            query += ` AND p.fecha_entrega < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::date AND p.estado NOT IN ('terminado', 'enviado', 'anulado')`;
        } else if (filters.filtro === 'entregas_hoy' || filters.estado === 'entregas_hoy') {
            query += ` AND p.fecha_entrega = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::date AND p.estado NOT IN ('terminado', 'enviado', 'anulado')`;
        } else if (filters.filtro === 'en_taller' || filters.estado === 'en_taller') {
            query += ` AND p.estado IN ('pendiente', 'en_diseno', 'esperando_aprobacion', 'en_produccion')`;
        } else if (filters.estado) {
            params.push(filters.estado);
            query += ` AND p.estado = $${params.length}`;
        }
        if (filters.responsable_id) {
            params.push(filters.responsable_id);
            query += ` AND p.responsable_id = $${params.length}`;
        }
        if (filters.search) {
            params.push(`%${filters.search}%`);
            query += ` AND (p.codigo ILIKE $${params.length} OR p.paciente_nombre ILIKE $${params.length} OR c.nombre ILIKE $${params.length})`;
        }

        query += ' ORDER BY p.created_at DESC';

        let limit = parseInt(filters.limit, 10);
        let page = parseInt(filters.page, 10);

        if (isNaN(limit) || limit <= 0) {
            limit = 200;
        } else {
            limit = Math.min(limit, 500);
        }

        if (isNaN(page) || page <= 0) {
            page = 1;
        }

        const offset = (page - 1) * limit;

        params.push(limit);
        query += ` LIMIT $${params.length}`;

        params.push(offset);
        query += ` OFFSET $${params.length}`;

        const result = await pool.query(query, params);

        let total = 0;
        if (result.rows.length > 0) {
            total = parseInt(result.rows[0].total_count, 10);
        } else if (page > 1) {
            let countQuery = `SELECT COUNT(*) FROM nl_pedidos p
                             LEFT JOIN nl_clinicas c ON p.clinica_id = c.id
                             LEFT JOIN nl_usuarios u ON p.responsable_id = u.id
                             WHERE 1=1`;
            const countParams = [];
            if (user?.tipo === 'cliente') {
                countParams.push(user.clinica_id);
                countQuery += ` AND p.clinica_id = $${countParams.length}`;
            } else if (filters.clinica_id) {
                countParams.push(filters.clinica_id);
                countQuery += ` AND p.clinica_id = $${countParams.length}`;
            }
            if (filters.filtro === 'retrasados' || filters.estado === 'retrasados') {
                countQuery += ` AND p.fecha_entrega < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::date AND p.estado NOT IN ('terminado', 'enviado', 'anulado')`;
            } else if (filters.filtro === 'entregas_hoy' || filters.estado === 'entregas_hoy') {
                countQuery += ` AND p.fecha_entrega = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Lima')::date AND p.estado NOT IN ('terminado', 'enviado', 'anulado')`;
            } else if (filters.filtro === 'en_taller' || filters.estado === 'en_taller') {
                countQuery += ` AND p.estado IN ('pendiente', 'en_diseno', 'esperando_aprobacion', 'en_produccion')`;
            } else if (filters.estado) {
                countParams.push(filters.estado);
                countQuery += ` AND p.estado = $${countParams.length}`;
            }
            if (filters.responsable_id) {
                countParams.push(filters.responsable_id);
                countQuery += ` AND p.responsable_id = $${countParams.length}`;
            }
            if (filters.search) {
                countParams.push(`%${filters.search}%`);
                countQuery += ` AND (p.codigo ILIKE $${countParams.length} OR p.paciente_nombre ILIKE $${countParams.length} OR c.nombre ILIKE $${countParams.length})`;
            }
            const countResult = await pool.query(countQuery, countParams);
            total = parseInt(countResult.rows[0].count, 10);
        }

        const cleanRows = result.rows.map(row => {
            const { total_count, ...cleanRow } = row;
            return cleanRow;
        });

        return { rows: cleanRows, total };
    },
    getOrderBaseById: async ({ orderId }) => {
        const result = await pool.query(
            `SELECT p.*, c.nombre as clinica_nombre, c.ruc as clinica_ruc, c.dni as clinica_dni, c.razon_social as clinica_razon_social, c.direccion as clinica_direccion, c.telefono as clinica_telefono, c.contacto_nombre as clinica_contacto_nombre, u.nombre as responsable_nombre, cr.nombre as creador_nombre,
              COALESCE(
                (
                  SELECT NULLIF(TRIM(e.direccion_fiscal), '')
                  FROM nl_empresas e
                  WHERE e.activo = true
                  ORDER BY e.id ASC
                  LIMIT 1
                ),
                'Calle Piura 316, Mariano Melgar'
              ) as laboratorio_direccion
             FROM nl_pedidos p
             LEFT JOIN nl_clinicas c ON p.clinica_id = c.id
             LEFT JOIN nl_usuarios u ON p.responsable_id = u.id
             LEFT JOIN nl_usuarios cr ON p.created_by = cr.id
             WHERE p.id = $1`,
            [orderId]
        );

        return result.rows[0] || null;
    },
    listOrderItems: async ({ orderId }) => {
        const result = await pool.query(
            `SELECT pi.*, pr.nombre as producto_nombre, pr.image_url as producto_image_url
             FROM nl_pedido_items pi LEFT JOIN nl_productos pr ON pi.producto_id = pr.id
             WHERE pi.pedido_id = $1`,
            [orderId]
        );

        return result.rows;
    },
    listOrderTimeline: async ({ orderId }) => {
        const result = await pool.query(
            `SELECT t.*, u.nombre as usuario_nombre FROM nl_pedido_timeline t
             LEFT JOIN nl_usuarios u ON t.usuario_id = u.id
             WHERE t.pedido_id = $1 ORDER BY t.created_at DESC NULLS LAST, t.id DESC`,
            [orderId]
        );

        return result.rows;
    },
    listOrderApprovals: async ({ orderId }) => {
        const result = await pool.query(
            'SELECT * FROM nl_pedido_aprobaciones WHERE pedido_id = $1 ORDER BY created_at DESC',
            [orderId]
        );

        return result.rows;
    },
    listOrderFiles: async ({ orderId }) => {
        try {
            const result = await pool.query(
                `SELECT a.*, u.nombre as uploaded_by_nombre
                 FROM nl_pedido_archivos a
                 LEFT JOIN nl_usuarios u ON a.uploaded_by = u.id
                 WHERE a.pedido_id = $1
                 ORDER BY a.created_at DESC, a.id DESC`,
                [orderId]
            );

            return result.rows;
        } catch (error) {
            if (error?.code === '42P01') {
                return [];
            }
            throw error;
        }
    },
    createOrder: async ({ orderInput, totals, actorUserId }) => {
        const {
            clinica_id,
            paciente_nombre,
            paciente_sexo,
            paciente_edad,
            fecha_entrega,
            observaciones,
            archivos_urls,
            items
        } = orderInput;

        const { total, subtotal, igv } = totals;

        const nextIdResult = await pool.query("SELECT nextval(pg_get_serial_sequence('nl_pedidos','id')) as id");
        const nextPedidoId = Number.parseInt(nextIdResult.rows[0].id, 10);
        const codigo = `NL-${String(nextPedidoId).padStart(5, '0')}`;

        const client = await pool.connect();

        try {
            await client.query('BEGIN');
            const isExpress = Boolean(orderInput.es_urgente || orderInput.es_express || items?.some(it => it.es_urgente || it.es_express));

            const totalBase = (Array.isArray(items) ? items : []).reduce((sum, it) => {
                const q = Number(it.cantidad) || 1;
                let bp = Number(it.precio_base);
                if (!bp) {
                    bp = isExpress ? Math.round((Number(it.precio_unitario) / 1.25) * 100) / 100 : (Number(it.precio_unitario) || 0);
                }
                return sum + (bp * q);
            }, 0);
            const totalExpress = isExpress && orderInput.precio_unitario_acordado === undefined
                ? Math.round(totalBase * 0.25 * 100) / 100
                : 0;

            let appliedDiscount = null;
            let appliedDiscountMonto = 0.00;

            const rawDiscountCode = orderInput.descuento_codigo || orderInput.discountCode;
            if (rawDiscountCode && typeof rawDiscountCode === 'string' && rawDiscountCode.trim().length > 0) {
                const codeNormalized = rawDiscountCode.trim().toUpperCase();
                const discountRes = await client.query(
                    `SELECT * FROM nl_descuentos
                     WHERE UPPER(codigo) = $1 AND activo = TRUE
                     FOR UPDATE`,
                    [codeNormalized]
                );

                if (discountRes.rows.length > 0) {
                    const discountRow = discountRes.rows[0];
                    const now = new Date();
                    const isValidDate = (!discountRow.fecha_inicio || new Date(discountRow.fecha_inicio) <= now) &&
                                        (!discountRow.fecha_fin || new Date(discountRow.fecha_fin) >= now);
                    const isClinicAllowed = !discountRow.clinica_id || Number(discountRow.clinica_id) === Number(clinica_id);
                    const hasUsesLeft = discountRow.limite_usos_total === null || discountRow.usos_actuales < discountRow.limite_usos_total;
                    const meetsMinAmount = !discountRow.monto_minimo_pedido || totalBase >= Number(discountRow.monto_minimo_pedido);

                    let clinicUsageAllowed = true;
                    if (discountRow.limite_usos_por_doctor && clinica_id) {
                        const usageCountRes = await client.query(
                            `SELECT COUNT(*)::int AS count FROM nl_descuentos_usos WHERE descuento_id = $1 AND clinica_id = $2`,
                            [discountRow.id, clinica_id]
                        );
                        if (Number(usageCountRes.rows[0]?.count || 0) >= Number(discountRow.limite_usos_por_doctor)) {
                            clinicUsageAllowed = false;
                        }
                    }

                    if (isValidDate && isClinicAllowed && hasUsesLeft && meetsMinAmount && clinicUsageAllowed) {
                        const totalBaseCents = Math.round(totalBase * 100);
                        let appliedDiscountCents = 0;
                        if (discountRow.tipo === 'porcentaje') {
                            let calcCents = Math.round((totalBaseCents * Number(discountRow.valor)) / 100);
                            if (discountRow.tope_descuento_maximo) {
                                const topeCents = Math.round(Number(discountRow.tope_descuento_maximo) * 100);
                                calcCents = Math.min(calcCents, topeCents);
                            }
                            appliedDiscountCents = Math.min(calcCents, totalBaseCents);
                        } else {
                            appliedDiscountCents = Math.min(Math.round(Number(discountRow.valor) * 100), totalBaseCents);
                        }
                        appliedDiscountMonto = appliedDiscountCents / 100;
                        appliedDiscount = discountRow;

                        await client.query(
                            `UPDATE nl_descuentos
                             SET usos_actuales = usos_actuales + 1, updated_at = NOW()
                             WHERE id = $1`,
                            [discountRow.id]
                        );
                    }
                }
            }

            const totalBaseCents = Math.round(totalBase * 100);
            const totalExpressCents = Math.round(totalExpress * 100);
            const appliedDiscountCents = Math.round(appliedDiscountMonto * 100);
            const finalTotalCents = Math.max(0, totalBaseCents - appliedDiscountCents + totalExpressCents);
            const finalTotal = finalTotalCents / 100;
            const { subtotal: finalSubtotal, igv: finalIgv } = splitTotalIntoTax(finalTotal);

            const sanitizedEdad = paciente_edad !== undefined && paciente_edad !== null && paciente_edad !== '' && !isNaN(Number(paciente_edad))
                ? Math.trunc(Number(paciente_edad))
                : null;
            const sanitizedSexo = paciente_sexo && typeof paciente_sexo === 'string' && paciente_sexo.trim()
                ? paciente_sexo.trim()
                : null;

            const pedidoResult = await client.query(
                `INSERT INTO nl_pedidos (
                    id, codigo, clinica_id, paciente_nombre, paciente_sexo, paciente_edad, fecha_entrega, observaciones, archivos_urls,
                    subtotal, igv, total, created_by,
                    descuento_id, descuento_codigo, descuento_monto
                 )
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
                [
                    nextPedidoId,
                    codigo,
                    clinica_id,
                    paciente_nombre,
                    sanitizedSexo,
                    sanitizedEdad,
                    fecha_entrega,
                    observaciones,
                    archivos_urls,
                    finalSubtotal,
                    finalIgv,
                    finalTotal,
                    actorUserId,
                    appliedDiscount ? appliedDiscount.id : null,
                    appliedDiscount ? appliedDiscount.codigo : null,
                    appliedDiscountMonto
                ]
            );
            const pedido = pedidoResult.rows[0];

            if (appliedDiscount) {
                await client.query(
                    `INSERT INTO nl_descuentos_usos (
                        descuento_id, pedido_id, clinica_id, usuario_id,
                        monto_descontado, monto_pedido_original, monto_pedido_final
                     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [
                        appliedDiscount.id,
                        pedido.id,
                        clinica_id,
                        actorUserId,
                        appliedDiscountMonto,
                        total,
                        finalTotal
                    ]
                );
            }

            if (Array.isArray(items) && items.length > 0) {
                for (const item of items) {
                    const itemTotal = (item.precio_unitario || 0) * (item.cantidad || 1);

                    await client.query(
                        `INSERT INTO nl_pedido_items (pedido_id, producto_id, piezas_dentales, pilares_dentales, ponticos_dentales, tramos_detalle, guia_color, es_puente, pieza_inicio, pieza_fin,
                         material, color_vita, color_munon, textura, oclusion, notas, cantidad, precio_unitario, subtotal)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
                        [
                            pedido.id,
                            item.producto_id,
                            item.piezas_dentales || [],
                            item.pilares_dentales || [],
                            item.ponticos_dentales || [],
                            JSON.stringify(item.tramos_detalle || []),
                            item.guia_color || 'vita',
                            item.es_puente || false,
                            item.pieza_inicio,
                            item.pieza_fin,
                            item.material,
                            item.color_vita,
                            item.color_munon,
                            item.textura,
                            item.oclusion,
                            item.notas,
                            item.cantidad || 1,
                            item.precio_unitario || 0,
                            itemTotal
                        ]
                    );
                }
            }

            await client.query('COMMIT');

            return {
                pedido,
                totals: {
                    total: finalTotal,
                    subtotal: finalSubtotal,
                    igv: finalIgv
                }
            };
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    },
    updateOrderStatus: async ({ orderId, estado, sub_estado, responsable_id }) => {
        const current = await pool.query('SELECT * FROM nl_pedidos WHERE id = $1', [orderId]);
        if (current.rows.length === 0) {
            return { notFound: true };
        }

        const previousOrder = current.rows[0];

        let updateQuery = 'UPDATE nl_pedidos SET estado = $1, updated_at = NOW()';
        const updateParams = [estado];

        if (sub_estado) {
            updateParams.push(sub_estado);
            updateQuery += `, sub_estado = $${updateParams.length}`;
        }
        if (responsable_id) {
            updateParams.push(responsable_id);
            updateQuery += `, responsable_id = $${updateParams.length}`;
        }

        updateParams.push(orderId);
        updateQuery += ` WHERE id = $${updateParams.length} AND estado <> 'enviado' RETURNING *`;

        const updated = await pool.query(updateQuery, updateParams);
        const pedido = updated.rows[0];

        if (!pedido) return { sentOrder: true };

        return {
            notFound: false,
            pedido,
            previousOrder
        };
    },
    createOrderApprovalLink: async ({ orderId, link_exocad }) => {
        const pedidoResult = await pool.query('SELECT id FROM nl_pedidos WHERE id = $1', [orderId]);
        if (pedidoResult.rows.length === 0) {
            return { notFound: true };
        }

        const result = await pool.query(
            `INSERT INTO nl_pedido_aprobaciones
                (pedido_id, link_exocad)
             VALUES ($1, $2)
             RETURNING *`,
            [orderId, link_exocad]
        );

        return {
            notFound: false,
            approval: result.rows[0]
        };
    },
    updateOrderResponsible: async ({ orderId, responsable_id }) => {
        if (responsable_id) {
            const responsable = await pool.query(
                "SELECT id, nombre FROM nl_usuarios WHERE id = $1 AND tipo IN ('admin','tecnico') AND estado = 'activo'",
                [responsable_id]
            );

            if (responsable.rows.length === 0) {
                return { invalidResponsible: true };
            }
        }

        const result = await pool.query(
            'UPDATE nl_pedidos SET responsable_id = $1 WHERE id = $2 RETURNING *',
            [responsable_id || null, orderId]
        );

        if (result.rows.length === 0) {
            return { notFound: true };
        }

        return {
            notFound: false,
            invalidResponsible: false,
            pedido: result.rows[0]
        };
    },
    updateOrderDeliveryDate: async ({ orderId, fecha_entrega }) => {
        const result = await pool.query(
            'UPDATE nl_pedidos SET fecha_entrega = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
            [fecha_entrega, orderId]
        );

        if (result.rows.length === 0) {
            return { notFound: true };
        }

        return {
            notFound: false,
            pedido: result.rows[0]
        };
    },
    respondOrderApproval: async ({ orderId, approvalId, estado, comentarioCliente, requestMeet, actorUserId }) => {
        const pedidoResult = await pool.query('SELECT id, codigo, clinica_id, estado FROM nl_pedidos WHERE id = $1', [orderId]);
        if (pedidoResult.rows.length === 0) {
            return { notFound: true };
        }

        const result = await pool.query(
            `UPDATE nl_pedido_aprobaciones
             SET estado=$1,
                 comentario_cliente=$2,
                 respondido_at=NOW(),
                 meet_status=CASE WHEN $5 THEN 'requested' ELSE meet_status END,
                 meet_requested_at=CASE WHEN $5 THEN NOW() ELSE meet_requested_at END,
                 meet_requested_by=CASE WHEN $5 THEN $6 ELSE meet_requested_by END,
                 meet_note=CASE WHEN $5 THEN $2 ELSE meet_note END
             WHERE id=$3 AND pedido_id=$4 AND estado='pendiente' RETURNING *`,
            [estado, comentarioCliente || null, approvalId, orderId, !!requestMeet, actorUserId || null]
        );

        if (result.rows.length === 0) {
            const check = await pool.query('SELECT estado FROM nl_pedido_aprobaciones WHERE id=$1 AND pedido_id=$2', [approvalId, orderId]);
            if (check.rows.length > 0) {
                return {
                    notFound: false,
                    alreadyResponded: true,
                    pedido: pedidoResult.rows[0],
                    currentStatus: check.rows[0].estado
                };
            }
            return {
                notFound: false,
                approvalNotFound: true,
                pedido: pedidoResult.rows[0]
            };
        }

        return {
            notFound: false,
            approvalNotFound: false,
            pedido: pedidoResult.rows[0],
            approval: result.rows[0]
        };
    },
    setApprovalMeetLink: async ({ orderId, approvalId, meetUrl, meetScheduledAt, actorUserId }) => {
        const pedidoResult = await pool.query('SELECT id, codigo, clinica_id, estado FROM nl_pedidos WHERE id = $1', [orderId]);
        if (pedidoResult.rows.length === 0) {
            return { notFound: true };
        }

        const result = await pool.query(
            `UPDATE nl_pedido_aprobaciones
             SET meet_status='scheduled',
                 meet_url=$1,
                 meet_scheduled_at=$2,
                 meet_created_at=NOW(),
                 meet_created_by=$3
             WHERE id=$4 AND pedido_id=$5 RETURNING *`,
            [meetUrl, meetScheduledAt || null, actorUserId || null, approvalId, orderId]
        );

        if (result.rows.length === 0) {
            return {
                notFound: false,
                approvalNotFound: true,
                pedido: pedidoResult.rows[0]
            };
        }

        return {
            notFound: false,
            approvalNotFound: false,
            pedido: pedidoResult.rows[0],
            approval: result.rows[0]
        };
    },
    addTimelineEntry: async ({ orderId, previousStatus, nextStatus, userId, comment }) => {
        await pool.query(
            `INSERT INTO nl_pedido_timeline (pedido_id, estado_anterior, estado_nuevo, usuario_id, comentario)
             VALUES ($1, $2, $3, $4, $5)`,
            [orderId, previousStatus, nextStatus, userId, comment]
        );
    },
    addOrderFile: async ({ orderId, type, url, originalName, mimeType, sizeBytes, uploadedBy }) => {
        const result = await pool.query(
            `INSERT INTO nl_pedido_archivos
                (pedido_id, tipo, url, nombre_original, mime_type, size_bytes, uploaded_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [orderId, type, url, originalName, mimeType, sizeBytes, uploadedBy]
        );

        return result.rows[0];
    },
    getOrderAttendeeEmails: async ({ orderId }) => {
        const result = await pool.query(
            `SELECT DISTINCT email FROM (
                SELECT c.email
                FROM nl_pedidos p
                LEFT JOIN nl_clinicas c ON p.clinica_id = c.id
                WHERE p.id = $1
                UNION
                SELECT u.email
                FROM nl_pedidos p
                LEFT JOIN nl_usuarios u ON p.created_by = u.id
                WHERE p.id = $1
            ) emails
            WHERE email IS NOT NULL AND email <> ''`,
            [orderId]
        );

        return result.rows.map((row) => row.email);
    },
    addNotification: async ({ userId, type, title, message, link }) => {
        await pool.query(
            `INSERT INTO nl_notificaciones (usuario_id, tipo, titulo, mensaje, link)
             VALUES ($1, $2, $3, $4, $5)`,
            [userId, type, title, message, link]
        );
    },
    getActiveLabUsers: async () => {
        const result = await pool.query(
            "SELECT id FROM nl_usuarios WHERE tipo IN ('admin','tecnico','operador','socio') AND estado='activo'"
        );
        return result.rows;
    },
    getDesignNotificationRecipients: async ({ responsibleId } = {}) => {
        const result = await pool.query(
            `SELECT DISTINCT id, nombre, email, tipo 
             FROM nl_usuarios 
             WHERE estado = 'activo' 
               AND (
                 tipo IN ('admin', 'tecnico') 
                 OR ($1::int IS NOT NULL AND id = $1::int)
               )`,
            [responsibleId || null]
        );
        return result.rows;
    },
    getActiveClinicUsers: async ({ clinicId }) => {
        const result = await pool.query(
            "SELECT id FROM nl_usuarios WHERE clinica_id = $1 AND tipo = 'cliente' AND estado = 'activo'",
            [clinicId]
        );
        return result.rows;
    },
    findClientUserByClinicId: async ({ clinicaId }) => {
        const result = await pool.query(
            `SELECT u.*, r.nombre as rol_nombre
             FROM nl_usuarios u
             LEFT JOIN nl_roles r ON u.rol_id = r.id
             WHERE u.clinica_id = $1 AND u.tipo = 'cliente' AND u.estado = 'activo'
             ORDER BY u.id ASC
             LIMIT 1`,
            [clinicaId]
        );
        return result.rows[0] || null;
    },
    autoProvisionClientUser: async ({ clinicaId }) => {
        const clinicRes = await pool.query('SELECT * FROM nl_clinicas WHERE id = $1', [clinicaId]);
        if (clinicRes.rows.length === 0) return null;
        const clinic = clinicRes.rows[0];

        const tempPassword = `Afinix_${Date.now()}`;
        const passwordHash = await bcrypt.hash(tempPassword, 10);
        const email = clinic.email && clinic.email.includes('@')
            ? clinic.email.toLowerCase().trim()
            : `cliente_${clinic.id}@afinixlab.pe`;
        const nombre = clinic.contacto_nombre || clinic.nombre || 'Doctor(a)';
        const telefono = clinic.telefono || null;

        const emailCheck = await pool.query('SELECT id FROM nl_usuarios WHERE LOWER(email) = LOWER($1)', [email]);
        const finalEmail = emailCheck.rows.length > 0 ? `cliente_${clinic.id}_${Date.now()}@afinixlab.pe` : email;

        const roleRes = await pool.query("SELECT id FROM nl_roles WHERE es_admin = false AND (nombre ILIKE '%cliente%' OR LOWER(nombre) = 'cliente') LIMIT 1");
        const rolId = roleRes.rows[0]?.id || null;

        const insertRes = await pool.query(
            `INSERT INTO nl_usuarios (nombre, email, telefono, password_hash, rol_id, tipo, clinica_id, estado)
             VALUES ($1, $2, $3, $4, $5, 'cliente', $6, 'activo')
             RETURNING *`,
            [nombre, finalEmail, telefono, passwordHash, rolId, clinicaId]
        );
        return insertRes.rows[0] || null;
    },
    markOrderNotificationsRead: async ({ orderId, types = ['aprobacion'] }) => {
        const targetLink = `/pedidos/${orderId}`;
        await pool.query(
            `UPDATE nl_notificaciones
             SET leida = true
             WHERE link = $1 AND tipo = ANY($2::text[]) AND leida = false`,
            [targetLink, types]
        );
    },
    deleteOrder: async ({ orderId }) => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const orderRes = await client.query(
                'SELECT id, codigo, clinica_id, paciente_nombre FROM nl_pedidos WHERE id = $1',
                [orderId]
            );
            if (orderRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return { ok: false, status: 404, error: 'Pedido no encontrado' };
            }
            const order = orderRes.rows[0];

            // 1. Fiscal protection: cannot delete order with active SUNAT electronic invoice
            const fiscalRes = await client.query(
                `SELECT id, serie, correlativo, estado_sunat, tipo_comprobante 
                 FROM nl_comprobantes 
                 WHERE (pedido_id = $1 OR id IN (SELECT comprobante_id FROM nl_comprobante_pedidos WHERE pedido_id = $1))
                   AND estado_sunat IN ('emitido', 'declarado', 'enviado', 'aceptado')`,
                [orderId]
            );
            if (fiscalRes.rows.length > 0) {
                await client.query('ROLLBACK');
                const comp = fiscalRes.rows[0];
                return {
                    ok: false,
                    status: 400,
                    error: `No se puede eliminar el pedido porque tiene un comprobante fiscal SUNAT emitido (${comp.serie}-${comp.correlativo}). Debe anularse primero con Nota de Crédito.`
                };
            }

            // 2. Check if payments are tied to a closed/locked cash session
            const closedSessionRes = await client.query(
                `SELECT p.id, s.estado as sesion_estado, s.id as sesion_id
                 FROM nl_pagos p
                 JOIN nl_fin_sesiones_caja s ON s.id = p.sesion_caja_id
                 WHERE p.pedido_id = $1 AND s.estado = 'cerrada'`,
                [orderId]
            );
            if (closedSessionRes.rows.length > 0) {
                await client.query('ROLLBACK');
                return {
                    ok: false,
                    status: 400,
                    error: 'No se puede eliminar el pedido porque tiene pagos registrados en una sesión de caja ya cerrada y arqueada.'
                };
            }

            // 3. Remove draft or non-emitted comprobantes and pivot associations
            await client.query('DELETE FROM nl_comprobante_pedidos WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_comprobantes WHERE pedido_id = $1', [orderId]);

            // 4. Clean financial movements associated with payments of this order
            await client.query(
                `DELETE FROM nl_fin_movimientos 
                 WHERE id IN (SELECT movimiento_id FROM nl_pagos WHERE pedido_id = $1 AND movimiento_id IS NOT NULL)`,
                [orderId]
            );
            await client.query(
                `DELETE FROM nl_fin_movimientos 
                 WHERE referencia = $1`,
                [order.codigo]
            );

            // 5. Clean saldo favor applications and payments
            await client.query('DELETE FROM nl_saldo_favor_aplicaciones WHERE pedido_destino_id = $1', [orderId]);
            await client.query('DELETE FROM nl_pagos WHERE pedido_id = $1', [orderId]);

            // 6. Clear repeat self-reference if another order was repeated from this one
            await client.query('UPDATE nl_pedidos SET repeat_source_id = NULL WHERE repeat_source_id = $1', [orderId]);

            // 7. Delete associated operational, tracking, and child records
            await client.query('DELETE FROM nl_enlaces_cortos WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_descuentos_usos WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_pedido_repeat_photos WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_pedido_archivos WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_pedido_aprobaciones WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_pedido_timeline WHERE pedido_id = $1', [orderId]);
            await client.query('DELETE FROM nl_pedido_items WHERE pedido_id = $1', [orderId]);

            // 8. Clean notifications referencing this order
            await client.query(
                `DELETE FROM nl_notificaciones 
                 WHERE link = $1 OR (data IS NOT NULL AND (data->>'pedido_id' = $2::text OR data->>'codigo' = $3))`,
                [`/pedidos/${orderId}`, String(orderId), order.codigo]
            );

            // 9. Delete the order record itself
            await client.query('DELETE FROM nl_pedidos WHERE id = $1', [orderId]);

            await client.query('COMMIT');
            return {
                ok: true,
                data: {
                    id: orderId,
                    codigo: order.codigo,
                    paciente_nombre: order.paciente_nombre
                }
            };
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }
});

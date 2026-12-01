import { supabase } from './supabase'
import { appCache } from './cacheService'
import { getHoyVE } from '../utils/fechaVE'
import { getTasaBcvNumerica } from '../utils/tasaBcvHelper'
import { getActiveEdificioId } from './tenantContext'
import { encodePagoMeta, PagoDomusMeta } from '../utils/pagoMeta'
import {
  obtenerConfiguracionCalendario,
  guardarConfiguracionCalendario,
} from './calendarioDeudasService'
import { acreditarFondoReservaPorRecibo, inferirMonedaPago } from './fondoReservaService'
import { notificarApartamento } from './notificacionesService'
import { registrarEventoAuditoria } from './auditoriaService'
import { limpiarCacheMora, clasificarCuotaExtraordinaria, obtenerFechaHoyLocalIso } from './moraService'
import { getErrorMessage, logger } from '../utils/logger'

export type TipoItemPagoManual = 'recibo_mes' | 'cuota_especial' | 'deuda_anterior'

export type ClaveHistoricaMora =
  | 'deuda_2025'
  | 'cable_viajero'
  | 'guaya'
  | 'arreglo'
  | 'deuda_anterior_usd'

export interface ItemPagoManualTarget {
  tipo: TipoItemPagoManual
  itemId: string
  label: string
  monto: number
  moneda: 'USD' | 'BS'
  reciboId?: string
  mesFacturado?: string
  columnaId?: string
  anio?: number
  claveHistorica?: ClaveHistoricaMora
  descripcion?: string
}

export interface RegistrarPagoManualItemParams {
  apartamentoId: string
  apartamentoNumero: string
  propietarioNombre?: string | null
  item: ItemPagoManualTarget
  fechaPago: string
  metodoPago: string
  referencia?: string
  notas?: string
  tasaBcv?: number | null
  autorNombre?: string
  autorEmail?: string | null
}

export interface RegistrarPagoManualItemResult {
  success: boolean
  error: string | null
  yaPagado?: boolean
  referenciaFinal?: string
  fechaPago?: string
  fechaHoraRegistroIso?: string
  montoUsd?: number
  montoBs?: number
  tasaBcvAplicada?: number
  pagoReportadoId?: string | null
  reciboActualizado?: any | null
}

const HISTORIC_CUOTA_KEYS: ReadonlySet<string> = new Set([
  'cable_viajero',
  'guaya',
  'arreglo',
])

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Valida formato estándar de correo electrónico. */
export function validarFormatoEmail(email: string): boolean {
  const clean = (email || '').trim()
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)
}

/** Normaliza la etiqueta de método de pago al enum `metodo_pago` de Supabase. */
export function normalizarMetodoPagoDb(
  metodo: string,
  moneda: 'USD' | 'BS'
): 'transferencia_bs' | 'transferencia_usd' | 'pago_movil' | 'efectivo_usd' | 'efectivo_bs' | 'zelle' | 'zinli' | 'otro' {
  const m = (metodo || '').toLowerCase().trim()
  if (m === 'pago_movil' || m.includes('movil') || m.includes('móvil')) return 'pago_movil'
  if (m === 'zelle' || m.includes('zelle')) return 'zelle'
  if (m === 'zinli' || m.includes('zinli')) return 'zinli'
  if (m === 'transferencia_usd') return 'transferencia_usd'
  if (m === 'transferencia_bs') return 'transferencia_bs'
  if (m.includes('transferencia')) {
    return moneda === 'USD' || m.includes('usd') ? 'transferencia_usd' : 'transferencia_bs'
  }
  if (m === 'efectivo_usd') return 'efectivo_usd'
  if (m === 'efectivo_bs') return 'efectivo_bs'
  if (m.includes('efectivo')) {
    return moneda === 'USD' || m.includes('usd') ? 'efectivo_usd' : 'efectivo_bs'
  }
  return 'otro'
}

/** Genera una referencia legible y única cuando el administrador no ingresa una manual. */
export function generarReferenciaManual(
  tipo: TipoItemPagoManual,
  referenciaIngresada?: string
): string {
  const clean = (referenciaIngresada || '').trim()
  if (clean) return clean
  const prefix = tipo === 'recibo_mes' ? 'MAN-REC' : tipo === 'cuota_especial' ? 'MAN-EXT' : 'MAN-DEU'
  const suffix = Date.now().toString().slice(-6)
  return `${prefix}-${suffix}`
}

export interface LiquidacionHistoricaResult {
  yaPagado: boolean
  nextConceptos: Record<string, any>
  remainingBs: number
  remainingUsd: number
  todoHistoricoSolventado: boolean
}

/**
 * Liquida de forma pura e individual un concepto dentro de `deudas_mora.conceptos_detalle`,
 * preservando el 0 explícito en el concepto pagado y recalculando los saldos restantes
 * exclusivamente con los conceptos aún pendientes.
 */
export function aplicarLiquidacionConceptoHistorico(
  conceptosPrevios: Record<string, any>,
  clave: ClaveHistoricaMora,
  moraRow: { monto_bs?: number | null; monto_usd?: number | null; conceptos_detalle?: string | null },
  metaPago: {
    label: string
    monto: number
    moneda: 'USD' | 'BS'
    fechaPago: string
    registradoAt: string
    referencia: string
    metodo: string
    autor: string
    nota?: string
  }
): LiquidacionHistoricaResult {
  const hasKey = (k: string) => Object.prototype.hasOwnProperty.call(conceptosPrevios, k)
  const tieneOtrasClaves =
    hasKey('cable_viajero') || hasKey('guaya') || hasKey('arreglo')
  const tieneCualquierClave = hasKey('deuda_2025') || tieneOtrasClaves

  let montoActual: number
  if (clave === 'deuda_2025') {
    montoActual = hasKey('deuda_2025')
      ? Number(conceptosPrevios.deuda_2025 || 0)
      : (!tieneOtrasClaves ? Number(moraRow.monto_bs || 0) : 0)
  } else if (clave === 'deuda_anterior_usd') {
    montoActual = !tieneCualquierClave ? Number(moraRow.monto_usd || 0) : 0
  } else {
    montoActual = Number(conceptosPrevios[clave] || 0)
  }

  if (montoActual <= 0.01) {
    return {
      yaPagado: true,
      nextConceptos: conceptosPrevios,
      remainingBs: Number(moraRow.monto_bs || 0),
      remainingUsd: Number(moraRow.monto_usd || 0),
      todoHistoricoSolventado: false,
    }
  }

  const nextConceptos: Record<string, any> = { ...conceptosPrevios }

  if (clave === 'deuda_anterior_usd') {
    nextConceptos.deuda_2025 = 0
    if (
      moraRow.conceptos_detalle &&
      !String(moraRow.conceptos_detalle).startsWith('{') &&
      !nextConceptos.nota_legacy
    ) {
      nextConceptos.nota_legacy = String(moraRow.conceptos_detalle)
    }
    if (!hasKey('cable_viajero')) nextConceptos.cable_viajero = 0
    if (!hasKey('guaya')) nextConceptos.guaya = 0
    if (!hasKey('arreglo')) nextConceptos.arreglo = 0
  } else {
    nextConceptos[clave] = 0
  }

  const historialPrevio = Array.isArray(nextConceptos.pagos_manuales_items)
    ? nextConceptos.pagos_manuales_items
    : []
  nextConceptos.pagos_manuales_items = [
    ...historialPrevio,
    {
      clave,
      label: metaPago.label,
      monto: Number(montoActual.toFixed(2)),
      moneda: metaPago.moneda,
      fecha_pago: metaPago.fechaPago,
      registrado_at: metaPago.registradoAt,
      referencia: metaPago.referencia,
      metodo: metaPago.metodo,
      registrado_por: metaPago.autor,
      ...(metaPago.nota ? { nota: metaPago.nota } : {}),
    },
  ]
  nextConceptos.actualizado_at = metaPago.registradoAt

  const valDeuda2025 = Number(nextConceptos.deuda_2025 || 0)
  const valCable = Number(nextConceptos.cable_viajero || 0)
  const valGuaya = Number(nextConceptos.guaya || 0)
  const valArreglo = Number(nextConceptos.arreglo || 0)

  const mDeuda: 'USD' | 'BS' = nextConceptos.deuda_2025_moneda || 'BS'
  const mCable: 'USD' | 'BS' = nextConceptos.cable_viajero_moneda || 'USD'
  const mGuaya: 'USD' | 'BS' = nextConceptos.guaya_moneda || 'USD'
  const mArreglo: 'USD' | 'BS' =
    nextConceptos.arreglo_moneda || (valArreglo > 0 && valArreglo < 100 ? 'USD' : 'BS')

  let remainingBs = 0
  let remainingUsd = 0

  if (mDeuda === 'BS') remainingBs += valDeuda2025; else remainingUsd += valDeuda2025
  if (mCable === 'BS') remainingBs += valCable; else remainingUsd += valCable
  if (mGuaya === 'BS') remainingBs += valGuaya; else remainingUsd += valGuaya
  if (mArreglo === 'BS') remainingBs += valArreglo; else remainingUsd += valArreglo

  remainingBs = Number(remainingBs.toFixed(2))
  remainingUsd = Number(remainingUsd.toFixed(2))

  return {
    yaPagado: false,
    nextConceptos,
    remainingBs,
    remainingUsd,
    todoHistoricoSolventado: remainingBs <= 0.01 && remainingUsd <= 0.01,
  }
}

async function verificarPermisoAdministrador(): Promise<{
  ok: boolean
  userId: string | null
  error?: string
}> {
  const { data: authData, error: authErr } = await supabase.auth.getUser()
  if (authErr || !authData?.user?.id) {
    return { ok: false, userId: null, error: 'Tu sesión ha expirado. Inicia sesión nuevamente.' }
  }

  const { data: perfilRow, error: perfErr } = await supabase
    .from('perfiles')
    .select('id, rol')
    .eq('id', authData.user.id)
    .maybeSingle()

  if (perfErr) {
    return { ok: false, userId: authData.user.id, error: 'No se pudo validar tu permiso administrativo.' }
  }

  const rol = String(perfilRow?.rol || '').toLowerCase()
  if (rol !== 'administrador' && rol !== 'superadmin' && rol !== 'admin') {
    return { ok: false, userId: authData.user.id, error: 'Acceso denegado: solo administradores pueden registrar pagos manuales.' }
  }

  return { ok: true, userId: authData.user.id }
}

async function resolverTasaBcvVigente(tasaProp?: number | null): Promise<number> {
  if (tasaProp && Number(tasaProp) > 1) return Number(tasaProp)
  try {
    const activeEdificioId = getActiveEdificioId()
    let q = supabase.from('configuracion_edificio').select('tasa_bcv_actual')
    if (activeEdificioId) q = q.eq('id', activeEdificioId)
    const { data } = await q.limit(1).maybeSingle()
    return getTasaBcvNumerica(data?.tasa_bcv_actual)
  } catch {
    return getTasaBcvNumerica()
  }
}

async function insertarPagoManualIdempotente(params: {
  apartamentoId: string
  adminUserId: string
  montoUsd: number
  montoBs: number
  metodoDb: 'transferencia_bs' | 'transferencia_usd' | 'pago_movil' | 'efectivo_usd' | 'efectivo_bs' | 'zelle' | 'zinli' | 'otro'
  referencia: string
  fechaPago: string
  fechaHoraRegistroIso: string
  notasAdmin: string
  campanaIdUnico: string
}): Promise<string | null> {
  const { data: existingRows } = await supabase
    .from('pagos_reportados')
    .select('id, notas_admin')
    .eq('apartamento_id', params.apartamentoId)
    .eq('referencia', params.referencia)

  const matched = (existingRows || []).find((r: any) =>
    String(r.notas_admin || '').includes(`"campanaIdUnico":"${params.campanaIdUnico}"`)
  )
  if (matched?.id) {
    return matched.id
  }

  const { data: inserted, error } = await supabase
    .from('pagos_reportados')
    .insert({
      apartamento_id: params.apartamentoId,
      reportado_por: params.adminUserId,
      revisado_por: params.adminUserId,
      monto_usd: params.montoUsd > 0 ? Number(params.montoUsd.toFixed(2)) : null,
      monto_bs: Number(params.montoBs.toFixed(2)),
      metodo: params.metodoDb,
      referencia: params.referencia,
      fecha_pago: params.fechaPago,
      fecha_revision: params.fechaHoraRegistroIso,
      estado: 'aprobado',
      notas_admin: params.notasAdmin,
    })
    .select('id')
    .maybeSingle()

  if (error) {
    throw new Error(`No se pudo asentar el pago en el historial: ${error.message}`)
  }

  return inserted?.id || null
}

/**
 * Marca un ítem individual del residente (recibo mensual, cuota extraordinaria o deuda anterior)
 * como pagado manualmente desde el panel de administrador y sincroniza todo el sistema.
 */
export async function registrarPagoManualIndividual(
  params: RegistrarPagoManualItemParams
): Promise<RegistrarPagoManualItemResult> {
  try {
    const {
      apartamentoId,
      apartamentoNumero,
      item,
      fechaPago: rawFechaPago,
      metodoPago,
      referencia: rawReferencia,
      notas,
      autorNombre,
      autorEmail,
    } = params

    if (!apartamentoId || !UUID_REGEX.test(apartamentoId)) {
      return { success: false, error: 'Identificador de apartamento inválido.' }
    }

    const permiso = await verificarPermisoAdministrador()
    if (!permiso.ok || !permiso.userId) {
      return { success: false, error: permiso.error || 'Permiso requerido.' }
    }

    const montoBase = Number(item.monto || 0)
    if (!Number.isFinite(montoBase) || montoBase <= 0) {
      return { success: false, error: 'El monto del concepto debe ser mayor a cero.' }
    }

    const tasaBcvAplicada = await resolverTasaBcvVigente(params.tasaBcv)
    const fechaPago = (rawFechaPago || getHoyVE()).slice(0, 10)
    const fechaHoraRegistroIso = new Date().toISOString()
    const referenciaFinal = generarReferenciaManual(item.tipo, rawReferencia)
    const autor = (autorNombre || 'Administrador').trim() || 'Administrador'
    const notaLimpia = (notas || '').trim()
    const metodoDb = normalizarMetodoPagoDb(metodoPago, item.moneda)

    let montoUsd = item.moneda === 'USD'
      ? Number(montoBase.toFixed(2))
      : Number((montoBase / tasaBcvAplicada).toFixed(2))
    let montoBs = item.moneda === 'BS'
      ? Number(montoBase.toFixed(2))
      : Number((montoBase * tasaBcvAplicada).toFixed(2))

    let pagoReportadoId: string | null = null
    let reciboActualizado: any | null = null

    // ───────────────────────────────────────────────────────────────────────────
    // 1. RECIBO ORDINARIO / MENSUAL
    // ───────────────────────────────────────────────────────────────────────────
    if (item.tipo === 'recibo_mes') {
      const reciboId = (item.reciboId || item.itemId.replace(/^rec-/, '')).trim()
      if (!reciboId || !UUID_REGEX.test(reciboId)) {
        return { success: false, error: 'No se pudo identificar el recibo seleccionado.' }
      }

      const { data: rec, error: recFetchErr } = await supabase
        .from('recibos_generados')
        .select('id, apartamento_id, mes_facturado, tasa_bcv, total_gastos_usd, alicuota, subtotal_usd, fondo_reserva_pct, fondo_reserva_usd, cargos_extra_usd, total_usd, total_bs, estado, es_indexado, emitido_at, data_json')
        .eq('id', reciboId)
        .eq('apartamento_id', apartamentoId)
        .maybeSingle()

      if (recFetchErr || !rec) {
        return { success: false, error: 'El recibo seleccionado no existe o no pertenece a este apartamento.' }
      }

      if (rec.estado === 'pagado') {
        return {
          success: false,
          yaPagado: true,
          error: `El recibo "${item.label}" ya se encuentra marcado como pagado.`,
        }
      }

      const tasaRec = getTasaBcvNumerica(rec.tasa_bcv, tasaBcvAplicada)
      const totalUsdDb = Number(rec.total_usd || 0)
      const totalBsDb = Number(rec.total_bs || 0)
      if (totalUsdDb > 0.01) {
        montoUsd = Number(totalUsdDb.toFixed(2))
        montoBs = totalBsDb > 0.01 ? Number(totalBsDb.toFixed(2)) : Number((montoUsd * tasaRec).toFixed(2))
      } else if (totalBsDb > 0.01) {
        montoBs = Number(totalBsDb.toFixed(2))
        montoUsd = Number((montoBs / tasaRec).toFixed(2))
      }

      const campanaKey = `pago_manual_recibo_${reciboId}`
      const metaPago: PagoDomusMeta = {
        tipoServicio: 'condominio',
        origenAdmin: true,
        campanaIdUnico: campanaKey,
        condominioMontoBs: montoBs,
        condominioMontoUsd: montoUsd,
      }
      const notasVisibles = `Pago manual individual (${item.label}) · ${metodoPago} · Ref: ${referenciaFinal}${notaLimpia ? ` · ${notaLimpia}` : ''} · Registrado por ${autor}`

      pagoReportadoId = await insertarPagoManualIdempotente({
        apartamentoId,
        adminUserId: permiso.userId,
        montoUsd,
        montoBs,
        metodoDb,
        referencia: referenciaFinal,
        fechaPago,
        fechaHoraRegistroIso,
        notasAdmin: encodePagoMeta(notasVisibles, metaPago),
        campanaIdUnico: campanaKey,
      })

      const prevJson = rec.data_json && typeof rec.data_json === 'object' ? rec.data_json : {}
      const dataJsonMerged = {
        ...prevJson,
        ultima_referencia: referenciaFinal,
        pago_info: {
          estado: 'pagado',
          pago_id: pagoReportadoId,
          fecha_pago: fechaPago,
          fecha_registro_manual: fechaHoraRegistroIso,
          referencia: referenciaFinal,
          metodo: metodoPago,
          banco: metodoPago,
          monto_usd: montoUsd,
          monto_bs: montoBs,
          nota: notaLimpia || null,
          origen_manual_admin: true,
          registrado_por: autor,
        },
      }

      const { data: recUpdated, error: updRecErr } = await supabase
        .from('recibos_generados')
        .update({
          estado: 'pagado',
          data_json: dataJsonMerged,
        })
        .eq('id', reciboId)
        .eq('estado', 'pendiente')
        .select('id, apartamento_id, mes_facturado, tasa_bcv, total_usd, total_bs, alicuota, fondo_reserva_pct, estado, emitido_at, data_json')
        .maybeSingle()

      if (updRecErr) {
        throw new Error(`Error actualizando el recibo: ${updRecErr.message}`)
      }
      if (!recUpdated) {
        return {
          success: false,
          yaPagado: true,
          error: `El recibo "${item.label}" fue actualizado concurrentemente y ya figura pagado.`,
        }
      }
      reciboActualizado = recUpdated

      // Acreditar Fondo de Reserva SOLO en recibo mensual ordinario (idempotente en DB)
      await acreditarFondoReservaPorRecibo({
        reciboId,
        monedaPago: inferirMonedaPago({
          metodo: metodoPago,
          monedaExplicita: item.moneda,
          montoUsd,
          montoBs,
        }),
        tasaBcv: tasaRec,
        pagoReportadoId,
        referencia: referenciaFinal,
        autorNombre: autor,
      }).catch((frErr) => {
        logger.debug('pagoManualItemService', 'Aviso acreditando fondo de reserva', frErr)
      })

      // Si no quedan recibos pendientes ni deuda manual activa, solventar `deudas_mora`
      const [{ data: recsRestantes }, { data: moraActiva }] = await Promise.all([
        supabase
          .from('recibos_generados')
          .select('id')
          .eq('apartamento_id', apartamentoId)
          .eq('estado', 'pendiente'),
        supabase
          .from('deudas_mora')
          .select('id, monto_bs, monto_usd')
          .eq('apartamento_id', apartamentoId)
          .eq('estado', 'activo')
          .maybeSingle(),
      ])

      const quedanRecs = (recsRestantes || []).length > 0
      const quedaMoraHist = Boolean(
        moraActiva && (Number(moraActiva.monto_bs || 0) > 0.05 || Number(moraActiva.monto_usd || 0) > 0.05)
      )
      if (!quedanRecs && !quedaMoraHist && moraActiva?.id) {
        await supabase
          .from('deudas_mora')
          .update({ estado: 'solventado', updated_at: fechaHoraRegistroIso })
          .eq('id', moraActiva.id)
      }

    // ───────────────────────────────────────────────────────────────────────────
    // 2. CUOTA ESPECIAL / EXTRAORDINARIA O DEUDA ANTERIOR HISTÓRICA
    // ───────────────────────────────────────────────────────────────────────────
    } else if (
      item.tipo === 'deuda_anterior' ||
      Boolean(item.claveHistorica && HISTORIC_CUOTA_KEYS.has(item.claveHistorica)) ||
      HISTORIC_CUOTA_KEYS.has(item.itemId)
    ) {
      const clave: ClaveHistoricaMora =
        item.claveHistorica ||
        (HISTORIC_CUOTA_KEYS.has(item.itemId)
          ? (item.itemId as ClaveHistoricaMora)
          : item.itemId === 'deuda_anterior_usd'
            ? 'deuda_anterior_usd'
            : 'deuda_2025')

      const { data: moraRow, error: moraFetchErr } = await supabase
        .from('deudas_mora')
        .select('id, apartamento_id, meses_deuda, monto_bs, monto_usd, estado, conceptos_detalle, observaciones')
        .eq('apartamento_id', apartamentoId)
        .maybeSingle()

      if (moraFetchErr || !moraRow || moraRow.estado === 'solventado') {
        return {
          success: false,
          yaPagado: true,
          error: `"${item.label}" ya se encuentra pagado o solventado.`,
        }
      }

      let conceptosPrevios: Record<string, any> = {}
      if (moraRow.conceptos_detalle && String(moraRow.conceptos_detalle).startsWith('{')) {
        try {
          conceptosPrevios = JSON.parse(moraRow.conceptos_detalle)
        } catch {
          conceptosPrevios = {}
        }
      }

      const liq = aplicarLiquidacionConceptoHistorico(conceptosPrevios, clave, moraRow, {
        label: item.label,
        monto: montoBase,
        moneda: item.moneda,
        fechaPago,
        registradoAt: fechaHoraRegistroIso,
        referencia: referenciaFinal,
        metodo: metodoPago,
        autor,
        nota: notaLimpia || undefined,
      })

      if (liq.yaPagado) {
        return {
          success: false,
          yaPagado: true,
          error: `"${item.label}" ya había sido liquidado anteriormente.`,
        }
      }

      const nuevoEstadoMora = liq.todoHistoricoSolventado ? 'solventado' : 'activo'

      const obsPrev = moraRow.observaciones ? ` · ${moraRow.observaciones}` : ''
      const { error: updMoraErr } = await supabase
        .from('deudas_mora')
        .update({
          monto_bs: liq.remainingBs,
          monto_usd: liq.remainingUsd,
          estado: nuevoEstadoMora,
          meses_deuda: liq.todoHistoricoSolventado ? 0 : Math.max(1, Number(moraRow.meses_deuda || 1)),
          conceptos_detalle: JSON.stringify(liq.nextConceptos),
          observaciones: `[${fechaPago}] ${item.label} pagado manualmente (${metodoPago}, Ref: ${referenciaFinal})${obsPrev}`.slice(0, 600),
          updated_at: fechaHoraRegistroIso,
        })
        .eq('id', moraRow.id)

      if (updMoraErr) {
        throw new Error(`Error actualizando registro de mora: ${updMoraErr.message}`)
      }

      const campanaKey = `pago_manual_hist_${clave}_${apartamentoId}_${referenciaFinal}`
      const esCuotaExtraHist = item.tipo === 'cuota_especial'
      const metaHist: PagoDomusMeta = {
        tipoServicio: esCuotaExtraHist ? 'cuota_extraordinaria' : 'condominio',
        origenAdmin: true,
        campanaIdUnico: campanaKey,
        ...(esCuotaExtraHist
          ? { cuotaExtraMontoBs: montoBs, cuotaExtraMontoUsd: montoUsd, condominioMontoBs: 0, condominioMontoUsd: 0 }
          : { condominioMontoBs: montoBs, condominioMontoUsd: montoUsd }),
      }
      const descTipo = item.tipo === 'cuota_especial' ? 'Cuota Extraordinaria' : 'Deuda Anterior'
      const notasVisibles = `Pago manual (${descTipo}: ${item.label}) · ${metodoPago} · Ref: ${referenciaFinal}${notaLimpia ? ` · ${notaLimpia}` : ''} · Registrado por ${autor}`

      pagoReportadoId = await insertarPagoManualIdempotente({
        apartamentoId,
        adminUserId: permiso.userId,
        montoUsd,
        montoBs,
        metodoDb,
        referencia: referenciaFinal,
        fechaPago,
        fechaHoraRegistroIso,
        notasAdmin: encodePagoMeta(notasVisibles, metaHist),
        campanaIdUnico: campanaKey,
      })

    // ───────────────────────────────────────────────────────────────────────────
    // 3. CUOTA ESPECIAL / EXTRAORDINARIA DE CALENDARIO
    // ───────────────────────────────────────────────────────────────────────────
    } else {
      const matchFromId = item.itemId.match(/^cuota_esp_(\d{4})_(.+)$/)
      const anio = Number(item.anio || matchFromId?.[1] || 2026)
      const columnaId = (item.columnaId || matchFromId?.[2] || item.itemId).trim()
      if (!columnaId) {
        return { success: false, error: 'No se pudo identificar la cuota extraordinaria.' }
      }

      const configCal = await obtenerConfiguracionCalendario(anio)
      const colMeta = (configCal.columnas || []).find((c) => c.id === columnaId)
      const filaEspecial = (configCal.filasCuotasEspeciales || []).find((f) => f.id === columnaId)

      if (!colMeta && !filaEspecial) {
        return { success: false, error: 'La cuota extraordinaria seleccionada ya no existe en el calendario.' }
      }

      const hoyIso = obtenerFechaHoyLocalIso()
      const campanaKey = `cuota_esp_${anio}_${columnaId}_${apartamentoId}`

      if (colMeta) {
        if (!configCal.valoresCeldasPersonalizadas) configCal.valoresCeldasPersonalizadas = {}
        if (!configCal.valoresCeldasPersonalizadas[apartamentoId]) {
          configCal.valoresCeldasPersonalizadas[apartamentoId] = {}
        }

        const celdaActual: any = configCal.valoresCeldasPersonalizadas[apartamentoId][columnaId]
        if (celdaActual?.estado === 'pagado') {
          return {
            success: false,
            yaPagado: true,
            error: `La cuota "${item.label}" ya fue marcada como pagada anteriormente.`,
          }
        }

        const esAdelantado = Boolean(
          colMeta.fechaEmision &&
            clasificarCuotaExtraordinaria(colMeta.fechaEmision, colMeta.fechaLimite, hoyIso) === 'programada'
        )
        const montoOriginal = Number(celdaActual?.montoOriginal ?? colMeta.montoDefecto ?? montoBase)

        const metaCuota: PagoDomusMeta = {
          tipoServicio: 'cuota_extraordinaria',
          origenAdmin: true,
          soloCuotasEspeciales: true,
          esAdelantoCuotaFutura: esAdelantado,
          campanaIdUnico: campanaKey,
          cuotaExtraMontoBs: montoBs,
          cuotaExtraMontoUsd: montoUsd,
          condominioMontoBs: 0,
          condominioMontoUsd: 0,
          cuotasEspeciales: [
            {
              columnaId,
              titulo: colMeta.titulo || item.label,
              anio,
              monto: montoBase,
              moneda: item.moneda,
              esAdelantado,
              montoOriginal,
            },
          ],
        }
        const notasVisibles = `Cuota Extraordinaria: ${colMeta.titulo || item.label} (${anio}) · ${metodoPago} · Ref: ${referenciaFinal}${notaLimpia ? ` · ${notaLimpia}` : ''} · Liquidada por ${autor}`

        pagoReportadoId = await insertarPagoManualIdempotente({
          apartamentoId,
          adminUserId: permiso.userId,
          montoUsd,
          montoBs,
          metodoDb,
          referencia: referenciaFinal,
          fechaPago,
          fechaHoraRegistroIso,
          notasAdmin: encodePagoMeta(notasVisibles, metaCuota),
          campanaIdUnico: campanaKey,
        })

        const pagosPrevIds: string[] = Array.isArray(celdaActual?.pagosAplicadosIds)
          ? celdaActual.pagosAplicadosIds
          : []
        const nextPagosIds = pagoReportadoId && !pagosPrevIds.includes(pagoReportadoId)
          ? [...pagosPrevIds, pagoReportadoId]
          : pagosPrevIds

        configCal.valoresCeldasPersonalizadas[apartamentoId][columnaId] = {
          monto: montoOriginal > 0 ? montoOriginal : montoBase,
          estado: 'pagado',
          moneda: item.moneda,
          ...(montoOriginal > 0 ? { montoOriginal } : {}),
          abonado: montoOriginal > 0 ? montoOriginal : montoBase,
          ...(celdaActual?.pagadoPorAdelantado || esAdelantado ? { pagadoPorAdelantado: true } : {}),
          ultimaFechaAbono: fechaPago,
          ...(nextPagosIds.length > 0 ? { pagosAplicadosIds: nextPagosIds } : {}),
        } as any
      } else if (filaEspecial) {
        if (!filaEspecial.valoresPorApto) filaEspecial.valoresPorApto = {}
        const celdaFila = filaEspecial.valoresPorApto[apartamentoId]
        if (celdaFila?.estado === 'pagado') {
          return {
            success: false,
            yaPagado: true,
            error: `La cuota "${item.label}" ya fue marcada como pagada anteriormente.`,
          }
        }

        const montoOriginal = Number(celdaFila?.monto ?? filaEspecial.montoDefecto ?? montoBase)
        const metaCuota: PagoDomusMeta = {
          tipoServicio: 'cuota_extraordinaria',
          origenAdmin: true,
          soloCuotasEspeciales: true,
          campanaIdUnico: campanaKey,
          cuotaExtraMontoBs: montoBs,
          cuotaExtraMontoUsd: montoUsd,
          condominioMontoBs: 0,
          condominioMontoUsd: 0,
          cuotasEspeciales: [
            {
              columnaId,
              titulo: filaEspecial.nombre || item.label,
              anio,
              monto: montoBase,
              moneda: item.moneda,
              montoOriginal,
            },
          ],
        }
        const notasVisibles = `Cuota Extraordinaria: ${filaEspecial.nombre || item.label} (${anio}) · ${metodoPago} · Ref: ${referenciaFinal}${notaLimpia ? ` · ${notaLimpia}` : ''} · Liquidada por ${autor}`

        pagoReportadoId = await insertarPagoManualIdempotente({
          apartamentoId,
          adminUserId: permiso.userId,
          montoUsd,
          montoBs,
          metodoDb,
          referencia: referenciaFinal,
          fechaPago,
          fechaHoraRegistroIso,
          notasAdmin: encodePagoMeta(notasVisibles, metaCuota),
          campanaIdUnico: campanaKey,
        })

        filaEspecial.valoresPorApto[apartamentoId] = {
          monto: montoOriginal > 0 ? montoOriginal : montoBase,
          estado: 'pagado',
        }
      }

      const saveCal = await guardarConfiguracionCalendario(configCal, anio)
      if (!saveCal.success) {
        throw new Error(saveCal.error || 'No se pudo actualizar el calendario de cuotas extraordinarias.')
      }
    }

    // ───────────────────────────────────────────────────────────────────────────
    // 4. NOTIFICACIÓN IN-APP, AUDITORÍA E INVALIDACIÓN DE CACHÉS
    // ───────────────────────────────────────────────────────────────────────────
    const montoTxt = item.moneda === 'USD'
      ? `$${montoUsd.toFixed(2)} USD (Bs. ${montoBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })})`
      : `Bs. ${montoBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })} (≈ $${montoUsd.toFixed(2)} USD)`

    notificarApartamento({
      apartamento_id: apartamentoId,
      tipo: 'pago_aprobado',
      titulo: `✅ Pago Registrado: ${item.label} — Apto ${apartamentoNumero}`,
      cuerpo: `La administración marcó como pagado el concepto "${item.label}" por ${montoTxt} (${metodoPago} · Ref: ${referenciaFinal}).`,
      link: '/recibos',
    }).catch((nErr) => logger.debug('pagoManualItemService', 'Aviso notificación in-app', nErr))

    registrarEventoAuditoria({
      tipo_accion: item.tipo === 'recibo_mes' ? 'CALENDARIO_CHECKLIST_PAGO' : 'PAGO_DEUDA_ATRASADA',
      titulo: `Pago manual registrado: ${item.label} — Apto ${apartamentoNumero}`,
      descripcion: `Concepto (${item.tipo}) liquidado manualmente por ${autor}. Monto: ${montoTxt} · Método: ${metodoPago} · Ref: ${referenciaFinal} · Fecha pago: ${fechaPago}.`,
      apartamento_numero: apartamentoNumero,
      apartamento_id: apartamentoId,
      mes_afectado: item.mesFacturado || null,
      monto_usd: montoUsd,
      monto_bs: montoBs,
      motivo: notaLimpia || `Pago manual individual de ${item.label}`,
      autor_nombre: autor,
      autor_email: autorEmail || null,
      datos_nuevos: {
        tipo: item.tipo,
        itemId: item.itemId,
        referencia: referenciaFinal,
        metodoPago,
        fechaPago,
        registradoAt: fechaHoraRegistroIso,
      },
    }).catch((aErr) => logger.debug('pagoManualItemService', 'Aviso auditoría', aErr))

    limpiarCacheMora()
    appCache.invalidateTags([
      'mora',
      'recibos',
      'pagos',
      'saldos',
      'apartamentos',
      'residentes',
      'calendario_config',
      'auditoria',
      'fondo_reserva',
    ])
    appCache.invalidatePattern(/^calendario_matriz/)
    appCache.invalidatePattern(/^mora_apto_/)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('condominio_cuotas_updated'))
    }

    return {
      success: true,
      error: null,
      referenciaFinal,
      fechaPago,
      fechaHoraRegistroIso,
      montoUsd,
      montoBs,
      tasaBcvAplicada,
      pagoReportadoId,
      reciboActualizado,
    }
  } catch (err: unknown) {
    console.error('[pagoManualItemService] Error registrando pago manual:', err)
    return {
      success: false,
      error: getErrorMessage(err) || 'Ocurrió un error al registrar el pago manual.',
    }
  }
}

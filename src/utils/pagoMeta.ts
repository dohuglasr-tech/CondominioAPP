export interface PagoGasItemMeta {
  campanaId: string
  titulo: string
  mes: string
  montoBs: number
  montoUsd: number
  moneda: 'BS' | 'USD'
  esDeudaAnterior?: boolean
}

export interface PagoCuotaEspecialMeta {
  columnaId: string
  titulo: string
  anio: number
  monto: number
  moneda: 'BS' | 'USD'
  esAdelantado?: boolean
  esAbonoParcial?: boolean
  fechaEmision?: string
  montoOriginal?: number
  saldoRestanteEstimado?: number
}

export type TipoServicioPago = 'gas' | 'condominio' | 'cuota_extraordinaria' | 'mixto'

export interface PagoDomusMeta {
  tipoServicio: TipoServicioPago
  gasItems?: PagoGasItemMeta[]
  cuotasEspeciales?: PagoCuotaEspecialMeta[]
  gasMontoBs?: number
  gasMontoUsd?: number
  condominioMontoBs?: number
  condominioMontoUsd?: number
  cuotaExtraMontoBs?: number
  cuotaExtraMontoUsd?: number
  origenAdmin?: boolean
  campanaIdUnico?: string
  esAdelantoCuotaFutura?: boolean
  esAbonoParcialAdelanto?: boolean
  soloCuotasEspeciales?: boolean
}

export interface DesgloseMontosServicio {
  servicio: TipoServicioPago
  gasBs: number
  gasUsd: number
  condominioBs: number
  condominioUsd: number
  cuotaExtraBs: number
  cuotaExtraUsd: number
}

const DOMUS_META_PREFIX = '[DOMUS_META:'

export function stripPagoMeta(notasAdmin?: string | null): string {
  if (!notasAdmin) return ''
  const idx = notasAdmin.indexOf(DOMUS_META_PREFIX)
  if (idx === -1) return notasAdmin.trim()
  const before = notasAdmin.slice(0, idx).trim()
  const rest = notasAdmin.slice(idx)
  const endBracket = rest.indexOf(']')
  // Si había texto adicional después (ej. "| Nota Admin: ..."), preservarlo
  const after = endBracket >= 0 ? rest.slice(endBracket + 1).trim() : ''
  if (before && after) return `${before} ${after.startsWith('|') ? after : `· ${after}`}`.trim()
  return (before || after).trim()
}

export function encodePagoMeta(notasVisibles: string, meta: PagoDomusMeta): string {
  const cleanNotes = stripPagoMeta(notasVisibles)
  const payload = `${DOMUS_META_PREFIX}${JSON.stringify(meta)}]`
  return cleanNotes ? `${cleanNotes}\n${payload}` : payload
}

export function parsePagoMeta(notasAdmin?: string | null): PagoDomusMeta | null {
  if (!notasAdmin) return null
  const idx = notasAdmin.lastIndexOf(DOMUS_META_PREFIX)
  if (idx !== -1) {
    const startJson = idx + DOMUS_META_PREFIX.length
    const endBracket = notasAdmin.lastIndexOf(']')
    if (endBracket > startJson) {
      try {
        const parsed = JSON.parse(notasAdmin.slice(startJson, endBracket)) as PagoDomusMeta
        if (parsed && parsed.tipoServicio) return parsed
      } catch {
        // Fallback abajo si el JSON estuviese truncado
      }
    }
  }

  // Respaldo heurístico para pagos legacy sin bloque DOMUS_META
  const lower = notasAdmin.toLowerCase()
  const lowerSinFraseGasEspecial = lower.replace(/cuota especial\s+(?:de\s+)?gas/g, '')
  const mencionaGas = lower.includes('cuota de gas') || lower.includes('cuota especial gas') || lower.includes('cuota especial de gas') || lower.includes('[gas]') || lower.includes('servicio de gas') || lower.includes('deuda anterior de gas')
  const mencionaCuotaExtra =
    lowerSinFraseGasEspecial.includes('cuota extraordinaria') ||
    lowerSinFraseGasEspecial.includes('cuota especial') ||
    lowerSinFraseGasEspecial.includes('adelanto cuota') ||
    lowerSinFraseGasEspecial.includes('pago adelantado') ||
    lowerSinFraseGasEspecial.includes('abono adelantado')
  const mencionaCondominio = lower.includes('recibo ') || lower.includes('deuda pasada') || lower.includes('condominio')

  if (mencionaGas) {
    return {
      tipoServicio: (mencionaCondominio || mencionaCuotaExtra) ? 'mixto' : 'gas'
    }
  }

  if (mencionaCuotaExtra && !mencionaCondominio) {
    return {
      tipoServicio: 'cuota_extraordinaria',
      soloCuotasEspeciales: true
    }
  }

  return null
}

/**
 * Determina la categoría real del pago manteniendo compatibilidad total con registros
 * históricos guardados antes de separar `cuota_extraordinaria` de `condominio`.
 */
export function resolverCategoriaServicioPago(
  meta?: PagoDomusMeta | null,
  notasAdmin?: string | null
): TipoServicioPago {
  const m = meta ?? parsePagoMeta(notasAdmin)
  if (!m) return 'condominio'

  const tieneGas =
    (Number(m.gasMontoBs || 0) > 0.01) ||
    (Number(m.gasMontoUsd || 0) > 0.01) ||
    (Array.isArray(m.gasItems) && m.gasItems.length > 0)

  const tieneCuotasEsp =
    (Number(m.cuotaExtraMontoBs || 0) > 0.01) ||
    (Number(m.cuotaExtraMontoUsd || 0) > 0.01) ||
    (Array.isArray(m.cuotasEspeciales) && m.cuotasEspeciales.length > 0)

  const esSoloCuotaEspLegacy = Boolean(
    m.soloCuotasEspeciales ||
    (m.tipoServicio === 'cuota_extraordinaria' && !tieneGas) ||
    (
      m.tipoServicio === 'condominio' &&
      !tieneGas &&
      tieneCuotasEsp &&
      Boolean(m.esAdelantoCuotaFutura)
    )
  )

  if (m.tipoServicio === 'cuota_extraordinaria' && !tieneGas && Number(m.condominioMontoBs || 0) <= 0.01 && Number(m.condominioMontoUsd || 0) <= 0.01) {
    return 'cuota_extraordinaria'
  }
  if (m.tipoServicio === 'gas' && !tieneCuotasEsp && Number(m.condominioMontoBs || 0) <= 0.01 && Number(m.condominioMontoUsd || 0) <= 0.01) {
    return 'gas'
  }
  if (m.tipoServicio === 'mixto') {
    return 'mixto'
  }
  if (esSoloCuotaEspLegacy && Number(m.cuotaExtraMontoBs || 0) >= 0) {
    const condExplicit = Number(m.condominioMontoBs || 0) > 0.01 || Number(m.condominioMontoUsd || 0) > 0.01
    const extraExplicit = Number(m.cuotaExtraMontoBs || 0) > 0.01 || Number(m.cuotaExtraMontoUsd || 0) > 0.01
    const esLegacyAdelantoSinCampoExtra = Boolean(m.esAdelantoCuotaFutura) && m.cuotaExtraMontoBs === undefined && m.cuotaExtraMontoUsd === undefined
    if (m.soloCuotasEspeciales || esLegacyAdelantoSinCampoExtra || !condExplicit || (extraExplicit && !condExplicit)) {
      return 'cuota_extraordinaria'
    }
    if (condExplicit && tieneCuotasEsp) {
      return 'mixto'
    }
  }

  return m.tipoServicio || 'condominio'
}

/**
 * Calcula los montos exactos por categoría (Gas, Condominio Ordinario, Cuota Extraordinaria)
 * tanto para pagos nuevos como para pagos históricos legacy guardados en Supabase.
 */
export function calcularDesgloseMontosServicio(
  meta: PagoDomusMeta | null | undefined,
  montoTotalBs: number,
  montoTotalUsd: number,
  notasAdmin?: string | null
): DesgloseMontosServicio {
  const m = meta ?? parsePagoMeta(notasAdmin)
  const servicio = resolverCategoriaServicioPago(m, notasAdmin)
  const totalBs = Math.max(0, Number(montoTotalBs || 0))
  const totalUsd = Math.max(0, Number(montoTotalUsd || 0))

  if (servicio === 'gas') {
    return {
      servicio,
      gasBs: m?.gasMontoBs !== undefined ? Number(m.gasMontoBs || 0) : totalBs,
      gasUsd: m?.gasMontoUsd !== undefined ? Number(m.gasMontoUsd || 0) : totalUsd,
      condominioBs: 0,
      condominioUsd: 0,
      cuotaExtraBs: 0,
      cuotaExtraUsd: 0,
    }
  }

  if (servicio === 'cuota_extraordinaria') {
    const ceBs = m?.cuotaExtraMontoBs !== undefined
      ? Number(m.cuotaExtraMontoBs || 0)
      : (Number(m?.condominioMontoBs || 0) > 0 ? Number(m?.condominioMontoBs || 0) : totalBs)
    const ceUsd = m?.cuotaExtraMontoUsd !== undefined
      ? Number(m.cuotaExtraMontoUsd || 0)
      : (Number(m?.condominioMontoUsd || 0) > 0 ? Number(m?.condominioMontoUsd || 0) : totalUsd)
    return {
      servicio,
      gasBs: 0,
      gasUsd: 0,
      condominioBs: 0,
      condominioUsd: 0,
      cuotaExtraBs: ceBs,
      cuotaExtraUsd: ceUsd,
    }
  }

  if (servicio === 'mixto' && m) {
    const gasBs = Number(m.gasMontoBs || 0)
    const gasUsd = Number(m.gasMontoUsd || 0)
    const hasExplicitExtra = m.cuotaExtraMontoBs !== undefined || m.cuotaExtraMontoUsd !== undefined
    if (hasExplicitExtra) {
      return {
        servicio,
        gasBs,
        gasUsd,
        condominioBs: Number(m.condominioMontoBs || 0),
        condominioUsd: Number(m.condominioMontoUsd || 0),
        cuotaExtraBs: Number(m.cuotaExtraMontoBs || 0),
        cuotaExtraUsd: Number(m.cuotaExtraMontoUsd || 0),
      }
    }
    return {
      servicio,
      gasBs,
      gasUsd,
      condominioBs: Number(m.condominioMontoBs || 0),
      condominioUsd: Number(m.condominioMontoUsd || 0),
      cuotaExtraBs: 0,
      cuotaExtraUsd: 0,
    }
  }

  return {
    servicio: 'condominio',
    gasBs: 0,
    gasUsd: 0,
    condominioBs: m?.condominioMontoBs !== undefined ? Number(m.condominioMontoBs || 0) : totalBs,
    condominioUsd: m?.condominioMontoUsd !== undefined ? Number(m.condominioMontoUsd || 0) : totalUsd,
    cuotaExtraBs: 0,
    cuotaExtraUsd: 0,
  }
}

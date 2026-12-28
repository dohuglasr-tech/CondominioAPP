import { supabase } from './supabase'
import { appCache } from './cacheService'
import { comprimirImagen } from '../utils/imageCompressor'
import { getMesActualVE } from '../utils/fechaVE'

export interface ComprobantesGasto {
  factura_url?: string | null       // Factura o recibo de conforme
  transferencia_url?: string | null // Comprobante de la transferencia bancaria
}

export interface GastoComun {
  id: string
  descripcion: string
  categoria?: string
  tipo: 'ordinario' | 'fondo_reserva' | 'extraordinario'
  es_informativo?: boolean
  monto_usd: number
  monto_bs?: number
  mes_aplicacion: string  // 'YYYY-MM-DD' primer día del mes
  factura_url: string | null
  notas?: string | null
  fecha_pago?: string | null
  referencia?: string | null
  pagado_por?: string | null
  autorizado_por?: string | null
  veces_editado?: number
  historial_ediciones?: any[]
  created_at: string
}

/**
 * Parsea el campo factura_url de un gasto común.
 * Soporta JSON con factura_url y transferencia_url, arrays de URLs, o URLs únicas directas.
 */
export function parseComprobantesGasto(raw?: string | null): ComprobantesGasto {
  if (!raw || typeof raw !== 'string') return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return {
          factura_url: parsed[0] || null,
          transferencia_url: parsed[1] || null,
        }
      }
      return {
        factura_url: parsed.factura_url || parsed.factura || null,
        transferencia_url: parsed.transferencia_url || parsed.transferencia || parsed.comprobante || null,
      }
    } catch {
      return { factura_url: trimmed }
    }
  }

  return { factura_url: trimmed }
}

/**
 * Serializa los comprobantes para guardarlos en la columna `factura_url`.
 */
export function serializeComprobantesGasto(comp: ComprobantesGasto): string | null {
  const factura = comp.factura_url?.trim() || null
  const transf = comp.transferencia_url?.trim() || null
  if (!factura && !transf) return null
  return JSON.stringify({
    factura_url: factura,
    transferencia_url: transf,
  })
}

/**
 * Sube una imagen de comprobante (factura o transferencia) a Supabase Storage bucket 'pagos'.
 * Comprime la imagen en cliente manteniendo textos nítidos.
 */
export async function subirComprobanteGasto(
  file: File,
  tipo: 'factura' | 'transferencia',
  mesAplicacion: string
): Promise<{ url: string | null; error: string | null }> {
  let archivoParaSubir = file
  if (file.type.startsWith('image/')) {
    try {
      const res = await comprimirImagen(file, {
        maxWidth: 1600,
        maxHeight: 1600,
        quality: 0.82,
        mimeType: 'image/webp'
      })
      archivoParaSubir = res.file
    } catch (e) {
      console.warn('[GastosService] No se pudo comprimir la imagen:', e)
    }
  }

  const cleanMes = (mesAplicacion || 'general').slice(0, 7).replace(/[^a-zA-Z0-9-]/g, '')
  const ext = archivoParaSubir.name.split('.').pop() || 'webp'
  const path = `gastos/${cleanMes}/${tipo}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`

  const { error: uploadError } = await supabase.storage
    .from('pagos')
    .upload(path, archivoParaSubir, { upsert: false, contentType: archivoParaSubir.type })

  if (uploadError) {
    console.warn('[GastosService] Storage error, usando base64 fallback:', uploadError.message)
    return new Promise(resolve => {
      const reader = new FileReader()
      reader.onload = ev => {
        const base64 = ev.target?.result as string
        if (base64 && base64.length < 800000) {
          resolve({ url: base64, error: null })
        } else {
          resolve({ url: null, error: 'La imagen es muy pesada. Usa una imagen menor a 800KB.' })
        }
      }
      reader.onerror = () => resolve({ url: null, error: 'No se pudo leer la imagen localmente.' })
      reader.readAsDataURL(archivoParaSubir)
    })
  }

  const { data } = supabase.storage.from('pagos').getPublicUrl(path)
  return { url: data?.publicUrl ?? null, error: null }
}

/**
 * Calcula los totales de gastos separando los cobrables de los gastos informativos
 * (estos últimos se muestran para transparencia pero no suman al cobro del condominio).
 */
export function calcularResumenGastos<T extends { monto_usd?: number | null; monto_bs?: number | null; es_informativo?: boolean | null }>(
  gastos: T[]
): {
  cobrables: T[]
  informativos: T[]
  totalCobrableUsd: number
  totalCobrableBs: number
  totalInformativoUsd: number
  totalInformativoBs: number
} {
  const cobrables: T[] = []
  const informativos: T[] = []
  let totalCobrableUsd = 0
  let totalCobrableBs = 0
  let totalInformativoUsd = 0
  let totalInformativoBs = 0

  for (const g of gastos || []) {
    const usd = Number(g.monto_usd) || 0
    const bs = Number(g.monto_bs) || 0
    if (g.es_informativo) {
      informativos.push(g)
      totalInformativoUsd += usd
      totalInformativoBs += bs
    } else {
      cobrables.push(g)
      totalCobrableUsd += usd
      totalCobrableBs += bs
    }
  }

  return {
    cobrables,
    informativos,
    totalCobrableUsd,
    totalCobrableBs,
    totalInformativoUsd,
    totalInformativoBs,
  }
}

/**
 * Obtiene los gastos comunes del mes indicado (o del mes actual si no se indica) con caché de 5 min.
 */
export async function obtenerGastosMes(mes?: string, forceRefresh = false): Promise<{ data: GastoComun[]; total_usd: number; error: string | null }> {
  // Si no se pasa mes, usar primer día del mes actual
  const fecha = mes ?? `${getMesActualVE()}-01`

  return appCache.fetch(
    `gastos_mes_${fecha}`,
    async () => {
      const { data, error } = await supabase
        .from('gastos_comunes')
        .select('id, descripcion, categoria, tipo, es_informativo, monto_usd, monto_bs, mes_aplicacion, fecha_pago, referencia, pagado_por, autorizado_por, notas, factura_url, veces_editado, historial_ediciones, created_at')
        .eq('mes_aplicacion', fecha)
        .order('created_at', { ascending: true })

      if (error) {
        console.error('[GastosService] Error:', error.message)
        return { data: [], total_usd: 0, error: 'No se pudieron cargar los gastos.' }
      }

      const gastos = data ?? []
      const { totalCobrableUsd } = calcularResumenGastos(gastos)

      return { data: gastos, total_usd: totalCobrableUsd, error: null }
    },
    { ttlMs: 5 * 60 * 1000, tags: ['gastos'], forceRefresh }
  )
}

/**
 * Obtiene los meses disponibles que tienen gastos registrados con caché de 10 min.
 */
export async function obtenerMesesDisponibles(forceRefresh = false): Promise<string[]> {
  return appCache.fetch(
    'gastos_meses_disponibles',
    async () => {
      const { data } = await supabase
        .from('gastos_comunes')
        .select('mes_aplicacion')
        .order('mes_aplicacion', { ascending: false })

      if (!data) return []

      // Deduplicate
      const meses = [...new Set(data.map(d => d.mes_aplicacion))]
      return meses
    },
    { ttlMs: 10 * 60 * 1000, tags: ['gastos'], forceRefresh }
  )
}

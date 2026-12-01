import React, { useState, useRef, useCallback, useEffect } from 'react'
import { reportarPago, subirComprobante } from '../../data/pagosService'
import { comprimirImagen, ResultadoCompresion } from '../../utils/imageCompressor'
import { getHoyVE } from '../../utils/fechaVE'
import { getTasaBcvNumerica } from '../../utils/tasaBcvHelper'
import { obtenerSaldoAFavorApartamento } from '../../data/saldoFavorService'
import { obtenerDeudasMora, DesgloseConceptoItem, formatearFechaCortaEs } from '../../data/moraService'
import { obtenerJunta, MiembroJunta } from '../../data/juntaService'
import { useAuth } from '../../application/contexts/AuthContext'
import { ConfigEdificio, supabase } from '../../data/supabase'
import { logger } from '../../utils/logger'
import {
  obtenerResumenGasApartamento,
  obtenerTodasLasDeudasGasApartamento,
  reportarPagoGasResidente,
  encodePagoMeta,
  PagoDomusMeta,
  PagoGasItemMeta,
  PagoCuotaEspecialMeta,
  DatosPagoGas
} from '../../data/gasService'
import { appCache } from '../../data/cacheService'

const BANCOS_VE = [
  'Banesco', 'Mercantil', 'Provincial', 'Venezuela',
  'BNC', 'Bancaribe', 'Bicentenario', 'Exterior',
  'Fondo Común', 'Otro Banco Nacional'
]

const BANCOS_USD = [
  'Zelle', 'Efectivo USD', 'Bank of America', 'Chase',
  'Wells Fargo', 'Citibank', 'PNC Bank', 'Otro Banco USD'
]

type Step = 'deudas' | 'resumen' | 'metodo' | 'comprobante' | 'exito'
type MetodoPago = 'transferencia' | 'pago_movil' | 'efectivo' | 'zelle'

interface DeudaSeleccionable extends DesgloseConceptoItem {
  selected: boolean
}

interface Props {
  apartamentoId: string
  aptoNumero?: string
  onClose: () => void
  onSuccess: () => void
  config?: ConfigEdificio | null
  initialTipo?: 'todos' | 'gas' | 'condominio' | 'cuota_extraordinaria'
  initialCuotaAdelanto?: { cuotaId: string; modo: 'total' | 'abono' } | null
}

const esItemCuotaExtra = (it: Pick<DesgloseConceptoItem, 'categoria'>) => it.categoria === 'cuota_especial'
const esItemCondominioOrdinario = (it: Pick<DesgloseConceptoItem, 'categoria'>) =>
  it.categoria !== 'gas' && it.categoria !== 'cuota_especial'

function createRipple(e: React.MouseEvent<HTMLButtonElement>) {
  const btn = e.currentTarget
  const rect = btn.getBoundingClientRect()
  const size = Math.max(rect.width, rect.height)
  const x = e.clientX - rect.left - size / 2
  const y = e.clientY - rect.top - size / 2
  const ripple = document.createElement('span')
  ripple.className = 'ripple'
  ripple.style.width = ripple.style.height = `${size}px`
  ripple.style.left = `${x}px`
  ripple.style.top = `${y}px`
  btn.appendChild(ripple)
  setTimeout(() => ripple.remove(), 600)
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  }
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  const handle = async () => {
    const ok = await copyToClipboard(value)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }
  return (
    <button
      type="button"
      onClick={handle}
      title={`Copiar ${label || ''}`}
      style={{
        background: copied ? 'rgba(16,185,129,0.15)' : 'rgba(255,255,255,0.06)',
        border: `1px solid ${copied ? 'rgba(16,185,129,0.4)' : 'rgba(255,255,255,0.12)'}`,
        borderRadius: '8px',
        padding: '5px 10px',
        color: copied ? '#10b981' : '#aaa',
        fontSize: '11px',
        cursor: 'pointer',
        transition: 'all 0.2s',
        whiteSpace: 'nowrap',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        flexShrink: 0,
      }}
    >
      {copied ? '✓ Copiado' : '⧉ Copiar'}
    </button>
  )
}

function DataRow({ label, value }: { label: string; value: string }) {
  if (!value) return null
  return (
    <div style={{
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
      padding: '10px 14px',
      background: 'rgba(255,255,255,0.04)',
      borderRadius: '10px',
      marginBottom: '6px',
      gap: '10px',
    }}>
      <div style={{ minWidth: 0 }}>
        <p style={{ color: '#666', fontSize: '11px', marginBottom: '2px' }}>{label}</p>
        <p style={{ color: '#fff', fontSize: '14px', fontWeight: 600, wordBreak: 'break-all' }}>{value}</p>
      </div>
      <CopyButton value={value} label={label} />
    </div>
  )
}

function StepIndicator({ current, total }: { current: number; total: number }) {
  return (
    <div style={{ display: 'flex', gap: '6px', justifyContent: 'center', marginBottom: '22px' }}>
      {Array.from({ length: total }).map((_, i) => (
        <div key={i} style={{
          height: '4px',
          borderRadius: '2px',
          flex: 1,
          background: i < current ? 'var(--color-accent, #f97316)' : i === current ? 'rgba(249,115,22,0.5)' : '#2a2a2a',
          transition: 'background 0.3s',
        }} />
      ))}
    </div>
  )
}

export function ReportarPagoModal({
  apartamentoId,
  aptoNumero,
  onClose,
  onSuccess,
  config: configProp,
  initialTipo = 'todos',
  initialCuotaAdelanto = null
}: Props) {
  const { config: authConfig } = useAuth()
  const config = configProp || authConfig

  const [step, setStep] = useState<Step>('deudas')
  const [closing, setClosing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Paso 1: deudas
  const [loadingDeudas, setLoadingDeudas] = useState(true)
  const [deudas, setDeudas] = useState<DeudaSeleccionable[]>([])
  const [cuotasFuturas, setCuotasFuturas] = useState<DeudaSeleccionable[]>([])
  const [saldoAFavor, setSaldoAFavor] = useState(0)
  const [gasBancarios, setGasBancarios] = useState<DatosPagoGas | null>(null)
  const [gasEnVerificacionCount, setGasEnVerificacionCount] = useState(0)
  const [cuentaActivaTab, setCuentaActivaTab] = useState<'gas' | 'condominio'>('condominio')

  // Paso 2: resumen/monto
  const [otroMonto, setOtroMonto] = useState('')
  const [usarOtroMonto, setUsarOtroMonto] = useState(false)
  const [monedaOtroMonto, setMonedaOtroMonto] = useState<'USD' | 'BS'>('USD')

  // Paso 3: método
  const [metodo, setMetodo] = useState<MetodoPago | null>(null)
  const [adminContacts, setAdminContacts] = useState<MiembroJunta[]>([])
  const [loadingJunta, setLoadingJunta] = useState(false)

  // Paso 4: comprobante
  const [loading, setLoading] = useState(false)
  const [optimizando, setOptimizando] = useState(false)
  const [statsCompresion, setStatsCompresion] = useState<ResultadoCompresion | null>(null)
  const [banco, setBanco] = useState('')
  const [referencia, setReferencia] = useState('')
  const [archivo, setArchivo] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const submitBtnRef = useRef<HTMLButtonElement>(null)

  // Tasa BCV desde config
  const tasaBcv = getTasaBcvNumerica(config?.tasa_bcv_actual)

  // Bloquear scroll del body
  useEffect(() => {
    const ov = document.body.style.overflow
    const ob = document.body.style.overscrollBehavior
    document.body.style.overflow = 'hidden'
    document.body.style.overscrollBehavior = 'contain'
    return () => {
      document.body.style.overflow = ov
      document.body.style.overscrollBehavior = ob
    }
  }, [])

  // Cargar deudas de condominio y gas con forceRefresh
  useEffect(() => {
    let mounted = true
    const cargar = async () => {
      setLoadingDeudas(true)
      try {
        const [moraRes, saldoRes, gasRes] = await Promise.all([
          obtenerDeudasMora(true, true),
          obtenerSaldoAFavorApartamento(apartamentoId).catch(() => null),
          obtenerResumenGasApartamento(apartamentoId, aptoNumero, true).catch(() => null)
        ])
        if (!mounted) return

        const cleanTarget = String(aptoNumero || apartamentoId || '').trim().toUpperCase().replace(/^APTO\.?\s*/i, '')
        const miDeuda = moraRes.data.find(d => {
          const num = String(d.apartamento_numero || '').trim().toUpperCase().replace(/^APTO\.?\s*/i, '')
          return (
            (apartamentoId && d.apartamento_id === apartamentoId) ||
            (cleanTarget && num === cleanTarget)
          )
        })
        const rawProgramadas = (miDeuda?.desglose?.cuotas_programadas || []).filter(
          cp => cp.estado !== 'pagado' && cp.monto > 0.01
        )
        let items = miDeuda?.desglose?.items || []

        // Respaldo de seguridad: si no vino por moraService, consultar recibos pendientes directamente
        if (items.length === 0 && apartamentoId) {
          try {
            const { data: directRecs } = await supabase
              .from('recibos_generados')
              .select('id, mes_facturado, total_usd, total_bs')
              .or(`apartamento_id.eq.${apartamentoId}`)
              .eq('estado', 'pendiente')
              .order('mes_facturado', { ascending: true })

            if (directRecs && directRecs.length > 0) {
              const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre']
              items = directRecs.map((r: any) => {
                const parts = (r.mes_facturado || '').split('-')
                const mesIdx = (parseInt(parts[1], 10) || 1) - 1
                const label = `Recibo ${MESES[mesIdx] || parts[1]} ${parts[0] || '2026'}`
                const esUsd = Number(r.total_usd || 0) > 0 && !(parts[0] === '2026' && mesIdx <= 1)
                return {
                  id: `rec-${r.id}`,
                  label,
                  categoria: 'recibo_mes',
                  monto: esUsd ? Number(r.total_usd || 0) : Number(r.total_bs || 0),
                  moneda: (esUsd ? 'USD' : 'BS') as ('USD' | 'BS'),
                  estado: 'pendiente' as const,
                  icono: esUsd ? '💵' : '📄'
                }
              })
            }
          } catch (err) {
            logger.debug('ReportarPagoModal', 'Fallback cargando recibos pendientes', err)
          }
        }

        // Cargar cuotas de gas pendientes
        const itemsGas: DeudaSeleccionable[] = []
        if (gasRes?.data) {
          setGasBancarios(gasRes.data.config.datosPago)
          const infoGas = obtenerTodasLasDeudasGasApartamento(gasRes.data, apartamentoId, aptoNumero)
          setGasEnVerificacionCount(infoGas.cuotasEnVerificacion?.length || 0)
          if (infoGas.tieneDeuda && infoGas.cuotasPendientes.length > 0) {
            infoGas.cuotasPendientes.forEach(c => {
              itemsGas.push({
                id: `gas-${c.campanaId}`,
                label: `${c.esEspecial ? '⚡ Cuota Especial Gas' : '⛽ Cuota de Gas'}: ${c.titulo}`,
                categoria: 'gas',
                monto: c.monedaPrincipal === 'BS' ? c.montoBs : c.montoUsd,
                moneda: c.monedaPrincipal,
                estado: 'pendiente',
                icono: c.esEspecial ? '⚡' : '⛽',
                selected: initialTipo === 'gas' ? true : (initialTipo === 'condominio' ? false : true)
              })
            })
          }
        }

        const matchedAdelanto = initialCuotaAdelanto
          ? rawProgramadas.find(cp => cp.id === initialCuotaAdelanto.cuotaId)
          : undefined

        const itemsCondominio = items
          .filter(it => it.estado === 'pendiente' && it.monto > 0)
          .map(it => {
            let selected = true
            if (matchedAdelanto) {
              selected = false
            } else if (initialTipo === 'gas') {
              selected = false
            } else if (initialTipo === 'condominio') {
              selected = esItemCondominioOrdinario(it)
            } else if (initialTipo === 'cuota_extraordinaria') {
              selected = esItemCuotaExtra(it)
            }
            return { ...it, selected }
          })

        // Si vino initialTipo === 'gas', preseleccionar pestaña de cuenta bancaria gas
        if (initialTipo === 'gas' && itemsGas.length > 0 && !matchedAdelanto) {
          setCuentaActivaTab('gas')
        }

        const gasMapped = itemsGas.map(g => (matchedAdelanto ? { ...g, selected: false } : g))
        const futurasMapped: DeudaSeleccionable[] = rawProgramadas.map(cp => ({
          ...cp,
          selected: matchedAdelanto ? cp.id === matchedAdelanto.id : false
        }))

        setDeudas([...gasMapped, ...itemsCondominio])
        setCuotasFuturas(futurasMapped)

        if (matchedAdelanto && initialCuotaAdelanto) {
          setCuentaActivaTab('condominio')
          if (initialCuotaAdelanto.modo === 'abono') {
            setUsarOtroMonto(true)
            setMonedaOtroMonto(matchedAdelanto.moneda)
            setOtroMonto('')
          } else {
            setUsarOtroMonto(false)
          }
          setStep('resumen')
        }

        const saldoUsd = (saldoRes as any)?.saldo_a_favor_usd
        if (saldoUsd && saldoUsd > 0) {
          setSaldoAFavor(Number(saldoUsd))
        }
      } catch (e) {
        console.warn('[ReportarPagoModal] Error cargando deudas:', e)
      } finally {
        if (mounted) setLoadingDeudas(false)
      }
    }
    cargar()
    return () => { mounted = false }
  }, [apartamentoId, aptoNumero, initialTipo, initialCuotaAdelanto])

  // Auto-scroll al botón cuando sube comprobante
  useEffect(() => {
    if (preview || statsCompresion) {
      const t = setTimeout(() => submitBtnRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 150)
      return () => clearTimeout(t)
    }
  }, [preview, statsCompresion])

  const handleClose = useCallback(() => {
    setClosing(true)
    setTimeout(() => onClose(), 250)
  }, [onClose])

  // ── Cálculo integral de deudas seleccionadas en USD y Bs (incluye adelantos a cuotas futuras) ──
  const deudasActivasSeleccionadas = deudas.filter(d => d.selected)
  const futurasSeleccionadas = cuotasFuturas.filter(d => d.selected)
  const deudasSeleccionadas = [...deudasActivasSeleccionadas, ...futurasSeleccionadas]
  const seleccionaFuturas = futurasSeleccionadas.length > 0
  const soloFuturasSeleccionadas = seleccionaFuturas && deudasActivasSeleccionadas.length === 0

  const totalUsd = Number(deudasSeleccionadas.filter(d => d.moneda === 'USD').reduce((s, d) => s + d.monto, 0).toFixed(2))
  const totalBs = Number(deudasSeleccionadas.filter(d => d.moneda === 'BS').reduce((s, d) => s + d.monto, 0).toFixed(2))

  // Totales equivalentes consolidados
  const totalBsEquivalente = Number((totalBs + (totalUsd * tasaBcv)).toFixed(2))
  const totalUsdEquivalente = Number((totalUsd + (totalBs > 0 ? totalBs / tasaBcv : 0)).toFixed(2))

  // Montos finales según si usa otro monto o el monto de la deuda
  const rawOtroMontoVal = parseFloat(otroMonto.replace(',', '.')) || 0
  let montoFinalUsd = 0
  let montoFinalBs = 0

  if (usarOtroMonto) {
    if (monedaOtroMonto === 'USD') {
      montoFinalUsd = rawOtroMontoVal
      montoFinalBs = Number((rawOtroMontoVal * tasaBcv).toFixed(2))
    } else {
      montoFinalBs = rawOtroMontoVal
      montoFinalUsd = Number((rawOtroMontoVal / tasaBcv).toFixed(2))
    }
  } else {
    montoFinalUsd = totalUsdEquivalente
    montoFinalBs = totalBsEquivalente
  }

  const excedeSaldoCuotaFutura = Boolean(
    usarOtroMonto &&
    soloFuturasSeleccionadas &&
    (monedaOtroMonto === 'USD'
      ? montoFinalUsd > totalUsdEquivalente + 0.05
      : montoFinalBs > totalBsEquivalente + 1)
  )
  const abonoFuturaInvalido = Boolean(
    usarOtroMonto &&
    soloFuturasSeleccionadas &&
    (rawOtroMontoVal <= 0 || excedeSaldoCuotaFutura)
  )

  const toggleDeuda = (id: string) => {
    setDeudas(prev => prev.map(d => d.id === id ? { ...d, selected: !d.selected } : d))
  }

  const toggleCuotaFutura = (id: string) => {
    setCuotasFuturas(prev => prev.map(d => d.id === id ? { ...d, selected: !d.selected } : d))
  }

  const iniciarAdelantoDirecto = (cuota: DeudaSeleccionable, modo: 'total' | 'abono') => {
    setDeudas(prev => prev.map(d => ({ ...d, selected: false })))
    setCuotasFuturas(prev => prev.map(c => ({ ...c, selected: c.id === cuota.id })))
    setCuentaActivaTab('condominio')
    if (modo === 'abono') {
      setUsarOtroMonto(true)
      setMonedaOtroMonto(cuota.moneda)
      setOtroMonto('')
    } else {
      setUsarOtroMonto(false)
    }
    setStep('resumen')
  }

  const seleccionarTodas = () => setDeudas(prev => prev.map(d => ({ ...d, selected: true })))
  const deseleccionarTodas = () => {
    setDeudas(prev => prev.map(d => ({ ...d, selected: false })))
    setCuotasFuturas(prev => prev.map(d => ({ ...d, selected: false })))
  }
  const seleccionarSoloGas = () => setDeudas(prev => prev.map(d => ({ ...d, selected: d.categoria === 'gas' })))
  const seleccionarSoloCondominio = () => setDeudas(prev => prev.map(d => ({ ...d, selected: esItemCondominioOrdinario(d) })))
  const seleccionarSoloCuotaExtra = () => setDeudas(prev => prev.map(d => ({ ...d, selected: esItemCuotaExtra(d) })))

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null
    if (!f) { setArchivo(null); setPreview(null); setStatsCompresion(null); return }
    if (f.type.startsWith('image/')) {
      setOptimizando(true)
      try {
        const res = await comprimirImagen(f, { maxWidth: 1280, maxHeight: 1280, quality: 0.8, mimeType: 'image/webp' })
        setArchivo(res.file); setPreview(URL.createObjectURL(res.file)); setStatsCompresion(res)
      } catch { setArchivo(f); setPreview(URL.createObjectURL(f)) }
      finally { setOptimizando(false) }
    } else {
      setArchivo(f); setPreview(null); setStatsCompresion(null)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const bancoEfectivo = banco.trim() || (metodo === 'zelle' ? 'Zelle' : metodo === 'efectivo' ? 'Efectivo USD' : '')
    const refEfectiva = referencia.trim() || (metodo === 'efectivo' ? `EFECTIVO-${Date.now().toString().slice(-6)}` : '')
    
    if (!bancoEfectivo || !refEfectiva) {
      setError('Por favor completa el banco y la referencia del pago.')
      return
    }

    if (montoFinalUsd <= 0 && montoFinalBs <= 0) {
      setError('El monto a reportar debe ser mayor a 0.')
      return
    }

    setLoading(true); setError(null)

    let comprobanteUrl: string | null = null
    if (archivo) {
      const { url, error: uploadErr } = await subirComprobante(archivo, apartamentoId)
      if (uploadErr) { setError(uploadErr); setLoading(false); return }
      comprobanteUrl = url
    }

    const conceptosLabels = deudasSeleccionadas.map(d => d.label).join(', ')

    const metodoMapeado = metodo === 'transferencia'
      ? 'transferencia_bs'
      : metodo === 'efectivo'
      ? 'efectivo_usd'
      : (metodo || 'transferencia_bs')

    // Separar estrictamente en 3 categorías: Gas, Condominio Ordinario y Cuota Extraordinaria
    const itemsGasSel = deudasSeleccionadas.filter(d => d.categoria === 'gas')
    const itemsCondOrdSel = deudasSeleccionadas.filter(esItemCondominioOrdinario)
    const itemsCuotasEspSel = deudasSeleccionadas.filter(esItemCuotaExtra)

    const sumBs = (list: DeudaSeleccionable[]) =>
      list.reduce((s, it) => s + (it.moneda === 'BS' ? it.monto : Number((it.monto * tasaBcv).toFixed(2))), 0)
    const sumUsd = (list: DeudaSeleccionable[]) =>
      list.reduce((s, it) => s + (it.moneda === 'USD' ? it.monto : (tasaBcv > 0 ? Number((it.monto / tasaBcv).toFixed(2)) : 0)), 0)

    const gasSelectedBs = Number(sumBs(itemsGasSel).toFixed(2))
    const gasSelectedUsd = Number(sumUsd(itemsGasSel).toFixed(2))
    const extraSelectedBs = Number(sumBs(itemsCuotasEspSel).toFixed(2))
    const extraSelectedUsd = Number(sumUsd(itemsCuotasEspSel).toFixed(2))

    let gasMontoBs = 0
    let gasMontoUsd = 0
    let cuotaExtraMontoBs = 0
    let cuotaExtraMontoUsd = 0
    let condominioMontoBs = 0
    let condominioMontoUsd = 0

    const hasGas = itemsGasSel.length > 0
    const hasCond = itemsCondOrdSel.length > 0
    const hasExtra = itemsCuotasEspSel.length > 0
    const bucketsCount = [hasGas, hasCond, hasExtra].filter(Boolean).length

    if (bucketsCount === 1 && hasGas) {
      gasMontoBs = Number(montoFinalBs.toFixed(2))
      gasMontoUsd = Number(montoFinalUsd.toFixed(2))
    } else if (bucketsCount === 1 && hasExtra) {
      cuotaExtraMontoBs = Number(montoFinalBs.toFixed(2))
      cuotaExtraMontoUsd = Number(montoFinalUsd.toFixed(2))
    } else if (bucketsCount === 1 && hasCond) {
      condominioMontoBs = Number(montoFinalBs.toFixed(2))
      condominioMontoUsd = Number(Math.max(0, montoFinalUsd).toFixed(2))
    } else if (bucketsCount > 1) {
      let remBs = Number(montoFinalBs.toFixed(2))
      let remUsd = Number(montoFinalUsd.toFixed(2))

      if (hasGas) {
        gasMontoBs = Number(Math.min(remBs, gasSelectedBs).toFixed(2))
        gasMontoUsd = Number(Math.min(remUsd, gasSelectedUsd).toFixed(2))
        remBs = Math.max(0, Number((remBs - gasMontoBs).toFixed(2)))
        remUsd = Math.max(0, Number((remUsd - gasMontoUsd).toFixed(2)))
      }

      if (hasExtra) {
        if (!hasCond) {
          cuotaExtraMontoBs = remBs
          cuotaExtraMontoUsd = remUsd
        } else {
          cuotaExtraMontoBs = Number(Math.min(remBs, extraSelectedBs).toFixed(2))
          cuotaExtraMontoUsd = Number(Math.min(remUsd, extraSelectedUsd).toFixed(2))
          remBs = Math.max(0, Number((remBs - cuotaExtraMontoBs).toFixed(2)))
          remUsd = Math.max(0, Number((remUsd - cuotaExtraMontoUsd).toFixed(2)))
        }
      }

      if (hasCond) {
        condominioMontoBs = remBs
        condominioMontoUsd = remUsd
      }
    } else {
      // Pago general adelantado sin conceptos seleccionados
      condominioMontoBs = Number(montoFinalBs.toFixed(2))
      condominioMontoUsd = Number(Math.max(0, montoFinalUsd).toFixed(2))
    }

    const tipoServicio: PagoDomusMeta['tipoServicio'] =
      bucketsCount > 1
        ? 'mixto'
        : hasGas
        ? 'gas'
        : hasExtra
        ? 'cuota_extraordinaria'
        : 'condominio'

    const gasItemsMeta: PagoGasItemMeta[] = itemsGasSel.map(it => {
      const campanaId = it.id.replace(/^gas-/, '')
      return {
        campanaId,
        titulo: it.label,
        mes: campanaId === 'deuda-anterior-gas' ? 'Anterior' : 'Cuota',
        montoBs: it.moneda === 'BS' ? it.monto : Number((it.monto * tasaBcv).toFixed(2)),
        montoUsd: it.moneda === 'USD' ? it.monto : (tasaBcv > 0 ? Number((it.monto / tasaBcv).toFixed(2)) : 0),
        moneda: it.moneda,
        esDeudaAnterior: campanaId === 'deuda-anterior-gas'
      }
    })

    const cuotasEspMeta: PagoCuotaEspecialMeta[] = itemsCuotasEspSel
      .map(it => {
        const rawAnio = (it as any).anio
        const rawColId = (it as any).columnaId
        let columnaId = rawColId || ''
        let anio = Number(rawAnio) || 2026
        if (!columnaId && it.id.startsWith('cuota_esp_')) {
          const match = it.id.match(/^cuota_esp_(\d{4})_(.+)$/)
          if (match) {
            anio = Number(match[1]) || 2026
            columnaId = match[2]
          }
        }
        const esAdel = it.estadoVigencia === 'programada'
        const esParcial = Boolean(
          usarOtroMonto &&
          (it.moneda === 'USD'
            ? montoFinalUsd + 0.05 < totalUsdEquivalente
            : montoFinalBs + 1 < totalBsEquivalente)
        )
        const montoAplicadoEst = soloFuturasSeleccionadas && itemsCuotasEspSel.length === 1
          ? (it.moneda === 'USD' ? Math.min(it.monto, montoFinalUsd) : Math.min(it.monto, montoFinalBs))
          : it.monto
        return {
          columnaId,
          titulo: it.label,
          anio,
          monto: it.monto,
          moneda: it.moneda,
          ...(esAdel ? { esAdelantado: true } : {}),
          ...(esParcial ? { esAbonoParcial: true } : {}),
          ...(it.fechaEmision ? { fechaEmision: it.fechaEmision } : {}),
          montoOriginal: Number((it.montoOriginal || it.monto).toFixed(2)),
          saldoRestanteEstimado: Math.max(0, Number((it.monto - montoAplicadoEst).toFixed(2)))
        }
      })
      .filter(c => Boolean(c.columnaId))

    const esAdelantoCuotaFutura = soloFuturasSeleccionadas || cuotasEspMeta.some(c => c.esAdelantado)
    const esAbonoParcialAdelanto = Boolean(cuotasEspMeta.some(c => c.esAdelantado && c.esAbonoParcial))
    const soloCuotasEspeciales =
      !hasGas &&
      !hasCond &&
      hasExtra &&
      itemsCuotasEspSel.every(it => !['cable_viajero', 'guaya', 'arreglo'].includes(it.id))

    const metaDomus: PagoDomusMeta = {
      tipoServicio,
      ...(gasItemsMeta.length > 0 ? { gasItems: gasItemsMeta, gasMontoBs, gasMontoUsd } : {}),
      ...(cuotasEspMeta.length > 0 ? { cuotasEspeciales: cuotasEspMeta } : {}),
      ...(cuotaExtraMontoBs > 0 || cuotaExtraMontoUsd > 0 ? { cuotaExtraMontoBs, cuotaExtraMontoUsd } : {}),
      ...(esAdelantoCuotaFutura ? { esAdelantoCuotaFutura: true } : {}),
      ...(esAbonoParcialAdelanto ? { esAbonoParcialAdelanto: true } : {}),
      ...(soloCuotasEspeciales ? { soloCuotasEspeciales: true } : {}),
      condominioMontoBs,
      condominioMontoUsd
    }

    const servicioEtiqueta =
      tipoServicio === 'cuota_extraordinaria'
        ? 'CUOTA EXTRAORDINARIA'
        : tipoServicio === 'gas'
          ? 'GAS COMUNAL'
          : tipoServicio === 'mixto'
            ? 'MIXTO'
            : 'CONDOMINIO ORDINARIO'

    const etiquetaConceptos = soloFuturasSeleccionadas
      ? `${esAbonoParcialAdelanto ? 'Abono Adelantado' : 'Pago Adelantado'} — Cuota Extraordinaria: ${conceptosLabels}`
      : (conceptosLabels || 'Pago general')

    const notasVisibles = `Servicio: ${servicioEtiqueta} · Método: ${(metodo || 'otro').toUpperCase()} · Banco: ${bancoEfectivo} · Conceptos: ${etiquetaConceptos} · Monto USD: $${montoFinalUsd.toFixed(2)} · Monto Bs: ${montoFinalBs.toLocaleString('es-VE')}`
    const notasCodificadas = encodePagoMeta(notasVisibles, metaDomus)

    // 1. Insertar primero el reporte en `pagos_reportados` (pendiente de revisión administrativa)
    const { id: pagoReportadoId, error: pagoErr } = await reportarPago({
      apartamento_id: apartamentoId,
      monto_bs: montoFinalBs,
      monto_usd: montoFinalUsd,
      metodo: metodoMapeado,
      numero_referencia: refEfectiva,
      banco_origen: bancoEfectivo,
      comprobante_url: comprobanteUrl,
      notas_admin: notasCodificadas
    })

    if (pagoErr) { setError(pagoErr); setLoading(false); return }

    // 2. Si incluye cuotas de gas, marcarlas en 'en_verificacion' (nunca 'pagado' antes de aprobación)
    if (itemsGasSel.length > 0) {
      for (const itemGas of itemsGasSel) {
        const campanaId = itemGas.id.replace(/^gas-/, '')
        try {
          await reportarPagoGasResidente({
            jornadaId: campanaId.startsWith('activa') ? undefined : campanaId,
            apartamentoId,
            apartamentoNumero: aptoNumero || '',
            monto: itemGas.monto,
            moneda: itemGas.moneda,
            metodoPago: metodoMapeado,
            referencia: refEfectiva,
            fechaPago: getHoyVE(),
            observaciones: `Reportado vía portal de pagos · Banco: ${bancoEfectivo} · Ref: ${refEfectiva}`,
            tasaBcv,
            estadoDestino: 'en_verificacion',
            pagoReportadoId
          })
        } catch (eGas) {
          console.warn('[ReportarPagoModal] Error marcando cuota de gas en verificación:', eGas)
        }
      }
    }

    appCache.invalidateTags(['gas', 'deudas_gas', 'saldos', 'recibos', 'mora', 'pagos'])

    setStep('exito')
    setLoading(false)
  }

  const cargarJunta = async () => {
    if (adminContacts.length > 0) return
    setLoadingJunta(true)
    try {
      const res = await obtenerJunta()
      const admins = (res.data || []).filter(m => m.categoria === 'administracion')
      setAdminContacts(admins.length > 0 ? admins : (res.data || []).slice(0, 2))
    } catch (err) {
      logger.debug('ReportarPagoModal', 'Fallback cargando contactos admin', err)
    }
    finally { setLoadingJunta(false) }
  }

  // ── Estilos base ──────────────────────────────────────────────────
  const overlay: React.CSSProperties = {
    position: 'fixed', inset: 0,
    backgroundColor: 'rgba(0,0,0,0.85)',
    backdropFilter: 'blur(10px)', WebkitBackdropFilter: 'blur(10px)',
    display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
    zIndex: 100050,
    padding: '16px',
    paddingTop: 'max(20px, env(safe-area-inset-top, 20px))',
    paddingBottom: 'max(40px, env(safe-area-inset-bottom, 40px))',
    overflowY: 'auto', WebkitOverflowScrolling: 'touch' as any, overscrollBehavior: 'contain' as any,
  }
  const modal: React.CSSProperties = {
    margin: 'auto 0',
    backgroundColor: '#1c1c1c', border: '1px solid #2a2a2a',
    borderRadius: '20px', padding: '28px 22px',
    width: '100%', maxWidth: '440px',
    boxShadow: '0 25px 80px rgba(0,0,0,0.7), 0 0 40px rgba(249,115,22,0.08)',
    fontFamily: "'Inter', sans-serif", position: 'relative', boxSizing: 'border-box',
  }
  const topAccent: React.CSSProperties = {
    position: 'absolute', top: 0, left: '20px', right: '20px', height: '3px',
    background: 'linear-gradient(90deg, transparent, var(--color-accent, #f97316), transparent)',
    borderRadius: '0 0 4px 4px',
  }
  const closeBtn: React.CSSProperties = {
    position: 'absolute', top: '16px', right: '16px',
    background: '#2a2a2a', border: 'none', color: '#aaa',
    width: '34px', height: '34px', borderRadius: '50%',
    cursor: 'pointer', fontSize: '14px',
    display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.2s', zIndex: 10,
  }
  const btnPrimary: React.CSSProperties = {
    width: '100%', backgroundColor: 'var(--color-accent, #f97316)', color: '#fff',
    border: 'none', borderRadius: '12px', padding: '15px',
    fontSize: '15px', fontWeight: 700, cursor: 'pointer',
    boxShadow: 'var(--color-brand-shadow, 0 4px 18px var(--color-accent-glow))',
    display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px',
    transition: 'all 0.2s ease',
  }
  const btnSecondary: React.CSSProperties = {
    width: '100%', background: 'rgba(255,255,255,0.06)', color: '#ccc',
    border: '1px solid #2a2a2a', borderRadius: '12px', padding: '13px',
    fontSize: '14px', fontWeight: 600, cursor: 'pointer', transition: 'all 0.2s ease',
  }
  const inputStyle: React.CSSProperties = {
    width: '100%', backgroundColor: '#050505', border: '1px solid #2a2a2a',
    borderRadius: '10px', padding: '13px 15px', color: '#fff', fontSize: '14px',
    outline: 'none', marginBottom: '14px', boxSizing: 'border-box', transition: 'border-color 0.2s',
  }
  const selectStyle: React.CSSProperties = { ...inputStyle, cursor: 'pointer' }
  const labelStyle: React.CSSProperties = {
    display: 'block', color: '#fff', fontSize: '13px', fontWeight: 600, marginBottom: '8px',
  }
  const errorBox: React.CSSProperties = {
    backgroundColor: 'rgba(220,38,38,0.1)', border: '1px solid rgba(220,38,38,0.3)',
    color: '#fca5a5', padding: '12px', borderRadius: '10px', fontSize: '13px',
    marginBottom: '14px', textAlign: 'center',
  }

  const focusBorder = (e: React.FocusEvent<HTMLInputElement | HTMLSelectElement>) => {
    e.target.style.borderColor = 'var(--color-accent, #f97316)'
    e.target.style.boxShadow = '0 0 0 3px rgba(249,115,22,0.12)'
  }
  const blurBorder = (e: React.FocusEvent<HTMLInputElement | HTMLSelectElement>) => {
    e.target.style.borderColor = '#2a2a2a'; e.target.style.boxShadow = 'none'
  }

  const modalContent = (content: React.ReactNode) => (
    <div style={overlay} className="modal-overlay reportar-pago-overlay" onClick={handleClose}>
      <style>{`
        .reportar-pago-overlay { -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
        @media (max-width: 600px) { .reportar-pago-modal { padding: 22px 16px !important; border-radius: 18px !important; } }
      `}</style>
      <div style={modal} className={`modal-card reportar-pago-modal ${closing ? 'closing' : ''}`} onClick={e => e.stopPropagation()}>
        <div style={topAccent} />
        <button style={closeBtn} onClick={handleClose} aria-label="Cerrar modal"
          onMouseOver={e => { e.currentTarget.style.background = '#333'; e.currentTarget.style.color = '#fff' }}
          onMouseOut={e => { e.currentTarget.style.background = '#2a2a2a'; e.currentTarget.style.color = '#aaa' }}>
          ✕
        </button>
        {content}
      </div>
    </div>
  )

  // ─────────────────────────────────────────────────────────────────
  // PASO ÉXITO
  // ─────────────────────────────────────────────────────────────────
  if (step === 'exito') {
    return modalContent(
      <div style={{ textAlign: 'center', padding: '20px 0 8px' }}>
        <div style={{ marginBottom: '20px' }}>
          <svg width="72" height="72" viewBox="0 0 72 72" fill="none" style={{ display: 'block', margin: '0 auto' }}>
            <circle cx="36" cy="36" r="34" stroke="#10b981" strokeWidth="3" fill="rgba(16,185,129,0.08)" />
            <path d="M22 36L32 46L50 26" stroke="#10b981" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"
              style={{ strokeDasharray: 50, strokeDashoffset: 0, animation: 'checkDraw 0.6s ease 0.3s both' }} />
          </svg>
        </div>
        <p style={{ color: '#fff', fontSize: '22px', fontWeight: 700, marginBottom: '8px' }}>¡Pago Reportado!</p>
        <p style={{ color: '#666', fontSize: '14px', lineHeight: 1.6, marginBottom: '8px' }}>
          Tu pago fue registrado y está en revisión por la administración.
        </p>
        <div style={{
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid #2a2a2a',
          borderRadius: '12px',
          padding: '12px',
          marginBottom: '24px'
        }}>
          <p style={{ color: '#888', fontSize: '12px', margin: 0 }}>Monto registrado:</p>
          <p style={{ color: 'var(--color-accent, #f97316)', fontSize: '18px', fontWeight: 800, margin: '4px 0 0' }}>
            {metodo === 'zelle' || metodo === 'efectivo'
              ? `$${montoFinalUsd.toFixed(2)} USD (≈ Bs. ${montoFinalBs.toLocaleString('es-VE')})`
              : `Bs. ${montoFinalBs.toLocaleString('es-VE')} (≈ $${montoFinalUsd.toFixed(2)} USD)`}
          </p>
        </div>
        <button className="btn-premium ripple-container" style={btnPrimary}
          onClick={e => { createRipple(e); setTimeout(() => { onSuccess(); handleClose() }, 200) }}>
          Entendido
        </button>
      </div>
    )
  }

  // ─────────────────────────────────────────────────────────────────
  // PASO 1: SELECCIÓN DE DEUDAS (EN USD Y BS)
  // ─────────────────────────────────────────────────────────────────
  if (step === 'deudas') {
    const todasSel = deudas.length > 0 && deudas.every(d => d.selected)

    return modalContent(
      <>
        <p style={{ color: '#fff', fontSize: '19px', fontWeight: 700, marginBottom: '2px', paddingRight: '40px' }}>Reportar Pago</p>
        <p style={{ color: '#666', fontSize: '13px', marginBottom: '18px' }}>Selecciona los conceptos que vas a pagar.</p>
        <StepIndicator current={0} total={4} />

        {config?.modo_mantenimiento && (
          <div style={{ background: 'rgba(234,179,8,0.12)', border: '1px solid rgba(234,179,8,0.35)', borderRadius: '10px', padding: '12px 14px', marginBottom: '14px', fontSize: '12px', color: '#fde047', display: 'flex', gap: '10px', alignItems: 'center' }}>
            <span style={{ fontSize: '20px' }}>🔒</span>
            <div>
              <strong>Mantenimiento del Sistema de Cobranzas:</strong>
              <div>{config.modo_mantenimiento_motivo || 'El módulo de pagos está en pausa temporal por auditoría contable. Intenta nuevamente más tarde.'}</div>
            </div>
          </div>
        )}

        {saldoAFavor > 0 && (
          <div style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.2)', borderRadius: '10px', padding: '10px 14px', marginBottom: '14px', fontSize: '12px', color: '#6ee7b7', display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span style={{ fontSize: '16px' }}>💚</span>
            <span><strong>Saldo a favor: ${saldoAFavor.toFixed(2)}</strong> — Puedes amortizarlo en tu pago.</span>
          </div>
        )}

        {gasEnVerificacionCount > 0 && (
          <div style={{ background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.32)', borderRadius: '10px', padding: '10px 14px', marginBottom: '14px', fontSize: '12px', color: '#fbbf24', display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span style={{ fontSize: '16px' }}>⏳</span>
            <span>Tienes <strong>{gasEnVerificacionCount}</strong> {gasEnVerificacionCount === 1 ? 'cuota de gas' : 'cuotas de gas'} con pago en verificación por administración.</span>
          </div>
        )}

        {loadingDeudas ? (
          <div style={{ textAlign: 'center', padding: '30px 0', color: '#555' }}>
            <div style={{ fontSize: '28px', marginBottom: '8px' }}>⏳</div>
            <p style={{ fontSize: '13px' }}>Cargando tu estado de cuenta...</p>
          </div>
        ) : deudas.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '14px 0 8px', color: '#555' }}>
            <div style={{ fontSize: '30px', marginBottom: '6px' }}>✅</div>
            <p style={{ color: '#aaa', fontSize: '14px', fontWeight: 700, marginBottom: '4px' }}>¡Estás al día!</p>
            <p style={{ fontSize: '12.5px', marginBottom: '12px' }}>No tienes cuotas ni recibos exigibles pendientes acumulados.</p>

            {cuotasFuturas.length > 0 && (
              <div style={{ textAlign: 'left', marginTop: '8px', marginBottom: '12px' }}>
                <div style={{ fontSize: '11.5px', fontWeight: 800, color: '#38bdf8', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>🗓️</span>
                  <span>Cuotas Extraordinarias Programadas (Pago o Abono Adelantado Opcional):</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '220px', overflowY: 'auto' }}>
                  {cuotasFuturas.map(cf => (
                    <div key={cf.id} style={{
                      background: cf.selected ? 'rgba(14, 165, 233, 0.14)' : 'rgba(14, 165, 233, 0.06)',
                      border: `1px solid ${cf.selected ? '#38bdf8' : 'rgba(56, 189, 248, 0.28)'}`,
                      borderRadius: '12px', padding: '11px 12px', transition: 'all 0.15s'
                    }}>
                      <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={cf.selected}
                          onChange={() => toggleCuotaFutura(cf.id)}
                          style={{ width: '17px', height: '17px', marginTop: '2px', accentColor: '#0284c7', cursor: 'pointer', flexShrink: 0 }}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '2px' }}>
                            <span style={{ fontSize: '9px', padding: '1px 6px', borderRadius: '4px', background: 'rgba(56,189,248,0.18)', color: '#38bdf8', fontWeight: 800 }}>
                              PROGRAMADA · DESDE {formatearFechaCortaEs(cf.fechaEmision)}
                            </span>
                            {(cf.abonado || 0) > 0.01 && (
                              <span style={{ fontSize: '9px', padding: '1px 6px', borderRadius: '4px', background: 'rgba(16,185,129,0.18)', color: '#10b981', fontWeight: 800 }}>
                                ABONADA PARCIALMENTE
                              </span>
                            )}
                          </div>
                          <p style={{ color: '#fff', fontSize: '13px', fontWeight: 700, margin: 0 }}>{cf.label}</p>
                          {cf.descripcion && (
                            <p style={{ color: '#94a3b8', fontSize: '11px', margin: '2px 0 0' }}>{cf.descripcion}</p>
                          )}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
                            <div style={{ fontSize: '12px', color: '#38bdf8', fontWeight: 800 }}>
                              {cf.moneda === 'USD' ? `$${cf.monto.toFixed(2)} USD` : `Bs. ${cf.monto.toLocaleString('es-VE', { minimumFractionDigits: 2 })}`}
                              {(cf.abonado || 0) > 0.01 && (
                                <span style={{ color: '#10b981', fontSize: '10.5px', fontWeight: 700, marginLeft: '6px' }}>
                                  (Abonado: {cf.moneda === 'USD' ? `$${(cf.abonado || 0).toFixed(2)}` : `Bs. ${(cf.abonado || 0).toLocaleString('es-VE', { minimumFractionDigits: 2 })}`})
                                </span>
                              )}
                            </div>
                            <div style={{ display: 'flex', gap: '6px' }}>
                              <button
                                type="button"
                                onClick={(e) => { e.preventDefault(); iniciarAdelantoDirecto(cf, 'total') }}
                                style={{
                                  background: 'rgba(2, 132, 199, 0.2)', border: '1px solid rgba(56, 189, 248, 0.4)',
                                  color: '#38bdf8', borderRadius: '7px', padding: '4px 8px', fontSize: '10.5px', fontWeight: 800, cursor: 'pointer'
                                }}
                              >
                                Pagar 100%
                              </button>
                              <button
                                type="button"
                                onClick={(e) => { e.preventDefault(); iniciarAdelantoDirecto(cf, 'abono') }}
                                style={{
                                  background: 'rgba(16, 185, 129, 0.16)', border: '1px solid rgba(16, 185, 129, 0.4)',
                                  color: '#10b981', borderRadius: '7px', padding: '4px 8px', fontSize: '10.5px', fontWeight: 800, cursor: 'pointer'
                                }}
                              >
                                Abonar
                              </button>
                            </div>
                          </div>
                        </div>
                      </label>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <p style={{ fontSize: '12px', color: '#444', marginTop: '6px' }}>
              {cuotasFuturas.length > 0
                ? 'Selecciona una cuota programada arriba para adelantarla, o avanza para reportar otro pago.'
                : 'Si deseas adelantar o pagar otra cuota, avanza.'}
            </p>
          </div>
        ) : (
          <>
            {/* Filtros rápidos: Todo / Solo Gas / Solo Condominio / Solo Cuota Extra */}
            {(() => {
              const gasList = deudas.filter(d => d.categoria === 'gas')
              const condList = deudas.filter(esItemCondominioOrdinario)
              const extraList = deudas.filter(esItemCuotaExtra)
              const selectedList = deudas.filter(d => d.selected)
              const soloGasSel = selectedList.length > 0 && selectedList.every(d => d.categoria === 'gas')
              const soloCondSel = selectedList.length > 0 && selectedList.every(esItemCondominioOrdinario)
              const soloExtraSel = selectedList.length > 0 && selectedList.every(esItemCuotaExtra)

              const renderDeudaItemRow = (deuda: DeudaSeleccionable) => (
                <label key={deuda.id} style={{
                  display: 'flex', alignItems: 'center', gap: '12px',
                  background: deuda.selected ? 'rgba(249,115,22,0.08)' : 'rgba(255,255,255,0.03)',
                  border: `1px solid ${deuda.selected ? 'rgba(249,115,22,0.3)' : '#2a2a2a'}`,
                  borderRadius: '12px', padding: '12px 14px', cursor: 'pointer',
                  transition: 'all 0.15s',
                }}>
                  <input type="checkbox" checked={deuda.selected} onChange={() => toggleDeuda(deuda.id)}
                    style={{ width: '18px', height: '18px', accentColor: 'var(--color-accent, #f97316)', cursor: 'pointer', flexShrink: 0 }} />
                  <span style={{ fontSize: '18px', flexShrink: 0 }}>{deuda.icono || '📌'}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '2px', flexWrap: 'wrap' }}>
                      <p style={{ color: '#fff', fontSize: '13px', fontWeight: 600, margin: 0 }}>{deuda.label}</p>
                      {deuda.categoria === 'gas' ? (
                        <span style={{
                          fontSize: '9px', padding: '1px 5px', borderRadius: '4px',
                          background: 'rgba(249,115,22,0.2)', color: 'var(--color-accent, #f97316)',
                          fontWeight: 800
                        }}>GAS</span>
                      ) : ['deuda_2025', 'cable_viajero', 'guaya', 'arreglo'].includes(deuda.id) ? (
                        <span style={{
                          fontSize: '9px', padding: '1px 5px', borderRadius: '4px',
                          background: deuda.categoria === 'cuota_especial' ? 'rgba(234,179,8,0.18)' : 'rgba(245,158,11,0.18)',
                          color: deuda.categoria === 'cuota_especial' ? '#facc15' : '#fbbf24',
                          fontWeight: 800
                        }}>{deuda.categoria === 'cuota_especial' ? 'CUOTA EXTRAORDINARIA' : 'DEUDA ANTERIOR'}</span>
                      ) : deuda.categoria === 'cuota_especial' ? (
                        <span style={{
                          fontSize: '9px', padding: '1px 5px', borderRadius: '4px',
                          background: 'rgba(234,179,8,0.18)', color: '#facc15',
                          fontWeight: 800
                        }}>CUOTA EXTRAORDINARIA</span>
                      ) : (
                        <span style={{
                          fontSize: '9px', padding: '1px 5px', borderRadius: '4px',
                          background: 'rgba(59,130,246,0.15)', color: '#60a5fa',
                          fontWeight: 800
                        }}>CONDOMINIO</span>
                      )}
                    </div>
                    {deuda.descripcion && (
                      <p style={{ color: '#94a3b8', fontSize: '11px', margin: '0 0 2px 0' }}>{deuda.descripcion}</p>
                    )}
                    <p style={{ color: '#aaa', fontSize: '12px', margin: 0 }}>
                      {deuda.moneda === 'USD' ? (
                        <>
                          <strong style={{ color: '#60a5fa' }}>${deuda.monto.toFixed(2)} USD</strong>
                          <span style={{ color: '#666' }}> ≈ Bs. {(deuda.monto * tasaBcv).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </>
                      ) : (
                        <>
                          <strong style={{ color: '#fb923c' }}>Bs. {deuda.monto.toLocaleString('es-VE', { minimumFractionDigits: 2 })}</strong>
                          <span style={{ color: '#666' }}> ≈ ${(deuda.monto / tasaBcv).toFixed(2)} USD</span>
                        </>
                      )}
                    </p>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    <span style={{
                      fontSize: '10px', padding: '3px 7px', borderRadius: '6px',
                      background: deuda.moneda === 'USD' ? 'rgba(59,130,246,0.15)' : 'rgba(249,115,22,0.15)',
                      color: deuda.moneda === 'USD' ? '#60a5fa' : '#fb923c',
                      fontWeight: 700,
                    }}>{deuda.moneda === 'USD' ? 'USD $' : 'BS'}</span>
                  </div>
                </label>
              )

              return (
                <>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '12px' }}>
                    <button
                      type="button"
                      onClick={seleccionarTodas}
                      style={{
                        flex: '1 1 70px', padding: '6px 10px', borderRadius: '8px', border: '1px solid #333',
                        background: todasSel ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.03)',
                        color: todasSel ? '#fff' : '#888', fontSize: '11px', fontWeight: 700, cursor: 'pointer'
                      }}
                    >
                      Todo
                    </button>
                    {gasList.length > 0 && (
                      <button
                        type="button"
                        onClick={seleccionarSoloGas}
                        style={{
                          flex: '1 1 95px', padding: '6px 10px', borderRadius: '8px',
                          border: '1px solid rgba(249,115,22,0.35)',
                          background: soloGasSel ? 'rgba(249,115,22,0.2)' : 'rgba(249,115,22,0.06)',
                          color: 'var(--color-accent, #f97316)', fontSize: '11px', fontWeight: 800, cursor: 'pointer'
                        }}
                      >
                        Solo Gas ⛽
                      </button>
                    )}
                    {condList.length > 0 && (
                      <button
                        type="button"
                        onClick={seleccionarSoloCondominio}
                        style={{
                          flex: '1 1 115px', padding: '6px 10px', borderRadius: '8px',
                          border: '1px solid rgba(59,130,246,0.35)',
                          background: soloCondSel ? 'rgba(59,130,246,0.2)' : 'rgba(59,130,246,0.06)',
                          color: '#60a5fa', fontSize: '11px', fontWeight: 800, cursor: 'pointer'
                        }}
                      >
                        Solo Condominio 🏢
                      </button>
                    )}
                    {extraList.length > 0 && (
                      <button
                        type="button"
                        onClick={seleccionarSoloCuotaExtra}
                        style={{
                          flex: '1 1 125px', padding: '6px 10px', borderRadius: '8px',
                          border: '1px solid rgba(234,179,8,0.4)',
                          background: soloExtraSel ? 'rgba(234,179,8,0.2)' : 'rgba(234,179,8,0.06)',
                          color: '#facc15', fontSize: '11px', fontWeight: 800, cursor: 'pointer'
                        }}
                      >
                        Solo Cuota Extra ✨
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                    <span style={{ color: '#888', fontSize: '12px' }}>{deudasSeleccionadas.length} de {deudas.length + cuotasFuturas.length} seleccionados</span>
                    <button type="button" onClick={todasSel ? deseleccionarTodas : seleccionarTodas}
                      style={{ background: 'none', border: 'none', color: 'var(--color-accent, #f97316)', fontSize: '12px', fontWeight: 600, cursor: 'pointer', padding: '0' }}>
                      {todasSel ? 'Deseleccionar todo' : 'Seleccionar todo'}
                    </button>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '16px', maxHeight: '260px', overflowY: 'auto', paddingRight: '4px' }}>
                    {gasList.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        <div style={{ fontSize: '10.5px', fontWeight: 800, color: '#fb923c', textTransform: 'uppercase', letterSpacing: '0.6px' }}>
                          ⛽ Gas Comunal ({gasList.length})
                        </div>
                        {gasList.map(renderDeudaItemRow)}
                      </div>
                    )}
                    {condList.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        <div style={{ fontSize: '10.5px', fontWeight: 800, color: '#60a5fa', textTransform: 'uppercase', letterSpacing: '0.6px' }}>
                          🏢 Condominio Ordinario ({condList.length})
                        </div>
                        {condList.map(renderDeudaItemRow)}
                      </div>
                    )}
                    {extraList.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                        <div style={{ fontSize: '10.5px', fontWeight: 800, color: '#facc15', textTransform: 'uppercase', letterSpacing: '0.6px' }}>
                          ✨ Cuota Extraordinaria ({extraList.length})
                        </div>
                        {extraList.map(renderDeudaItemRow)}
                      </div>
                    )}
                  </div>
                </>
              )
            })()}

            {cuotasFuturas.length > 0 && (
              <div style={{
                background: 'rgba(14, 165, 233, 0.07)', border: '1px solid rgba(56, 189, 248, 0.25)',
                borderRadius: '10px', padding: '10px 12px', marginBottom: '12px'
              }}>
                <div style={{ fontWeight: 800, marginBottom: '6px', fontSize: '11.5px', color: '#38bdf8' }}>
                  🗓️ Adelantar o abonar a Cuotas Extraordinarias Programadas (Opcional):
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {cuotasFuturas.map(cf => (
                    <label key={cf.id} style={{
                      display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer',
                      background: cf.selected ? 'rgba(56, 189, 248, 0.14)' : 'rgba(255,255,255,0.02)',
                      border: `1px solid ${cf.selected ? '#38bdf8' : 'rgba(56, 189, 248, 0.2)'}`,
                      borderRadius: '8px', padding: '8px 10px'
                    }}>
                      <input
                        type="checkbox"
                        checked={cf.selected}
                        onChange={() => toggleCuotaFutura(cf.id)}
                        style={{ width: '16px', height: '16px', accentColor: '#0284c7', cursor: 'pointer', flexShrink: 0 }}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: '12px', fontWeight: 700, color: '#fff' }}>{cf.label}</div>
                        <div style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                          Cobro desde {formatearFechaCortaEs(cf.fechaEmision)}
                          {(cf.abonado || 0) > 0.01 ? ` · Ya abonado: ${cf.moneda === 'BS' ? `Bs. ${(cf.abonado || 0).toLocaleString('es-VE', { minimumFractionDigits: 2 })}` : `$${(cf.abonado || 0).toFixed(2)}`}` : ''}
                        </div>
                      </div>
                      <span style={{ fontSize: '11.5px', fontWeight: 800, color: '#38bdf8', flexShrink: 0 }}>
                        {cf.moneda === 'BS' ? `Bs. ${cf.monto.toLocaleString('es-VE', { minimumFractionDigits: 2 })}` : `$${cf.monto.toFixed(2)} USD`}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {/* Resumen Total del Paso 1 */}
            <div style={{
              backgroundColor: 'rgba(255,255,255,0.03)',
              border: '1px solid #2a2a2a',
              borderRadius: '12px',
              padding: '12px 14px',
              marginBottom: '16px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: '#aaa', fontSize: '12px' }}>Total Seleccionado:</span>
                <span style={{ color: '#fff', fontSize: '15px', fontWeight: 800 }}>
                  ${totalUsdEquivalente.toFixed(2)} USD
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '3px' }}>
                <span style={{ color: '#666', fontSize: '11.5px' }}>Tasa BCV: Bs. {tasaBcv.toFixed(2)}</span>
                <span style={{ color: 'var(--color-accent, #f97316)', fontSize: '13px', fontWeight: 700 }}>
                  ≈ Bs. {totalBsEquivalente.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
            </div>
          </>
        )}

        <button className="btn-premium ripple-container" style={{ ...btnPrimary, opacity: 0.95 }}
          onClick={e => { createRipple(e); setStep('resumen') }}>
          Avanzar →
        </button>
      </>
    )
  }

  // ─────────────────────────────────────────────────────────────────
  // PASO 2: RESUMEN + MONTO (EN USD Y BS)
  // ─────────────────────────────────────────────────────────────────
  if (step === 'resumen') {
    return modalContent(
      <>
        <p style={{ color: '#fff', fontSize: '19px', fontWeight: 700, marginBottom: '2px', paddingRight: '40px' }}>Resumen del Pago</p>
        <p style={{ color: '#666', fontSize: '13px', marginBottom: '18px' }}>Confirma los montos en Divisas ($) y Bolívares.</p>
        <StepIndicator current={1} total={4} />

        {deudasSeleccionadas.length > 0 ? (
          <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid #2a2a2a', borderRadius: '14px', padding: '14px', marginBottom: '16px' }}>
            {deudasSeleccionadas.map(d => (
              <div key={d.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '7px 0', borderBottom: '1px solid rgba(255,255,255,0.05)', gap: '8px' }}>
                <div style={{ minWidth: 0 }}>
                  <span style={{ color: '#ccc', fontSize: '13px', display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>{d.icono}</span>
                    <span>{d.label}</span>
                    <span style={{
                      fontSize: '9px',
                      fontWeight: 800,
                      padding: '1px 5px',
                      borderRadius: '4px',
                      background: d.categoria === 'gas'
                        ? 'rgba(249,115,22,0.18)'
                        : esItemCuotaExtra(d)
                          ? 'rgba(234,179,8,0.18)'
                          : 'rgba(59,130,246,0.16)',
                      color: d.categoria === 'gas'
                        ? '#fb923c'
                        : esItemCuotaExtra(d)
                          ? '#facc15'
                          : '#60a5fa',
                    }}>
                      {d.categoria === 'gas' ? 'GAS' : esItemCuotaExtra(d) ? 'CUOTA EXTRA' : 'CONDOMINIO'}
                    </span>
                    {d.estadoVigencia === 'programada' && (
                      <span style={{ fontSize: '9.5px', fontWeight: 800, padding: '1px 6px', borderRadius: '4px', background: 'rgba(56,189,248,0.18)', color: '#38bdf8' }}>
                        {usarOtroMonto ? 'ABONO ADELANTADO' : 'PAGO ADELANTADO'} · DESDE {formatearFechaCortaEs(d.fechaEmision)}
                      </span>
                    )}
                  </span>
                  {d.descripcion && (
                    <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px', paddingLeft: '22px' }}>{d.descripcion}</div>
                  )}
                </div>
                <span style={{ color: '#fff', fontSize: '13px', fontWeight: 600, flexShrink: 0 }}>
                  {d.moneda === 'USD' ? `$${d.monto.toFixed(2)} USD` : `Bs. ${d.monto.toLocaleString('es-VE', { minimumFractionDigits: 2 })}`}
                </span>
              </div>
            ))}

            {(() => {
              const gSel = deudasSeleccionadas.filter(d => d.categoria === 'gas')
              const cSel = deudasSeleccionadas.filter(esItemCondominioOrdinario)
              const eSel = deudasSeleccionadas.filter(esItemCuotaExtra)
              const catsCount = [gSel.length > 0, cSel.length > 0, eSel.length > 0].filter(Boolean).length
              if (catsCount <= 1) return null
              const calcSubUsd = (l: DeudaSeleccionable[]) =>
                l.reduce((s, it) => s + (it.moneda === 'USD' ? it.monto : (tasaBcv > 0 ? it.monto / tasaBcv : 0)), 0)
              return (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', paddingTop: '8px', fontSize: '11px' }}>
                  {gSel.length > 0 && (
                    <span style={{ color: '#fb923c', fontWeight: 700 }}>
                      ⛽ Gas: ${calcSubUsd(gSel).toFixed(2)}
                    </span>
                  )}
                  {cSel.length > 0 && (
                    <span style={{ color: '#60a5fa', fontWeight: 700 }}>
                      🏢 Condominio: ${calcSubUsd(cSel).toFixed(2)}
                    </span>
                  )}
                  {eSel.length > 0 && (
                    <span style={{ color: '#facc15', fontWeight: 700 }}>
                      ✨ Cuota Extra: ${calcSubUsd(eSel).toFixed(2)}
                    </span>
                  )}
                </div>
              )
            })()}

            <div style={{ paddingTop: '10px', marginTop: '6px', borderTop: '1px solid #333' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                <span style={{ color: '#aaa', fontSize: '12px' }}>{soloFuturasSeleccionadas ? 'Saldo Pendiente de la Cuota:' : 'Total en Divisas:'}</span>
                <span style={{ color: '#60a5fa', fontSize: '14.5px', fontWeight: 700 }}>
                  ${totalUsdEquivalente.toFixed(2)} USD
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: '#aaa', fontSize: '12px' }}>Equivalente en Bolívares (BCV: {tasaBcv.toFixed(2)}):</span>
                <span style={{ color: 'var(--color-accent, #f97316)', fontSize: '15px', fontWeight: 800 }}>
                  Bs. {totalBsEquivalente.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid #2a2a2a', borderRadius: '14px', padding: '14px', marginBottom: '16px', textAlign: 'center', color: '#666', fontSize: '13px' }}>
            No seleccionaste conceptos específicos. Indica abajo el monto a reportar.
          </div>
        )}

        {/* Checkbox Otro Monto / Abono Parcial */}
        <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', marginBottom: '14px' }}>
          <input type="checkbox" checked={usarOtroMonto} onChange={e => {
            setUsarOtroMonto(e.target.checked)
            if (e.target.checked && !otroMonto && !soloFuturasSeleccionadas) {
              setOtroMonto(totalUsdEquivalente > 0 ? totalUsdEquivalente.toFixed(2) : '')
            }
          }}
            style={{ width: '16px', height: '16px', accentColor: 'var(--color-accent, #f97316)' }} />
          <span style={{ color: '#fff', fontSize: '13px', fontWeight: 600 }}>
            {soloFuturasSeleccionadas
              ? 'Realizar un abono parcial adelantado a esta cuota'
              : 'Pagar un monto diferente (Abono / Cuota parcial)'}
          </span>
        </label>

        {usarOtroMonto && (
          <div style={{
            background: 'rgba(0,0,0,0.3)',
            border: '1px solid #333',
            borderRadius: '12px',
            padding: '14px',
            marginBottom: '16px'
          }}>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
              <button
                type="button"
                onClick={() => setMonedaOtroMonto('USD')}
                style={{
                  flex: 1,
                  padding: '7px',
                  borderRadius: '8px',
                  fontSize: '12px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  border: 'none',
                  backgroundColor: monedaOtroMonto === 'USD' ? '#3b82f6' : '#222',
                  color: monedaOtroMonto === 'USD' ? '#fff' : '#888'
                }}
              >
                💵 Dólares (USD $)
              </button>
              <button
                type="button"
                onClick={() => setMonedaOtroMonto('BS')}
                style={{
                  flex: 1,
                  padding: '7px',
                  borderRadius: '8px',
                  fontSize: '12px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  border: 'none',
                  backgroundColor: monedaOtroMonto === 'BS' ? 'var(--color-accent, #f97316)' : '#222',
                  color: monedaOtroMonto === 'BS' ? '#fff' : '#888'
                }}
              >
                🇻🇪 Bolívares (Bs.)
              </button>
            </div>

            <label style={labelStyle}>
              {monedaOtroMonto === 'USD' ? 'Monto a Transferir en Dólares ($)' : 'Monto a Transferir en Bolívares (Bs.)'}
            </label>
            <input
              type="text"
              placeholder={monedaOtroMonto === 'USD' ? '0.00' : '0,00'}
              value={otroMonto}
              onChange={e => {
                const val = e.target.value.replace(/[^0-9,.]/g, '')
                setOtroMonto(val)
              }}
              style={inputStyle}
              onFocus={focusBorder}
              onBlur={blurBorder}
            />

            <p style={{ color: '#888', fontSize: '11.5px', margin: '4px 0 0' }}>
              Conversión oficial BCV (Bs. {tasaBcv.toFixed(2)}/$):{' '}
              <strong style={{ color: '#fff' }}>
                {monedaOtroMonto === 'USD'
                  ? `Bs. ${( (parseFloat(otroMonto.replace(',', '.')) || 0) * tasaBcv ).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                  : `$${( (parseFloat(otroMonto.replace(',', '.')) || 0) / tasaBcv ).toFixed(2)} USD`}
              </strong>
            </p>

            {soloFuturasSeleccionadas && (
              <div style={{
                marginTop: '10px', padding: '9px 11px', borderRadius: '8px',
                background: excedeSaldoCuotaFutura ? 'rgba(239,68,68,0.12)' : 'rgba(14,165,233,0.1)',
                border: `1px solid ${excedeSaldoCuotaFutura ? 'rgba(239,68,68,0.4)' : 'rgba(56,189,248,0.3)'}`,
                fontSize: '11.5px'
              }}>
                {excedeSaldoCuotaFutura ? (
                  <span style={{ color: '#f87171', fontWeight: 700 }}>
                    ⚠️ El abono ingresado supera el saldo pendiente de la cuota ({monedaOtroMonto === 'USD' ? `$${totalUsdEquivalente.toFixed(2)} USD` : `Bs. ${totalBsEquivalente.toLocaleString('es-VE', { minimumFractionDigits: 2 })}`}).
                  </span>
                ) : rawOtroMontoVal <= 0 ? (
                  <span style={{ color: '#94a3b8' }}>
                    Ingresa un monto mayor a 0 y hasta {monedaOtroMonto === 'USD' ? `$${totalUsdEquivalente.toFixed(2)} USD` : `Bs. ${totalBsEquivalente.toLocaleString('es-VE', { minimumFractionDigits: 2 })}`}.
                  </span>
                ) : (
                  (() => {
                    const remUsd = Math.max(0, Number((totalUsdEquivalente - montoFinalUsd).toFixed(2)))
                    const remBs = Math.max(0, Number((totalBsEquivalente - montoFinalBs).toFixed(2)))
                    const salda100 = remUsd <= 0.05 || remBs <= 1
                    return (
                      <span style={{ color: salda100 ? '#10b981' : '#38bdf8', fontWeight: 700 }}>
                        {salda100
                          ? '✅ Con este monto la cuota quedará pagada al 100% por adelantado.'
                          : `🌗 Quedarían abonados $${montoFinalUsd.toFixed(2)} USD · Saldo restante para ${formatearFechaCortaEs(futurasSeleccionadas[0]?.fechaEmision)}: $${remUsd.toFixed(2)} USD (Bs. ${remBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })}).`}
                      </span>
                    )
                  })()
                )}
              </div>
            )}
          </div>
        )}

        {/* Monto Final Confirmado */}
        <div style={{ background: 'rgba(249,115,22,0.07)', border: '1px solid rgba(249,115,22,0.2)', borderRadius: '12px', padding: '12px 14px', marginBottom: '18px' }}>
          <p style={{ color: '#888', fontSize: '11px', marginBottom: '4px' }}>
            {soloFuturasSeleccionadas ? (usarOtroMonto ? 'Abono adelantado a registrar:' : 'Pago adelantado total a registrar:') : 'Monto total a registrar:'}
          </p>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ color: '#60a5fa', fontSize: '20px', fontWeight: 800 }}>
              ${montoFinalUsd.toFixed(2)} USD
            </span>
            <span style={{ color: '#aaa', fontSize: '14px' }}>≈</span>
            <span style={{ color: 'var(--color-accent, #f97316)', fontSize: '20px', fontWeight: 800 }}>
              Bs. {montoFinalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '10px' }}>
          <button style={btnSecondary} onClick={() => setStep('deudas')}>← Atrás</button>
          <button
            className="btn-premium ripple-container"
            disabled={abonoFuturaInvalido}
            style={{ ...btnPrimary, opacity: abonoFuturaInvalido ? 0.5 : 1, cursor: abonoFuturaInvalido ? 'not-allowed' : 'pointer' }}
            onClick={e => {
              if (abonoFuturaInvalido) return
              createRipple(e)
              setStep('metodo')
            }}
          >
            Avanzar →
          </button>
        </div>
      </>
    )
  }

  // ─────────────────────────────────────────────────────────────────
  // PASO 3: MÉTODO DE PAGO (SINCRONIZADO EN DIVISAS Y BS)
  // ─────────────────────────────────────────────────────────────────
  if (step === 'metodo') {
    const metodosOpts: { id: MetodoPago; label: string; icon: string; color: string; sub: string }[] = [
      { id: 'transferencia', label: 'Transferencia', icon: '🏦', color: '#3b82f6', sub: 'En Bolívares (Bs.)' },
      { id: 'pago_movil', label: 'Pago Móvil', icon: '📱', color: '#8b5cf6', sub: 'En Bolívares (Bs.)' },
      { id: 'efectivo', label: 'Efectivo $', icon: '💵', color: '#10b981', sub: 'En Dólares ($)' },
      { id: 'zelle', label: 'Zelle', icon: '🟣', color: '#6d28d9', sub: 'En Dólares ($)' },
    ]

    const esDivisa = metodo === 'efectivo' || metodo === 'zelle'

    return modalContent(
      <>
        <p style={{ color: '#fff', fontSize: '19px', fontWeight: 700, marginBottom: '2px', paddingRight: '40px' }}>¿Cómo vas a pagar?</p>
        <p style={{ color: '#666', fontSize: '13px', marginBottom: '18px' }}>Elige tu método de pago preferido.</p>
        <StepIndicator current={2} total={4} />

        {/* Selector de método */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '18px' }}>
          {metodosOpts.map(m => (
            <button key={m.id} type="button"
              onClick={() => {
                setMetodo(m.id)
                if (m.id === 'efectivo') cargarJunta()
              }}
              style={{
                padding: '12px 10px', borderRadius: '12px', cursor: 'pointer',
                border: `2px solid ${metodo === m.id ? m.color : '#2a2a2a'}`,
                background: metodo === m.id ? `${m.color}18` : 'rgba(255,255,255,0.03)',
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px',
                transition: 'all 0.2s',
              }}>
              <span style={{ fontSize: '22px' }}>{m.icon}</span>
              <span style={{ color: metodo === m.id ? '#fff' : '#ccc', fontSize: '13px', fontWeight: 700 }}>{m.label}</span>
              <span style={{ color: '#777', fontSize: '10.5px' }}>{m.sub}</span>
            </button>
          ))}
        </div>

        {/* Selector de cuenta si seleccionó tanto Gas como Condominio */}
        {deudasSeleccionadas.some(d => d.categoria === 'gas') && deudasSeleccionadas.some(d => d.categoria !== 'gas') && (
          <div style={{ marginBottom: '14px' }}>
            <div style={{ fontSize: '11.5px', color: '#fb923c', marginBottom: '6px', textAlign: 'center', fontWeight: 600 }}>
              💡 Seleccionaste pagar Gas y Condominio. Selecciona cuál cuenta deseas consultar:
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setCuentaActivaTab('gas')}
                style={{
                  flex: 1, padding: '8px 10px', borderRadius: '10px',
                  border: cuentaActivaTab === 'gas' ? '2px solid var(--color-accent, #f97316)' : '1px solid #333',
                  background: cuentaActivaTab === 'gas' ? 'rgba(249,115,22,0.18)' : 'rgba(255,255,255,0.03)',
                  color: cuentaActivaTab === 'gas' ? 'var(--color-accent, #f97316)' : '#aaa',
                  fontWeight: 700, fontSize: '12px', cursor: 'pointer'
                }}
              >
                ⛽ Cuenta de Gas
              </button>
              <button
                type="button"
                onClick={() => setCuentaActivaTab('condominio')}
                style={{
                  flex: 1, padding: '8px 10px', borderRadius: '10px',
                  border: cuentaActivaTab === 'condominio' ? '2px solid #3b82f6' : '1px solid #333',
                  background: cuentaActivaTab === 'condominio' ? 'rgba(59,130,246,0.18)' : 'rgba(255,255,255,0.03)',
                  color: cuentaActivaTab === 'condominio' ? '#60a5fa' : '#aaa',
                  fontWeight: 700, fontSize: '12px', cursor: 'pointer'
                }}
              >
                🏢 Cuenta Condominio
              </button>
            </div>
          </div>
        )}

        {/* Datos de cuenta para Gas */}
        {(
          (deudasSeleccionadas.some(d => d.categoria === 'gas') && !deudasSeleccionadas.some(d => d.categoria !== 'gas')) ||
          (deudasSeleccionadas.some(d => d.categoria === 'gas') && cuentaActivaTab === 'gas')
        ) && (metodo === 'transferencia' || metodo === 'pago_movil') && (
          <div style={{ background: 'rgba(249,115,22,0.08)', border: '1px solid rgba(249,115,22,0.28)', borderRadius: '14px', padding: '14px', marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
              <p style={{ color: 'var(--color-accent, #f97316)', fontSize: '12px', fontWeight: 800, margin: 0, letterSpacing: '0.05em' }}>
                ⛽ DATOS PAGO DE GAS COMUNAL
              </p>
              {gasBancarios && (
                <button
                  type="button"
                  onClick={async () => {
                    const text = [
                      `Banco: ${gasBancarios.banco}`,
                      `Teléfono: ${gasBancarios.telefono}`,
                      `Cédula/RIF: ${gasBancarios.rifCedula}`,
                      `Titular: ${gasBancarios.titular}`,
                      gasBancarios.nota ? `Concepto: ${gasBancarios.nota}` : ''
                    ].filter(Boolean).join('\n')
                    await copyToClipboard(text)
                  }}
                  style={{
                    background: 'rgba(249,115,22,0.2)', border: '1px solid rgba(249,115,22,0.35)',
                    borderRadius: '6px', color: '#fff', fontSize: '11px',
                    fontWeight: 700, padding: '3px 8px', cursor: 'pointer'
                  }}
                >
                  ⧉ Copiar Todo
                </button>
              )}
            </div>
            {gasBancarios?.banco && <DataRow label="Banco" value={gasBancarios.banco} />}
            {gasBancarios?.telefono && <DataRow label="Teléfono / Pago Móvil" value={gasBancarios.telefono} />}
            {gasBancarios?.rifCedula && <DataRow label="Cédula / RIF" value={gasBancarios.rifCedula} />}
            {gasBancarios?.titular && <DataRow label="Titular de la Cuenta" value={gasBancarios.titular} />}
            {gasBancarios?.tipoCuenta && <DataRow label="Tipo de Cuenta" value={gasBancarios.tipoCuenta} />}
            {gasBancarios?.nota && (
              <div style={{ fontSize: '11.5px', color: '#fca5a5', marginTop: '6px', backgroundColor: 'rgba(239, 68, 68, 0.1)', padding: '6px 10px', borderRadius: '8px' }}>
                📌 {gasBancarios.nota}
              </div>
            )}
          </div>
        )}

        {/* Datos de cuenta para Condominio / Cuota Extraordinaria */}
        {(
          !deudasSeleccionadas.some(d => d.categoria === 'gas') ||
          cuentaActivaTab === 'condominio'
        ) && metodo === 'transferencia' && (
          <div style={{ background: 'rgba(59,130,246,0.07)', border: '1px solid rgba(59,130,246,0.2)', borderRadius: '14px', padding: '14px', marginBottom: '16px' }}>
            <p style={{ color: '#60a5fa', fontSize: '12px', fontWeight: 700, marginBottom: '12px', letterSpacing: '0.05em' }}>
              {deudasSeleccionadas.some(esItemCuotaExtra) && !deudasSeleccionadas.some(esItemCondominioOrdinario)
                ? '💳 DATOS BANCARIOS — CUOTA EXTRAORDINARIA (BS)'
                : '💳 DATOS BANCARIOS CONDOMINIO (BS)'}
            </p>
            {config?.banco && <DataRow label="Banco" value={config.banco} />}
            {config?.titular_cuenta && <DataRow label="Titular" value={config.titular_cuenta} />}
            {config?.cedula_cuenta && <DataRow label="Cédula / RIF" value={config.cedula_cuenta} />}
            {config?.tipo_cuenta && <DataRow label="Tipo de Cuenta" value={config.tipo_cuenta} />}
            {config?.cuenta_bancaria && <DataRow label="Número de Cuenta (20 dígitos)" value={config.cuenta_bancaria} />}
            {!config?.banco && !config?.cuenta_bancaria && (
              <p style={{ color: '#666', fontSize: '13px', textAlign: 'center', padding: '8px 0' }}>
                Contacta a la administración para los datos bancarios.
              </p>
            )}
          </div>
        )}

        {(
          !deudasSeleccionadas.some(d => d.categoria === 'gas') ||
          cuentaActivaTab === 'condominio'
        ) && metodo === 'pago_movil' && (
          <div style={{ background: 'rgba(139,92,246,0.07)', border: '1px solid rgba(139,92,246,0.2)', borderRadius: '14px', padding: '14px', marginBottom: '16px' }}>
            <p style={{ color: '#a78bfa', fontSize: '12px', fontWeight: 700, marginBottom: '12px', letterSpacing: '0.05em' }}>
              {deudasSeleccionadas.some(esItemCuotaExtra) && !deudasSeleccionadas.some(esItemCondominioOrdinario)
                ? '📱 DATOS PAGO MÓVIL — CUOTA EXTRAORDINARIA (BS)'
                : '📱 DATOS PAGO MÓVIL CONDOMINIO (BS)'}
            </p>
            {config?.pago_movil_banco && <DataRow label="Banco" value={config.pago_movil_banco} />}
            {config?.pago_movil_cedula && <DataRow label="Cédula / RIF" value={config.pago_movil_cedula} />}
            {config?.pago_movil_telefono && <DataRow label="Teléfono" value={config.pago_movil_telefono} />}

            {/* Botón de copiar todo */}
            {(config?.pago_movil_banco || config?.pago_movil_cedula || config?.pago_movil_telefono) && (
              <button type="button"
                onClick={async () => {
                  const text = [
                    config?.pago_movil_banco ? `Banco: ${config.pago_movil_banco}` : '',
                    config?.pago_movil_cedula ? `Cédula: ${config.pago_movil_cedula}` : '',
                    config?.pago_movil_telefono ? `Teléfono: ${config.pago_movil_telefono}` : '',
                  ].filter(Boolean).join('\n')
                  await copyToClipboard(text)
                }}
                style={{
                  width: '100%', marginTop: '10px', padding: '11px',
                  background: 'rgba(139,92,246,0.15)', border: '1px solid rgba(139,92,246,0.3)',
                  borderRadius: '10px', color: '#c4b5fd', fontSize: '13px', fontWeight: 600,
                  cursor: 'pointer', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '6px',
                }}>
                ⧉ Copiar todos los datos de Pago Móvil
              </button>
            )}
            {!config?.pago_movil_banco && !config?.pago_movil_telefono && (
              <p style={{ color: '#666', fontSize: '13px', textAlign: 'center', padding: '8px 0' }}>
                Datos de pago móvil no configurados. Contacta al administrador.
              </p>
            )}
          </div>
        )}

        {metodo === 'efectivo' && (
          <div style={{ background: 'rgba(16,185,129,0.07)', border: '1px solid rgba(16,185,129,0.2)', borderRadius: '14px', padding: '14px', marginBottom: '16px' }}>
            <p style={{ color: '#6ee7b7', fontSize: '12px', fontWeight: 700, marginBottom: '10px', letterSpacing: '0.05em' }}>💵 PAGO EN EFECTIVO ($ DIVISAS)</p>
            <p style={{ color: '#aaa', fontSize: '12.5px', marginBottom: '12px', lineHeight: 1.4 }}>
              Entrega el monto en efectivo a la administración del edificio:
            </p>
            {loadingJunta ? (
              <p style={{ color: '#555', fontSize: '13px', textAlign: 'center' }}>Cargando contactos...</p>
            ) : adminContacts.length > 0 ? (
              adminContacts.map(m => (
                <div key={m.id} style={{ background: 'rgba(255,255,255,0.04)', borderRadius: '10px', padding: '12px', marginBottom: '8px' }}>
                  <p style={{ color: '#fff', fontSize: '14px', fontWeight: 700, marginBottom: '2px' }}>{m.nombre}</p>
                  <p style={{ color: '#34d399', fontSize: '12px', marginBottom: '6px', fontWeight: 600 }}>{m.cargo}</p>
                  {m.telefono && <DataRow label="Teléfono" value={m.telefono} />}
                  {m.email && <DataRow label="Email" value={m.email} />}
                </div>
              ))
            ) : (
              <p style={{ color: '#888', fontSize: '13px', textAlign: 'center' }}>
                Coordina la entrega con la junta de condominio o administración.
              </p>
            )}
          </div>
        )}

        {metodo === 'zelle' && (
          <div style={{ background: 'rgba(109,40,217,0.07)', border: '1px solid rgba(109,40,217,0.2)', borderRadius: '14px', padding: '14px', marginBottom: '16px' }}>
            <p style={{ color: '#c4b5fd', fontSize: '12px', fontWeight: 700, marginBottom: '12px', letterSpacing: '0.05em' }}>🟣 PAGO VÍA ZELLE ($ USD)</p>
            {config?.zelle_email ? (
              <DataRow label="Email Zelle" value={config.zelle_email} />
            ) : (
              <p style={{ color: '#666', fontSize: '13px', textAlign: 'center', padding: '8px 0' }}>
                Email de Zelle no configurado en la administración.
              </p>
            )}
          </div>
        )}

        {/* Monto exacto según el método (USD para Zelle/Efectivo, Bs para Transferencia/Pago Móvil) */}
        {metodo && (
          <div style={{ background: 'rgba(249,115,22,0.07)', border: '1px solid rgba(249,115,22,0.2)', borderRadius: '12px', padding: '12px 14px', marginBottom: '18px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
              <div>
                <p style={{ color: '#888', fontSize: '11px', marginBottom: '3px' }}>
                  {esDivisa ? 'Monto a pagar en Divisas ($ USD)' : `Monto a pagar en Bolívares (Tasa: Bs. ${tasaBcv.toFixed(2)})`}
                </p>
                <p style={{ color: esDivisa ? '#60a5fa' : 'var(--color-accent, #f97316)', fontSize: '20px', fontWeight: 800 }}>
                  {esDivisa ? `$${montoFinalUsd.toFixed(2)} USD` : `Bs. ${montoFinalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                </p>
                <p style={{ color: '#777', fontSize: '11px', margin: '2px 0 0' }}>
                  {esDivisa ? `≈ Bs. ${montoFinalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `≈ $${montoFinalUsd.toFixed(2)} USD`}
                </p>
              </div>
              <CopyButton
                value={esDivisa ? montoFinalUsd.toFixed(2) : montoFinalBs.toFixed(2)}
                label="monto"
              />
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: '10px' }}>
          <button style={btnSecondary} onClick={() => setStep('resumen')}>← Atrás</button>
          <button className="btn-premium ripple-container"
            style={{ ...btnPrimary, opacity: metodo ? 1 : 0.5, cursor: metodo ? 'pointer' : 'not-allowed' }}
            disabled={!metodo}
            onClick={e => {
              if (!metodo) return
              createRipple(e)
              if (metodo === 'zelle') setBanco('Zelle')
              else if (metodo === 'efectivo') {
                setBanco('Efectivo USD')
                setReferencia('EFECTIVO-USD')
              } else {
                setBanco('')
                setReferencia('')
              }
              setStep('comprobante')
            }}>
            Avanzar →
          </button>
        </div>
      </>
    )
  }

  // ─────────────────────────────────────────────────────────────────
  // PASO 4: DATOS DEL COMPROBANTE
  // ─────────────────────────────────────────────────────────────────
  if (step === 'comprobante') {
    const isEfectivo = metodo === 'efectivo'
    const isZelle = metodo === 'zelle'
    const isFormValid = isEfectivo ? true : Boolean(banco && referencia)

    return modalContent(
      <>
        <p style={{ color: '#fff', fontSize: '19px', fontWeight: 700, marginBottom: '2px', paddingRight: '40px' }}>Datos del Comprobante</p>
        <p style={{ color: '#666', fontSize: '13px', marginBottom: '18px' }}>Completa la información de tu pago.</p>
        <StepIndicator current={3} total={4} />

        {/* Resumen del monto a reportar */}
        <div style={{
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid #2a2a2a',
          borderRadius: '12px',
          padding: '10px 14px',
          marginBottom: '16px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center'
        }}>
          <div>
            <p style={{ color: '#888', fontSize: '11px', margin: 0 }}>Método: <strong style={{ color: '#fff' }}>{metodo?.toUpperCase()}</strong></p>
            <p style={{ color: '#fff', fontSize: '14px', fontWeight: 700, margin: '2px 0 0' }}>
              {isZelle || isEfectivo
                ? `$${montoFinalUsd.toFixed(2)} USD (≈ Bs. ${montoFinalBs.toLocaleString('es-VE')})`
                : `Bs. ${montoFinalBs.toLocaleString('es-VE')} (≈ $${montoFinalUsd.toFixed(2)} USD)`}
            </p>
          </div>
          <span style={{ fontSize: '20px' }}>
            {metodo === 'transferencia' ? '🏦' : metodo === 'pago_movil' ? '📱' : metodo === 'efectivo' ? '💵' : '🟣'}
          </span>
        </div>

        <form onSubmit={handleSubmit}>
          {error && <div style={errorBox}>{error}</div>}

          <div>
            <label style={labelStyle}>Banco de Origen / Canal</label>
            {isZelle ? (
              <select style={selectStyle} value={banco} onChange={e => setBanco(e.target.value)} required onFocus={focusBorder as any} onBlur={blurBorder as any}>
                <option value="">Seleccionar banco o canal USD...</option>
                {BANCOS_USD.map(b => <option key={b} value={b}>{b}</option>)}
              </select>
            ) : isEfectivo ? (
              <input
                style={inputStyle}
                value={banco || 'Efectivo USD'}
                onChange={e => setBanco(e.target.value)}
                placeholder="Efectivo en mano"
              />
            ) : (
              <select style={selectStyle} value={banco} onChange={e => setBanco(e.target.value)} required onFocus={focusBorder as any} onBlur={blurBorder as any}>
                <option value="">Seleccionar banco...</option>
                {BANCOS_VE.map(b => <option key={b} value={b}>{b}</option>)}
              </select>
            )}
          </div>

          <div>
            <label style={labelStyle}>
              {isEfectivo ? 'Referencia / Persona que recibió (Opcional)' : isZelle ? 'Titular de cuenta Zelle / Confirmación' : 'Número de Referencia'}
            </label>
            <input
              type="text"
              style={inputStyle}
              value={referencia}
              onChange={e => setReferencia(e.target.value)}
              placeholder={isEfectivo ? 'EFECTIVO-USD' : isZelle ? 'Titular o código de confirmación' : 'Últimos dígitos de la referencia'}
              required={!isEfectivo}
              onFocus={focusBorder}
              onBlur={blurBorder}
            />
          </div>

          <div style={{ marginBottom: '20px' }}>
            <label style={labelStyle}>
              Comprobante de Pago {isEfectivo ? '(Opcional: recibo firmado)' : '(Captura o Foto)'}
            </label>
            <input
              type="file"
              ref={fileRef}
              accept="image/*,.pdf"
              onChange={handleFile}
              style={{ display: 'none' }}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              style={{
                width: '100%',
                padding: '14px',
                borderRadius: '10px',
                border: '1px dashed #333',
                background: preview ? 'rgba(16,185,129,0.06)' : 'rgba(255,255,255,0.02)',
                color: preview ? '#34d399' : '#aaa',
                cursor: 'pointer',
                fontSize: '13px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px'
              }}
            >
              <span>{preview ? '✓ Comprobante cargado (Cambiar)' : '📎 Adjuntar Comprobante'}</span>
            </button>

            {optimizando && (
              <p style={{ color: '#888', fontSize: '11px', textAlign: 'center', margin: '6px 0 0' }}>
                Optimizando imagen...
              </p>
            )}

            {preview && (
              <div style={{ marginTop: '10px', textAlign: 'center' }}>
                <img
                  src={preview}
                  alt="Vista previa comprobante"
                  style={{ maxHeight: '120px', maxWidth: '100%', borderRadius: '8px', border: '1px solid #333' }}
                />
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: '10px' }}>
            <button type="button" style={btnSecondary} onClick={() => setStep('metodo')} disabled={loading}>
              ← Atrás
            </button>
            <button
              ref={submitBtnRef}
              type="submit"
              disabled={loading || !isFormValid}
              className="btn-premium ripple-container"
              style={{ ...btnPrimary, opacity: isFormValid && !loading ? 1 : 0.5, cursor: isFormValid && !loading ? 'pointer' : 'not-allowed' }}
              onClick={createRipple}
            >
              {loading ? 'Enviando Reporte...' : 'Enviar Reporte de Pago 🚀'}
            </button>
          </div>
        </form>
      </>
    )
  }

  return null
}

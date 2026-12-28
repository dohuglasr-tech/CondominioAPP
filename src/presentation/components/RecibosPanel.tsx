import { useEffect, useState, useCallback, useMemo } from 'react'
import { useAuth } from '../../application/contexts/AuthContext'
import { supabase } from '../../data/supabase'
import { logger } from '../../utils/logger'
import { appCache } from '../../data/cacheService'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ReportarPagoModal } from './ReportarPagoModal'
import {
  generarPDFRecibo,
  ReciboAptoData,
  ReciboGastoData,
  ReciboCargoData,
  ReciboConfigData,
  ReciboPagoInfo,
} from '../../utils/reciboPdfGenerator'
import { formatAlicuotaPct } from '../../utils/alicuota'
import { getTasaBcvNumerica } from '../../utils/tasaBcvHelper'
import {
  generarMensajeCobroRecibo,
  generarMensajeReciboPagado,
  abrirWhatsApp,
} from '../../utils/whatsappHelper'
import { obtenerSaldoAFavorApartamento } from '../../data/saldoFavorService'
import { esReciboIndexado } from '../../utils/indexacionHelper'

interface Props {
  onClose?: () => void
}

interface ReciboGenerado {
  id: string
  apartamento_id: string
  mes_facturado: string
  tasa_bcv: number
  total_gastos_usd: number
  alicuota: number
  subtotal_usd: number
  fondo_reserva_pct: number
  fondo_reserva_usd: number
  cargos_extra_usd: number
  total_usd: number
  total_bs: number
  estado: 'pendiente' | 'pagado'
  data_json: {
    gastos?: Array<{ descripcion: string; monto_usd: number; monto_bs: number; categoria?: string; es_informativo?: boolean }>
    cargos_especiales?: Array<{ tipo: string; descripcion: string; monto_usd: number; monto_bs?: number }>
    fondo_reserva_pct?: number
    notas_residentes?: string
    es_recibo_deuda_atrasada?: boolean
    titulo_recibo?: string
    pago_info?: {
      referencia?: string
      metodo_pago?: string
      banco_origen?: string
      banco?: string
      fecha_pago?: string
      monto_usd?: number
      monto_bs?: number
      notas?: string
    }
    [key: string]: any
  } | null
  emitido_at: string
}

interface PagoReportado {
  id: string
  apartamento_id: string
  monto_usd: number
  monto_bs: number
  tasa_bcv?: number
  metodo?: string
  metodo_pago?: string
  referencia: string
  banco_origen?: string
  banco_destino?: string
  fecha_pago: string
  comprobante_url?: string
  estado: 'pendiente' | 'aprobado' | 'rechazado'
  notas_admin?: string
  created_at: string
}

interface ConfigEdificio {
  nombre_edificio: string
  rif: string | null
  direccion: string | null
  email_contacto: string | null
  banco: string | null
  cuenta_bancaria: string | null
  titular_cuenta: string | null
  tasa_bcv_actual: number
  color_primario?: string | null
  fecha_inicio_gestion?: string | null
  fecha_fin_administracion_anterior?: string | null
}

const MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
]

function parseMesFacturado(mesStr: string): { mesLabel: string; anio: number } {
  if (!mesStr) return { mesLabel: 'Mes Actual', anio: new Date().getFullYear() }
  const clean = mesStr.substring(0, 7)
  const [anioStr, mesNumStr] = clean.split('-')
  const anio = parseInt(anioStr) || new Date().getFullYear()
  const mesIndex = (parseInt(mesNumStr) || 1) - 1
  return { mesLabel: MESES[mesIndex] || 'Mes', anio }
}

function fmtBs(n: number): string {
  return (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function fmtUsd(n: number): string {
  return (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function formatFecha(iso: string): string {
  try {
    const d = new Date(iso)
    if (isNaN(d.getTime())) return iso
    return d.toLocaleDateString('es-VE', { day: '2-digit', month: 'short', year: 'numeric' })
  } catch {
    return iso
  }
}

export function RecibosPanel({ onClose }: Props) {
  const { perfil, config: authConfig } = useAuth()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()

  const p = perfil as any
  const apartamentoId = perfil?.apartamento_id ?? ''
  const aptoNumero = p?.apartamento?.numero || p?.apartamentos?.numero || perfil?.apartamento_id || ''
  const propietarioNombre = perfil?.nombre_completo || p?.nombre || 'Propietario Residente'

  const [activeTab, setActiveTab] = useState<'recibos' | 'pagos'>('recibos')
  const [recibos, setRecibos] = useState<ReciboGenerado[]>([])
  const [pagos, setPagos] = useState<PagoReportado[]>([])
  const [deudaMoraManual, setDeudaMoraManual] = useState<any | null>(null)
  const [config, setConfig] = useState<ConfigEdificio | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [expandedReciboId, setExpandedReciboId] = useState<string | null>(null)
  const [selectedPago, setSelectedPago] = useState<PagoReportado | null>(null)
  const [reportarModalOpen, setReportarModalOpen] = useState(false)
  const [descargandoId, setDescargandoId] = useState<string | null>(null)
  const [saldoAFavor, setSaldoAFavor] = useState<number>(0)
  const [saldoAFavorBs, setSaldoAFavorBs] = useState<number>(0)
  const [filtroAnio, setFiltroAnio] = useState<string>('todos')
  const [filtroMes, setFiltroMes] = useState<string>('todos')

  const paramFiltro = searchParams.get('filtro')
  const [filtroEstado, setFiltroEstado] = useState<'todos' | 'pendientes' | 'pagados'>(
    paramFiltro === 'pendientes' || paramFiltro === 'mora' ? 'pendientes' : 'todos'
  )

  useEffect(() => {
    if (paramFiltro === 'pendientes' || paramFiltro === 'mora') {
      setFiltroEstado('pendientes')
    }
  }, [paramFiltro])

  const aniosDisponibles = useMemo(() => {
    const set = new Set<string>()
    recibos.forEach(r => {
      const y = (r.mes_facturado || '').substring(0, 4)
      if (y) set.add(y)
    })
    return Array.from(set).sort((a, b) => b.localeCompare(a))
  }, [recibos])

  const conteoPendientes = useMemo(() => recibos.filter(r => r.estado === 'pendiente').length + (deudaMoraManual ? 1 : 0), [recibos, deudaMoraManual])
  const conteoPagados = useMemo(() => recibos.filter(r => r.estado === 'pagado').length, [recibos])

  const recibosFiltrados = useMemo(() => {
    return recibos.filter(r => {
      if (filtroEstado === 'pendientes' && r.estado !== 'pendiente') return false
      if (filtroEstado === 'pagados' && r.estado !== 'pagado') return false
      const y = (r.mes_facturado || '').substring(0, 4)
      const m = (r.mes_facturado || '').substring(5, 7)
      if (filtroAnio !== 'todos' && y !== filtroAnio) return false
      if (filtroMes !== 'todos' && m !== filtroMes) return false
      return true
    })
  }, [recibos, filtroAnio, filtroMes, filtroEstado])

  // ── Cargar información completa del residente con Caché ──────────────────────────────
  const cargarDatos = useCallback(async (forceRefresh = false) => {
    if (!apartamentoId) {
      setLoading(false)
      return
    }

    try {
      setError(null)
      const [recibosData, pagosData, configRes, moraRes] = await Promise.all([
        appCache.fetch(
          `residente_recibos_${apartamentoId}`,
          async () => {
            const { data, error } = await supabase
              .from('recibos_generados')
              .select('id, apartamento_id, mes_facturado, tasa_bcv, total_gastos_usd, alicuota, subtotal_usd, fondo_reserva_pct, fondo_reserva_usd, cargos_extra_usd, total_usd, total_bs, estado, es_indexado, data_json, emitido_at')
              .eq('apartamento_id', apartamentoId)
              .order('mes_facturado', { ascending: false })
            if (error) console.warn('[RecibosPanel] Error recibos:', error.message)
            return (data || []) as ReciboGenerado[]
          },
          { ttlMs: 3 * 60 * 1000, tags: ['recibos', `recibo_${apartamentoId}`], forceRefresh }
        ),
        appCache.fetch(
          `residente_pagos_${apartamentoId}`,
          async () => {
            const { data, error } = await supabase
              .from('pagos_reportados')
              .select('id, apartamento_id, monto_usd, monto_bs, metodo, referencia, fecha_pago, comprobante_url, estado, notas_admin, created_at')
              .eq('apartamento_id', apartamentoId)
              .order('created_at', { ascending: false })
            if (error) console.warn('[RecibosPanel] Error pagos:', error.message)
            return (data || []) as PagoReportado[]
          },
          { ttlMs: 3 * 60 * 1000, tags: ['pagos', `pago_${apartamentoId}`], forceRefresh }
        ),
        supabase
          .from('configuracion_edificio')
          .select('id, nombre_edificio, rif, direccion, email_contacto, banco, cedula_cuenta, tipo_cuenta, cuenta_bancaria, titular_cuenta, pago_movil_banco, pago_movil_cedula, pago_movil_telefono, zelle_email, tasa_bcv_actual, color_primario, fecha_inicio_gestion, fecha_fin_administracion_anterior')
          .maybeSingle(),
        supabase
          .from('deudas_mora')
          .select('id, apartamento_id, meses_deuda, monto_usd, monto_bs, moneda_principal, tasa_riesgo, accion_legal, estado, conceptos_detalle, observaciones, fecha_corte, created_at, updated_at')
          .eq('apartamento_id', apartamentoId)
          .maybeSingle(),
      ])

      setRecibos(recibosData)
      setPagos(pagosData)
      const manualMora = moraRes.data && (
        moraRes.data.estado === 'activo' ||
        ((Number(moraRes.data.monto_bs) || 0) > 0.05 || (Number(moraRes.data.monto_usd) || 0) > 0.05)
      ) && moraRes.data.estado !== 'solventado' ? moraRes.data : null
      setDeudaMoraManual(manualMora)
      if (configRes.data) {
        setConfig(configRes.data)
      } else if (authConfig) {
        setConfig(authConfig as any)
      }

      // Calcular saldo a favor disponible del apartamento
      const tasaActual = getTasaBcvNumerica(configRes.data?.tasa_bcv_actual, authConfig?.tasa_bcv_actual)
      const sRes = await obtenerSaldoAFavorApartamento(apartamentoId, tasaActual)
      setSaldoAFavor(sRes.saldo_a_favor_usd)
      setSaldoAFavorBs(sRes.saldo_a_favor_bs)
    } catch (e: any) {
      setError(e.message || 'Error cargando datos de recibos')
    } finally {
      setLoading(false)
    }
  }, [apartamentoId, authConfig])

  useEffect(() => {
    cargarDatos()

    if (!apartamentoId) return

    // ── Suscripción Realtime triple (recibos_generados, pagos_reportados y deudas_mora) ──
    const channelId = `residente_recibos_${apartamentoId}_${Math.random().toString(36).slice(2, 7)}`
    const channel = supabase
      .channel(channelId)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'recibos_generados', filter: `apartamento_id=eq.${apartamentoId}` },
        () => {
          appCache.invalidateTags(['recibos', 'saldos', `recibo_${apartamentoId}`])
          cargarDatos(true)
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'pagos_reportados', filter: `apartamento_id=eq.${apartamentoId}` },
        () => {
          appCache.invalidateTags(['pagos', 'saldos', `pago_${apartamentoId}`])
          cargarDatos(true)
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'deudas_mora', filter: `apartamento_id=eq.${apartamentoId}` },
        () => {
          appCache.invalidateTags(['mora', 'saldos'])
          cargarDatos(true)
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  }, [apartamentoId, cargarDatos])

  // ── Generar y descargar el PDF oficial ─────────────────────────────────────
  // Es exactamente el mismo formato visual y contable que previsualiza el condominio.
  // Si está pagado y aprobado, se le estampa la certificación de solvencia y el talón validado.
  const handleDescargarPDF = async (recibo: ReciboGenerado) => {
    setDescargandoId(recibo.id)
    try {
      const { mesLabel, anio } = parseMesFacturado(recibo.mes_facturado)

      const aptoData: ReciboAptoData = {
        id: apartamentoId,
        numero: aptoNumero || 'S/N',
        alicuota: recibo.alicuota || (p?.apartamento?.alicuota) || 0.0159,
        propietario_nombre: propietarioNombre,
      }

      const gastos: ReciboGastoData[] = (recibo.data_json?.gastos || []).map(g => ({
        descripcion: g.descripcion,
        monto_usd: Number(g.monto_usd) || 0,
        monto_bs: Number(g.monto_bs) || 0,
        categoria: g.categoria,
        es_informativo: Boolean(g.es_informativo),
      }))

      const cargos: ReciboCargoData[] = (recibo.data_json?.cargos_especiales || []).map(c => ({
        tipo: c.tipo,
        descripcion: c.descripcion,
        monto_usd: Number(c.monto_usd) || 0,
        monto_bs: Number(c.monto_bs) || 0,
      }))

      const configData: ReciboConfigData = {
        nombre_edificio: config?.nombre_edificio || 'CONDOMINIO DOMUS',
        rif: config?.rif || 'J-00000000-0',
        direccion: config?.direccion || 'Dirección registrada del edificio',
        email_contacto: config?.email_contacto || 'administracion@domus.ve',
        banco: config?.banco,
        cuenta_bancaria: config?.cuenta_bancaria,
        titular_cuenta: config?.titular_cuenta,
        tasa_bcv_actual: getTasaBcvNumerica(recibo.tasa_bcv, config?.tasa_bcv_actual, recibo.total_usd > 0 ? parseFloat((recibo.total_bs / recibo.total_usd).toFixed(4)) : null),
      }

      // Si está pagado o hay un pago aprobado para este apartamento
      const esHistorico = !esReciboIndexado(recibo, config?.fecha_inicio_gestion)
      const esDeudaAtrasada = Boolean(recibo.data_json?.es_recibo_deuda_atrasada)

      const pagoAprobado = pagos.find(p => p.estado === 'aprobado')
      const estaPagado = recibo.estado === 'pagado'

      const pagoInfo: ReciboPagoInfo | undefined = estaPagado
        ? {
          estado: 'pagado',
          fecha_pago: pagoAprobado?.fecha_pago || recibo.data_json?.pago_info?.fecha_pago || pagoAprobado?.created_at || (esHistorico ? recibo.mes_facturado : undefined),
          banco: pagoAprobado?.banco_origen || recibo.data_json?.pago_info?.banco || config?.banco || (esHistorico ? 'Administración Anterior' : 'Bicentenario'),
          referencia: pagoAprobado?.referencia || recibo.data_json?.pago_info?.referencia || (esDeudaAtrasada ? 'PAGO DEUDA ATRASADA' : esHistorico ? 'REGISTRO HISTÓRICO' : 'VALIDADO'),
          monto_bs: pagoAprobado?.monto_bs || recibo.data_json?.pago_info?.monto_bs || recibo.total_bs,
          monto_usd: pagoAprobado?.monto_usd || recibo.data_json?.pago_info?.monto_usd || recibo.total_usd,
        }
        : undefined

      const docTitulo = esDeudaAtrasada ? (recibo.data_json?.titulo_recibo || 'RECIBO DE PAGO DE DEUDA ATRASADA') : undefined

      const doc = await generarPDFRecibo(
        aptoData,
        gastos,
        cargos,
        configData,
        recibo.fondo_reserva_pct || 10,
        mesLabel,
        anio,
        recibo.data_json?.notas_residentes,
        pagoInfo,
        docTitulo,
        recibo.data_json?.donaciones_espacios_comunes
      )

      const nombreArchivo = esDeudaAtrasada
        ? `Recibo_Pago_Deuda_Atrasada_Apto${aptoNumero}.pdf`
        : `Recibo_Apto${aptoNumero}_${mesLabel}${anio}.pdf`

      doc.save(nombreArchivo)
    } catch (err) {
      console.error('[RecibosPanel] Error al generar PDF:', err)
      alert('Hubo un error al compilar el PDF del recibo.')
    } finally {
      setDescargandoId(null)
    }
  }

  // ── Compartir Recibo o Constancia por WhatsApp ─────────────────────────────
  const handleCompartirWhatsApp = (recibo: ReciboGenerado) => {
    const { mesLabel, anio } = parseMesFacturado(recibo.mes_facturado)
    const estaPagado = recibo.estado === 'pagado' || pagos.some(p => p.estado === 'aprobado')

    if (estaPagado) {
      const msg = generarMensajeReciboPagado({
        edificioNombre: config?.nombre_edificio || authConfig?.nombre_edificio,
        apartamentoNumero: aptoNumero,
        propietarioNombre,
        mesLabel,
        anio,
        totalUsd: recibo.total_usd,
        totalBs: recibo.total_bs,
      })
      abrirWhatsApp({ mensaje: msg })
    } else {
      const msg = generarMensajeCobroRecibo({
        edificioNombre: config?.nombre_edificio || authConfig?.nombre_edificio,
        apartamentoNumero: aptoNumero,
        propietarioNombre,
        mesLabel,
        anio,
        totalUsd: recibo.total_usd,
        totalBs: recibo.total_bs,
        tasaBcv: getTasaBcvNumerica(recibo.tasa_bcv, config?.tasa_bcv_actual, authConfig?.tasa_bcv_actual, recibo.total_usd > 0 ? parseFloat((recibo.total_bs / recibo.total_usd).toFixed(4)) : null),
        alicuotaPct: formatAlicuotaPct(recibo.alicuota),
        bancoNombre: config?.banco || authConfig?.banco || 'Banco por configurar',
        cuentaNumero: config?.cuenta_bancaria || authConfig?.cuenta_bancaria || 'Cuenta por configurar',
        titularNombre: config?.titular_cuenta || authConfig?.titular_cuenta || 'Titular por configurar',
        cedulaRif: config?.rif || authConfig?.rif || 'RIF/Cédula por configurar',
      })
      abrirWhatsApp({ mensaje: msg })
    }
  }

  // Comprobar si hay pagos pendientes en revisión
  const pagoEnRevision = pagos.find(p => p.estado === 'pendiente')

  return (
    <div style={{
      width: '100%',
      minHeight: '100%',
      backgroundColor: '#090a0d',
      padding: '24px 16px 80px',
      maxWidth: '1000px',
      margin: '0 auto',
      fontFamily: "'Inter', sans-serif",
      boxSizing: 'border-box'
    }}>
      {/* ── HEADER SUPERIOR ──────────────────────────────────────────────── */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: '20px',
        paddingBottom: '16px',
        borderBottom: '1px solid rgba(255, 255, 255, 0.08)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <button
            onClick={() => {
              if (onClose && typeof onClose === 'function') {
                try { onClose() } catch (err) { logger.debug('RecibosPanel', 'Fallback cerrando panel', err) }
              }
              navigate('/')
            }}
            title="Volver al Panel Principal"
            aria-label="Volver"
            style={{
              background: 'rgba(255, 255, 255, 0.06)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              color: '#cbd5e1',
              width: '36px', height: '36px',
              borderRadius: '10px',
              cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: '18px',
              transition: 'background 0.2s'
            }}
          >
            ←
          </button>
          <div>
            <h1 style={{ color: '#fff', fontSize: '20px', fontWeight: 800, margin: 0, letterSpacing: '0.2px' }}>
              Mis Recibos y Pagos
            </h1>
            <p style={{ color: '#94a3b8', fontSize: '12px', margin: '3px 0 0' }}>
              Apartamento {aptoNumero || '—'} · {propietarioNombre}
            </p>
          </div>
        </div>

        <button
          onClick={() => setReportarModalOpen(true)}
          style={{
            background: 'var(--color-brand-gradient, linear-gradient(135deg, var(--color-accent, #f97316) 0%, var(--color-accent-hover, #ea580c) 100%))',
            color: '#fff',
            border: 'none',
            borderRadius: '10px',
            padding: '9px 16px',
            fontSize: '13px',
            fontWeight: 800,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            boxShadow: 'var(--color-brand-shadow, 0 4px 14px rgba(234, 88, 12, 0.4))'
          }}
        >
          <span>💳</span>
          <span>Reportar Pago</span>
        </button>
      </div>

      {/* ── SELECTOR DE PESTAÑAS (SEGMENTED CONTROL) ─────────────────────── */}
      <div style={{
        display: 'flex',
        background: 'rgba(255, 255, 255, 0.04)',
        padding: '4px',
        borderRadius: '12px',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        marginBottom: '20px'
      }}>
        <button
          onClick={() => setActiveTab('recibos')}
          style={{
            flex: 1,
            padding: '10px',
            borderRadius: '9px',
            border: 'none',
            cursor: 'pointer',
            fontSize: '13px',
            fontWeight: 700,
            transition: 'all 0.2s',
            background: activeTab === 'recibos' ? 'var(--color-brand-gradient, #f97316)' : 'transparent',
            color: activeTab === 'recibos' ? '#fff' : '#94a3b8',
            boxShadow: activeTab === 'recibos' ? 'var(--color-brand-shadow, 0 2px 8px var(--color-accent-glow))' : 'none'
          }}
        >
          📄 Recibos de Condominio ({recibos.length})
        </button>
        <button
          onClick={() => setActiveTab('pagos')}
          style={{
            flex: 1,
            padding: '10px',
            borderRadius: '9px',
            border: 'none',
            cursor: 'pointer',
            fontSize: '13px',
            fontWeight: 700,
            transition: 'all 0.2s',
            background: activeTab === 'pagos' ? 'var(--color-brand-gradient, #f97316)' : 'transparent',
            color: activeTab === 'pagos' ? '#fff' : '#94a3b8',
            boxShadow: activeTab === 'pagos' ? 'var(--color-brand-shadow, 0 2px 8px var(--color-accent-glow))' : 'none'
          }}
        >
          💳 Historial de Pagos ({pagos.length})
        </button>
      </div>

      {/* ── CONTENIDO PRINCIPAL ──────────────────────────────────────────── */}
      {loading ? (
        <div style={{ textAlign: 'center', padding: '60px 20px', color: '#94a3b8' }}>
          <div style={{
            width: '32px', height: '32px', border: '3px solid var(--color-accent-light, rgba(249, 115, 22, 0.2))',
            borderTopColor: 'var(--color-accent, #f97316)', borderRadius: '50%', animation: 'spin 0.8s linear infinite',
            margin: '0 auto 16px'
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <p style={{ fontSize: '13px', margin: 0 }}>Cargando información oficial...</p>
        </div>
      ) : error ? (
        <div style={{
          background: 'rgba(239, 68, 68, 0.1)',
          border: '1px solid rgba(239, 68, 68, 0.25)',
          borderRadius: '14px',
          padding: '24px',
          textAlign: 'center',
          color: '#f87171'
        }}>
          <p style={{ fontSize: '30px', margin: '0 0 10px' }}>⚠️</p>
          <p style={{ fontSize: '14px', margin: 0 }}>{error}</p>
        </div>
      ) : activeTab === 'recibos' ? (
        /* ── PESTAÑA 1: RECIBOS DE CONDOMINIO ────────────────────────────── */
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {/* Saldo a Favor / Crédito del Apartamento */}
          {(saldoAFavor > 0 || saldoAFavorBs > 0) && (
            <div style={{
              backgroundColor: 'rgba(34, 197, 94, 0.1)',
              border: '1px solid rgba(34, 197, 94, 0.3)',
              borderRadius: '16px',
              padding: '16px 20px',
              marginBottom: '10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '14px',
              boxShadow: '0 4px 16px rgba(0, 0, 0, 0.3)'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: '1 1 220px', minWidth: 0 }}>
                <div style={{
                  width: '40px', height: '40px', borderRadius: '12px',
                  backgroundColor: 'rgba(34, 197, 94, 0.2)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: '20px', color: '#4ade80', flexShrink: 0
                }}>
                  💚
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: '#4ade80', fontSize: '13px', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.4px' }}>
                    Saldo a Favor Disponible
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '12px', marginTop: '2px' }}>
                    Tienes crédito acumulado en tu cuenta. Se deduce automáticamente al cancelar tu recibo.
                  </div>
                </div>
              </div>
              <div style={{ textAlign: 'right', flexShrink: 0 }}>
                <div style={{ color: '#4ade80', fontSize: '18px', fontWeight: 900 }}>
                  {saldoAFavor >= 1 ? `+$${fmtUsd(saldoAFavor)} USD` : `+Bs. ${fmtBs(saldoAFavorBs)}`}
                </div>
                <div style={{ color: '#86efac', fontSize: '11px', fontWeight: 600 }}>
                  {saldoAFavor >= 1 ? `≈ Bs. ${fmtBs(saldoAFavorBs)}` : `≈ $${fmtUsd(saldoAFavor > 0 ? saldoAFavor : saldoAFavorBs / getTasaBcvNumerica(config?.tasa_bcv_actual))} USD`}
                </div>
              </div>
            </div>
          )}

          {recibos.length === 0 ? (
            <div style={{
              background: 'rgba(255, 255, 255, 0.02)',
              border: '1px solid rgba(255, 255, 255, 0.06)',
              borderRadius: '16px',
              padding: '48px 24px',
              textAlign: 'center'
            }}>
              <span style={{ fontSize: '42px', display: 'block', marginBottom: '14px' }}>📭</span>
              <h3 style={{ color: '#fff', fontSize: '16px', fontWeight: 700, margin: '0 0 6px' }}>
                No hay recibos emitidos aún
              </h3>
              <p style={{ color: '#94a3b8', fontSize: '13px', margin: 0, maxWidth: '400px', marginInline: 'auto' }}>
                La administración del condominio aún no ha emitido el recibo para tu apartamento. En cuanto se emita, lo verás reflejado aquí con su desglose exacto.
              </p>
            </div>
          ) : (
            <>

              {/* Selector de Estado: Por Pagar (Mora) / Todos / Pagados */}
              <div style={{
                display: 'flex',
                gap: '8px',
                marginBottom: '14px',
                flexWrap: 'wrap'
              }}>
                <button
                  onClick={() => setFiltroEstado('pendientes')}
                  style={{
                    background: filtroEstado === 'pendientes'
                      ? 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)'
                      : 'rgba(239, 68, 68, 0.1)',
                    color: filtroEstado === 'pendientes' ? '#fff' : '#f87171',
                    border: filtroEstado === 'pendientes' ? 'none' : '1px solid rgba(239, 68, 68, 0.3)',
                    padding: '8px 16px',
                    borderRadius: '10px',
                    fontSize: '12px',
                    fontWeight: 800,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    boxShadow: filtroEstado === 'pendientes' ? '0 2px 12px rgba(239, 68, 68, 0.4)' : 'none'
                  }}
                >
                  <span>⚠️ Por Pagar / Mora</span>
                  <span style={{
                    background: filtroEstado === 'pendientes' ? 'rgba(0,0,0,0.3)' : 'rgba(239, 68, 68, 0.25)',
                    padding: '2px 8px',
                    borderRadius: '999px',
                    fontSize: '11px',
                    fontWeight: 900
                  }}>
                    {conteoPendientes}
                  </span>
                </button>

                <button
                  onClick={() => setFiltroEstado('todos')}
                  style={{
                    background: filtroEstado === 'todos'
                      ? 'rgba(255, 255, 255, 0.18)'
                      : 'rgba(255, 255, 255, 0.05)',
                    color: filtroEstado === 'todos' ? '#fff' : '#94a3b8',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    padding: '8px 14px',
                    borderRadius: '10px',
                    fontSize: '12px',
                    fontWeight: filtroEstado === 'todos' ? 800 : 600,
                    cursor: 'pointer'
                  }}
                >
                  Todos ({recibos.length + (deudaMoraManual ? 1 : 0)})
                </button>

                <button
                  onClick={() => setFiltroEstado('pagados')}
                  style={{
                    background: filtroEstado === 'pagados'
                      ? 'linear-gradient(135deg, #10b981 0%, #059669 100%)'
                      : 'rgba(16, 185, 129, 0.1)',
                    color: filtroEstado === 'pagados' ? '#fff' : '#34d399',
                    border: filtroEstado === 'pagados' ? 'none' : '1px solid rgba(16, 185, 129, 0.3)',
                    padding: '8px 14px',
                    borderRadius: '10px',
                    fontSize: '12px',
                    fontWeight: filtroEstado === 'pagados' ? 800 : 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <span>✓ Pagados</span>
                  <span style={{
                    background: filtroEstado === 'pagados' ? 'rgba(0,0,0,0.3)' : 'rgba(16, 185, 129, 0.25)',
                    padding: '2px 8px',
                    borderRadius: '999px',
                    fontSize: '11px',
                    fontWeight: 900
                  }}>
                    {conteoPagados}
                  </span>
                </button>
              </div>

              {/* Barra de Filtros por Año y por Mes */}
              <div style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '12px 16px',
                background: 'rgba(255, 255, 255, 0.03)',
                borderRadius: '14px',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                marginBottom: '10px'
              }}>
                {/* Pestañas de Años */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                  <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase', marginRight: '4px' }}>
                    Año:
                  </span>
                  {aniosDisponibles.map(anio => (
                    <button
                      key={anio}
                      onClick={() => setFiltroAnio(anio)}
                      style={{
                        background: filtroAnio === anio
                          ? 'var(--color-brand-gradient, linear-gradient(135deg, #f97316 0%, #ea580c 100%))'
                          : 'rgba(255, 255, 255, 0.06)',
                        color: filtroAnio === anio ? '#fff' : '#cbd5e1',
                        border: 'none',
                        padding: '6px 14px',
                        borderRadius: '8px',
                        fontSize: '12px',
                        fontWeight: filtroAnio === anio ? 800 : 600,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      <span>📅</span>
                      <span>{anio}</span>
                    </button>
                  ))}
                  <button
                    onClick={() => setFiltroAnio('todos')}
                    style={{
                      background: filtroAnio === 'todos' ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.04)',
                      color: filtroAnio === 'todos' ? '#fff' : '#94a3b8',
                      border: 'none',
                      padding: '6px 12px',
                      borderRadius: '8px',
                      fontSize: '12px',
                      fontWeight: filtroAnio === 'todos' ? 700 : 500,
                      cursor: 'pointer'
                    }}
                  >
                    Todos
                  </button>
                </div>

                {/* Selector de Mes */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase' }}>
                    Mes:
                  </span>
                  <select
                    value={filtroMes}
                    onChange={e => setFiltroMes(e.target.value)}
                    style={{
                      background: '#131720',
                      border: '1px solid rgba(255, 255, 255, 0.15)',
                      color: '#fff',
                      padding: '6px 12px',
                      borderRadius: '8px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                  >
                    <option value="todos">Todos los meses</option>
                    <option value="01">Enero</option>
                    <option value="02">Febrero</option>
                    <option value="03">Marzo</option>
                    <option value="04">Abril</option>
                    <option value="05">Mayo</option>
                    <option value="06">Junio</option>
                    <option value="07">Julio</option>
                    <option value="08">Agosto</option>
                    <option value="09">Septiembre</option>
                    <option value="10">Octubre</option>
                    <option value="11">Noviembre</option>
                    <option value="12">Diciembre</option>
                  </select>
                </div>
              </div>

              {/* Si tiene Deuda Atrasada / Mora manual y no está filtrando solo pagados */}
              {deudaMoraManual && filtroEstado !== 'pagados' && (
                <div style={{
                  background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.15) 0%, rgba(185, 28, 28, 0.12) 100%)',
                  border: '1px solid rgba(239, 68, 68, 0.4)',
                  borderLeftWidth: '5px',
                  borderLeftColor: '#ef4444',
                  borderRadius: '16px',
                  padding: '20px',
                  marginBottom: '16px',
                  boxShadow: '0 4px 20px rgba(0, 0, 0, 0.35)'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', marginBottom: '10px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '20px' }}>⚠️</span>
                      <h3 style={{ color: '#fff', fontSize: '16px', fontWeight: 800, margin: 0 }}>
                        Deuda Atrasada Registrada (Mora Pendiente)
                      </h3>
                    </div>
                    <span style={{
                      background: 'rgba(239, 68, 68, 0.25)',
                      color: '#f87171',
                      border: '1px solid rgba(239, 68, 68, 0.4)',
                      padding: '3px 10px',
                      borderRadius: '999px',
                      fontSize: '11px',
                      fontWeight: 800
                    }}>
                      {deudaMoraManual.meses_deuda > 1 ? `${deudaMoraManual.meses_deuda} meses atrasados` : 'Pendiente al Cobro'}
                    </span>
                  </div>
                  <p style={{ color: '#cbd5e1', fontSize: '13px', margin: '0 0 14px', lineHeight: 1.4 }}>
                    {deudaMoraManual.conceptos_detalle || 'Deuda acumulada registrada por la administración'}
                    {deudaMoraManual.observaciones ? ` · ${deudaMoraManual.observaciones}` : ''}
                  </p>
                  <div style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                    gap: '12px',
                    padding: '12px 14px',
                    background: 'rgba(0, 0, 0, 0.25)',
                    borderRadius: '12px'
                  }}>
                    <div>
                      <span style={{ color: '#94a3b8', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                        Monto en Bolívares
                      </span>
                      <div style={{ color: '#38bdf8', fontSize: '18px', fontWeight: 800, marginTop: '2px' }}>
                        Bs. {fmtBs(deudaMoraManual.monto_bs)}
                      </div>
                    </div>
                    {Number(deudaMoraManual.monto_usd) > 0 && (
                      <div>
                        <span style={{ color: '#94a3b8', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                          Monto en Dólares ($)
                        </span>
                        <div style={{ color: '#fff', fontSize: '18px', fontWeight: 800, marginTop: '2px' }}>
                          ${fmtUsd(deudaMoraManual.monto_usd)}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {recibosFiltrados.length === 0 ? (
                <div style={{
                  textAlign: 'center',
                  padding: '40px 20px',
                  background: 'rgba(255, 255, 255, 0.02)',
                  borderRadius: '16px',
                  border: '1px dashed rgba(255, 255, 255, 0.1)',
                  margin: '10px 0'
                }}>
                  <div style={{ fontSize: '32px', marginBottom: '8px' }}>📂</div>
                  <div style={{ color: '#fff', fontSize: '14px', fontWeight: 700 }}>
                    No hay recibos para los filtros seleccionados
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '12px', marginTop: '4px' }}>
                    Prueba cambiando el año o mes en los filtros superiores.
                  </div>
                </div>
              ) : (
                recibosFiltrados.map((recibo) => {
                  const { mesLabel, anio } = parseMesFacturado(recibo.mes_facturado)
                  const esHistorico = !esReciboIndexado(recibo, config?.fecha_inicio_gestion)
                  const esDeudaAtrasada = Boolean(recibo.data_json?.es_recibo_deuda_atrasada)
                  const estaPagado = recibo.estado === 'pagado'
                  const enRevision = !estaPagado && !!pagoEnRevision
                  const isExpanded = expandedReciboId === recibo.id

                  const gastos = recibo.data_json?.gastos || []
                  const cargos = recibo.data_json?.cargos_especiales || []

                  return (
                    <div
                      key={recibo.id}
                      style={{
                        background: 'linear-gradient(180deg, #131720 0%, #0c0f15 100%)',
                        border: estaPagado
                          ? '1px solid rgba(34, 197, 94, 0.35)'
                          : enRevision
                            ? '1px solid rgba(245, 158, 11, 0.35)'
                            : '1px solid var(--border-accent, rgba(249, 115, 22, 0.35))',
                        borderLeftWidth: '5px',
                        borderLeftColor: estaPagado ? '#22c55e' : enRevision ? '#f59e0b' : 'var(--color-accent, #f97316)',
                        borderRadius: '16px',
                        padding: '20px',
                        boxShadow: '0 4px 20px rgba(0, 0, 0, 0.35)',
                        transition: 'border-color 0.2s'
                      }}
                    >
                      {/* Encabezado del Recibo */}
                      <div style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '10px'
                      }}>
                        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '18px', flexShrink: 0 }}>{esDeudaAtrasada ? '📜' : '📄'}</span>
                            <h2 style={{ color: '#fff', fontSize: '17px', fontWeight: 800, margin: 0, overflowWrap: 'break-word' }}>
                              {esDeudaAtrasada ? 'Recibo de Pago de Deuda Atrasada' : `Recibo ${mesLabel} ${anio}`}
                            </h2>
                          </div>
                          <p style={{ color: '#94a3b8', fontSize: '11px', margin: '4px 0 0', overflowWrap: 'break-word' }}>
                            {esDeudaAtrasada ? (
                              <>Validación de deuda histórica liquidada · Conciliado con la administración</>
                            ) : esHistorico ? (
                              <>Emitido el {formatFecha(recibo.emitido_at || recibo.mes_facturado)} · Gastos manuales de administración anterior (Sin anclaje a tasa BCV actual)</>
                            ) : (
                              <>Emitido el {formatFecha(recibo.emitido_at || recibo.mes_facturado)} · Tasa BCV: {fmtBs(getTasaBcvNumerica(recibo.tasa_bcv, config?.tasa_bcv_actual, recibo.total_usd > 0 ? parseFloat((recibo.total_bs / recibo.total_usd).toFixed(4)) : null))} Bs/$</>
                            )}
                          </p>
                        </div>

                        {/* Badge de Estado */}
                        <div>
                          {estaPagado ? (
                            <span style={{
                              display: 'inline-flex', alignItems: 'center', gap: '5px',
                              background: 'rgba(34, 197, 94, 0.15)', color: '#22c55e',
                              border: '1px solid rgba(34, 197, 94, 0.3)',
                              padding: '4px 10px', borderRadius: '999px',
                              fontSize: '11px', fontWeight: 800
                            }}>
                              ✓ Pagado y Solvente {esDeudaAtrasada ? <span style={{ opacity: 0.9, fontSize: '9.5px', marginLeft: '3px' }}>(Deuda Atrasada)</span> : esHistorico ? <span style={{ opacity: 0.8, fontSize: '9.5px', marginLeft: '3px' }}>(Histórico)</span> : null}
                            </span>
                          ) : enRevision ? (
                            <span style={{
                              display: 'inline-flex', alignItems: 'center', gap: '5px',
                              background: 'rgba(245, 158, 11, 0.15)', color: '#fbbf24',
                              border: '1px solid rgba(245, 158, 11, 0.3)',
                              padding: '4px 10px', borderRadius: '999px',
                              fontSize: '11px', fontWeight: 800
                            }}>
                              ⏳ Pago en Revisión
                            </span>
                          ) : (
                            <span style={{
                              display: 'inline-flex', alignItems: 'center', gap: '5px',
                              background: 'rgba(239, 68, 68, 0.15)', color: '#f87171',
                              border: '1px solid rgba(239, 68, 68, 0.3)',
                              padding: '4px 10px', borderRadius: '999px',
                              fontSize: '11px', fontWeight: 800
                            }}>
                              ⚠️ Pendiente de Pago
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Montos y Alícuota */}
                      <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 135px), 1fr))',
                        gap: '12px',
                        margin: '16px 0',
                        padding: '12px 14px',
                        background: 'rgba(255, 255, 255, 0.03)',
                        borderRadius: '12px',
                        border: '1px solid rgba(255, 255, 255, 0.05)'
                      }}>
                        <div style={{ minWidth: 0 }}>
                          <span style={{ color: '#82828e', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                            Total Cuota ($ USD)
                          </span>
                          <div style={{ color: '#fff', fontSize: '18px', fontWeight: 800, marginTop: '2px', overflowWrap: 'anywhere' }}>
                            ${fmtUsd(recibo.total_usd)}
                          </div>
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <span style={{ color: '#82828e', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                            Total Cuota (Bs)
                          </span>
                          <div style={{ color: '#38bdf8', fontSize: '16px', fontWeight: 800, marginTop: '2px', overflowWrap: 'anywhere' }}>
                            Bs. {fmtBs(recibo.total_bs)}
                          </div>
                        </div>
                        <div>
                          <span style={{ color: '#82828e', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                            Alícuota Aplicada
                          </span>
                          <div style={{ color: 'var(--color-accent, #f97316)', fontSize: '14px', fontWeight: 800, marginTop: '2px' }}>
                            {formatAlicuotaPct(recibo.alicuota)}
                          </div>
                        </div>
                        <div>
                          <span style={{ color: '#82828e', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                            Fondo Reserva
                          </span>
                          <div style={{ color: '#cbd5e1', fontSize: '14px', fontWeight: 700, marginTop: '2px' }}>
                            {recibo.fondo_reserva_pct}%
                          </div>
                        </div>
                      </div>

                      {/* Descuento por Donación de Espacios Comunes */}
                      {Number(recibo.data_json?.ahorro_donaciones_usd || 0) > 0 && (
                        <div style={{
                          backgroundColor: 'rgba(34, 197, 94, 0.08)',
                          border: '1px solid rgba(34, 197, 94, 0.3)',
                          borderRadius: '10px',
                          padding: '8px 12px',
                          marginBottom: '14px',
                          fontSize: '12px',
                          color: '#86efac',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '8px'
                        }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span>🎁</span>
                            <strong>Ahorro por uso de espacios comunes:</strong> Descuento aplicado directamente a tu cuota.
                          </span>
                          <span style={{ color: '#4ade80', fontWeight: 800 }}>
                            -${fmtUsd(recibo.data_json?.ahorro_donaciones_usd || 0)} USD (-Bs. {fmtBs(recibo.data_json?.ahorro_donaciones_bs || 0)})
                          </span>
                        </div>
                      )}

                      {/* Abonos parciales recibidos en este recibo */}
                      {!estaPagado && Boolean(recibo.data_json?.abonos?.length) && (
                        <div style={{
                          backgroundColor: 'rgba(56, 189, 248, 0.08)',
                          border: '1px solid rgba(56, 189, 248, 0.3)',
                          borderRadius: '10px',
                          padding: '10px 14px',
                          marginBottom: '14px',
                          fontSize: '12px',
                          color: '#7dd3fc',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '8px'
                        }}>
                          <span>
                            💸 <strong>Abono amortizado:</strong> Bs. {fmtBs((recibo.data_json?.abonos || []).reduce((s: number, a: any) => s + (Number(a.monto_bs) || 0), 0))}
                            {recibo.data_json?.monto_original_usd ? ` (Total inicial: $${fmtUsd(recibo.data_json.monto_original_usd)} USD)` : ''}
                          </span>
                          <span style={{ color: '#38bdf8', fontWeight: 800 }}>
                            Saldo adeudado {esHistorico ? 'fijo' : 'indexado'}: {esHistorico ? `Bs. ${fmtBs(recibo.total_bs)}` : `$${fmtUsd(recibo.total_usd)} USD`}
                          </span>
                        </div>
                      )}

                      {/* Deducción de Saldo a Favor si aplica en recibo pendiente */}
                      {!estaPagado && saldoAFavor > 0 && (
                        <div style={{
                          backgroundColor: 'rgba(34, 197, 94, 0.08)',
                          border: '1px dashed rgba(34, 197, 94, 0.35)',
                          borderRadius: '10px',
                          padding: '10px 14px',
                          marginBottom: '14px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '8px',
                          fontSize: '12px'
                        }}>
                          <span style={{ color: '#86efac' }}>
                            💚 Saldo a favor a aplicar: <strong>-${fmtUsd(Math.min(saldoAFavor, recibo.total_usd))} USD</strong>
                          </span>
                          <span style={{ color: '#4ade80', fontWeight: 800 }}>
                            Monto neto a transferir: ${fmtUsd(Math.max(0, recibo.total_usd - saldoAFavor))} USD
                          </span>
                        </div>
                      )}

                      {/* Detalles de Pago y Validación */}
                      {recibo.data_json?.pago_info && (
                        <div style={{
                          backgroundColor: 'rgba(34, 197, 94, 0.07)',
                          border: '1px solid rgba(34, 197, 94, 0.25)',
                          borderRadius: '12px',
                          padding: '10px 14px',
                          marginBottom: '14px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px'
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 800, color: '#4ade80', textTransform: 'uppercase' }}>
                            <span>🧾</span> Comprobante de Pago Validado
                          </div>
                          <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12px', color: '#e2e8f0' }}>
                            {recibo.data_json.pago_info.fecha_pago && (
                              <span>Fecha: <strong>{recibo.data_json.pago_info.fecha_pago}</strong></span>
                            )}
                            {recibo.data_json.pago_info.banco && (
                              <span>Método: <strong>{recibo.data_json.pago_info.banco}</strong></span>
                            )}
                            {recibo.data_json.pago_info.referencia && (
                              <span>Referencia: <strong style={{ color: '#67e8f9' }}>{recibo.data_json.pago_info.referencia}</strong></span>
                            )}
                            {recibo.data_json.pago_info.monto_usd && (
                              <span style={{ color: '#4ade80', fontWeight: 700 }}>
                                Monto: ${fmtUsd(recibo.data_json.pago_info.monto_usd)} USD
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Mensaje descriptivo según estado */}
                      <div style={{ marginBottom: '16px' }}>
                        {estaPagado ? (
                          <p style={{ margin: 0, fontSize: '12px', color: '#86efac', lineHeight: 1.4 }}>
                            ✓ Pago conciliado por la administración. Tu recibo oficial con sello de solvencia está listo para descargar.
                          </p>
                        ) : enRevision ? (
                          <p style={{ margin: 0, fontSize: '12px', color: '#fde047', lineHeight: 1.4 }}>
                            ⏳ Tienes un pago reportado (Ref: <strong>{pagoEnRevision?.referencia}</strong>) en proceso de conciliación. Al ser aprobado por el administrador, se habilitará la constancia de pago con solvencia.
                          </p>
                        ) : (
                          <p style={{ margin: 0, fontSize: '12px', color: '#cbd5e1', lineHeight: 1.4 }}>
                            Tienes este recibo al cobro. Realiza tu pago mediante transferencia o pago móvil y repórtalo para mantener la solvencia de tu apartamento.
                          </p>
                        )}
                      </div>

                      {/* Botones de Acción */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                        {/* Botón Descargar PDF Oficial: es el mismo del admin */}
                        <button
                          onClick={() => handleDescargarPDF(recibo)}
                          disabled={descargandoId === recibo.id}
                          style={{
                            background: estaPagado
                              ? 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)'
                              : 'rgba(255, 255, 255, 0.08)',
                            border: estaPagado ? 'none' : '1px solid rgba(255, 255, 255, 0.16)',
                            color: '#fff',
                            borderRadius: '10px',
                            padding: '9px 16px',
                            fontSize: '12px',
                            fontWeight: 700,
                            cursor: descargandoId === recibo.id ? 'wait' : 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            boxShadow: estaPagado ? '0 3px 12px rgba(34, 197, 94, 0.35)' : 'none'
                          }}
                        >
                          <span>📥</span>
                          <span>
                            {descargandoId === recibo.id
                              ? 'Generando PDF...'
                              : estaPagado
                                ? 'Descargar Recibo Oficial (PDF)'
                                : 'Descargar Aviso de Cobro (PDF)'}
                          </span>
                        </button>

                        {/* Botón Verde Enviar / Compartir por WhatsApp */}
                        <button
                          type="button"
                          onClick={() => handleCompartirWhatsApp(recibo)}
                          style={{
                            background: 'linear-gradient(135deg, rgba(34, 197, 94, 0.2) 0%, rgba(22, 163, 74, 0.3) 100%)',
                            border: '1px solid rgba(34, 197, 94, 0.5)',
                            color: '#4ade80',
                            borderRadius: '10px',
                            padding: '9px 16px',
                            fontSize: '12px',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            boxShadow: '0 2px 10px rgba(34, 197, 94, 0.25)',
                            transition: 'all 0.2s ease'
                          }}
                          title="Enviar recibo con datos de pago por WhatsApp con 1 solo clic"
                        >
                          <span>📲</span>
                          <span>{estaPagado ? 'Compartir Solvencia WhatsApp' : 'Enviar por WhatsApp'}</span>
                        </button>

                        {/* Si está pendiente, botón para reportar pago */}
                        {!estaPagado && !enRevision && (
                          <button
                            onClick={() => setReportarModalOpen(true)}
                            style={{
                              background: 'var(--color-brand-gradient, linear-gradient(135deg, var(--color-accent, #f97316) 0%, var(--color-accent-hover, #ea580c) 100%))',
                              border: 'none',
                              color: '#fff',
                              borderRadius: '10px',
                              padding: '9px 16px',
                              fontSize: '12px',
                              fontWeight: 800,
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              boxShadow: 'var(--color-brand-shadow, 0 3px 12px rgba(234, 88, 12, 0.4))'
                            }}
                          >
                            <span>💳</span>
                            <span>Reportar Pago</span>
                          </button>
                        )}

                        {/* Ver detalle y desglose de gastos */}
                        <button
                          onClick={() => setExpandedReciboId(isExpanded ? null : recibo.id)}
                          style={{
                            background: 'transparent',
                            border: '1px solid rgba(255, 255, 255, 0.12)',
                            color: '#94a3b8',
                            borderRadius: '10px',
                            padding: '9px 14px',
                            fontSize: '12px',
                            fontWeight: 600,
                            cursor: 'pointer',
                            marginLeft: 'auto',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px'
                          }}
                        >
                          <span>{isExpanded ? '▲' : '🔍'}</span>
                          <span>{isExpanded ? 'Ocultar Desglose' : 'Ver Desglose de Gastos'}</span>
                        </button>
                      </div>

                      {/* Desglose Expandido (Gastos Comunes del Edificio) */}
                      {isExpanded && (() => {
                        const gastosCobrablesRec = gastos.filter(g => !g.es_informativo)
                        const gastosInformativosRec = gastos.filter(g => Boolean(g.es_informativo))
                        return (
                        <div style={{
                          marginTop: '16px',
                          paddingTop: '16px',
                          borderTop: '1px solid rgba(255, 255, 255, 0.08)'
                        }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                            <span style={{ color: 'var(--color-accent, #f97316)', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase' }}>
                              Gastos Comunes del Edificio ({gastosCobrablesRec.length})
                            </span>
                            <span style={{ color: '#64748b', fontSize: '11px' }}>
                              Total Edificio: ${fmtUsd(recibo.total_gastos_usd)}
                            </span>
                          </div>

                          {gastosCobrablesRec.length === 0 ? (
                            <p style={{ color: '#64748b', fontSize: '12px', margin: 0 }}>
                              No hay gastos detallados registrados en este recibo.
                            </p>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                              {gastosCobrablesRec.map((g, idx) => (
                                <div
                                  key={idx}
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'space-between',
                                    alignItems: 'center',
                                    padding: '6px 10px',
                                    background: idx % 2 === 0 ? 'rgba(255, 255, 255, 0.02)' : 'transparent',
                                    borderRadius: '6px',
                                    fontSize: '12px'
                                  }}
                                >
                                  <span style={{ color: '#cbd5e1' }}>{g.descripcion}</span>
                                  <div style={{ display: 'flex', gap: '12px', textAlign: 'right' }}>
                                    <span style={{ color: '#38bdf8' }}>Bs. {fmtBs(g.monto_bs)}</span>
                                    <span style={{ color: '#fff', fontWeight: 700 }}>${fmtUsd(g.monto_usd)}</span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {gastosInformativosRec.length > 0 && (
                            <div style={{
                              marginTop: '12px',
                              backgroundColor: 'rgba(14, 165, 233, 0.08)',
                              border: '1px solid rgba(56, 189, 248, 0.28)',
                              borderRadius: '8px',
                              padding: '10px 12px'
                            }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{ color: '#38bdf8', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase' }}>
                                  👁️ Gastos Informativos / Pagos Externos (No suman al recibo)
                                </span>
                                <span style={{ color: '#7dd3fc', fontSize: '10.5px', fontWeight: 700 }}>
                                  No afecta tu cuota
                                </span>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                {gastosInformativosRec.map((g, idx) => (
                                  <div
                                    key={idx}
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      alignItems: 'center',
                                      fontSize: '11.5px',
                                      color: '#cbd5e1',
                                      gap: '8px'
                                    }}
                                  >
                                    <span>• {g.descripcion}</span>
                                    <div style={{ display: 'flex', gap: '10px', color: '#7dd3fc', fontWeight: 700, flexShrink: 0 }}>
                                      <span>Bs. {fmtBs(g.monto_bs)}</span>
                                      <span>${fmtUsd(g.monto_usd)}</span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {Boolean(recibo.data_json?.donaciones_espacios_comunes?.length) && (
                            <div style={{ marginTop: '12px', backgroundColor: 'rgba(34, 197, 94, 0.05)', border: '1px solid rgba(34, 197, 94, 0.2)', borderRadius: '8px', padding: '10px 12px' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                                <span style={{ color: '#4ade80', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <span>🏢</span> Donación por uso de espacios exclusivos (Descontadas de Gastos)
                                </span>
                                <span style={{ color: '#86efac', fontSize: '11px', fontWeight: 800 }}>
                                  Total Edificio: -${fmtUsd(recibo.data_json?.total_donaciones_usd || 0)} USD
                                </span>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                {recibo.data_json?.donaciones_espacios_comunes?.map((d: any, idx: number) => (
                                  <div
                                    key={idx}
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      alignItems: 'center',
                                      fontSize: '11.5px',
                                      color: '#cbd5e1'
                                    }}
                                  >
                                    <span>📍 {d.nombreEspacio}: {d.concepto}</span>
                                    <div style={{ display: 'flex', gap: '10px', color: '#4ade80', fontWeight: 700 }}>
                                      <span>-Bs. {fmtBs(d.monto_bs)}</span>
                                      <span>-${fmtUsd(d.monto_usd)}</span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {recibo.data_json?.destino_fondos_locales === 'fondo_reserva' && Number(recibo.data_json?.total_locales_usd) > 0 && (
                            <div style={{ marginTop: '12px', backgroundColor: 'rgba(249, 115, 22, 0.05)', border: '1px solid rgba(249, 115, 22, 0.2)', borderRadius: '8px', padding: '10px 12px' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <span style={{ color: 'var(--color-accent, #f97316)', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <span>🏦</span> Donación por uso de espacios exclusivos (Destinado al Fondo de Reserva)
                                </span>
                                <span style={{ color: '#fdba74', fontSize: '11px', fontWeight: 800 }}>
                                  Total Recaudado: +${fmtUsd(recibo.data_json?.total_locales_usd || 0)} USD
                                </span>
                              </div>
                            </div>
                          )}

                          {cargos.length > 0 && (
                            <div style={{ marginTop: '12px' }}>
                              <span style={{ color: '#ef4444', fontSize: '11px', fontWeight: 800, textTransform: 'uppercase' }}>
                                Cargos Especiales de tu Apartamento
                              </span>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                                {cargos.map((c, idx) => {
                                  const esEspacioExclusivo = c.tipo === 'donacion_espacio_exclusivo' || c.tipo === 'espacio_exclusivo'
                                  return (
                                    <div
                                      key={idx}
                                      style={{
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        alignItems: 'center',
                                        padding: '6px 10px',
                                        background: esEspacioExclusivo ? 'rgba(56, 189, 248, 0.08)' : 'rgba(239, 68, 68, 0.05)',
                                        border: `1px solid ${esEspacioExclusivo ? 'rgba(56, 189, 248, 0.25)' : 'rgba(239, 68, 68, 0.2)'}`,
                                        borderRadius: '6px',
                                        fontSize: '12px'
                                      }}
                                    >
                                      <span style={{ color: esEspacioExclusivo ? '#38bdf8' : '#fca5a5', fontWeight: esEspacioExclusivo ? 700 : 500 }}>
                                        {esEspacioExclusivo ? '🏢 Donación por uso de espacios exclusivos: ' : ''}{c.descripcion} {!esEspacioExclusivo && `(${c.tipo})`}
                                      </span>
                                      <span style={{ color: esEspacioExclusivo ? '#38bdf8' : '#ef4444', fontWeight: 700 }}>
                                        ${fmtUsd(c.monto_usd)}
                                      </span>
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                        )
                      })()}
                    </div>
                  )
                }))}
            </>
          )}
        </div>
      ) : (
        /* ── PESTAÑA 2: HISTORIAL DE PAGOS REPORTADOS ──────────────────────── */
        pagos.length === 0 ? (
          <div style={{
            background: 'rgba(255, 255, 255, 0.02)',
            border: '1px solid rgba(255, 255, 255, 0.06)',
            borderRadius: '16px',
            padding: '48px 24px',
            textAlign: 'center'
          }}>
            <span style={{ fontSize: '42px', display: 'block', marginBottom: '14px' }}>💳</span>
            <h3 style={{ color: '#fff', fontSize: '16px', fontWeight: 700, margin: '0 0 6px' }}>
              No has reportado pagos aún
            </h3>
            <p style={{ color: '#94a3b8', fontSize: '13px', margin: '0 0 18px', maxWidth: '380px', marginInline: 'auto' }}>
              Cuando realices tu transferencia o pago móvil, repórtalo aquí para que la administración lo valide.
            </p>
            <button
              onClick={() => setReportarModalOpen(true)}
              style={{
                background: 'var(--color-brand-gradient, linear-gradient(135deg, var(--color-accent, #f97316) 0%, var(--color-accent-hover, #ea580c) 100%))',
                color: '#fff',
                border: 'none',
                borderRadius: '10px',
                padding: '10px 20px',
                fontSize: '13px',
                fontWeight: 800,
                cursor: 'pointer',
                boxShadow: 'var(--color-brand-shadow, 0 4px 14px rgba(234, 88, 12, 0.4))'
              }}
            >
              Reportar Mi Primer Pago
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {pagos.map((pago) => {
              const isSelected = selectedPago?.id === pago.id

              const estadoColor = pago.estado === 'aprobado'
                ? '#22c55e'
                : pago.estado === 'rechazado'
                  ? '#ef4444'
                  : '#f59e0b'

              const estadoLabel = pago.estado === 'aprobado'
                ? '✅ Aprobado'
                : pago.estado === 'rechazado'
                  ? '❌ Rechazado'
                  : '⏳ En Revisión'

              return (
                <div
                  key={pago.id}
                  style={{
                    background: 'linear-gradient(180deg, #131720 0%, #0c0f15 100%)',
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    borderRadius: '14px',
                    padding: '16px 18px',
                    cursor: 'pointer',
                    transition: 'all 0.2s'
                  }}
                  onClick={() => setSelectedPago(isSelected ? null : pago)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <div style={{ color: '#fff', fontSize: '16px', fontWeight: 800 }}>
                        Bs. {fmtBs(pago.monto_bs)}
                        {pago.monto_usd ? (
                          <span style={{ color: '#94a3b8', fontSize: '13px', fontWeight: 600, marginLeft: '6px' }}>
                            (${fmtUsd(pago.monto_usd)} USD)
                          </span>
                        ) : null}
                      </div>
                      <div style={{ color: '#64748b', fontSize: '12px', marginTop: '3px' }}>
                        {formatFecha(pago.fecha_pago || pago.created_at)} · {pago.banco_origen || 'Transferencia'} · Ref: {pago.referencia}
                      </div>
                    </div>

                    <span style={{
                      background: `${estadoColor}18`,
                      color: estadoColor,
                      border: `1px solid ${estadoColor}30`,
                      padding: '4px 10px',
                      borderRadius: '999px',
                      fontSize: '11px',
                      fontWeight: 800
                    }}>
                      {estadoLabel}
                    </span>
                  </div>

                  {/* Detalle expandido del pago */}
                  {isSelected && (
                    <div style={{
                      marginTop: '14px',
                      paddingTop: '12px',
                      borderTop: '1px solid rgba(255, 255, 255, 0.06)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      fontSize: '12px'
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: '#82828e' }}>Número de Referencia</span>
                        <span style={{ color: '#fff', fontFamily: 'monospace', fontWeight: 700 }}>{pago.referencia}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ color: '#82828e' }}>Método de Pago</span>
                        <span style={{ color: '#cbd5e1' }}>{pago.metodo || pago.metodo_pago || 'Transferencia / Pago Móvil'}</span>
                      </div>
                      {pago.banco_destino && (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                          <span style={{ color: '#82828e' }}>Banco Destino (Condominio)</span>
                          <span style={{ color: '#cbd5e1' }}>{pago.banco_destino}</span>
                        </div>
                      )}
                      {pago.notas_admin && (
                        <div style={{
                          background: pago.estado === 'aprobado' ? 'rgba(34, 197, 94, 0.1)' : 'rgba(239, 68, 68, 0.1)',
                          padding: '8px 12px',
                          borderRadius: '8px',
                          color: pago.estado === 'aprobado' ? '#86efac' : '#fca5a5'
                        }}>
                          <strong>Nota de administración:</strong> {pago.notas_admin}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )
      )}

      {/* ── MODAL REPORTAR PAGO ──────────────────────────────────────────── */}
      {reportarModalOpen && (
        <ReportarPagoModal
          apartamentoId={apartamentoId}
          onClose={() => setReportarModalOpen(false)}
          onSuccess={() => {
            setReportarModalOpen(false)
            cargarDatos()
          }}
        />
      )}
    </div>
  )
}

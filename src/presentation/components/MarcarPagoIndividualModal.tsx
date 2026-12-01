import React, { useState, useEffect, useRef } from 'react'
import {
  ItemPagoManualTarget,
  RegistrarPagoManualItemResult,
  registrarPagoManualIndividual,
  validarFormatoEmail,
} from '../../data/pagoManualItemService'
import { despacharEmailComprobantePagoItem } from '../../data/emailService'
import { MESES_NOMBRES } from '../../data/calendarioDeudasService'
import {
  generarPDFComprobantePagoItem,
  generarPDFRecibo,
  ReciboAptoData,
  ReciboCargoData,
  ReciboConfigData,
  ReciboGastoData,
  ReciboPagoInfo,
} from '../../utils/reciboPdfGenerator'
import { getHoyVE } from '../../utils/fechaVE'
import { getTasaBcvNumerica } from '../../utils/tasaBcvHelper'

export interface MarcarPagoSummary {
  conceptoLabel: string
  referencia: string
  emailEnviado?: string | null
  emailError?: string | null
}

interface Props {
  isOpen: boolean
  onClose: () => void
  onPaymentRecorded: (summary: MarcarPagoSummary) => void
  item: ItemPagoManualTarget | null
  apartamento: {
    id: string
    numero: string
    alicuota: number
    propietarioNombre: string
    emailRegistrado?: string | null
  }
  edificio: {
    nombre: string
    rif?: string | null
    direccion?: string | null
    emailContacto?: string | null
    banco?: string | null
    cuentaBancaria?: string | null
    titularCuenta?: string | null
  }
  tasaBcv: number
  autorNombre: string
  autorEmail?: string | null
}

const METODOS_PAGO_OPCIONES = [
  'Transferencia Bancaria',
  'Pago Móvil',
  'Efectivo USD',
  'Efectivo Bs',
  'Zelle',
  'Zinli',
  'Otro',
]

const TIPO_LABEL: Record<ItemPagoManualTarget['tipo'], { texto: string; color: string; bg: string }> = {
  recibo_mes: {
    texto: 'Recibo Mensual',
    color: '#38bdf8',
    bg: 'rgba(56, 189, 248, 0.14)',
  },
  cuota_especial: {
    texto: 'Cuota Extraordinaria',
    color: '#a78bfa',
    bg: 'rgba(167, 139, 250, 0.14)',
  },
  deuda_anterior: {
    texto: 'Deuda Anterior',
    color: '#fbbf24',
    bg: 'rgba(251, 191, 36, 0.14)',
  },
}

const inputModalStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  backgroundColor: '#070a13',
  border: '1px solid #334155',
  borderRadius: '10px',
  color: '#ffffff',
  fontSize: '13px',
  padding: '10px 12px',
  outline: 'none',
}

export const MarcarPagoIndividualModal: React.FC<Props> = ({
  isOpen,
  onClose,
  onPaymentRecorded,
  item,
  apartamento,
  edificio,
  tasaBcv,
  autorNombre,
  autorEmail,
}) => {
  const [fechaPago, setFechaPago] = useState(getHoyVE())
  const [metodoPago, setMetodoPago] = useState('Transferencia Bancaria')
  const [referencia, setReferencia] = useState('')
  const [notas, setNotas] = useState('')
  const [enviarCorreo, setEnviarCorreo] = useState(true)
  const [emailDestino, setEmailDestino] = useState('')
  const [adjuntarPdf, setAdjuntarPdf] = useState(true)

  const [procesandoPago, setProcesandoPago] = useState(false)
  const [enviandoEmail, setEnviandoEmail] = useState(false)
  const [errorForm, setErrorForm] = useState<string | null>(null)
  const [pagoConfirmado, setPagoConfirmado] = useState<RegistrarPagoManualItemResult | null>(null)
  const [emailSuccessTo, setEmailSuccessTo] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<string | null>(null)

  const submittingRef = useRef(false)

  const emailRegistradoLimpio = (apartamento.emailRegistrado || '').trim()
  const itemId = item?.itemId || ''
  const itemMoneda = item?.moneda || 'USD'

  useEffect(() => {
    if (isOpen && itemId) {
      setFechaPago(getHoyVE())
      setMetodoPago(itemMoneda === 'USD' ? 'Efectivo USD' : 'Transferencia Bancaria')
      setReferencia('')
      setNotas('')
      setEnviarCorreo(true)
      setEmailDestino(emailRegistradoLimpio)
      setAdjuntarPdf(true)
      setProcesandoPago(false)
      setEnviandoEmail(false)
      setErrorForm(null)
      setPagoConfirmado(null)
      setEmailSuccessTo(null)
      setEmailError(null)
      submittingRef.current = false
    }
  }, [isOpen, itemId, itemMoneda, emailRegistradoLimpio])

  const busy = procesandoPago || enviandoEmail

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !busy) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, busy, onClose])

  if (!isOpen || !item) return null

  const tasaValida = getTasaBcvNumerica(tasaBcv)
  const equivUsd = item.moneda === 'USD'
    ? Number(item.monto || 0)
    : Number(((Number(item.monto || 0)) / tasaValida).toFixed(2))
  const equivBs = item.moneda === 'BS'
    ? Number(item.monto || 0)
    : Number(((Number(item.monto || 0)) * tasaValida).toFixed(2))

  const tipoBadge = TIPO_LABEL[item.tipo] || TIPO_LABEL.recibo_mes

  const construirPdfBase64ParaEmail = async (
    resPago: RegistrarPagoManualItemResult
  ): Promise<{ pdfBase64?: string; pdfFilename?: string }> => {
    if (!adjuntarPdf) return {}

    const aptoSan = (apartamento.numero || 'Apto').replace(/[^a-zA-Z0-9_-]/g, '_')
    const tasaUsada = getTasaBcvNumerica(resPago.tasaBcvAplicada, tasaValida)
    const refFinal = resPago.referenciaFinal || referencia.trim() || 'MANUAL'
    const montoUsdFinal = resPago.montoUsd ?? equivUsd
    const montoBsFinal = resPago.montoBs ?? equivBs
    const fechaFinal = resPago.fechaPago || fechaPago

    const rec = resPago.reciboActualizado
    const gastosRecibo: ReciboGastoData[] = Array.isArray(rec?.data_json?.gastos)
      ? rec.data_json.gastos.map((g: any) => ({
          descripcion: String(g.descripcion || ''),
          monto_usd: Number(g.monto_usd) || 0,
          monto_bs: Number(g.monto_bs) || 0,
          categoria: g.categoria,
        }))
      : []

    // Si es un recibo ordinario con desglose de gastos completo, usar la plantilla oficial de recibo
    if (item.tipo === 'recibo_mes' && rec && gastosRecibo.length > 0) {
      const partesMes = String(rec.mes_facturado || item.mesFacturado || '').split('-')
      const anioRec = parseInt(partesMes[0], 10) || new Date().getFullYear()
      const mesIdx = (parseInt(partesMes[1], 10) || 1) - 1
      const mesLabel = MESES_NOMBRES[mesIdx] || partesMes[1] || 'Mes'

      const aptoPdf: ReciboAptoData = {
        id: apartamento.id,
        numero: apartamento.numero,
        alicuota: Number(rec.alicuota || apartamento.alicuota || 0.0159),
        propietario_nombre: apartamento.propietarioNombre,
      }
      const cargosPdf: ReciboCargoData[] = Array.isArray(rec.data_json?.cargos_especiales)
        ? rec.data_json.cargos_especiales.map((c: any) => ({
            tipo: String(c.tipo || 'cuota_extraordinaria'),
            descripcion: String(c.descripcion || ''),
            monto_usd: Number(c.monto_usd) || 0,
            monto_bs: Number(c.monto_bs) || 0,
          }))
        : []
      const cfgPdf: ReciboConfigData = {
        nombre_edificio: edificio.nombre || 'Condominio Domus',
        rif: edificio.rif || 'J-00000000-0',
        direccion: edificio.direccion || edificio.nombre || 'Administración',
        email_contacto: edificio.emailContacto || 'administracion@domus.ve',
        banco: edificio.banco,
        cuenta_bancaria: edificio.cuentaBancaria,
        titular_cuenta: edificio.titularCuenta,
        tasa_bcv_actual: getTasaBcvNumerica(rec.tasa_bcv, tasaUsada),
      }
      const pagoInfoPdf: ReciboPagoInfo = {
        estado: 'pagado',
        fecha_pago: fechaFinal,
        banco: metodoPago,
        referencia: refFinal,
        monto_bs: montoBsFinal,
        monto_usd: montoUsdFinal,
        metodo_pago: metodoPago,
      }

      const doc = await generarPDFRecibo(
        aptoPdf,
        gastosRecibo,
        cargosPdf,
        cfgPdf,
        Number(rec.fondo_reserva_pct || 10),
        mesLabel,
        anioRec,
        rec.data_json?.notas_residentes,
        pagoInfoPdf,
        rec.data_json?.es_recibo_deuda_atrasada ? rec.data_json?.titulo_recibo : undefined,
        rec.data_json?.donaciones_espacios_comunes
      )
      const dataUri = doc.output('datauristring')
      return {
        pdfBase64: dataUri.split(',')[1],
        pdfFilename: `Recibo_Pagado_Apto_${aptoSan}_${mesLabel}_${anioRec}.pdf`,
      }
    }

    // Comprobante específico de ítem (cuota extraordinaria, deuda anterior o recibo manual simple)
    const doc = await generarPDFComprobantePagoItem({
      edificio: {
        nombre: edificio.nombre || 'Condominio Domus',
        rif: edificio.rif,
        direccion: edificio.direccion,
        emailContacto: edificio.emailContacto,
        cuentaBancaria: edificio.cuentaBancaria,
      },
      apartamento: {
        numero: apartamento.numero,
        alicuota: apartamento.alicuota,
        propietarioNombre: apartamento.propietarioNombre,
      },
      tipoConcepto: item.tipo,
      conceptoLabel: item.label,
      conceptoDescripcion: item.descripcion || null,
      montoUsd: montoUsdFinal,
      montoBs: montoBsFinal,
      monedaOriginal: item.moneda,
      tasaBcv: tasaUsada,
      fechaPago: fechaFinal,
      fechaHoraRegistroIso: resPago.fechaHoraRegistroIso,
      metodoPago,
      referencia: refFinal,
      autorNombre,
      notaAdmin: notas.trim() || null,
    })
    const dataUri = doc.output('datauristring')
    const slugConcepto = item.label.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 28)
    return {
      pdfBase64: dataUri.split(',')[1],
      pdfFilename: `Comprobante_${slugConcepto}_Apto_${aptoSan}.pdf`,
    }
  }

  const ejecutarEnvioComprobante = async (
    resPago: RegistrarPagoManualItemResult,
    correoLimpio: string
  ): Promise<{ ok: boolean; error?: string }> => {
    setEnviandoEmail(true)
    setEmailError(null)
    setEmailSuccessTo(null)

    try {
      const { pdfBase64, pdfFilename } = await construirPdfBase64ParaEmail(resPago)
      const reciboIdEnvio =
        item.tipo === 'recibo_mes'
          ? (resPago.reciboActualizado?.id || item.reciboId || item.itemId.replace(/^rec-/, ''))
          : null

      const emailRes = await despacharEmailComprobantePagoItem({
        datos: {
          destinatarioEmail: correoLimpio,
          tipoConcepto: item.tipo,
          conceptoLabel: item.label,
          conceptoDescripcion: item.descripcion || null,
          apartamentoNumero: apartamento.numero,
          propietarioNombre: apartamento.propietarioNombre,
          edificioNombre: edificio.nombre,
          rifEdificio: edificio.rif,
          montoUsd: resPago.montoUsd ?? equivUsd,
          montoBs: resPago.montoBs ?? equivBs,
          monedaOriginal: item.moneda,
          tasaBcv: resPago.tasaBcvAplicada ?? tasaValida,
          referencia: resPago.referenciaFinal || referencia.trim() || 'MANUAL',
          metodoPago,
          fechaPago: resPago.fechaPago || fechaPago,
          fechaHoraRegistroIso: resPago.fechaHoraRegistroIso || new Date().toISOString(),
          notaAdmin: notas.trim() || null,
          reciboId: reciboIdEnvio,
        },
        pdfBase64,
        pdfFilename,
      })

      if (!emailRes.ok) {
        const errTxt = emailRes.error || 'No se pudo enviar el correo electrónico.'
        setEmailError(errTxt)
        return { ok: false, error: errTxt }
      }

      setEmailSuccessTo(correoLimpio)
      return { ok: true }
    } catch (err: any) {
      const errTxt = err?.message || 'Error generando o enviando el comprobante por correo.'
      setEmailError(errTxt)
      return { ok: false, error: errTxt }
    } finally {
      setEnviandoEmail(false)
    }
  }

  const handleConfirmarPago = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submittingRef.current || busy) return
    setErrorForm(null)

    const correoLimpio = emailDestino.trim().toLowerCase()
    if (enviarCorreo && !validarFormatoEmail(correoLimpio)) {
      setErrorForm('Ingresa una dirección de correo electrónico válida para enviar el comprobante, o desmarca la casilla de envío.')
      return
    }

    if (!fechaPago) {
      setErrorForm('Debes indicar la fecha en que se realizó el pago.')
      return
    }

    submittingRef.current = true
    setProcesandoPago(true)

    try {
      const resPago = await registrarPagoManualIndividual({
        apartamentoId: apartamento.id,
        apartamentoNumero: apartamento.numero,
        propietarioNombre: apartamento.propietarioNombre,
        item,
        fechaPago,
        metodoPago,
        referencia: referencia.trim() || undefined,
        notas: notas.trim() || undefined,
        tasaBcv: tasaValida,
        autorNombre,
        autorEmail,
      })

      if (!resPago.success) {
        setErrorForm(resPago.error || 'No se pudo registrar el pago manual.')
        submittingRef.current = false
        return
      }

      setPagoConfirmado(resPago)
      setProcesandoPago(false)

      let emailOk: string | null = null
      let emailErr: string | null = null

      if (enviarCorreo) {
        const resMail = await ejecutarEnvioComprobante(resPago, correoLimpio)
        if (resMail.ok) {
          emailOk = correoLimpio
        } else {
          emailErr = resMail.error || 'Error enviando correo'
        }
      }

      onPaymentRecorded({
        conceptoLabel: item.label,
        referencia: resPago.referenciaFinal || 'MANUAL',
        emailEnviado: emailOk,
        emailError: emailErr,
      })
    } finally {
      setProcesandoPago(false)
      submittingRef.current = false
    }
  }

  const handleReintentarCorreo = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!pagoConfirmado || enviandoEmail) return
    const correoLimpio = emailDestino.trim().toLowerCase()
    if (!validarFormatoEmail(correoLimpio)) {
      setEmailError('Ingresa un correo electrónico válido para enviar el comprobante.')
      return
    }

    const resMail = await ejecutarEnvioComprobante(pagoConfirmado, correoLimpio)
    if (resMail.ok) {
      onPaymentRecorded({
        conceptoLabel: item.label,
        referencia: pagoConfirmado.referenciaFinal || 'MANUAL',
        emailEnviado: correoLimpio,
        emailError: null,
      })
    }
  }

  return (
    <div
      onClick={() => {
        if (!busy) onClose()
      }}
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.85)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9999,
        padding: '16px',
        boxSizing: 'border-box',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: '#0e1422',
          border: '1px solid #1e293b',
          borderRadius: '18px',
          width: '100%',
          maxWidth: '540px',
          maxHeight: '92vh',
          overflowY: 'auto',
          padding: '24px',
          boxSizing: 'border-box',
          boxShadow: '0 25px 60px rgba(0, 0, 0, 0.8)',
          color: '#ffffff',
        }}
      >
        {/* Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
              <span
                style={{
                  fontSize: '10.5px',
                  fontWeight: 800,
                  textTransform: 'uppercase',
                  letterSpacing: '0.5px',
                  color: tipoBadge.color,
                  backgroundColor: tipoBadge.bg,
                  padding: '3px 8px',
                  borderRadius: '6px',
                }}
              >
                {tipoBadge.texto}
              </span>
              <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 700 }}>
                Apto {apartamento.numero}
              </span>
            </div>
            <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#ffffff' }}>
              {pagoConfirmado ? '✅ Pago Manual Registrado' : 'Marcar Concepto como Pagado'}
            </h2>
            <p style={{ margin: '3px 0 0', fontSize: '12.5px', color: '#94a3b8' }}>
              {apartamento.propietarioNombre}
            </p>
          </div>

          <button
            type="button"
            onClick={() => !busy && onClose()}
            disabled={busy}
            style={{
              background: 'none',
              border: 'none',
              color: '#94a3b8',
              fontSize: '20px',
              cursor: busy ? 'not-allowed' : 'pointer',
              padding: '4px',
              lineHeight: 1,
            }}
            aria-label="Cerrar modal"
          >
            ✕
          </button>
        </div>

        {/* Resumen del concepto */}
        <div
          style={{
            backgroundColor: '#070a13',
            border: '1px solid #1e293b',
            borderRadius: '12px',
            padding: '14px 16px',
            marginBottom: '16px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
            <div style={{ fontSize: '10.5px', color: '#64748b', textTransform: 'uppercase', fontWeight: 700 }}>
              Ítem Seleccionado
            </div>
            <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#ffffff', marginTop: '2px', wordBreak: 'break-word' }}>
              {item.label}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: '18px', fontWeight: 900, color: '#10b981' }}>
              {item.moneda === 'USD'
                ? `$${equivUsd.toFixed(2)} USD`
                : `Bs. ${equivBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })}`}
            </div>
            <div style={{ fontSize: '11px', color: '#94a3b8' }}>
              {item.moneda === 'USD'
                ? `≈ Bs. ${equivBs.toLocaleString('es-VE', { minimumFractionDigits: 2 })}`
                : `≈ $${equivUsd.toFixed(2)} USD`}
            </div>
          </div>
        </div>

        {/* FASE 2: PAGO YA REGISTRADO EN BD */}
        {pagoConfirmado ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div
              style={{
                backgroundColor: 'rgba(16, 185, 129, 0.1)',
                border: '1px solid rgba(16, 185, 129, 0.35)',
                borderRadius: '12px',
                padding: '14px 16px',
              }}
            >
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#34d399', marginBottom: '6px' }}>
                ✓ El ítem quedó marcado como PAGADO y sincronizado
              </div>
              <div style={{ fontSize: '12px', color: '#cbd5e1', lineHeight: 1.6 }}>
                <strong>Referencia:</strong> <span style={{ fontFamily: 'monospace' }}>{pagoConfirmado.referenciaFinal}</span>
                <br />
                <strong>Fecha de Pago:</strong> {pagoConfirmado.fechaPago} · <strong>Método:</strong> {metodoPago}
                {pagoConfirmado.fechaHoraRegistroIso && (
                  <>
                    <br />
                    <strong>Registro:</strong> {new Date(pagoConfirmado.fechaHoraRegistroIso).toLocaleString('es-VE')}
                  </>
                )}
              </div>
            </div>

            {emailSuccessTo && (
              <div
                style={{
                  backgroundColor: 'rgba(56, 189, 248, 0.1)',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  borderRadius: '10px',
                  padding: '12px 14px',
                  fontSize: '12.5px',
                  color: '#38bdf8',
                  lineHeight: 1.5,
                }}
              >
                ✉️ Comprobante enviado exitosamente a <strong>{emailSuccessTo}</strong>.
              </div>
            )}

            {emailError && (
              <div
                style={{
                  backgroundColor: 'rgba(245, 158, 11, 0.12)',
                  border: '1px solid rgba(245, 158, 11, 0.4)',
                  borderRadius: '10px',
                  padding: '12px 14px',
                  fontSize: '12.5px',
                  color: '#fbbf24',
                  lineHeight: 1.5,
                }}
              >
                ⚠️ <strong>El pago sí quedó guardado</strong>, pero falló el envío del correo: {emailError}
              </div>
            )}

            {/* Formulario opcional para reintentar o enviar el comprobante a un correo sin volver a registrar el pago */}
            {!emailSuccessTo && (
              <form
                onSubmit={handleReintentarCorreo}
                style={{
                  backgroundColor: '#070a13',
                  border: '1px solid #1e293b',
                  borderRadius: '12px',
                  padding: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <label style={{ fontSize: '11.5px', fontWeight: 700, color: '#cbd5e1' }}>
                  {emailError ? 'Corregir correo y reintentar envío:' : '¿Deseas enviar el comprobante por correo ahora?'}
                </label>
                <input
                  type="email"
                  value={emailDestino}
                  onChange={(e) => setEmailDestino(e.target.value)}
                  placeholder="residente@correo.com"
                  disabled={enviandoEmail}
                  style={inputModalStyle}
                />
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#94a3b8', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={adjuntarPdf}
                    onChange={(e) => setAdjuntarPdf(e.target.checked)}
                    disabled={enviandoEmail}
                  />
                  <span>📎 Adjuntar comprobante oficial en PDF</span>
                </label>
                <button
                  type="submit"
                  disabled={enviandoEmail}
                  style={{
                    backgroundColor: 'rgba(56, 189, 248, 0.16)',
                    color: '#38bdf8',
                    border: '1px solid rgba(56, 189, 248, 0.4)',
                    borderRadius: '8px',
                    padding: '9px 14px',
                    fontSize: '12.5px',
                    fontWeight: 800,
                    cursor: enviandoEmail ? 'wait' : 'pointer',
                  }}
                >
                  {enviandoEmail ? 'Enviando comprobante...' : (emailError ? '🔁 Reintentar Envío de Comprobante' : '✉️ Enviar Comprobante por Correo')}
                </button>
              </form>
            )}

            <button
              type="button"
              onClick={onClose}
              disabled={enviandoEmail}
              style={{
                width: '100%',
                backgroundColor: '#10b981',
                color: '#052e16',
                border: 'none',
                borderRadius: '10px',
                padding: '11px',
                fontSize: '13.5px',
                fontWeight: 800,
                cursor: enviandoEmail ? 'wait' : 'pointer',
              }}
            >
              Listo / Cerrar
            </button>
          </div>
        ) : (
          /* FASE 1: FORMULARIO DE REGISTRO + CORREO */
          <form onSubmit={handleConfirmarPago} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {errorForm && (
              <div
                style={{
                  backgroundColor: 'rgba(239, 68, 68, 0.12)',
                  border: '1px solid rgba(239, 68, 68, 0.38)',
                  color: '#f87171',
                  borderRadius: '10px',
                  padding: '10px 12px',
                  fontSize: '12.5px',
                  lineHeight: 1.4,
                }}
              >
                ⚠️ {errorForm}
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#94a3b8', marginBottom: '5px' }}>
                  Fecha de Pago *
                </label>
                <input
                  type="date"
                  value={fechaPago}
                  onChange={(e) => setFechaPago(e.target.value)}
                  disabled={busy}
                  required
                  style={inputModalStyle}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#94a3b8', marginBottom: '5px' }}>
                  Método / Canal *
                </label>
                <select
                  value={metodoPago}
                  onChange={(e) => setMetodoPago(e.target.value)}
                  disabled={busy}
                  style={inputModalStyle}
                >
                  {METODOS_PAGO_OPCIONES.map((op) => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#94a3b8', marginBottom: '5px' }}>
                Referencia del Pago Manual (opcional, se autogenera si se deja vacío)
              </label>
              <input
                type="text"
                value={referencia}
                onChange={(e) => setReferencia(e.target.value)}
                placeholder="Ej: 00459128 o Recibo Caja #12"
                disabled={busy}
                style={inputModalStyle}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#94a3b8', marginBottom: '5px' }}>
                Observación / Nota Administrativa (opcional)
              </label>
              <textarea
                rows={2}
                value={notas}
                onChange={(e) => setNotas(e.target.value)}
                placeholder="Ej: Pago verificado en estado de cuenta del día..."
                disabled={busy}
                style={{ ...inputModalStyle, resize: 'vertical', fontFamily: 'inherit' }}
              />
            </div>

            {/* Sección de envío de comprobante por correo */}
            <div
              style={{
                backgroundColor: '#070a13',
                border: `1px solid ${enviarCorreo ? 'rgba(56, 189, 248, 0.35)' : '#1e293b'}`,
                borderRadius: '12px',
                padding: '13px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 700, color: '#ffffff' }}>
                <input
                  type="checkbox"
                  checked={enviarCorreo}
                  onChange={(e) => setEnviarCorreo(e.target.checked)}
                  disabled={busy}
                />
                <span>✉️ Enviar comprobante de pago por correo electrónico</span>
              </label>

              {enviarCorreo && (
                <>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '5px' }}>
                      <label style={{ fontSize: '11.5px', color: '#94a3b8', fontWeight: 600 }}>
                        Correo electrónico destino *
                      </label>
                      {emailRegistradoLimpio ? (
                        <span style={{ fontSize: '10.5px', color: '#38bdf8' }}>
                          Prellenado del perfil (editable)
                        </span>
                      ) : (
                        <span style={{ fontSize: '10.5px', color: '#fbbf24' }}>
                          Sin correo en ficha · Ingrésalo manualmente
                        </span>
                      )}
                    </div>
                    <input
                      type="email"
                      value={emailDestino}
                      onChange={(e) => setEmailDestino(e.target.value)}
                      placeholder="residente@correo.com"
                      disabled={busy}
                      required={enviarCorreo}
                      style={inputModalStyle}
                    />
                  </div>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px', color: '#cbd5e1' }}>
                    <input
                      type="checkbox"
                      checked={adjuntarPdf}
                      onChange={(e) => setAdjuntarPdf(e.target.checked)}
                      disabled={busy}
                    />
                    <span>📎 Adjuntar comprobante / recibo oficial en PDF</span>
                  </label>
                </>
              )}
            </div>

            {/* Acciones */}
            <div style={{ display: 'flex', gap: '10px', marginTop: '4px' }}>
              <button
                type="button"
                onClick={onClose}
                disabled={busy}
                style={{
                  flex: 1,
                  backgroundColor: 'transparent',
                  color: '#94a3b8',
                  border: '1px solid #334155',
                  borderRadius: '10px',
                  padding: '11px',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: busy ? 'not-allowed' : 'pointer',
                }}
              >
                Cancelar
              </button>

              <button
                type="submit"
                disabled={busy}
                style={{
                  flex: 2,
                  background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '10px',
                  padding: '11px 14px',
                  fontSize: '13px',
                  fontWeight: 800,
                  cursor: busy ? 'wait' : 'pointer',
                  opacity: busy ? 0.75 : 1,
                  boxShadow: '0 4px 14px rgba(16, 185, 129, 0.35)',
                }}
              >
                {procesandoPago
                  ? 'Registrando pago...'
                  : enviandoEmail
                    ? 'Enviando comprobante...'
                    : enviarCorreo
                      ? '✓ Marcar Pagado y Enviar Correo'
                      : '✓ Confirmar Pago Manual'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

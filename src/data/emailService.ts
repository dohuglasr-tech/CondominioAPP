import { supabase } from './supabase'
import { getTenantStorageKey } from './tenantContext'
import type { ExpedienteLegalAptoData } from '../utils/expedienteLegalPdfGenerator'
import type { DatosCartaSolvencia } from '../utils/solvenciaPdfGenerator'
import { generarCodigoSolvencia, formatearFechaIso } from '../utils/solvenciaPdfGenerator'
import { formatAlicuotaPct } from '../utils/alicuota'
import { getTasaBcvNumerica } from '../utils/tasaBcvHelper'
import { logger, getErrorMessage } from '../utils/logger'

/**
 * Servicio centralizado para el envío automático de correos electrónicos:
 * 1. Emisión de nuevo recibo de condominio (aviso de cobro con desglose y datos bancarios).
 * 2. Recordatorios de impago cada 3 días para carteras morosas.
 * 3. Confirmación de pago, constancia de solvencia y agradecimiento por estar al día.
 */

export interface DatosEmailRecibo {
  destinatarioEmail: string
  propietarioNombre?: string | null
  apartamentoNumero: string
  edificioNombre?: string
  mesLabel: string
  anio: number | string
  totalUsd: number
  totalBs: number
  tasaBcv: number
  alicuotaPct?: string | number
  bancoNombre?: string | null
  cuentaNumero?: string | null
  titularNombre?: string | null
  cedulaRif?: string | null
  cedula_cuenta?: string | null
  tipo_cuenta?: string | null
  pago_movil_banco?: string | null
  pago_movil_cedula?: string | null
  pago_movil_telefono?: string | null
  zelle_email?: string | null
  telefonoPagoMovil?: string | null
  portalUrl?: string
  colorPrimario?: string | null
}

export interface DatosEmailMora {
  destinatarioEmail: string
  apartamentoId?: string
  apartamentoNumero: string
  propietarioNombre?: string | null
  edificioNombre?: string
  mesesMora: number
  montoUsd: number
  montoBs: number
  tasaBcv?: number
  accionLegalTitulo?: string
  conceptosDetalle?: string
  fechaCorte?: string
  bancoNombre?: string | null
  cuentaNumero?: string | null
  titularNombre?: string | null
  cedulaRif?: string | null
  portalUrl?: string
}

export interface DatosEmailPagoAprobado {
  destinatarioEmail: string
  apartamentoNumero: string
  propietarioNombre?: string | null
  edificioNombre?: string
  mesLabel?: string
  anio?: number | string
  montoUsd: number
  montoBs: number
  referencia?: string | null
  fechaPago?: string | null
  bancoOrigen?: string | null
  portalUrl?: string
}

export interface DatosEmailCuotaGas {
  destinatarioEmail: string
  apartamentoNumero: string
  propietarioNombre?: string | null
  edificioNombre?: string
  tituloCuota: string
  esCuotaEspecial?: boolean
  montoUsd: number
  montoBs: number
  tasaBcv: number
  fechaLimite?: string
  banco?: string | null
  telefono?: string | null
  rifCedula?: string | null
  titular?: string | null
  portalUrl?: string
  colorPrimario?: string | null
}

export interface DatosEmailRecordatorioRecibo {
  destinatarioEmail: string
  propietarioNombre?: string | null
  apartamentoNumero: string
  edificioNombre?: string
  mesLabel: string
  anio: number | string
  totalUsd: number
  totalBs: number
  tasaBcv: number
  alicuotaPct?: string | number
  reciboId: string
  bancoNombre?: string | null
  cuentaNumero?: string | null
  titularNombre?: string | null
  cedulaRif?: string | null
  cedula_cuenta?: string | null
  tipo_cuenta?: string | null
  pago_movil_banco?: string | null
  pago_movil_cedula?: string | null
  pago_movil_telefono?: string | null
  zelle_email?: string | null
  telefonoPagoMovil?: string | null
  portalUrl?: string
  colorPrimario?: string | null
}

export const DEFAULT_PORTAL_URL = 'https://domus-ve.vercel.app'
export const DEFAULT_EDIFICIO = 'Condominio Domus'
export const DEFAULT_BANCO = 'Banco por configurar'
export const DEFAULT_CUENTA = 'Cuenta bancaria por configurar'
export const DEFAULT_TITULAR = 'Titular por configurar'
export const DEFAULT_RIF = 'RIF/Cédula por configurar'

export function getBasePortalUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    const origin = window.location.origin
    // Si estamos en entorno local o en una URL de preview/rama de Vercel que no sea el dominio principal
    // usar siempre el portal de producción oficial para evitar bloqueos por Vercel Authentication
    if (origin.includes('localhost') || origin.includes('127.0.0.1')) {
      return DEFAULT_PORTAL_URL
    }
    if (origin.includes('vercel.app') && !origin.includes('domus-ve')) {
      return DEFAULT_PORTAL_URL
    }
    return origin
  }
  return DEFAULT_PORTAL_URL
}

const fmtBs = (n: number) => (Number(n) || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtUsd = (n: number) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// ── Control de frecuencia: Recordatorio de impago cada 3 días ─────────────────
const STORAGE_KEY_RECORDATORIOS = 'condominio_recordatorios_mora_v1'

interface RegistroRecordatorio {
  [apartamentoIdOrNumero: string]: number // timestamp en ms del último envío
}

function getRegistrosRecordatorios(): RegistroRecordatorio {
  try {
    const raw = localStorage.getItem(getTenantStorageKey(STORAGE_KEY_RECORDATORIOS))
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

/**
 * Comprueba si un apartamento es elegible para recibir un recordatorio de impago.
 * Regla: solo se envía si han pasado al menos 3 días (72 horas) desde el último envío.
 */
export function esElegibleRecordatorio3Dias(idOrNumero: string): boolean {
  if (!idOrNumero) return true
  const registros = getRegistrosRecordatorios()
  const ultimoEnvio = registros[idOrNumero]
  if (!ultimoEnvio) return true

  const diferenciaHoras = (Date.now() - ultimoEnvio) / (1000 * 60 * 60)
  return diferenciaHoras >= 72 // 3 días cumplidos
}

/**
 * Marca el timestamp actual como fecha del último recordatorio enviado.
 */
export function registrarRecordatorioEnviado(idOrNumero: string) {
  if (!idOrNumero) return
  try {
    const registros = getRegistrosRecordatorios()
    registros[idOrNumero] = Date.now()
    localStorage.setItem(getTenantStorageKey(STORAGE_KEY_RECORDATORIOS), JSON.stringify(registros))
  } catch (err) {
    console.warn('[EmailService] Error guardando registro de recordatorio:', err)
  }
}

// ── 1. PLANTILLA: EMISIÓN DE RECIBO (AVISO DE COBRO) ──────────────────────────
export function generarHtmlReciboEmitido(datos: DatosEmailRecibo): { subject: string; html: string } {
  const edificio = datos.edificioNombre || DEFAULT_EDIFICIO
  const portal = datos.portalUrl || DEFAULT_PORTAL_URL
  const banco = datos.bancoNombre || DEFAULT_BANCO
  const cuenta = datos.cuentaNumero || DEFAULT_CUENTA
  const titular = datos.titularNombre || DEFAULT_TITULAR
  const rif = datos.cedulaRif || DEFAULT_RIF
  const cedula = datos.cedula_cuenta || rif
  const tipoCuenta = datos.tipo_cuenta || 'Cuenta Corriente'
  const pmoTel = datos.pago_movil_telefono || datos.telefonoPagoMovil || ''
  const pmoBanco = datos.pago_movil_banco || banco
  const pmoCedula = datos.pago_movil_cedula || cedula
  const zelleEmail = datos.zelle_email || ''

  const tasaBcvReal = (datos.tasaBcv && datos.tasaBcv > 1)
    ? datos.tasaBcv
    : getTasaBcvNumerica(datos.totalUsd > 0 && datos.totalBs > 0 ? parseFloat((datos.totalBs / datos.totalUsd).toFixed(4)) : null)

  const primaryColor = datos.colorPrimario || (typeof window !== 'undefined' ? localStorage.getItem('domus_primary_color') : null) || '#f97316'

  const subject = `🏢 Aviso de Cobro Condominio — ${datos.mesLabel.toUpperCase()} ${datos.anio} | Apto. ${datos.apartamentoNumero}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#0b0f17;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e2e8f0;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#0b0f17;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#131926;border-radius:18px;border:1px solid #1e293b;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.6);">
          
          <!-- HEADER -->
          <tr>
            <td style="background:linear-gradient(135deg, #1e293b 0%, #0f172a 100%);padding:30px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.08);">
              <div style="font-size:38px;margin-bottom:6px;">🏢</div>
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:800;letter-spacing:-0.5px;">${edificio.toUpperCase()}</h1>
              <p style="margin:6px 0 0;color:${primaryColor};font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;">
                AVISO DE COBRO — RECIBO DE CONDOMINIO
              </p>
              <div style="display:inline-block;background:${primaryColor}22;border:1px solid ${primaryColor}66;border-radius:20px;padding:4px 14px;margin-top:12px;font-size:12px;color:${primaryColor};font-weight:700;">
                🗓️ Período Facturado: ${datos.mesLabel.toUpperCase()} ${datos.anio}
              </div>
            </td>
          </tr>

          <!-- CUERPO -->
          <tr>
            <td style="padding:32px 28px;">
              <p style="margin:0 0 16px;font-size:15px;color:#f8fafc;line-height:1.5;">
                Estimado(a) <strong>${datos.propietarioNombre ? datos.propietarioNombre.trim() : `Propietario del Apartamento ${datos.apartamentoNumero}`}</strong>,
              </p>
              <p style="margin:0 0 24px;font-size:14px;color:#94a3b8;line-height:1.6;">
                Le informamos que ha sido emitido formalmente el recibo de gastos comunes de condominio correspondiente a su inmueble:
              </p>

              <!-- TARJETA DE MONTOS -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background:#090d14;border:1px solid #1e293b;border-radius:14px;margin-bottom:24px;overflow:hidden;">
                <tr>
                  <td style="padding:18px 20px;border-bottom:1px solid #1e293b;">
                    <table width="100%">
                      <tr>
                        <td style="font-size:12px;color:#64748b;text-transform:uppercase;font-weight:700;letter-spacing:1px;">Inmueble</td>
                        <td align="right" style="font-size:16px;color:#fff;font-weight:800;">Apto. ${datos.apartamentoNumero} ${datos.alicuotaPct ? `· Alícuota: ${datos.alicuotaPct}` : ''}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td style="padding:20px;background:${primaryColor}0d;">
                    <div style="font-size:12px;color:${primaryColor};text-transform:uppercase;font-weight:700;margin-bottom:6px;">Total a pagar por su cuota:</div>
                    <div style="font-size:30px;color:#ffffff;font-weight:900;letter-spacing:-0.5px;">
                      $ ${fmtUsd(datos.totalUsd)} <span style="font-size:14px;color:${primaryColor};font-weight:700;">USD</span>
                    </div>
                    <div style="font-size:18px;color:#eab308;font-weight:700;margin-top:4px;">
                      Bs. ${fmtBs(datos.totalBs)}
                    </div>
                    <div style="font-size:11px;color:#64748b;margin-top:6px;">
                      Calculado a la Tasa Oficial BCV: <strong>${fmtBs(tasaBcvReal)} Bs/$</strong>
                    </div>
                  </td>
                </tr>
              </table>

              <div style="background:#0e131d;border:1px solid #1e293b;border-radius:14px;padding:20px;margin-bottom:28px;">
                <div style="font-size:12px;color:#38bdf8;font-weight:800;text-transform:uppercase;letter-spacing:1px;margin-bottom:14px;">
                  🏦 Opciones de Pago Disponibles:
                </div>

                <!-- TRANSFERENCIA BANCARIA -->
                <div style="margin-bottom:14px;">
                  <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;border-bottom:1px solid #1e293b;padding-bottom:4px;">💳 Transferencia Bancaria</div>
                  <table width="100%" style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                    <tr><td style="width:130px;color:#64748b;">Banco:</td><td><strong>${banco}</strong></td></tr>
                    <tr><td style="color:#64748b;">Cédula:</td><td><strong>${cedula}</strong></td></tr>
                    <tr><td style="color:#64748b;">Tipo de Cuenta:</td><td>${tipoCuenta}</td></tr>
                    <tr><td style="color:#64748b;">Nro de Cuenta:</td><td><strong style="font-family:monospace;letter-spacing:0.5px;color:#fff;">${cuenta}</strong></td></tr>
                    <tr><td style="color:#64748b;">Titular:</td><td><strong>${titular}</strong></td></tr>
                  </table>
                </div>

                ${(pmoTel || pmoBanco) ? `
                <!-- PAGO MÓVIL -->
                <div style="margin-bottom:14px;">
                  <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;border-bottom:1px solid #1e293b;padding-bottom:4px;">📱 Pago Móvil</div>
                  <table width="100%" style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                    <tr><td style="width:130px;color:#64748b;">Banco:</td><td><strong>${pmoBanco}</strong></td></tr>
                    <tr><td style="color:#64748b;">Cédula:</td><td><strong>${pmoCedula}</strong></td></tr>
                    <tr><td style="color:#64748b;">Teléfono:</td><td><strong style="color:#fff;">${pmoTel}</strong></td></tr>
                  </table>
                </div>` : ''}

                ${zelleEmail ? `
                <!-- ZELLE -->
                <div>
                  <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;border-bottom:1px solid #1e293b;padding-bottom:4px;">💵 Zelle</div>
                  <table width="100%" style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                    <tr><td style="width:130px;color:#64748b;">Correo:</td><td><strong style="color:#fff;">${zelleEmail}</strong></td></tr>
                  </table>
                </div>` : ''}
              </div>

              <!-- BOTÓN CTA -->
              <div style="text-align:center;margin-bottom:28px;">
                <a href="${portal}/recibos" target="_blank" style="display:inline-block;background:${primaryColor};color:#ffffff;text-decoration:none;padding:14px 32px;border-radius:12px;font-size:14px;font-weight:800;box-shadow:0 6px 20px ${primaryColor}66;">
                  💳 Reportar Pago y Ver Recibo Oficial →
                </a>
              </div>

              <p style="margin:0;font-size:12px;color:#64748b;text-align:center;line-height:1.5;">
                Una vez realizado su pago por transferencia o pago móvil, ingrese al enlace para registrar la referencia y conciliar su solvencia administrativa.
              </p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#090d14;padding:20px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;">
              © ${new Date().getFullYear()} ${edificio} · Sistema de Notificaciones Administrativas Automatizadas
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

// ── 2. PLANTILLA: RECORDATORIO DE IMPAGO / CARTERA MOROSA (CADA 3 DÍAS) ────────
export function generarHtmlRecordatorioMora(datos: DatosEmailMora): { subject: string; html: string } {
  const edificio = datos.edificioNombre || DEFAULT_EDIFICIO
  const portal = datos.portalUrl || DEFAULT_PORTAL_URL
  const banco = datos.bancoNombre || DEFAULT_BANCO
  const cuenta = datos.cuentaNumero || DEFAULT_CUENTA
  const titular = datos.titularNombre || DEFAULT_TITULAR
  const rif = datos.cedulaRif || DEFAULT_RIF

  const subject = `⚠️ Recordatorio de Pago — Cuota Pendiente de Condominio | Apto. ${datos.apartamentoNumero}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#0b0f17;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e2e8f0;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#0b0f17;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#131926;border-radius:18px;border:1px solid #334155;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.6);">
          
          <!-- HEADER -->
          <tr>
            <td style="background:linear-gradient(135deg, #1e1b4b 0%, #0f172a 100%);padding:30px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.08);">
              <div style="font-size:38px;margin-bottom:6px;">⚠️</div>
              <h1 style="margin:0;color:#ffffff;font-size:20px;font-weight:800;letter-spacing:-0.5px;">${edificio.toUpperCase()} · ADMINISTRACIÓN</h1>
              <p style="margin:6px 0 0;color:#f43f5e;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:1.5px;">
                RECORDATORIO DE DEUDA Y SALDO PENDIENTE
              </p>
            </td>
          </tr>

          <!-- CUERPO -->
          <tr>
            <td style="padding:32px 28px;">
              <p style="margin:0 0 16px;font-size:15px;color:#f8fafc;line-height:1.5;">
                Estimado(a) <strong>${datos.propietarioNombre ? datos.propietarioNombre.trim() : `Propietario del Apto. ${datos.apartamentoNumero}`}</strong>,
              </p>
              <p style="margin:0 0 24px;font-size:14px;color:#94a3b8;line-height:1.6;">
                Nos comunicamos cordialmente desde la Administración para recordarle que su inmueble mantiene un saldo de condominio pendiente por liquidar:
              </p>

              <!-- TARJETA DE DEUDA -->
              <div style="background:#090d14;border:1px solid rgba(244,63,94,0.3);border-radius:14px;padding:22px;margin-bottom:24px;">
                <table width="100%">
                  <tr>
                    <td style="font-size:13px;color:#cbd5e1;">Apartamento:</td>
                    <td align="right" style="font-size:16px;color:#fff;font-weight:800;">Apto. ${datos.apartamentoNumero}</td>
                  </tr>
                  <tr>
                    <td style="font-size:13px;color:#cbd5e1;padding-top:8px;">Tiempo atrasado:</td>
                    <td align="right" style="font-size:14px;color:#f43f5e;font-weight:700;padding-top:8px;">${datos.mesesMora} meses pendientes</td>
                  </tr>
                  ${datos.accionLegalTitulo ? `
                  <tr>
                    <td style="font-size:13px;color:#cbd5e1;padding-top:8px;">Estado Administrativo:</td>
                    <td align="right" style="font-size:13px;color:#c084fc;font-weight:700;padding-top:8px;">${datos.accionLegalTitulo}</td>
                  </tr>` : ''}
                </table>

                <div style="margin-top:16px;padding-top:16px;border-top:1px solid #1e293b;text-align:center;">
                  <div style="font-size:11px;color:#64748b;text-transform:uppercase;font-weight:700;margin-bottom:4px;">Monto total a regularizar:</div>
                  <div style="font-size:28px;color:#ffffff;font-weight:900;">
                    $ ${fmtUsd(datos.montoUsd)} <span style="font-size:14px;color:#f43f5e;">USD</span>
                  </div>
                  ${datos.montoBs > 0 ? `
                  <div style="font-size:16px;color:#eab308;font-weight:700;margin-top:4px;">
                    Bs. ${fmtBs(datos.montoBs)}
                  </div>` : ''}
                </div>
              </div>

              <!-- DATOS BANCARIOS -->
              <div style="background:#0e131d;border:1px solid #1e293b;border-radius:14px;padding:20px;margin-bottom:26px;">
                <div style="font-size:12px;color:#38bdf8;font-weight:800;text-transform:uppercase;letter-spacing:1px;margin-bottom:10px;">
                  🏦 Cuentas para Pago o Convenio:
                </div>
                <div style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                  • <strong>Banco:</strong> ${banco}<br/>
                  • <strong>Cuenta Corriente:</strong> <span style="font-family:monospace;color:#fff;">${cuenta}</span><br/>
                  • <strong>Titular:</strong> ${titular}<br/>
                  • <strong>C.I. / RIF:</strong> ${rif}
                </div>
              </div>

              <!-- BOTÓN CTA -->
              <div style="text-align:center;margin-bottom:24px;">
                <a href="${portal}/mora" target="_blank" style="display:inline-block;background:linear-gradient(135deg, #e11d48 0%, #be123c 100%);color:#ffffff;text-decoration:none;padding:14px 32px;border-radius:12px;font-size:14px;font-weight:800;box-shadow:0 6px 20px rgba(225, 29, 72, 0.4);">
                  💳 Consultar Mi Estado y Regularizar →
                </a>
              </div>

              <p style="margin:0;font-size:12px;color:#64748b;text-align:center;line-height:1.5;">
                Le invitamos a ponerse al día o comunicarse con la Junta de Condominio para coordinar un convenio de pago y preservar el buen funcionamiento de los servicios del edificio.
              </p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#090d14;padding:18px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;">
              Este es un recordatorio automático enviado cada 3 días según las normas de cobranza de ${edificio}.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

// ── 3. PLANTILLA: PAGO CONFIRMADO, SOLVENCIA Y AGRADECIMIENTO ─────────────────
export function generarHtmlPagoAprobado(datos: DatosEmailPagoAprobado): { subject: string; html: string } {
  const edificio = datos.edificioNombre || DEFAULT_EDIFICIO
  const portal = datos.portalUrl || DEFAULT_PORTAL_URL
  const fechaStr = datos.fechaPago
    ? new Date(datos.fechaPago).toLocaleDateString('es-VE', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
    : new Date().toLocaleDateString('es-VE')

  const subject = `✅ ¡Gracias por su Pago! — ${edificio} | Apto. ${datos.apartamentoNumero}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#0b0f17;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e2e8f0;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#0b0f17;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#131926;border-radius:18px;border:1px solid #1e293b;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.6);">
          
          <!-- HEADER -->
          <tr>
            <td style="background:linear-gradient(135deg, #064e3b 0%, #0f172a 100%);padding:32px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.08);">
              <div style="display:inline-block;background:linear-gradient(135deg,#10b981,#059669);border-radius:50%;width:64px;height:64px;line-height:64px;font-size:32px;text-align:center;color:#fff;margin-bottom:12px;box-shadow:0 6px 16px rgba(16,185,129,0.4);">
                ✓
              </div>
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:800;letter-spacing:-0.5px;">¡PAGO RECIBIDO — MUCHAS GRACIAS POR SU PAGO!</h1>
              <p style="margin:6px 0 0;color:#34d399;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;">
                ${edificio.toUpperCase()} · COMPROBANTE Y CONSTANCIA DE PAGO
              </p>
            </td>
          </tr>

          <!-- CUERPO -->
          <tr>
            <td style="padding:32px 28px;">
              <p style="margin:0 0 16px;font-size:16px;color:#f8fafc;line-height:1.5;">
                Estimado(a) <strong>${datos.propietarioNombre ? datos.propietarioNombre.trim() : `Copropietario del Apto. ${datos.apartamentoNumero}`}</strong>,
              </p>
              
              <!-- MENSAJE DE AGRADECIMIENTO DESTACADO -->
              <div style="background:rgba(16, 185, 129, 0.08);border:1px solid rgba(16, 185, 129, 0.35);border-radius:14px;padding:18px;margin-bottom:24px;text-align:center;">
                <div style="font-size:16px;color:#4ade80;font-weight:800;margin-bottom:4px;">
                  🌟 ¡Muchas gracias por su pago y por apoyar a la comunidad!
                </div>
                <div style="font-size:13px;color:#94a3b8;line-height:1.5;">
                  Su valioso aporte ha sido validado exitosamente en el sistema de condominio y aplicado a su cuenta. Gracias por su compromiso con el mantenimiento y operatividad de nuestra comunidad.
                </div>
              </div>

              <!-- DETALLES DEL COMPROBANTE -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background:#090d14;border:1px solid #1e293b;border-radius:14px;margin-bottom:24px;overflow:hidden;">
                <tr>
                  <td style="padding:16px 20px;border-bottom:1px solid #1e293b;">
                    <table width="100%">
                      <tr>
                        <td style="font-size:12px;color:#64748b;text-transform:uppercase;font-weight:700;">Inmueble</td>
                        <td align="right" style="font-size:15px;color:#fff;font-weight:800;">Apartamento ${datos.apartamentoNumero}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td style="padding:16px 20px;border-bottom:1px solid #1e293b;">
                    <table width="100%">
                      <tr>
                        <td style="font-size:12px;color:#64748b;text-transform:uppercase;font-weight:700;">Monto Aprobado</td>
                        <td align="right" style="font-size:20px;color:#10b981;font-weight:900;">
                          $ ${fmtUsd(datos.montoUsd)} USD <span style="font-size:14px;color:#94a3b8;">(${fmtBs(datos.montoBs)} Bs)</span>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                ${datos.referencia ? `
                <tr>
                  <td style="padding:14px 20px;border-bottom:1px solid #1e293b;">
                    <table width="100%">
                      <tr>
                        <td style="font-size:12px;color:#64748b;">Nro. Referencia:</td>
                        <td align="right" style="font-size:13px;color:#fff;font-family:monospace;font-weight:700;">${datos.referencia}</td>
                      </tr>
                    </table>
                  </td>
                </tr>` : ''}
                <tr>
                  <td style="padding:14px 20px;">
                    <table width="100%">
                      <tr>
                        <td style="font-size:12px;color:#64748b;">Fecha de Verificación:</td>
                        <td align="right" style="font-size:13px;color:#cbd5e1;text-transform:capitalize;">${fechaStr}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <!-- BOTÓN CTA: DESCARGAR RECIBO -->
              <div style="text-align:center;margin-bottom:24px;">
                <a href="${portal}/recibos" target="_blank" style="display:inline-block;background:linear-gradient(135deg, #10b981 0%, #059669 100%);color:#ffffff;text-decoration:none;padding:14px 34px;border-radius:12px;font-size:14px;font-weight:800;box-shadow:0 6px 20px rgba(16, 185, 129, 0.35);">
                  📥 Descargar Recibo Oficial Certificado (PDF) →
                </a>
              </div>

              <p style="margin:0;font-size:12px;color:#64748b;text-align:center;">
                Su recibo oficial con firma de solvencia y sello de la administración se encuentra archivado y disponible para descargar en su portal en cualquier momento.
              </p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#090d14;padding:18px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;">
              © ${new Date().getFullYear()} ${edificio} · Constancia de Pago Electrónica
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

// ── 3b. PLANTILLA: NOTIFICACIÓN DE CUOTA ESPECIAL / COMUNAL DE GAS ───────────
export function generarHtmlCuotaGas(datos: DatosEmailCuotaGas): { subject: string; html: string } {
  const edificio = datos.edificioNombre || DEFAULT_EDIFICIO
  const portal = datos.portalUrl || DEFAULT_PORTAL_URL
  const banco = datos.banco || DEFAULT_BANCO
  const titular = datos.titular || DEFAULT_TITULAR
  const rif = datos.rifCedula || DEFAULT_RIF
  const telefono = datos.telefono || ''
  const esEspecial = !!datos.esCuotaEspecial

  const subject = esEspecial
    ? `⛽ Cuota Especial de Gas — Apto. ${datos.apartamentoNumero} | ${edificio}`
    : `⛽ Notificación de Cuota de Gas Comunal — Apto. ${datos.apartamentoNumero} | ${edificio}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#07090e;font-family:'Segoe UI',Roboto,-apple-system,BlinkMacSystemFont,sans-serif;color:#e2e8f0;line-height:1.5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#07090e;padding:30px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width:580px;background-color:#0f172a;border-radius:18px;border:1px solid #1e293b;overflow:hidden;box-shadow:0 16px 40px rgba(0,0,0,0.6);" cellspacing="0" cellpadding="0">
          
          <!-- BANNER SUPERIOR -->
          <tr>
            <td style="background:linear-gradient(135deg, ${esEspecial ? '#dc2626 0%, #ea580c 100%' : '#ea580c 0%, #d97706 100%'});padding:28px 24px;text-align:center;">
              <div style="font-size:32px;line-height:1;margin-bottom:8px;">⛽</div>
              <div style="display:inline-block;background-color:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.2);padding:4px 14px;border-radius:999px;font-size:11px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:#ffffff;margin-bottom:10px;">
                ${esEspecial ? '⚡ Cuota Especial de Gas' : 'Servicio de Gas Comunal'}
              </div>
              <h1 style="margin:0;font-size:22px;font-weight:900;color:#ffffff;letter-spacing:-0.3px;">
                ${edificio}
              </h1>
            </td>
          </tr>

          <!-- CONTENIDO PRINCIPAL -->
          <tr>
            <td style="padding:28px 24px;">
              <p style="margin:0 0 16px;font-size:14px;color:#94a3b8;">
                Estimado(a) residente del <strong style="color:#ffffff;">Apartamento ${datos.apartamentoNumero}</strong>${datos.propietarioNombre ? ` (${datos.propietarioNombre})` : ''}:
              </p>
              <p style="margin:0 0 20px;font-size:13.5px;color:#cbd5e1;line-height:1.6;">
                La administración ha establecido una <strong style="color:${esEspecial ? '#f87171' : '#fb923c'};">${esEspecial ? 'Cuota Especial / Extraordinaria' : 'Cuota Comunitaria'}</strong> para la recarga del tanque central y continuidad del servicio de gas del edificio:
              </p>

              <!-- TARJETA DEL MONTO -->
              <div style="background-color:#1e293b;border-radius:14px;border:1px solid ${esEspecial ? 'rgba(239, 68, 68, 0.4)' : 'rgba(249, 115, 22, 0.35)'};padding:20px;text-align:center;margin-bottom:24px;">
                <div style="font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:6px;">
                  ${datos.tituloCuota}
                </div>
                <div style="font-size:32px;font-weight:900;color:#ffffff;line-height:1.2;margin-bottom:4px;">
                  Bs. ${fmtBs(datos.montoBs)}
                </div>
                <div style="font-size:13px;color:#94a3b8;font-weight:600;">
                  ≈ $${fmtUsd(datos.montoUsd)} USD <span style="font-size:11px;color:#64748b;">(Tasa BCV: ${fmtBs(datos.tasaBcv)} Bs/$)</span>
                </div>
                ${datos.fechaLimite ? `
                <div style="display:inline-block;margin-top:12px;background-color:rgba(239, 68, 68, 0.15);border:1px solid rgba(239, 68, 68, 0.3);color:#fca5a5;padding:4px 12px;border-radius:6px;font-size:11.5px;font-weight:700;">
                  ⏳ Fecha Límite de Recaudación: ${datos.fechaLimite}
                </div>
                ` : ''}
              </div>

              <!-- DATOS BANCARIOS PARA PAGO MÓVIL / TRANSFERENCIA -->
              <div style="background-color:#0b1120;border:1px solid #1e293b;border-radius:12px;padding:16px 18px;margin-bottom:24px;">
                <div style="font-size:12px;font-weight:800;color:#38bdf8;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:10px;">
                  💳 Datos de Pago (Exclusivo Cuenta de Gas)
                </div>
                <table style="width:100%;font-size:12.5px;color:#cbd5e1;" cellspacing="0" cellpadding="4">
                  <tr>
                    <td style="color:#64748b;width:35%;">Banco:</td>
                    <td style="color:#ffffff;font-weight:700;">${banco}</td>
                  </tr>
                  ${telefono ? `
                  <tr>
                    <td style="color:#64748b;">Pago Móvil:</td>
                    <td style="color:#ffffff;font-weight:700;">${telefono}</td>
                  </tr>
                  ` : ''}
                  ${rif ? `
                  <tr>
                    <td style="color:#64748b;">C.I. / RIF:</td>
                    <td style="color:#ffffff;font-weight:700;">${rif}</td>
                  </tr>
                  ` : ''}
                  <tr>
                    <td style="color:#64748b;">Titular:</td>
                    <td style="color:#ffffff;font-weight:700;">${titular}</td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Concepto:</td>
                    <td style="color:#fb923c;font-weight:700;">Gas Apto ${datos.apartamentoNumero}</td>
                  </tr>
                </table>
              </div>

              <!-- BOTÓN CTA -->
              <div style="text-align:center;margin-bottom:20px;">
                <a href="${portal}/gas" target="_blank" style="display:inline-block;background:linear-gradient(135deg, #f97316 0%, #ea580c 100%);color:#ffffff;text-decoration:none;padding:14px 32px;border-radius:12px;font-size:14px;font-weight:800;box-shadow:0 6px 20px rgba(249, 115, 22, 0.4);">
                  Reportar Pago de Gas en mi Portal →
                </a>
              </div>

              <p style="margin:0;font-size:11.5px;color:#64748b;text-align:center;line-height:1.5;">
                *Nota: Este pago es independiente del recibo ordinario de condominio. Una vez efectuado el pago móvil o transferencia, ingresa a tu portal para registrar el número de referencia.
              </p>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#090d14;padding:16px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;">
              © ${new Date().getFullYear()} ${edificio} · Servicio de Gas Comunal
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

export interface EmailAttachment {
  filename: string
  content: string // base64
}

// ── 4. FUNCIÓN DISPARADORA DEL ENVÍO DE EMAIL ────────────────────────────────
export async function enviarEmail(params: {
  to: string
  subject: string
  html: string
  attachments?: EmailAttachment[]
}): Promise<{ ok: boolean; error?: string }> {
  const { to, subject, html, attachments } = params
  if (!to || !to.includes('@')) {
    return { ok: false, error: 'Dirección de correo inválida o no registrada' }
  }

  // 1. Intentar llamar a Supabase Edge Function 'enviar-email'
  try {
    const { data, error } = await supabase.functions.invoke('enviar-email', {
      body: { to, subject, html, attachments },
    })
    if (!error && (data?.ok || data?.id)) {
      return { ok: true }
    }
    if (error) {
      let errMsg = error.message
      if ((error as any).context && typeof (error as any).context.json === 'function') {
        try {
          const body = await (error as any).context.json()
          if (body?.error) errMsg = body.error
        } catch (err) { logger.debug('emailService', 'Fallback controlado', err) }
      }
      if (errMsg.includes('only send testing emails to your own email address')) {
        return {
          ok: false,
          error: 'Modo de prueba Resend: Solo permite enviar al correo titular de la cuenta Resend. Para enviar a otros residentes, verifica un dominio en resend.com/domains.'
        }
      }
      return { ok: false, error: errMsg }
    }
  } catch (edgeErr: unknown) {
    console.debug('[EmailService] Error invocando Edge Function, probando envío directo:', edgeErr)
  }

  // 2. Intentar llamar a la API de Resend directamente si hay clave en entorno
  const resendApiKey = (import.meta as any).env?.VITE_RESEND_API_KEY
  if (resendApiKey) {
    try {
      const payload: Record<string, any> = {
        from: `${DEFAULT_EDIFICIO} <onboarding@resend.dev>`,
        to,
        subject,
        html,
      }
      if (attachments && attachments.length > 0) {
        payload.attachments = attachments
      }
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      const resData = await res.json()
      if (res.ok) {
        return { ok: true }
      }
      if (resData?.message?.includes('only send testing emails to your own email address')) {
        return {
          ok: false,
          error: 'Modo de prueba Resend: Solo permite enviar al correo titular de la cuenta Resend. Para enviar a otros residentes, verifica un dominio en resend.com/domains.'
        }
      }
      return { ok: false, error: resData?.message || 'Error en servicio Resend' }
    } catch (err: unknown) {
      return { ok: false, error: getErrorMessage(err) || 'Error de conexión enviando email' }
    }
  }

  // 3. Si no hay proveedor configurado
  console.warn(`[EmailService] ⚠️ No se pudo enviar correo a "${to}": Falta proveedor de correo. Asunto:`, subject)
  return {
    ok: false,
    error: 'Servicio de correo no configurado. Se requiere configurar la API Key de Resend en Supabase o en .env.local.'
  }
}

// ── DISPARADORES DE ALTO NIVEL ────────────────────────────────────────────────

/**
 * Dispara el email de emisión de recibo
 */
export async function despacharEmailRecibo(datos: DatosEmailRecibo): Promise<{ ok: boolean; error?: string }> {
  const { subject, html } = generarHtmlReciboEmitido(datos)
  return enviarEmail({ to: datos.destinatarioEmail, subject, html })
}

/**
 * Dispara el email de recordatorio de mora (con verificación de 3 días)
 */
export async function despacharEmailRecordatorioMora(
  datos: DatosEmailMora,
  forzar: boolean = false
): Promise<{ ok: boolean; omitidoPorFrecuencia?: boolean; error?: string }> {
  const claveApto = datos.apartamentoId || datos.apartamentoNumero

  if (!forzar && !esElegibleRecordatorio3Dias(claveApto)) {
    return { ok: true, omitidoPorFrecuencia: true }
  }

  const { subject, html } = generarHtmlRecordatorioMora(datos)
  const res = await enviarEmail({ to: datos.destinatarioEmail, subject, html })

  if (res.ok) {
    registrarRecordatorioEnviado(claveApto)
  }

  return res
}

/**
 * Dispara el email de pago aprobado y solvencia
 */
export async function despacharEmailPagoAprobado(datos: DatosEmailPagoAprobado): Promise<{ ok: boolean; error?: string }> {
  const { subject, html } = generarHtmlPagoAprobado(datos)
  return enviarEmail({ to: datos.destinatarioEmail, subject, html })
}

/**
 * Dispara el email de cuota especial o comunal de gas
 */
export async function despacharEmailCuotaGas(datos: DatosEmailCuotaGas): Promise<{ ok: boolean; error?: string }> {
  const { subject, html } = generarHtmlCuotaGas(datos)
  return enviarEmail({ to: datos.destinatarioEmail, subject, html })
}

// ── 5. PLANTILLA: RECORDATORIO DE RECIBO CON DESCARGA DIRECTA DE PDF ─────────
export function generarHtmlRecordatorioReciboDirecto(datos: DatosEmailRecordatorioRecibo): { subject: string; html: string } {
  const edificio = datos.edificioNombre || DEFAULT_EDIFICIO
  const portal = datos.portalUrl || getBasePortalUrl()
  const banco = datos.bancoNombre || DEFAULT_BANCO
  const cuenta = datos.cuentaNumero || DEFAULT_CUENTA
  const titular = datos.titularNombre || DEFAULT_TITULAR
  const rif = datos.cedulaRif || DEFAULT_RIF
  const cedula = datos.cedula_cuenta || rif
  const tipoCuenta = datos.tipo_cuenta || 'Cuenta Corriente'
  const pmoTel = datos.pago_movil_telefono || datos.telefonoPagoMovil || ''
  const pmoBanco = datos.pago_movil_banco || banco
  const pmoCedula = datos.pago_movil_cedula || cedula
  const zelleEmail = datos.zelle_email || ''

  const tasaBcvReal = (datos.tasaBcv && datos.tasaBcv > 1)
    ? datos.tasaBcv
    : getTasaBcvNumerica(datos.totalUsd > 0 && datos.totalBs > 0 ? parseFloat((datos.totalBs / datos.totalUsd).toFixed(4)) : null)

  const primaryColor = datos.colorPrimario || (typeof window !== 'undefined' ? localStorage.getItem('domus_primary_color') : null) || '#f97316'
  const encodedNombre = datos.propietarioNombre ? encodeURIComponent(datos.propietarioNombre.trim()) : ''
  const downloadUrl = `${portal}/descargar-recibo/${datos.reciboId}${encodedNombre ? `?nombre=${encodedNombre}` : ''}`

  const subject = `🏢 Recordatorio de Recibo de Condominio — ${datos.mesLabel.toUpperCase()} ${datos.anio} | Apto. ${datos.apartamentoNumero}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#0b0f17;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e2e8f0;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#0b0f17;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#131926;border-radius:18px;border:1px solid #1e293b;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.6);">
          
          <!-- HEADER -->
          <tr>
            <td style="background:linear-gradient(135deg, #1e293b 0%, #0f172a 100%);padding:30px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.08);">
              <div style="font-size:38px;margin-bottom:6px;">🏢</div>
              <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:800;letter-spacing:-0.5px;">${edificio.toUpperCase()}</h1>
              <p style="margin:6px 0 0;color:${primaryColor};font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;">
                RECORDATORIO DE RECIBO DE CONDOMINIO
              </p>
              <div style="display:inline-block;background:${primaryColor}22;border:1px solid ${primaryColor}66;border-radius:20px;padding:4px 14px;margin-top:12px;font-size:12px;color:${primaryColor};font-weight:700;">
                🗓️ Período Facturado: ${datos.mesLabel.toUpperCase()} ${datos.anio}
              </div>
            </td>
          </tr>

          <!-- CUERPO -->
          <tr>
            <td style="padding:32px 28px;">
              <p style="margin:0 0 16px;font-size:15px;color:#f8fafc;line-height:1.5;">
                Estimado(a) <strong>${datos.propietarioNombre ? datos.propietarioNombre.trim() : `Propietario del Apartamento ${datos.apartamentoNumero}`}</strong>,
              </p>
              <p style="margin:0 0 24px;font-size:14px;color:#94a3b8;line-height:1.6;">
                Nos comunicamos cordialmente desde la Administración para recordarle el recibo de gastos comunes de condominio correspondiente a su inmueble:
              </p>

              <!-- TARJETA DE MONTOS -->
              <table width="100%" cellpadding="0" cellspacing="0" style="background:#090d14;border:1px solid #1e293b;border-radius:14px;margin-bottom:24px;overflow:hidden;">
                <tr>
                  <td style="padding:18px 20px;border-bottom:1px solid #1e293b;">
                    <table width="100%">
                      <tr>
                        <td style="font-size:12px;color:#64748b;text-transform:uppercase;font-weight:700;letter-spacing:1px;">Inmueble</td>
                        <td align="right" style="font-size:16px;color:#fff;font-weight:800;">Apto. ${datos.apartamentoNumero} ${datos.alicuotaPct ? `· Alícuota: ${datos.alicuotaPct}` : ''}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
                <tr>
                  <td style="padding:20px;background:${primaryColor}0d;">
                    <div style="font-size:12px;color:${primaryColor};text-transform:uppercase;font-weight:700;margin-bottom:6px;">Total de la cuota mensual:</div>
                    <div style="font-size:32px;color:#ffffff;font-weight:900;letter-spacing:-0.5px;">
                      $ ${fmtUsd(datos.totalUsd)} <span style="font-size:14px;color:${primaryColor};font-weight:700;">USD</span>
                    </div>
                    <div style="font-size:18px;color:#eab308;font-weight:700;margin-top:4px;">
                      Bs. ${fmtBs(datos.totalBs)}
                    </div>
                    <div style="font-size:11px;color:#64748b;margin-top:6px;">
                      Calculado a la Tasa Oficial BCV: <strong>${fmtBs(tasaBcvReal)} Bs/$</strong>
                    </div>
                  </td>
                </tr>
              </table>

              <!-- BOTÓN CTA: DESCARGA DIRECTA DE PDF SIN LOGIN -->
              <div style="text-align:center;margin:28px 0 16px;">
                <a href="${downloadUrl}" target="_blank" style="display:inline-block;background:linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%);color:#ffffff;text-decoration:none;padding:16px 36px;border-radius:12px;font-size:15px;font-weight:800;letter-spacing:0.3px;box-shadow:0 8px 24px rgba(37, 99, 235, 0.45);">
                  📥 Descargar Recibo Oficial (PDF) →
                </a>
                <p style="margin:10px 0 0;font-size:12px;color:#38bdf8;font-weight:600;line-height:1.4;">
                  ⚡ Descarga directa inmediata: No requiere usuario, contraseña ni entrar a la app.
                </p>
              </div>

              <!-- DATOS BANCARIOS -->
              <div style="background:#0e131d;border:1px solid #1e293b;border-radius:14px;padding:20px;margin-bottom:24px;">
                <div style="font-size:12px;color:#38bdf8;font-weight:800;text-transform:uppercase;letter-spacing:1px;margin-bottom:14px;">
                  🏦 Cuentas Oficiales para su Pago:
                </div>

                <!-- TRANSFERENCIA BANCARIA -->
                <div style="margin-bottom:14px;">
                  <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;border-bottom:1px solid #1e293b;padding-bottom:4px;">💳 Transferencia Bancaria</div>
                  <table width="100%" style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                    <tr><td style="width:130px;color:#64748b;">Banco:</td><td><strong>${banco}</strong></td></tr>
                    <tr><td style="color:#64748b;">Cédula/RIF:</td><td><strong>${cedula}</strong></td></tr>
                    <tr><td style="color:#64748b;">Tipo de Cuenta:</td><td>${tipoCuenta}</td></tr>
                    <tr><td style="color:#64748b;">Nro de Cuenta:</td><td><strong style="font-family:monospace;letter-spacing:0.5px;color:#fff;">${cuenta}</strong></td></tr>
                    <tr><td style="color:#64748b;">Titular:</td><td><strong>${titular}</strong></td></tr>
                  </table>
                </div>

                ${(pmoTel || pmoBanco) ? `
                <!-- PAGO MÓVIL -->
                <div style="margin-bottom:14px;">
                  <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;border-bottom:1px solid #1e293b;padding-bottom:4px;">📱 Pago Móvil</div>
                  <table width="100%" style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                    <tr><td style="width:130px;color:#64748b;">Banco:</td><td><strong>${pmoBanco}</strong></td></tr>
                    <tr><td style="color:#64748b;">Cédula:</td><td><strong>${pmoCedula}</strong></td></tr>
                    <tr><td style="color:#64748b;">Teléfono:</td><td><strong style="color:#fff;">${pmoTel}</strong></td></tr>
                  </table>
                </div>` : ''}

                ${zelleEmail ? `
                <!-- ZELLE -->
                <div>
                  <div style="font-size:11px;color:#64748b;font-weight:700;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;border-bottom:1px solid #1e293b;padding-bottom:4px;">💵 Zelle</div>
                  <table width="100%" style="font-size:13px;color:#cbd5e1;line-height:1.7;">
                    <tr><td style="width:130px;color:#64748b;">Correo:</td><td><strong style="color:#fff;">${zelleEmail}</strong></td></tr>
                  </table>
                </div>` : ''}
              </div>

              <!-- RECORDATORIO IMPORTANTE PARA EVITAR ACUMULACIONES -->
              <div style="background:rgba(234, 179, 8, 0.12);border:1px solid rgba(234, 179, 8, 0.4);border-radius:14px;padding:20px;margin-bottom:24px;text-align:center;">
                <div style="font-size:26px;margin-bottom:6px;">⚠️</div>
                <div style="font-size:13px;font-weight:800;color:#facc15;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;">
                  Recordatorio Importante de Pago
                </div>
                <p style="margin:0;font-size:13.5px;color:#f1f5f9;line-height:1.6;">
                  Estimado copropietario / residente: Le recordamos cordialmente que <strong>debe cancelar el pago de este recibo a la brevedad posible para evitar acumulaciones de deuda</strong> y posibles recargos por mora en su apartamento.
                </p>
                <p style="margin:8px 0 0;font-size:12px;color:#94a3b8;line-height:1.5;">
                  Mantener su cuota al día permite garantizar los servicios esenciales, seguridad y mantenimiento de toda nuestra comunidad.
                </p>
              </div>

              <!-- OPCIÓN DE REPORTAR PAGO EN LA PLATAFORMA -->
              <div style="text-align:center;margin-bottom:8px;">
                <a href="${portal}/login" target="_blank" style="display:inline-block;background:#1e293b;border:1px solid #334155;color:#f8fafc;text-decoration:none;padding:12px 24px;border-radius:10px;font-size:13px;font-weight:700;">
                  💳 Reportar Pago en la Plataforma →
                </a>
              </div>
            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#090d14;padding:20px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;">
              © ${new Date().getFullYear()} ${edificio} · Sistema de Notificaciones Administrativas Automatizadas
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

/**
 * Dispara el email de recordatorio de recibo con enlace de descarga directa de PDF sin login
 */
export async function despacharEmailRecordatorioRecibo(datos: DatosEmailRecordatorioRecibo): Promise<{ ok: boolean; error?: string }> {
  const { subject, html } = generarHtmlRecordatorioReciboDirecto(datos)
  return enviarEmail({ to: datos.destinatarioEmail, subject, html })
}

// ── 6. PLANTILLA: EXPEDIENTE LEGAL Y ESTADO DE CUENTA CONDOMINIAL ─────────────
export function generarHtmlExpedienteLegal(
  datos: ExpedienteLegalAptoData,
  notaAdicional?: string | null
): { subject: string; html: string } {
  const edificio = datos.edificio.nombre || DEFAULT_EDIFICIO
  const rif = datos.edificio.rif || 'J-12345678-9'
  const apto = datos.apartamento.numero
  const propNombre = datos.apartamento.propietario.nombre || 'Copropietario'
  const portal = getBasePortalUrl()
  const fechaHoyStr = new Date().toLocaleDateString('es-VE', { day: '2-digit', month: 'long', year: 'numeric' })
  const tieneDeuda = datos.metricas.deudaTotalUsd > 0.01 || datos.metricas.deudaTotalBs > 0.01
  const tieneSaldo = datos.metricas.saldoAFavorUsd > 0.01 || datos.metricas.saldoAFavorBs > 0.01
  const esSolvente = !tieneDeuda

  const banco = datos.edificio.banco || DEFAULT_BANCO
  const cuenta = datos.edificio.cuentaBancaria || DEFAULT_CUENTA
  const titular = datos.edificio.titularCuenta || DEFAULT_TITULAR

  const subject = `⚖️ Expediente Legal y Estado de Cuenta: Apartamento ${apto} · ${edificio}`

  // Renderizar filas de deudas si existen
  let deudasFilasHtml = ''
  if (datos.deudasDetalle && datos.deudasDetalle.length > 0) {
    deudasFilasHtml = datos.deudasDetalle.map(d => `
      <tr style="border-bottom:1px solid #1e293b;">
        <td style="padding:10px 8px;font-size:12.5px;color:#f1f5f9;">
          <strong>${d.concepto}</strong>
          <div style="font-size:11px;color:#64748b;">${d.categoria} · Corte: ${d.fechaCorte}</div>
        </td>
        <td style="padding:10px 8px;text-align:right;font-size:12.5px;color:#f87171;font-weight:700;">
          $${fmtUsd(d.montoUsd)}
        </td>
        <td style="padding:10px 8px;text-align:right;font-size:12px;color:#94a3b8;">
          Bs. ${fmtBs(d.montoBs)}
        </td>
      </tr>
    `).join('')
  }

  // Renderizar eventos recientes
  let timelineHtml = ''
  if (datos.lineaTiempo && datos.lineaTiempo.length > 0) {
    const ultimosEventos = datos.lineaTiempo.slice(-4).reverse()
    timelineHtml = ultimosEventos.map(ev => `
      <div style="padding:8px 12px;background:#0b1120;border-left:3px solid #f97316;border-radius:4px;margin-bottom:6px;">
        <div style="font-size:11px;color:#94a3b8;">${ev.fecha} · <strong style="color:#cbd5e1;">${ev.titulo}</strong></div>
        <div style="font-size:12px;color:#f1f5f9;">${ev.detalle || ''}</div>
      </div>
    `).join('')
  }

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#050811;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f1f5f9;-webkit-font-smoothing:antialiased;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#050811;padding:24px 12px;">
    <tr>
      <td align="center">
        <table width="100%" style="max-width:620px;background-color:#0e1626;border:1px solid #1e293b;border-radius:18px;overflow:hidden;box-shadow:0 15px 40px rgba(0,0,0,0.6);" cellpadding="0" cellspacing="0">
          
          <!-- TOP HEADER BANNER -->
          <tr>
            <td style="background:linear-gradient(135deg,#0a0f1d 0%,#182338 100%);padding:26px 24px;border-bottom:1px solid rgba(249,115,22,0.3);text-align:center;">
              <div style="display:inline-block;padding:5px 14px;background:rgba(249,115,22,0.15);border:1px solid rgba(249,115,22,0.4);border-radius:20px;font-size:11px;font-weight:800;color:#f97316;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px;">
                ⚖️ Documento Probatorio · LPH Arts. 13 y 14
              </div>
              <h1 style="margin:0 0 4px;font-size:20px;font-weight:900;color:#ffffff;letter-spacing:-0.3px;">
                ${edificio.toUpperCase()}
              </h1>
              <div style="font-size:12px;color:#94a3b8;font-weight:500;">
                RIF: ${rif} · Expediente Legal y Estado de Cuenta Inmobiliario
              </div>
            </td>
          </tr>

          <!-- CONTENIDO PRINCIPAL -->
          <tr>
            <td style="padding:24px 22px;">

              <!-- SALUDO Y ENCABEZADO -->
              <div style="margin-bottom:20px;">
                <p style="margin:0 0 6px;font-size:14px;color:#cbd5e1;line-height:1.5;">
                  Estimado(a) copropietario(a): <strong>${propNombre}</strong>,
                </p>
                <p style="margin:0;font-size:13px;color:#94a3b8;line-height:1.5;">
                  Por medio de la presente, la Administración y Junta de Condominio hace entrega formal del <strong>Expediente Legal y Estado de Cuenta Consolidado</strong> correspondiente al <strong>Apartamento ${apto}</strong>, emitido con fecha <strong>${fechaHoyStr}</strong>.
                </p>
              </div>

              ${notaAdicional ? `
              <!-- NOTA ADICIONAL DE LA ADMINISTRACIÓN -->
              <div style="background:rgba(249,115,22,0.08);border-left:4px solid #f97316;border-radius:8px;padding:14px 16px;margin-bottom:20px;">
                <div style="font-size:11.5px;font-weight:800;color:#f97316;text-transform:uppercase;margin-bottom:4px;letter-spacing:0.5px;">
                  📌 Mensaje de la Administración:
                </div>
                <div style="font-size:13px;color:#f8fafc;line-height:1.5;font-style:italic;">
                  "${notaAdicional}"
                </div>
              </div>` : ''}

              <!-- 4 KPI CARDS FINANCIERAS -->
              <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;">
                <tr>
                  <td width="50%" style="padding:0 6px 10px 0;">
                    <div style="background:#090d18;border:1px solid ${tieneDeuda ? 'rgba(239,68,68,0.4)' : 'rgba(16,185,129,0.4)'};border-radius:12px;padding:14px;text-align:center;">
                      <div style="font-size:11px;font-weight:700;color:${tieneDeuda ? '#f87171' : '#34d399'};text-transform:uppercase;letter-spacing:0.5px;">
                        ${tieneDeuda ? 'Deuda Exigible' : 'Estado de Cuenta'}
                      </div>
                      <div style="font-size:22px;font-weight:900;color:${tieneDeuda ? '#ef4444' : '#10b981'};margin:4px 0;">
                        ${tieneDeuda ? `$${fmtUsd(datos.metricas.deudaTotalUsd)} USD` : 'Solvente ✅'}
                      </div>
                      <div style="font-size:11px;color:#94a3b8;">
                        ${tieneDeuda ? `≈ Bs. ${fmtBs(datos.metricas.deudaTotalBs)}` : 'Sin cuotas pendientes'}
                      </div>
                    </div>
                  </td>
                  <td width="50%" style="padding:0 0 10px 6px;">
                    <div style="background:#090d18;border:1px solid ${tieneSaldo ? 'rgba(16,185,129,0.4)' : '#1e293b'};border-radius:12px;padding:14px;text-align:center;">
                      <div style="font-size:11px;font-weight:700;color:${tieneSaldo ? '#34d399' : '#888'};text-transform:uppercase;letter-spacing:0.5px;">
                        Saldo a Favor (Billetera)
                      </div>
                      <div style="font-size:22px;font-weight:900;color:${tieneSaldo ? '#34d399' : '#cbd5e1'};margin:4px 0;">
                        +$${fmtUsd(datos.metricas.saldoAFavorUsd)} USD
                      </div>
                      <div style="font-size:11px;color:#94a3b8;">
                        ${tieneSaldo ? `Crédito disponible para cuotas` : 'Sin crédito acumulado'}
                      </div>
                    </div>
                  </td>
                </tr>
                <tr>
                  <td width="50%" style="padding:0 6px 0 0;">
                    <div style="background:#090d18;border:1px solid #1e293b;border-radius:12px;padding:12px;text-align:center;">
                      <div style="font-size:10.5px;font-weight:700;color:#94a3b8;text-transform:uppercase;">
                        Tasa BCV Oficial
                      </div>
                      <div style="font-size:16px;font-weight:800;color:#fff;margin:2px 0;">
                        Bs. ${fmtBs(datos.edificio.tasaBcv)}
                      </div>
                      <div style="font-size:10px;color:#64748b;">
                        Tipo de cambio legal vigente
                      </div>
                    </div>
                  </td>
                  <td width="50%" style="padding:0 0 0 6px;">
                    <div style="background:#090d18;border:1px solid #1e293b;border-radius:12px;padding:12px;text-align:center;">
                      <div style="font-size:10.5px;font-weight:700;color:#94a3b8;text-transform:uppercase;">
                        Cumplimiento Histórico
                      </div>
                      <div style="font-size:16px;font-weight:800;color:#38bdf8;margin:2px 0;">
                        ${datos.metricas.tasaCumplimientoPct}%
                      </div>
                      <div style="font-size:10px;color:#64748b;">
                        ${datos.metricas.recibosPagados} de ${datos.metricas.totalRecibosEmitidos} recibos pagados
                      </div>
                    </div>
                  </td>
                </tr>
              </table>

              <!-- FICHA TÉCNICA DEL INMUEBLE -->
              <div style="background:#090d18;border:1px solid #1e293b;border-radius:12px;padding:16px;margin-bottom:20px;">
                <div style="font-size:11px;font-weight:800;color:#f97316;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:10px;border-bottom:1px solid #1e293b;padding-bottom:6px;">
                  📋 Ficha Técnica del Inmueble
                </div>
                <table width="100%" style="font-size:12.5px;color:#cbd5e1;line-height:1.7;">
                  <tr>
                    <td style="color:#64748b;width:140px;">Apartamento / Inmueble:</td>
                    <td><strong style="color:#fff;">Apto ${apto}</strong> ${datos.apartamento.piso !== null ? `(Piso ${datos.apartamento.piso})` : ''}</td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Propietario Legal:</td>
                    <td><strong style="color:#fff;">${propNombre}</strong></td>
                  </tr>
                  ${datos.apartamento.propietario.cedula ? `
                  <tr>
                    <td style="color:#64748b;">Cédula / Identidad:</td>
                    <td>${datos.apartamento.propietario.cedula}</td>
                  </tr>` : ''}
                  <tr>
                    <td style="color:#64748b;">Alícuota de Condominio:</td>
                    <td><strong>${formatAlicuotaPct(datos.apartamento.alicuotaDecimal)}</strong> ${datos.apartamento.esPh ? '(Penthouse)' : ''}</td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Condición Ocupacional:</td>
                    <td><span style="text-transform:capitalize;">${datos.apartamento.estadoOcupacion.replace('_', ' ')}</span></td>
                  </tr>
                </table>
              </div>

              ${tieneDeuda && deudasFilasHtml ? `
              <!-- DESGLOSE DE DEUDAS EXIGIBLES -->
              <div style="background:#090d18;border:1px solid rgba(239,68,68,0.25);border-radius:12px;padding:16px;margin-bottom:20px;">
                <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1e293b;padding-bottom:8px;margin-bottom:10px;">
                  <span style="font-size:11px;font-weight:800;color:#f87171;text-transform:uppercase;letter-spacing:0.8px;">
                    ⚠️ Detalle de Cuotas Pendientes en Mora
                  </span>
                  <span style="font-size:11.5px;font-weight:800;color:#f87171;">
                    Total: $${fmtUsd(datos.metricas.deudaTotalUsd)} USD
                  </span>
                </div>
                <table width="100%" cellpadding="0" cellspacing="0" style="text-align:left;">
                  <thead>
                    <tr style="border-bottom:1px solid #334155;">
                      <th style="padding:6px 8px;font-size:11px;color:#64748b;text-transform:uppercase;">Concepto</th>
                      <th style="padding:6px 8px;font-size:11px;color:#64748b;text-align:right;text-transform:uppercase;">USD ($)</th>
                      <th style="padding:6px 8px;font-size:11px;color:#64748b;text-align:right;text-transform:uppercase;">Bs.</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${deudasFilasHtml}
                  </tbody>
                </table>
              </div>` : esSolvente ? `
              <!-- BANNER DE SOLVENCIA -->
              <div style="background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.3);border-radius:12px;padding:14px;text-align:center;margin-bottom:20px;">
                <div style="font-size:24px;margin-bottom:4px;">🎖️</div>
                <strong style="color:#34d399;font-size:14px;display:block;">Constancia de Solvencia</strong>
                <p style="margin:4px 0 0;font-size:12.5px;color:#cbd5e1;">
                  El presente inmueble no posee saldos deudores pendientes a la fecha de emisión. ¡Agradecemos su valioso compromiso!
                </p>
              </div>` : ''}

              ${timelineHtml ? `
              <!-- ÚLTIMOS EVENTOS REGISTRADOS -->
              <div style="margin-bottom:20px;">
                <div style="font-size:11px;font-weight:800;color:#94a3b8;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:8px;">
                  🕒 Actividad y Movimientos Recientes
                </div>
                ${timelineHtml}
              </div>` : ''}

              ${tieneDeuda ? `
              <!-- DATOS BANCARIOS OFICIALES PARA PAGO -->
              <div style="background:#090d18;border:1px solid #1e293b;border-radius:12px;padding:16px;margin-bottom:20px;">
                <div style="font-size:11px;font-weight:800;color:#38bdf8;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:10px;border-bottom:1px solid #1e293b;padding-bottom:6px;">
                  🏦 Cuentas Oficiales para Regularización
                </div>
                <table width="100%" style="font-size:12.5px;color:#cbd5e1;line-height:1.7;">
                  <tr><td style="color:#64748b;width:120px;">Banco:</td><td><strong style="color:#fff;">${banco}</strong></td></tr>
                  <tr><td style="color:#64748b;">N° de Cuenta:</td><td><strong style="color:#fff;letter-spacing:0.5px;">${cuenta}</strong></td></tr>
                  <tr><td style="color:#64748b;">Titular:</td><td><strong style="color:#fff;">${titular}</strong></td></tr>
                  <tr><td style="color:#64748b;">RIF:</td><td><strong style="color:#fff;">${rif}</strong></td></tr>
                </table>
              </div>` : ''}

              <!-- AVISO LEGAL Y ADJUNTO PDF -->
              <div style="background:rgba(255,255,255,0.03);border:1px solid #1e293b;border-radius:10px;padding:14px;margin-bottom:22px;font-size:11.5px;color:#94a3b8;line-height:1.5;">
                <strong style="color:#cbd5e1;display:block;margin-bottom:4px;">⚖️ Marco Legal y Efectos Probatorios:</strong>
                De conformidad con el <strong>Artículo 14 de la Ley de Propiedad Horizontal</strong>, las liquidaciones y planillas aprobadas gozan de fuerza ejecutiva. El presente expediente certifica fehacientemente el estado patrimonial y financiero del inmueble.
                <div style="margin-top:8px;padding-top:8px;border-top:1px dashed #334155;color:#38bdf8;">
                  📎 <strong>Archivo Adjunto:</strong> Se adjunta a este correo el documento PDF oficial <em>Expediente_Legal_Apto_${apto}.pdf</em> con firmas digitales y código de verificación.
                </div>
              </div>

              <!-- BOTÓN CTA PORTAL -->
              <div style="text-align:center;margin-bottom:16px;">
                <a href="${portal}" target="_blank" style="display:inline-block;background:linear-gradient(135deg,#f97316 0%,#ea580c 100%);color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:12px;font-size:13.5px;font-weight:800;letter-spacing:0.3px;box-shadow:0 4px 16px rgba(249,115,22,0.35);">
                  🌐 Abrir Portal del Condominio →
                </a>
              </div>

              <!-- FIRMAS INSTITUCIONALES -->
              <div style="margin-top:24px;padding-top:16px;border-top:1px solid #1e293b;text-align:center;font-size:11px;color:#64748b;">
                <div style="color:#cbd5e1;font-weight:700;">${datos.emisor.autorNombre} · Administración de Condominio</div>
                <div>${datos.emisor.presidenteJunta} · Presidente de la Junta</div>
                <div>${datos.emisor.tesoreroJunta} · Comité de Finanzas</div>
              </div>

            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#070b14;padding:18px 24px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;line-height:1.5;">
              © ${new Date().getFullYear()} ${edificio} · Sistema Integral de Gestión Inmobiliaria DOMUS<br>
              Notificación oficial emitida a través de canales administrativos certificados.
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

/**
 * Dispara el email de Expediente Legal con el PDF adjunto
 */
export async function despacharEmailExpedienteLegal(params: {
  destinatarioEmail: string
  datosExpediente: ExpedienteLegalAptoData
  notaAdicional?: string | null
  pdfBase64?: string
  pdfFilename?: string
}): Promise<{ ok: boolean; error?: string }> {
  const { destinatarioEmail, datosExpediente, notaAdicional, pdfBase64, pdfFilename } = params
  const { subject, html } = generarHtmlExpedienteLegal(datosExpediente, notaAdicional)

  const attachments: EmailAttachment[] = []
  if (pdfBase64) {
    const aptoSanitizado = datosExpediente.apartamento.numero.replace(/[^a-zA-Z0-9_-]/g, '_')
    const filename = pdfFilename || `Expediente_Legal_Apto_${aptoSanitizado}.pdf`
    attachments.push({
      filename,
      content: pdfBase64
    })
  }

  return enviarEmail({
    to: destinatarioEmail,
    subject,
    html,
    attachments: attachments.length > 0 ? attachments : undefined
  })
}

// ── 7. PLANTILLA Y DESPACHO: CARTA DE SOLVENCIA OFICIAL ──────────────────────
export function generarHtmlCartaSolvencia(
  datos: DatosCartaSolvencia,
  notaAdicional?: string | null
): { subject: string; html: string } {
  const edificio = datos.nombreEdificio || DEFAULT_EDIFICIO
  const rif = datos.rif ? `RIF ${datos.rif}` : ''
  const apto = datos.residenteApto || 'N/D'
  const titular = datos.residenteNombre || 'Propietario'
  const cedula = datos.residenteCedula || 'No registrada'
  const mes = datos.mesSolvente || 'Actual'
  const anio = datos.anioSolvente || new Date().getFullYear()
  const codigo = datos.codigoVerificacion || generarCodigoSolvencia(datos)
  const portal = getBasePortalUrl()

  const fechaPagoTxt = formatearFechaIso(datos.ultimoPagoFecha)
  const ultimoPagoDetalle = fechaPagoTxt
    ? `${fechaPagoTxt}${datos.ultimoPagoReferencia ? ` · Ref: ${datos.ultimoPagoReferencia}` : ''}${datos.ultimoPagoMonto ? ` · Bs. ${Number(datos.ultimoPagoMonto).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}`
    : null

  const subject = `📜 Carta de Solvencia Oficial — Apto. ${apto} | ${edificio}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#070b14;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e2e8f0;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#070b14;padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#0f172a;border-radius:18px;border:1px solid #1e293b;overflow:hidden;box-shadow:0 24px 48px rgba(0,0,0,0.65);">
          
          <!-- HEADER INSTITUCIONAL -->
          <tr>
            <td style="background:linear-gradient(135deg, #064e3b 0%, #0f172a 60%, #1e293b 100%);padding:32px 26px;text-align:center;border-bottom:2px solid #10b981;">
              <div style="font-size:42px;margin-bottom:8px;filter:drop-shadow(0 4px 12px rgba(16,185,129,0.3));">📜</div>
              <h1 style="margin:0;color:#ffffff;font-size:21px;font-weight:900;letter-spacing:-0.5px;">${edificio.toUpperCase()}</h1>
              ${rif ? `<div style="font-size:12px;font-weight:800;color:#f97316;letter-spacing:1px;margin-top:3px;">${rif}</div>` : ''}
              <div style="display:inline-block;background:rgba(16,185,129,0.18);border:1px solid rgba(16,185,129,0.45);color:#34d399;font-size:11.5px;font-weight:800;padding:4px 14px;border-radius:999px;margin-top:12px;letter-spacing:1px;text-transform:uppercase;">
                CONSTANCIA OFICIAL DE SOLVENCIA DE CONDOMINIO
              </div>
              <div style="margin-top:10px;font-size:11px;color:#94a3b8;font-family:monospace;letter-spacing:0.5px;">
                Constancia N°: <strong style="color:#ffffff;">${codigo}</strong>
              </div>
            </td>
          </tr>

          <!-- CUERPO PRINCIPAL -->
          <tr>
            <td style="padding:32px 28px;">
              <p style="margin:0 0 16px;font-size:15.5px;color:#f8fafc;line-height:1.5;">
                Estimado(a) <strong>${titular}</strong>,
              </p>

              <p style="margin:0 0 22px;font-size:14px;color:#cbd5e1;line-height:1.65;">
                Por medio de la presente, la <strong>Junta de Condominio</strong> y la <strong>Administración</strong> hacen constar formalmente que el inmueble identificado como <strong>Apartamento N° ${apto}</strong> se encuentra <strong>COMPLETAMENTE SOLVENTE</strong> en el pago del servicio de condominio y del servicio de gas comunal, sin mantener deudas, mora ni cuotas pendientes con la comunidad, hasta el período de <strong>${mes.toUpperCase()} ${anio}</strong>.
              </p>

              <!-- TARJETA RESUMEN DE SOLVENCIA -->
              <div style="background:#090d18;border:1px solid rgba(16,185,129,0.35);border-radius:14px;padding:22px;margin-bottom:24px;box-shadow:0 8px 24px rgba(0,0,0,0.3);">
                <div style="font-size:11px;font-weight:800;color:#10b981;text-transform:uppercase;letter-spacing:1px;margin-bottom:12px;border-bottom:1px solid #1e293b;padding-bottom:8px;">
                  📋 Datos Certificados del Inmueble y Solvencia
                </div>

                <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;line-height:1.8;">
                  <tr>
                    <td style="color:#64748b;width:150px;">Inmueble:</td>
                    <td><strong style="color:#ffffff;">Apto. ${apto}</strong> ${datos.residentePiso ? `<span style="color:#94a3b8;">(Piso ${datos.residentePiso})</span>` : ''} ${datos.alicuotaPct ? `<span style="color:#64748b;">· Alícuota ${datos.alicuotaPct}</span>` : ''}</td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Titular Registrado:</td>
                    <td><strong style="color:#ffffff;">${titular}</strong></td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Cédula de Identidad:</td>
                    <td><strong style="color:#cbd5e1;">${cedula}</strong></td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Estatus de Pago:</td>
                    <td>
                      <span style="display:inline-block;background:rgba(16,185,129,0.2);color:#34d399;font-weight:800;font-size:11px;padding:2px 10px;border-radius:6px;border:1px solid rgba(16,185,129,0.4);">
                        ✓ SOLVENTE AL DÍA
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <td style="color:#64748b;">Solvente Hasta:</td>
                    <td><strong style="color:#34d399;">${mes.toUpperCase()} ${anio}</strong></td>
                  </tr>
                  ${ultimoPagoDetalle ? `
                  <tr>
                    <td style="color:#64748b;">Último Pago Aprobado:</td>
                    <td style="color:#94a3b8;font-size:12px;">${ultimoPagoDetalle}</td>
                  </tr>` : ''}
                  <tr>
                    <td style="color:#64748b;">Vigencia:</td>
                    <td style="color:#cbd5e1;font-size:12px;">Treinta (30) días continuos desde su emisión</td>
                  </tr>
                </table>
              </div>

              ${notaAdicional ? `
              <!-- MENSAJE DE LA ADMINISTRACIÓN -->
              <div style="background:#090d18;border-left:3px solid #f97316;border-radius:8px;padding:14px 16px;margin-bottom:24px;">
                <div style="font-size:11px;font-weight:800;color:#f97316;text-transform:uppercase;letter-spacing:0.8px;margin-bottom:4px;">
                  💬 Mensaje de la Administración:
                </div>
                <div style="font-size:13px;color:#cbd5e1;line-height:1.5;">
                  ${notaAdicional}
                </div>
              </div>` : ''}

              <!-- AVISO DE ARCHIVO PDF ADJUNTO -->
              <div style="background:rgba(16,185,129,0.06);border:1px solid rgba(16,185,129,0.25);border-radius:12px;padding:16px;margin-bottom:26px;">
                <div style="display:flex;align-items:center;gap:10px;">
                  <span style="font-size:22px;">📎</span>
                  <div style="font-size:12.5px;color:#cbd5e1;line-height:1.5;">
                    <strong style="color:#34d399;">Documento Oficial en PDF Adjunto:</strong><br/>
                    Se ha generado y adjuntado a este correo su <strong>Carta de Solvencia oficial en PDF</strong>, con diseño institucional tamaño carta, firmas autorizadas y código de verificación para cualquier trámite legal o inmobiliario.
                  </div>
                </div>
              </div>

              <!-- BOTÓN CTA PORTAL -->
              <div style="text-align:center;margin-bottom:24px;">
                <a href="${portal}" target="_blank" style="display:inline-block;background:linear-gradient(135deg, #16a34a 0%, #15803d 100%);color:#ffffff;text-decoration:none;padding:14px 32px;border-radius:12px;font-size:14px;font-weight:800;letter-spacing:0.3px;box-shadow:0 6px 20px rgba(22,163,74,0.35);">
                  🌐 Abrir Portal del Condominio →
                </a>
              </div>

              <!-- FIRMAS INSTITUCIONALES -->
              <div style="margin-top:28px;padding-top:20px;border-top:1px solid #1e293b;text-align:center;">
                <div style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:1px;margin-bottom:12px;font-weight:700;">
                  Por la Junta de Condominio
                </div>
                <table width="100%" cellpadding="0" cellspacing="0" style="text-align:center;font-size:12px;">
                  <tr>
                    <td width="50%" style="padding:0 8px;">
                      <div style="border-top:1px solid #334155;padding-top:6px;color:#ffffff;font-weight:800;">
                        ${datos.presidenteNombre}
                      </div>
                      <div style="color:#94a3b8;font-size:11px;">${datos.presidenteCargo || 'Presidente de la Junta'}</div>
                    </td>
                    <td width="50%" style="padding:0 8px;">
                      <div style="border-top:1px solid #334155;padding-top:6px;color:#ffffff;font-weight:800;">
                        ${datos.administradorNombre}
                      </div>
                      <div style="color:#94a3b8;font-size:11px;">${datos.administradorCargo || 'Administrador General'}</div>
                    </td>
                  </tr>
                </table>
              </div>

            </td>
          </tr>

          <!-- FOOTER -->
          <tr>
            <td style="background-color:#070b14;padding:18px 24px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;line-height:1.5;">
              © ${new Date().getFullYear()} ${edificio} · Sistema Integral de Gestión de Condominio DOMUS<br>
              Constancia emitida electrónicamente a solicitud de la parte interesada.
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

/**
 * Dispara el email de Carta de Solvencia oficial con el PDF adjunto
 */
export async function despacharEmailCartaSolvencia(params: {
  destinatarioEmail: string
  datosSolvencia: DatosCartaSolvencia
  notaAdicional?: string | null
  pdfBase64?: string
  pdfFilename?: string
}): Promise<{ ok: boolean; error?: string }> {
  const { destinatarioEmail, datosSolvencia, notaAdicional, pdfBase64, pdfFilename } = params
  const { subject, html } = generarHtmlCartaSolvencia(datosSolvencia, notaAdicional)

  const attachments: EmailAttachment[] = []
  if (pdfBase64) {
    const cleanApto = (datosSolvencia.residenteApto || 'Apto').replace(/[^a-zA-Z0-9_-]/g, '_')
    const mes = (datosSolvencia.mesSolvente || 'Solvencia').toLowerCase()
    const filename = pdfFilename || `Carta_Solvencia_${cleanApto}_${mes}_${datosSolvencia.anioSolvente}.pdf`
    attachments.push({
      filename,
      content: pdfBase64
    })
  }

  return enviarEmail({
    to: destinatarioEmail,
    subject,
    html,
    attachments: attachments.length > 0 ? attachments : undefined
  })
}

export type CategoriaComunicadoGlobal = 'informativo' | 'urgente' | 'mantenimiento' | 'cobranza' | 'comunidad'

const CATEGORIA_GLOBAL_META: Record<CategoriaComunicadoGlobal, {
  badge: string
  accent: string
  accentBg: string
  accentBorder: string
  headerBg: string
}> = {
  informativo: {
    badge: '📢 COMUNICADO OFICIAL',
    accent: '#f97316',
    accentBg: 'rgba(249,115,22,0.16)',
    accentBorder: 'rgba(249,115,22,0.45)',
    headerBg: 'linear-gradient(135deg,#0f172a 0%,#1e1b2e 55%,#2b1710 100%)'
  },
  urgente: {
    badge: '🚨 AVISO URGENTE',
    accent: '#ef4444',
    accentBg: 'rgba(239,68,68,0.18)',
    accentBorder: 'rgba(239,68,68,0.45)',
    headerBg: 'linear-gradient(135deg,#0f172a 0%,#2b1116 100%)'
  },
  mantenimiento: {
    badge: '🛠️ MANTENIMIENTO',
    accent: '#f59e0b',
    accentBg: 'rgba(245,158,11,0.16)',
    accentBorder: 'rgba(245,158,11,0.45)',
    headerBg: 'linear-gradient(135deg,#0f172a 0%,#261d0e 100%)'
  },
  cobranza: {
    badge: '💳 ADMINISTRACIÓN Y COBRANZA',
    accent: '#3b82f6',
    accentBg: 'rgba(59,130,246,0.16)',
    accentBorder: 'rgba(59,130,246,0.45)',
    headerBg: 'linear-gradient(135deg,#0f172a 0%,#10203a 100%)'
  },
  comunidad: {
    badge: '🏢 ASAMBLEA / COMUNIDAD',
    accent: '#10b981',
    accentBg: 'rgba(16,185,129,0.16)',
    accentBorder: 'rgba(16,185,129,0.45)',
    headerBg: 'linear-gradient(135deg,#0f172a 0%,#0b2920 100%)'
  }
}

function escapeHtmlEmail(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Convierte un texto con formato ligero (**negrita**, *cursiva*, listas -, •, 1., separadores ---)
 * en HTML limpio, seguro contra XSS y compatible con clientes de correo.
 */
export function formatearCuerpoComunicadoAHtml(texto: string): string {
  const clean = (texto || '').replace(/\r\n/g, '\n').trim()
  if (!clean) return '<p style="margin:0;color:#94a3b8;">(Sin contenido en el mensaje)</p>'

  const applyInline = (line: string) => {
    let escaped = escapeHtmlEmail(line)
    escaped = escaped.replace(/\*\*(.+?)\*\*/g, '<strong style="color:#ffffff;">$1</strong>')
    escaped = escaped.replace(/\*(.+?)\*/g, '<em style="color:#e2e8f0;">$1</em>')
    return escaped
  }

  const lines = clean.split('\n')
  const blocks: string[] = []
  let listType: 'ul' | 'ol' | null = null
  let listItems: string[] = []

  const flushList = () => {
    if (!listType || listItems.length === 0) return
    const tag = listType
    blocks.push(`<${tag} style="margin:0 0 16px;padding-left:22px;color:#cbd5e1;font-size:14.5px;line-height:1.65;">${listItems.join('')}</${tag}>`)
    listType = null
    listItems = []
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      flushList()
      continue
    }
    if (trimmed === '---' || trimmed === '***') {
      flushList()
      blocks.push('<hr style="border:none;border-top:1px solid #1e293b;margin:18px 0;" />')
      continue
    }
    if (/^[-•*]\s+/.test(trimmed)) {
      if (listType === 'ol') flushList()
      listType = 'ul'
      listItems.push(`<li style="margin-bottom:6px;">${applyInline(trimmed.replace(/^[-•*]\s+/, ''))}</li>`)
      continue
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      if (listType === 'ul') flushList()
      listType = 'ol'
      listItems.push(`<li style="margin-bottom:6px;">${applyInline(trimmed.replace(/^\d+\.\s+/, ''))}</li>`)
      continue
    }
    flushList()
    blocks.push(`<p style="margin:0 0 14px;font-size:14.5px;color:#cbd5e1;line-height:1.68;">${applyInline(trimmed)}</p>`)
  }
  flushList()

  return blocks.join('\n')
}

/**
 * Genera la plantilla HTML oficial Domus para Notificación Global por Correo Masivo.
 */
export function generarHtmlNotificacionGlobal(params: {
  edificioNombre?: string
  asunto: string
  cuerpo: string
  categoria?: CategoriaComunicadoGlobal
  remitenteNombre?: string
  portalUrl?: string
  incluirBotonPortal?: boolean
  fechaEmision?: string
}): string {
  const edificio = params.edificioNombre?.trim() || DEFAULT_EDIFICIO
  const categoria = params.categoria || 'informativo'
  const cat = CATEGORIA_GLOBAL_META[categoria] || CATEGORIA_GLOBAL_META.informativo
  const asuntoEsc = escapeHtmlEmail(params.asunto || 'Comunicado de la Junta de Condominio')
  const cuerpoHtml = formatearCuerpoComunicadoAHtml(params.cuerpo || '')
  const remitenteEsc = escapeHtmlEmail(params.remitenteNombre?.trim() || 'Junta de Condominio y Administración')
  const portal = params.portalUrl || getBasePortalUrl()
  const incluirBoton = params.incluirBotonPortal !== false
  const fechaTexto = params.fechaEmision || new Date().toLocaleDateString('es-VE', {
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  })

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${asuntoEsc} - ${escapeHtmlEmail(edificio)}</title>
</head>
<body style="margin:0;padding:0;background-color:#090a0d;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f1f5f9;-webkit-font-smoothing:antialiased;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#090a0d;padding:28px 14px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#121620;border:1px solid #1f2937;border-radius:18px;overflow:hidden;box-shadow:0 20px 45px rgba(0,0,0,0.65);">
          <!-- BARRA SUPERIOR ACENTO -->
          <tr>
            <td style="height:4px;background:${cat.accent};font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- HEADER DOMUS -->
          <tr>
            <td style="background:${cat.headerBg};padding:28px 26px;text-align:center;border-bottom:1px solid #1f2937;">
              <div style="display:inline-block;padding:5px 14px;background:${cat.accentBg};border:1px solid ${cat.accentBorder};border-radius:999px;font-size:11px;font-weight:800;color:${cat.accent};letter-spacing:0.8px;text-transform:uppercase;margin-bottom:12px;">
                ${cat.badge}
              </div>
              <h1 style="margin:0 0 6px;font-size:21px;font-weight:900;color:#ffffff;letter-spacing:-0.4px;line-height:1.25;">
                ${asuntoEsc}
              </h1>
              <div style="font-size:12.5px;color:#94a3b8;font-weight:600;">
                ${escapeHtmlEmail(edificio)} · ${escapeHtmlEmail(fechaTexto)}
              </div>
            </td>
          </tr>

          <!-- CUERPO DEL COMUNICADO -->
          <tr>
            <td style="padding:28px 26px 22px;">
              <p style="margin:0 0 16px;font-size:15px;color:#f8fafc;font-weight:600;">
                Estimado(a) propietario(a) y residente,
              </p>

              <div style="background:#0b0e15;border:1px solid #1e293b;border-radius:14px;padding:20px 22px;margin-bottom:22px;">
                ${cuerpoHtml}
              </div>

              ${incluirBoton ? `
              <div style="text-align:center;margin:24px 0 8px;">
                <a href="${portal}" target="_blank" style="display:inline-block;padding:13px 28px;background:${cat.accent};color:#ffffff;text-decoration:none;font-weight:800;font-size:13.5px;border-radius:12px;letter-spacing:0.2px;">
                  Ingresar al Portal Domus →
                </a>
              </div>` : ''}
            </td>
          </tr>

          <!-- PIE DE FIRMA Y PRIVACIDAD -->
          <tr>
            <td style="background-color:#0b0e15;padding:18px 26px;border-top:1px solid #1f2937;text-align:center;">
              <div style="font-size:12.5px;color:#e2e8f0;font-weight:700;margin-bottom:4px;">
                ${remitenteEsc}
              </div>
              <div style="font-size:11px;color:#64748b;line-height:1.5;">
                Comunicado enviado de forma masiva y confidencial mediante DOMUS.<br>
                Tu correo electrónico no ha sido compartido con otros vecinos.
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

// ── 8. COMPROBANTE DE PAGO INDIVIDUAL POR ÍTEM (RECIBO, CUOTA EXTRA O DEUDA) ──
export interface DatosEmailComprobanteItem {
  destinatarioEmail: string
  tipoConcepto: 'recibo_mes' | 'cuota_especial' | 'deuda_anterior'
  conceptoLabel: string
  conceptoDescripcion?: string | null
  apartamentoNumero: string
  propietarioNombre?: string | null
  edificioNombre?: string
  rifEdificio?: string | null
  montoUsd: number
  montoBs: number
  monedaOriginal: 'USD' | 'BS'
  tasaBcv?: number | null
  referencia: string
  metodoPago: string
  fechaPago: string
  fechaHoraRegistroIso?: string | null
  notaAdmin?: string | null
  reciboId?: string | null
  incluyePdfAdjunto?: boolean
  portalUrl?: string
}

const TIPO_COMPROBANTE_META: Record<
  DatosEmailComprobanteItem['tipoConcepto'],
  { etiqueta: string; prefijoAsunto: string; colorBadge: string }
> = {
  recibo_mes: {
    etiqueta: 'Recibo Mensual de Condominio',
    prefijoAsunto: 'Comprobante de Pago',
    colorBadge: '#38bdf8',
  },
  cuota_especial: {
    etiqueta: 'Cuota Especial / Extraordinaria',
    prefijoAsunto: 'Comprobante de Pago (Cuota Extraordinaria)',
    colorBadge: '#a78bfa',
  },
  deuda_anterior: {
    etiqueta: 'Deuda Anterior / Histórica',
    prefijoAsunto: 'Comprobante de Pago (Deuda Anterior)',
    colorBadge: '#fbbf24',
  },
}

/**
 * Genera el HTML del comprobante/recibo de pago específico para un ítem individual
 * marcado manualmente como pagado por la administración.
 */
export function generarHtmlComprobantePagoItem(
  datos: DatosEmailComprobanteItem
): { subject: string; html: string } {
  const meta = TIPO_COMPROBANTE_META[datos.tipoConcepto] || TIPO_COMPROBANTE_META.recibo_mes
  const edificio = datos.edificioNombre?.trim() || DEFAULT_EDIFICIO
  const portal = datos.portalUrl || getBasePortalUrl()
  const aptoEsc = escapeHtmlEmail(datos.apartamentoNumero)
  const propEsc = escapeHtmlEmail(
    datos.propietarioNombre?.trim() || `Copropietario del Apto. ${datos.apartamentoNumero}`
  )
  const conceptoEsc = escapeHtmlEmail(datos.conceptoLabel)
  const descEsc = datos.conceptoDescripcion ? escapeHtmlEmail(datos.conceptoDescripcion) : ''
  const edificioEsc = escapeHtmlEmail(edificio)
  const rifEsc = datos.rifEdificio ? escapeHtmlEmail(datos.rifEdificio) : ''
  const refEsc = escapeHtmlEmail(datos.referencia)
  const metodoEsc = escapeHtmlEmail(datos.metodoPago)
  const fechaPagoEsc = escapeHtmlEmail(datos.fechaPago)
  const registroFmt = datos.fechaHoraRegistroIso
    ? escapeHtmlEmail(new Date(datos.fechaHoraRegistroIso).toLocaleString('es-VE'))
    : ''
  const notaEsc = datos.notaAdmin?.trim() ? escapeHtmlEmail(datos.notaAdmin.trim()) : ''

  const tasaUsada = getTasaBcvNumerica(datos.tasaBcv)
  const linkPortal = datos.reciboId
    ? `${portal}/descargar-recibo/${encodeURIComponent(datos.reciboId)}`
    : `${portal}/recibos`

  const subject = `✅ ${meta.prefijoAsunto} — ${datos.conceptoLabel} | Apto. ${datos.apartamentoNumero}`

  const montoPrincipal =
    datos.monedaOriginal === 'USD'
      ? `$ ${fmtUsd(datos.montoUsd)} USD`
      : `Bs. ${fmtBs(datos.montoBs)}`
  const montoSecundario =
    datos.monedaOriginal === 'USD'
      ? `≈ Bs. ${fmtBs(datos.montoBs)} (Tasa BCV: ${fmtBs(tasaUsada)} Bs/$)`
      : `≈ $ ${fmtUsd(datos.montoUsd)} USD (Tasa BCV: ${fmtBs(tasaUsada)} Bs/$)`

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtmlEmail(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#070b14;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#e2e8f0;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#070b14;padding:28px 14px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#111827;border-radius:18px;border:1px solid #1e293b;overflow:hidden;box-shadow:0 20px 44px rgba(0,0,0,0.65);">
          <tr>
            <td style="background:linear-gradient(135deg,#064e3b 0%,#0f172a 100%);padding:28px 24px;text-align:center;border-bottom:2px solid #10b981;">
              <div style="display:inline-block;background:rgba(16,185,129,0.2);border:1px solid rgba(16,185,129,0.5);color:#34d399;border-radius:999px;padding:4px 14px;font-size:11px;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;margin-bottom:10px;">
                ✓ PAGO REGISTRADO Y VALIDADO
              </div>
              <h1 style="margin:0;color:#ffffff;font-size:20px;font-weight:900;letter-spacing:-0.3px;">
                ${edificioEsc}
              </h1>
              ${rifEsc ? `<div style="font-size:11.5px;color:#94a3b8;margin-top:3px;">RIF: ${rifEsc}</div>` : ''}
              <div style="margin-top:10px;display:inline-block;background:rgba(15,23,42,0.75);border:1px solid ${meta.colorBadge}55;color:${meta.colorBadge};font-size:11.5px;font-weight:700;padding:4px 12px;border-radius:8px;">
                ${escapeHtmlEmail(meta.etiqueta)}
              </div>
            </td>
          </tr>

          <tr>
            <td style="padding:26px 24px;">
              <p style="margin:0 0 14px;font-size:15px;color:#f8fafc;line-height:1.5;">
                Estimado(a) <strong>${propEsc}</strong>,
              </p>
              <p style="margin:0 0 20px;font-size:13.5px;color:#cbd5e1;line-height:1.6;">
                La Administración confirma que el pago correspondiente al siguiente concepto del <strong>Apartamento ${aptoEsc}</strong> ha sido registrado manualmente y acreditado como <strong style="color:#34d399;">PAGADO</strong>:
              </p>

              <table width="100%" cellpadding="0" cellspacing="0" style="background:#090d16;border:1px solid #1e293b;border-radius:14px;overflow:hidden;margin-bottom:20px;">
                <tr>
                  <td style="padding:16px 18px;border-bottom:1px solid #1e293b;">
                    <div style="font-size:10.5px;color:#64748b;text-transform:uppercase;font-weight:700;letter-spacing:0.6px;">Concepto Pagado</div>
                    <div style="font-size:16px;color:#ffffff;font-weight:800;margin-top:4px;">${conceptoEsc}</div>
                    ${descEsc ? `<div style="font-size:12px;color:#94a3b8;margin-top:4px;">${descEsc}</div>` : ''}
                  </td>
                </tr>
                <tr>
                  <td style="padding:16px 18px;border-bottom:1px solid #1e293b;background:rgba(16,185,129,0.06);">
                    <div style="font-size:10.5px;color:#34d399;text-transform:uppercase;font-weight:700;letter-spacing:0.6px;">Monto Cancelado</div>
                    <div style="font-size:24px;color:#10b981;font-weight:900;margin-top:4px;">${montoPrincipal}</div>
                    <div style="font-size:12px;color:#94a3b8;margin-top:2px;">${montoSecundario}</div>
                  </td>
                </tr>
                <tr>
                  <td style="padding:14px 18px;">
                    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:12.5px;color:#cbd5e1;line-height:1.8;">
                      <tr>
                        <td style="color:#64748b;width:155px;">Referencia:</td>
                        <td align="right" style="color:#ffffff;font-family:monospace;font-weight:700;">${refEsc}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Método / Canal:</td>
                        <td align="right" style="color:#f8fafc;font-weight:600;">${metodoEsc}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Fecha de Pago:</td>
                        <td align="right" style="color:#f8fafc;font-weight:600;">${fechaPagoEsc}</td>
                      </tr>
                      ${registroFmt ? `
                      <tr>
                        <td style="color:#64748b;">Registro en Sistema:</td>
                        <td align="right" style="color:#94a3b8;">${registroFmt}</td>
                      </tr>` : ''}
                      <tr>
                        <td style="color:#64748b;">Estado del Concepto:</td>
                        <td align="right"><span style="color:#34d399;font-weight:800;">PAGADO / SOLVENTE</span></td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              ${notaEsc ? `
              <div style="background:rgba(249,115,22,0.08);border-left:3px solid #f97316;border-radius:8px;padding:12px 14px;margin-bottom:20px;">
                <div style="font-size:10.5px;font-weight:800;color:#f97316;text-transform:uppercase;margin-bottom:4px;">Nota de la Administración</div>
                <div style="font-size:12.5px;color:#e2e8f0;line-height:1.5;">${notaEsc}</div>
              </div>` : ''}

              ${datos.incluyePdfAdjunto ? `
              <div style="background:rgba(56,189,248,0.08);border:1px solid rgba(56,189,248,0.28);border-radius:10px;padding:12px 14px;margin-bottom:20px;font-size:12px;color:#cbd5e1;line-height:1.5;">
                📎 <strong style="color:#38bdf8;">Comprobante PDF Adjunto:</strong> Hemos adjuntado a este correo su recibo de pago en formato PDF como respaldo oficial de esta operación.
              </div>` : ''}

              <div style="text-align:center;margin:22px 0 8px;">
                <a href="${linkPortal}" target="_blank" style="display:inline-block;background:linear-gradient(135deg,#10b981 0%,#059669 100%);color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:12px;font-size:13.5px;font-weight:800;">
                  ${datos.reciboId ? '📥 Ver / Descargar Recibo →' : '🌐 Ver Mi Estado de Cuenta →'}
                </a>
              </div>
            </td>
          </tr>

          <tr>
            <td style="background-color:#090d14;padding:16px 24px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#64748b;">
              © ${new Date().getFullYear()} ${edificioEsc} · Comprobante emitido por la Administración
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  return { subject, html }
}

/**
 * Envía por correo electrónico el comprobante específico de un ítem liquidado manualmente.
 */
export async function despacharEmailComprobantePagoItem(params: {
  datos: DatosEmailComprobanteItem
  pdfBase64?: string
  pdfFilename?: string
}): Promise<{ ok: boolean; error?: string }> {
  const { datos, pdfBase64, pdfFilename } = params
  const { subject, html } = generarHtmlComprobantePagoItem({
    ...datos,
    incluyePdfAdjunto: Boolean(pdfBase64),
  })

  const attachments: EmailAttachment[] = []
  if (pdfBase64) {
    const cleanApto = (datos.apartamentoNumero || 'Apto').replace(/[^a-zA-Z0-9_-]/g, '_')
    const cleanConcepto = (datos.conceptoLabel || 'Comprobante')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 32)
    attachments.push({
      filename: pdfFilename || `Comprobante_${cleanConcepto}_Apto_${cleanApto}.pdf`,
      content: pdfBase64,
    })
  }

  return enviarEmail({
    to: datos.destinatarioEmail.trim(),
    subject,
    html,
    attachments: attachments.length > 0 ? attachments : undefined,
  })
}




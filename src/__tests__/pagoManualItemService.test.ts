import { describe, it, expect } from 'vitest'
import {
  validarFormatoEmail,
  normalizarMetodoPagoDb,
  generarReferenciaManual,
  aplicarLiquidacionConceptoHistorico,
} from '../data/pagoManualItemService'
import { resolverDeudaBase2025DesdeMora } from '../data/moraService'
import { generarHtmlComprobantePagoItem } from '../data/emailService'

describe('pagoManualItemService', () => {
  it('valida correctamente formatos de correo electrónico', () => {
    expect(validarFormatoEmail('residente@domus.ve')).toBe(true)
    expect(validarFormatoEmail('  usuario.apto+1@gmail.com  ')).toBe(true)
    expect(validarFormatoEmail('')).toBe(false)
    expect(validarFormatoEmail('sin-arroba.com')).toBe(false)
    expect(validarFormatoEmail('usuario@dominio')).toBe(false)
    expect(validarFormatoEmail('con espacio@gmail.com')).toBe(false)
  })

  it('normaliza métodos de pago manual y genera referencias por categoría', () => {
    expect(normalizarMetodoPagoDb('Pago Móvil', 'BS')).toBe('pago_movil')
    expect(normalizarMetodoPagoDb('Efectivo USD', 'USD')).toBe('efectivo_usd')
    expect(normalizarMetodoPagoDb('Efectivo Bs', 'BS')).toBe('efectivo_bs')
    expect(normalizarMetodoPagoDb('Transferencia Bancaria', 'BS')).toBe('transferencia_bs')
    expect(normalizarMetodoPagoDb('Zelle', 'USD')).toBe('zelle')

    expect(generarReferenciaManual('recibo_mes', '  REF-123  ')).toBe('REF-123')
    expect(generarReferenciaManual('recibo_mes')).toMatch(/^MAN-REC-\d{6}$/)
    expect(generarReferenciaManual('cuota_especial')).toMatch(/^MAN-EXT-\d{6}$/)
    expect(generarReferenciaManual('deuda_anterior')).toMatch(/^MAN-DEU-\d{6}$/)
  })

  it('liquida deuda_2025 sin resucitarla cuando quedan otros conceptos en Bs/USD pendientes', () => {
    const conceptosIniciales = {
      deuda_2025: 5304,
      deuda_2025_moneda: 'BS',
      guaya: 10,
      guaya_moneda: 'USD',
      arreglo: 1200,
      arreglo_moneda: 'BS',
    }
    const moraRow = {
      estado: 'activo',
      monto_bs: 6504,
      monto_usd: 10,
      conceptos_detalle: JSON.stringify(conceptosIniciales),
    }

    const r1 = aplicarLiquidacionConceptoHistorico(conceptosIniciales, 'deuda_2025', moraRow, {
      label: 'Deuda Pasada 2025',
      monto: 5304,
      moneda: 'BS',
      fechaPago: '2026-12-01',
      registradoAt: '2026-12-01T05:00:00.000Z',
      referencia: 'MAN-DEU-001',
      metodo: 'Pago Móvil',
      autor: 'Admin',
    })

    expect(r1.yaPagado).toBe(false)
    expect(r1.nextConceptos.deuda_2025).toBe(0)
    expect(r1.remainingBs).toBe(1200)
    expect(r1.remainingUsd).toBe(10)
    expect(r1.todoHistoricoSolventado).toBe(false)
    expect(r1.nextConceptos.pagos_manuales_items).toHaveLength(1)

    // Verificar que resolverDeudaBase2025DesdeMora NO resucita deuda_2025 desde monto_bs (1200)
    expect(
      resolverDeudaBase2025DesdeMora(r1.nextConceptos, { estado: 'activo', monto_bs: r1.remainingBs })
    ).toBe(0)

    // Guard contra doble pago sobre deuda_2025 ya liquidada
    const rDoble = aplicarLiquidacionConceptoHistorico(
      r1.nextConceptos,
      'deuda_2025',
      { monto_bs: r1.remainingBs, monto_usd: r1.remainingUsd },
      {
        label: 'Deuda Pasada 2025',
        monto: 5304,
        moneda: 'BS',
        fechaPago: '2026-12-01',
        registradoAt: '2026-12-01T05:05:00.000Z',
        referencia: 'MAN-DEU-002',
        metodo: 'Pago Móvil',
        autor: 'Admin',
      }
    )
    expect(rDoble.yaPagado).toBe(true)

    // Liquidar guaya (USD) individualmente preservando arreglo (BS)
    const r2 = aplicarLiquidacionConceptoHistorico(
      r1.nextConceptos,
      'guaya',
      { monto_bs: r1.remainingBs, monto_usd: r1.remainingUsd },
      {
        label: 'Guayas Ascensor 2025',
        monto: 10,
        moneda: 'USD',
        fechaPago: '2026-12-01',
        registradoAt: '2026-12-01T05:10:00.000Z',
        referencia: 'MAN-EXT-003',
        metodo: 'Efectivo USD',
        autor: 'Admin',
      }
    )
    expect(r2.yaPagado).toBe(false)
    expect(r2.remainingUsd).toBe(0)
    expect(r2.remainingBs).toBe(1200)
    expect(r2.todoHistoricoSolventado).toBe(false)

    // Liquidar último ítem pendiente (arreglo) -> todo solventado
    const r3 = aplicarLiquidacionConceptoHistorico(
      r2.nextConceptos,
      'arreglo',
      { monto_bs: r2.remainingBs, monto_usd: r2.remainingUsd },
      {
        label: 'Arreglo Ascensor',
        monto: 1200,
        moneda: 'BS',
        fechaPago: '2026-12-01',
        registradoAt: '2026-12-01T05:15:00.000Z',
        referencia: 'MAN-EXT-004',
        metodo: 'Transferencia Bancaria',
        autor: 'Admin',
      }
    )
    expect(r3.yaPagado).toBe(false)
    expect(r3.remainingBs).toBe(0)
    expect(r3.remainingUsd).toBe(0)
    expect(r3.todoHistoricoSolventado).toBe(true)
  })

  it('genera HTML seguro y específico por tipo de ítem para comprobante por correo', () => {
    const rec = generarHtmlComprobantePagoItem({
      destinatarioEmail: 'apto513@domus.ve',
      tipoConcepto: 'recibo_mes',
      conceptoLabel: 'Recibo Octubre 2026',
      apartamentoNumero: '513',
      propietarioNombre: 'Propietario <Prueba>',
      edificioNombre: 'Condominio Ocutuy 5',
      montoUsd: 12.5,
      montoBs: 6500,
      monedaOriginal: 'USD',
      tasaBcv: 520,
      referencia: 'REF-OCT-99',
      metodoPago: 'Zelle',
      fechaPago: '2026-12-01',
      reciboId: 'rec-abc',
      incluyePdfAdjunto: true,
    })
    expect(rec.subject).toContain('Comprobante de Pago — Recibo Octubre 2026 | Apto. 513')
    expect(rec.html).toContain('Recibo Mensual de Condominio')
    expect(rec.html).toContain('Propietario &lt;Prueba&gt;')
    expect(rec.html).toContain('REF-OCT-99')
    expect(rec.html).toContain('/descargar-recibo/rec-abc')

    const extra = generarHtmlComprobantePagoItem({
      destinatarioEmail: 'apto513@domus.ve',
      tipoConcepto: 'cuota_especial',
      conceptoLabel: 'Guayas Ascensor 2025',
      apartamentoNumero: '513',
      montoUsd: 10,
      montoBs: 5200,
      monedaOriginal: 'USD',
      tasaBcv: 520,
      referencia: 'MAN-EXT-11',
      metodoPago: 'Efectivo USD',
      fechaPago: '2026-12-01',
    })
    expect(extra.subject).toContain('(Cuota Extraordinaria)')
    expect(extra.html).toContain('Cuota Especial / Extraordinaria')

    const deuda = generarHtmlComprobantePagoItem({
      destinatarioEmail: 'apto513@domus.ve',
      tipoConcepto: 'deuda_anterior',
      conceptoLabel: 'Deuda Pasada 2025',
      apartamentoNumero: '513',
      montoUsd: 10.2,
      montoBs: 5304,
      monedaOriginal: 'BS',
      tasaBcv: 520,
      referencia: 'MAN-DEU-22',
      metodoPago: 'Pago Móvil',
      fechaPago: '2026-12-01',
    })
    expect(deuda.subject).toContain('(Deuda Anterior)')
    expect(deuda.html).toContain('Deuda Anterior / Histórica')
    expect(deuda.html).toContain('Bs.')
  })
})

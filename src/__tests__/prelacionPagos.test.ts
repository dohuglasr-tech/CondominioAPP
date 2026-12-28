import { describe, it, expect } from 'vitest'
import {
  encodePagoMeta,
  parsePagoMeta,
  stripPagoMeta,
  obtenerDeudaGasApartamento,
  obtenerTodasLasDeudasGasApartamento,
  calcularMetricasGas,
  GasServicioData
} from '../data/gasService'
import {
  resolverCategoriaServicioPago,
  calcularDesgloseMontosServicio
} from '../utils/pagoMeta'
import { calcularResumenGastos } from '../data/gastosService'

function buildFixtureGasData(): GasServicioData {
  return {
    config: {
      capacidadLitros: 2500,
      nivelActualPorcentaje: 60,
      porcentajeAlertaMinimo: 25,
      proveedorActual: 'Gas Demo',
      telefonoProveedor: '',
      monedaCuota: 'BS',
      costoPorAptoDefectoBs: 5000,
      costoPorAptoDefectoUsd: 5.8,
      tasaBcv: 860,
      datosPago: {
        banco: 'Banco de Venezuela',
        telefono: '04140000000',
        rifCedula: 'J-00000000-0',
        titular: 'Condominio',
        tipoCuenta: 'Corriente'
      }
    },
    llenados: [],
    jornadas: [
      {
        id: 'jornada-oct',
        titulo: 'Gas Octubre',
        esEspecial: false,
        mes: '2026-10',
        fechaInicio: '2026-10-01',
        fechaLimite: '2026-10-15',
        monedaPrincipal: 'BS',
        costoPorAptoBs: 4500,
        costoPorAptoUsd: 5.2,
        metaTotalBs: 45000,
        metaTotalUsd: 52,
        estado: 'activa',
        pagos: {
          'apto-501': {
            apartamentoId: 'apto-501',
            apartamentoNumero: '501',
            estado: 'pendiente',
            montoBs: 4500,
            montoUsd: 5.2
          },
          'apto-502': {
            apartamentoId: 'apto-502',
            apartamentoNumero: '502',
            estado: 'pagado',
            montoBs: 4500,
            montoUsd: 5.2
          }
        }
      },
      {
        id: 'jornada-nov-esp',
        titulo: 'Cuota Especial Tanque',
        esEspecial: true,
        mes: '2026-11',
        fechaInicio: '2026-11-01',
        fechaLimite: '2026-11-30',
        monedaPrincipal: 'USD',
        costoPorAptoBs: 8600,
        costoPorAptoUsd: 10,
        metaTotalBs: 86000,
        metaTotalUsd: 100,
        estado: 'activa',
        pagos: {
          'apto-501': {
            apartamentoId: 'apto-501',
            apartamentoNumero: '501',
            estado: 'en_verificacion',
            montoBs: 8600,
            montoUsd: 10
          }
        }
      }
    ],
    eventosCalendario: [],
    deudasAnteriores: {
      'apto-501': {
        id: 'da-501',
        apartamentoId: 'apto-501',
        apartamentoNumero: '501',
        montoBs: 1500,
        montoUsd: 1.75,
        moneda: 'BS',
        estado: 'pendiente',
        nota: 'Saldo Anterior Gas'
      }
    },
    updatedAt: '2026-11-24T12:00:00Z'
  }
}

describe('prelacionPagos y consolidación de gas', () => {
  it('codifica, decodifica y limpia metadatos DOMUS_META preservando notas administrativas', () => {
    const encoded = encodePagoMeta('Pago verificado en banco | Nota Admin: Conciliado', {
      tipoServicio: 'mixto',
      gasMontoBs: 1500,
      condominioMontoBs: 3500,
      esAdelantoCuotaFutura: true,
      esAbonoParcialAdelanto: true
    })

    const decoded = parsePagoMeta(encoded)
    expect(decoded).not.toBeNull()
    expect(decoded?.tipoServicio).toBe('mixto')
    expect(decoded?.gasMontoBs).toBe(1500)
    expect(decoded?.esAbonoParcialAdelanto).toBe(true)

    expect(stripPagoMeta(encoded)).toBe('Pago verificado en banco | Nota Admin: Conciliado')
    expect(parsePagoMeta('Abono a cuota especial gas 2026')?.tipoServicio).toBe('gas')
  })

  it('consolida deuda anterior, jornadas activas pendientes y cuotas en verificación', () => {
    const data = buildFixtureGasData()
    const resumenTodas = obtenerTodasLasDeudasGasApartamento(data, 'apto-501', '501')

    expect(resumenTodas.tieneDeuda).toBe(true)
    expect(resumenTodas.enVerificacion).toBe(true)
    expect(resumenTodas.cuotasPendientes).toHaveLength(2) // deuda anterior + jornada-oct
    expect(resumenTodas.cuotasEnVerificacion).toHaveLength(1) // jornada-nov-esp
    expect(resumenTodas.totalBs).toBeCloseTo(6000, 2)
    expect(resumenTodas.totalUsd).toBeCloseTo(6.95, 2)
    expect(resumenTodas.totalEnVerificacionUsd).toBe(10)

    const resumenApto = obtenerDeudaGasApartamento(data, 'apto-501', '501')
    expect(resumenApto.campanaTitulo).toBe('2 cuotas de gas pendientes')

    const metricas = calcularMetricasGas(data)
    expect(metricas.capacidadTotal).toBe(2500)
    expect(metricas.litrosActuales).toBe(1500)
    expect(metricas.aptosSolventes).toBe(1)
  })
})

describe('Separación de conceptos financieros: Gas, Condominio y Cuota Extraordinaria', () => {
  it('clasifica correctamente una cuota extraordinaria explícita', () => {
    const meta = parsePagoMeta(encodePagoMeta('Pago cuota ascensor', {
      tipoServicio: 'cuota_extraordinaria',
      soloCuotasEspeciales: true,
      cuotaExtraMontoBs: 9285.5,
      cuotaExtraMontoUsd: 10,
      condominioMontoBs: 0,
      condominioMontoUsd: 0,
      cuotasEspeciales: [{
        columnaId: 'col-ascensor',
        titulo: 'Guayas Ascensor',
        anio: 2026,
        monto: 10,
        moneda: 'USD'
      }]
    }))

    expect(resolverCategoriaServicioPago(meta)).toBe('cuota_extraordinaria')
    const desglose = calcularDesgloseMontosServicio(meta, 9285.5, 10)
    expect(desglose.cuotaExtraUsd).toBe(10)
    expect(desglose.cuotaExtraBs).toBe(9285.5)
    expect(desglose.condominioUsd).toBe(0)
    expect(desglose.gasUsd).toBe(0)
  })

  it('mapea registros históricos legados con soloCuotasEspeciales o adelanto hacia cuota_extraordinaria', () => {
    const legacySoloCuota = parsePagoMeta(encodePagoMeta('Histórico', {
      tipoServicio: 'condominio',
      soloCuotasEspeciales: true,
      condominioMontoBs: 5000,
      condominioMontoUsd: 5.5,
      cuotasEspeciales: [{
        columnaId: 'col-legacy',
        titulo: 'Impermeabilización',
        anio: 2025,
        monto: 5.5,
        moneda: 'USD'
      }]
    }))

    expect(resolverCategoriaServicioPago(legacySoloCuota)).toBe('cuota_extraordinaria')
    const desgloseLegacy = calcularDesgloseMontosServicio(legacySoloCuota, 5000, 5.5)
    expect(desgloseLegacy.cuotaExtraUsd).toBe(5.5)
    expect(desgloseLegacy.cuotaExtraBs).toBe(5000)
    expect(desgloseLegacy.condominioUsd).toBe(0)

    const legacyAdelanto = parsePagoMeta(encodePagoMeta('Adelanto legado', {
      tipoServicio: 'condominio',
      esAdelantoCuotaFutura: true,
      condominioMontoBs: 18571,
      condominioMontoUsd: 20,
      cuotasEspeciales: [{
        columnaId: 'col-fut',
        titulo: 'Cuota Futura',
        anio: 2026,
        monto: 20,
        moneda: 'USD',
        esAdelantado: true
      }]
    }))

    expect(resolverCategoriaServicioPago(legacyAdelanto)).toBe('cuota_extraordinaria')
    const desgloseAdelanto = calcularDesgloseMontosServicio(legacyAdelanto, 18571, 20)
    expect(desgloseAdelanto.cuotaExtraUsd).toBe(20)
    expect(desgloseAdelanto.condominioUsd).toBe(0)
  })

  it('mantiene separados gas, condominio ordinario y pagos mixtos de 3 vías', () => {
    const metaGas = parsePagoMeta(encodePagoMeta('Gas nov', {
      tipoServicio: 'gas',
      gasMontoBs: 4642.75,
      gasMontoUsd: 5
    }))
    expect(resolverCategoriaServicioPago(metaGas)).toBe('gas')
    expect(calcularDesgloseMontosServicio(metaGas, 4642.75, 5)).toEqual({
      servicio: 'gas',
      gasBs: 4642.75,
      gasUsd: 5,
      condominioBs: 0,
      condominioUsd: 0,
      cuotaExtraBs: 0,
      cuotaExtraUsd: 0
    })

    const metaCondo = parsePagoMeta(encodePagoMeta('Recibo ordinario', {
      tipoServicio: 'condominio',
      condominioMontoBs: 13928.25,
      condominioMontoUsd: 15
    }))
    expect(resolverCategoriaServicioPago(metaCondo)).toBe('condominio')
    expect(calcularDesgloseMontosServicio(metaCondo, 13928.25, 15)).toEqual({
      servicio: 'condominio',
      gasBs: 0,
      gasUsd: 0,
      condominioBs: 13928.25,
      condominioUsd: 15,
      cuotaExtraBs: 0,
      cuotaExtraUsd: 0
    })

    const metaMixto = parsePagoMeta(encodePagoMeta('Pago consolidado 3 vías', {
      tipoServicio: 'mixto',
      gasMontoBs: 4642.75,
      gasMontoUsd: 5,
      condominioMontoBs: 13928.25,
      condominioMontoUsd: 15,
      cuotaExtraMontoBs: 9285.5,
      cuotaExtraMontoUsd: 10
    }))
    expect(resolverCategoriaServicioPago(metaMixto)).toBe('mixto')
    expect(calcularDesgloseMontosServicio(metaMixto, 27856.5, 30)).toEqual({
      servicio: 'mixto',
      gasBs: 4642.75,
      gasUsd: 5,
      condominioBs: 13928.25,
      condominioUsd: 15,
      cuotaExtraBs: 9285.5,
      cuotaExtraUsd: 10
    })
  })
})

describe('Gastos informativos (es_informativo)', () => {
  it('separa los gastos informativos sin sumarlos al total cobrable del condominio', () => {
    const resumen = calcularResumenGastos([
      { id: '1', descripcion: 'Corpoelec', monto_usd: 120, monto_bs: 111426, es_informativo: false },
      { id: '2', descripcion: 'Conserjería', monto_usd: 200, monto_bs: 185710 },
      { id: '3', descripcion: 'Pago proveedor ascensor (Cuota extraoficial)', monto_usd: 850, monto_bs: 789267.5, es_informativo: true },
    ])

    expect(resumen.cobrables).toHaveLength(2)
    expect(resumen.informativos).toHaveLength(1)
    expect(resumen.totalCobrableUsd).toBe(320)
    expect(resumen.totalCobrableBs).toBe(297136)
    expect(resumen.totalInformativoUsd).toBe(850)
    expect(resumen.totalInformativoBs).toBe(789267.5)
  })
})

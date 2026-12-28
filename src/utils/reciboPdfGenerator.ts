import { loadPdfLibs, JsPDFInstance } from './pdfLoader'
import { getAlicuotaDecimal, formatAlicuotaPct } from './alicuota'

export interface ReciboAptoData {
  id?: string
  numero: string
  alicuota: number
  propietario_nombre: string | null
}

export interface ReciboGastoData {
  descripcion: string
  monto_usd: number
  monto_bs: number
  categoria?: string
  es_informativo?: boolean
}

export interface ReciboDonacionData {
  id?: string
  nombreEspacio: string
  concepto: string
  monto_usd: number
  monto_bs: number
}

export interface ReciboCargoData {
  id?: string
  apartamento_id?: string
  tipo: string
  descripcion: string
  monto_usd: number
  monto_bs?: number
}

export interface ReciboConfigData {
  nombre_edificio: string
  rif: string | null
  direccion: string | null
  email_contacto: string | null
  banco?: string | null
  cuenta_bancaria?: string | null
  titular_cuenta?: string | null
  tasa_bcv_actual?: number
}

export interface ReciboPagoInfo {
  estado: 'pendiente' | 'pagado'
  fecha_pago?: string | null
  banco?: string | null
  banco_origen?: string | null
  referencia?: string | null
  monto_bs?: number | null
  monto_usd?: number | null
  metodo_pago?: string | null
}

export interface ReciboTotalesFondosData {
  fondoReservaGeneralPositivoUsd?: number
  fondoReservaGeneralPositivoBs?: number
  fondoReservaLocalesPositivoUsd?: number
  fondoReservaLocalesPositivoBs?: number
  totalRecaudadoPositivoUsd?: number
  totalRecaudadoPositivoBs?: number
  localAsignadoInfo?: {
    nombre: string
    estadoPago: 'solvente' | 'no_solvente'
    monto_usd: number
    monto_bs: number
  } | null
}

const TIPO_CARGO_LABELS: Record<string, string> = {
  multa: '⚠️ Multa',
  deuda_atrasada: '🔴 Deuda Atrasada',
  cuota_extraordinaria: '🔷 Cuota Extraordinaria',
  acuerdo_pago: '🤝 Acuerdo de Pago',
  donacion_espacio_exclusivo: '🏢 Donación por uso de espacios exclusivos',
  espacio_exclusivo: '🏢 Donación por uso de espacios exclusivos',
}

const fmtBs  = (n: number) => (n || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtUsd = (n: number) => (n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export const DEFAULT_NOTAS_RECIBO = `REALIZAR SU PAGO EN LA CUENTA OFICIAL DEL CONDOMINIO CONFIGURADA EN EL PORTAL Y REPORTAR LA REFERENCIA BANCARIA. PAGO MÓVIL DISPONIBLE.
VECINOS: FAVOR NO LANZAR BOTELLAS NI VIDRIOS POR EL BAJANTE, ES SUMAMENTE PELIGROSO.
VECINOS: FAVOR REVISAR SUS FILTRACIONES Y DRENAJES DE AIRES ACONDICIONADOS.`

/**
 * Generador de PDF oficial de Recibo de Condominio
 * Estilo factura moderna con paleta de colores de la aplicación (Slate 900 y Naranja)
 * Formato y estructura coincidente con el modelo de Excel del condominio.
 */
export async function generarPDFRecibo(
  apto: ReciboAptoData,
  gastos: ReciboGastoData[],
  cargos: ReciboCargoData[],
  config: ReciboConfigData,
  fondoReservaPct: number,
  mesLabel: string,
  anio: number,
  notasResidentes?: string,
  pagoInfo?: ReciboPagoInfo,
  tituloDoc?: string,
  donaciones?: ReciboDonacionData[],
  totalesFondos?: ReciboTotalesFondosData
): Promise<JsPDFInstance> {
  const { jsPDF, autoTable } = await loadPdfLibs()
  const doc = new jsPDF({ format: 'a4', unit: 'mm' })
  const cDark:   [number,number,number] = [15, 23, 42]     // Slate 900
  const cAccent: [number,number,number] = [249, 115, 22]   // Brand Orange

  const alicuota = getAlicuotaDecimal(apto.alicuota)
  const gastosCobrables = gastos.filter(g => !g.es_informativo)
  const gastosInformativos = gastos.filter(g => Boolean(g.es_informativo))
  const totalGastosBrutosUsd = gastosCobrables.reduce((s, g) => s + (g.monto_usd || 0), 0)
  const totalGastosBrutosBs  = gastosCobrables.reduce((s, g) => s + (g.monto_bs || 0), 0)

  const totalDonacionesUsd = (donaciones || []).reduce((s, d) => s + (Number(d.monto_usd) || 0), 0)
  const totalDonacionesBs  = (donaciones || []).reduce((s, d) => s + (Number(d.monto_bs) || 0), 0)

  const totalGastosNetosUsd = Math.max(0, totalGastosBrutosUsd - totalDonacionesUsd)
  const totalGastosNetosBs  = Math.max(0, totalGastosBrutosBs - totalDonacionesBs)

  const fondoEdificioUsd = totalGastosNetosUsd * (fondoReservaPct / 100)
  const fondoEdificioBs  = totalGastosNetosBs  * (fondoReservaPct / 100)
  const totalEdificioUsd = totalGastosNetosUsd + fondoEdificioUsd
  const totalEdificioBs  = totalGastosNetosBs  + fondoEdificioBs

  const subtotalUsd  = totalGastosNetosUsd * alicuota
  const subtotalBs   = totalGastosNetosBs  * alicuota
  const fondoUsd     = subtotalUsd * (fondoReservaPct / 100)
  const fondoBs      = subtotalBs  * (fondoReservaPct / 100)
  const tasaPdf      = Number(config.tasa_bcv_actual || 0)
  const getCargoMontoBs = (c: ReciboCargoData) => {
    const mbs = Number(c.monto_bs) || 0
    if (mbs > 0) return mbs
    return tasaPdf > 0 ? Number(((Number(c.monto_usd) || 0) * tasaPdf).toFixed(2)) : 0
  }
  const cargosApto   = apto.id ? cargos.filter(c => c.apartamento_id === apto.id) : cargos
  const cargosUsd    = cargosApto.reduce((s, c) => s + (Number(c.monto_usd) || 0), 0)
  const cargosBs     = cargosApto.reduce((s, c) => s + getCargoMontoBs(c), 0)
  const totalUsd     = subtotalUsd + fondoUsd + cargosUsd
  const totalBs      = subtotalBs  + fondoBs  + cargosBs

  const esPH = apto.numero.toUpperCase().includes('PH')

  // ── 1. HEADER MODERNO GEOMÉTRICO (Inspiración Imagen 3 con paleta Slate/Naranja) ──
  doc.setFillColor(...cDark)
  doc.rect(0, 0, 210, 36, 'F')

  // Línea inferior naranja de acento
  doc.setFillColor(...cAccent)
  doc.rect(0, 36, 210, 2, 'F')

  // Acento vertical izquierdo
  doc.setFillColor(...cAccent)
  doc.rect(12, 10, 3, 16, 'F')

  // Título e institución (Lado izquierdo)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(8)
  doc.setTextColor(...cAccent)
  doc.text((config.nombre_edificio || 'JUNTA DE CONDOMINIO').toUpperCase(), 18, 14)

  doc.setFontSize(tituloDoc ? 13 : 16)
  doc.setTextColor(255, 255, 255)
  doc.text(tituloDoc || 'RECIBO DE CONDOMINIO', 18, 21)

  // Sello opcional si está pagado y solvente (centrado a x=105, y=11, sin tocar títulos ni correo)
  if (pagoInfo?.estado === 'pagado') {
    const badgeW = 34
    const badgeH = 5.6
    const badgeX = 105 - (badgeW / 2)
    const badgeY = 11

    doc.setFillColor(22, 163, 74)
    doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 1.8, 1.8, 'F')
    doc.setDrawColor(74, 222, 128)
    doc.setLineWidth(0.3)
    doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 1.8, 1.8, 'S')

    doc.setFont('helvetica', 'bold')
    doc.setFontSize(6.8)
    doc.setTextColor(255, 255, 255)
    doc.text('PAGADO Y SOLVENTE', 105, badgeY + 3.9, { align: 'center' })
  }

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(7.5)
  doc.setTextColor(203, 213, 225)
  doc.text(`DIRECCIÓN: ${(config.direccion || config.nombre_edificio || 'ADMINISTRACIÓN').toUpperCase()}`, 18, 27)

  // Datos fiscales y contacto (Lado derecho)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(8.5)
  doc.setTextColor(...cAccent)
  doc.text(`RIF: ${config.rif || 'J-00000000-0'}`, 198, 14, { align: 'right' })

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(7.5)
  doc.setTextColor(226, 232, 240)
  doc.text(`CORREO: ${config.email_contacto || 'administracion@domus.ve'}`, 198, 20, { align: 'right' })
  doc.text(`EDIFICIO: ${(config.nombre_edificio || 'CONDOMINIO DOMUS').toUpperCase()}`, 198, 26, { align: 'right' })

  // ── 2. CUADRO DE INFORMACIÓN DEL INMUEBLE (Formato Excel Imagen 2) ──
  autoTable(doc, {
    startY: 41,
    margin: { left: 12, right: 12 },
    tableWidth: 186,
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2.2, textColor: [30, 41, 59], lineColor: [203, 213, 225], lineWidth: 0.3 },
    head: [['APARTAMENTO', 'PROPIETARIO', 'ALÍCUOTA', 'MES', 'AÑO']],
    headStyles: { fillColor: [241, 245, 249], textColor: [71, 85, 105], fontStyle: 'bold', fontSize: 7.5, halign: 'center' },
    body: [[
      `Nro. ${apto.numero} ${esPH ? '(PH)' : ''}`,
      apto.propietario_nombre || 'Residente',
      formatAlicuotaPct(apto.alicuota),
      mesLabel.toUpperCase(),
      String(anio)
    ]],
    bodyStyles: { fontStyle: 'bold', fontSize: 8.5, halign: 'center' },
    columnStyles: {
      0: { halign: 'center', textColor: cAccent, cellWidth: 32 },
      1: { halign: 'left', fontStyle: 'bold', cellWidth: 74 },
      2: { halign: 'center', cellWidth: 28 },
      3: { halign: 'center', cellWidth: 28 },
      4: { halign: 'center', cellWidth: 24 }
    }
  })

  // ── 3. TABLA DE GASTOS COMUNES (Formato Excel Imagen 2) ──
  const bodyGastos = gastosCobrables.map(g => [
    g.descripcion,
    `${fmtBs(g.monto_bs)} Bs`,
    `$ ${fmtUsd(g.monto_usd)}`
  ])

  autoTable(doc, {
    startY: (doc as any).lastAutoTable.finalY + 2.5,
    margin: { left: 12, right: 12 },
    tableWidth: 186,
    theme: 'grid',
    styles: { fontSize: 7.2, cellPadding: 1.8, textColor: [30, 41, 59], lineColor: [226, 232, 240], lineWidth: 0.2 },
    head: [['DETALLES DE GASTOS COMUNES', 'BOLÍVARES', 'DÓLAR $']],
    headStyles: {
      fillColor: cDark,
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7.8,
      halign: 'center',
      cellPadding: 2.5
    },
    columnStyles: {
      0: { cellWidth: 116 },
      1: { halign: 'right', cellWidth: 42, fontStyle: 'normal' },
      2: { halign: 'right', cellWidth: 28, fontStyle: 'normal' }
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    body: bodyGastos
  })

  // ── 4. SUB TOTALES Y TOTAL EDIFICIO (Formato Excel Imagen 2) ──
  const subTotalesBody: any[] = []

  if (donaciones && donaciones.length > 0) {
    subTotalesBody.push(
      ['SUB TOTAL GASTOS COMUNES (BRUTO)', `${fmtBs(totalGastosBrutosBs)} Bs`, `$ ${fmtUsd(totalGastosBrutosUsd)}`]
    )
    donaciones.forEach(d => {
      subTotalesBody.push([
        `(-) DONACIÓN POR USO DE ESPACIOS: ${(d.nombreEspacio || 'ESPACIO EXCLUSIVO').toUpperCase()} — ${d.concepto || 'Aporte'}`,
        `-${fmtBs(d.monto_bs || 0)} Bs`,
        `-$ ${fmtUsd(d.monto_usd || 0)}`
      ])
    })
    subTotalesBody.push(
      ['(=) TOTAL GASTOS COMUNES NETOS A DISTRIBUIR', `${fmtBs(totalGastosNetosBs)} Bs`, `$ ${fmtUsd(totalGastosNetosUsd)}`]
    )
  } else {
    subTotalesBody.push(
      ['SUB TOTAL', `${fmtBs(totalGastosNetosBs)} Bs`, `$ ${fmtUsd(totalGastosNetosUsd)}`]
    )
  }

  subTotalesBody.push(
    [`FONDO DE RESERVA (${fondoReservaPct}%)`, `${fmtBs(fondoEdificioBs)} Bs`, `$ ${fmtUsd(fondoEdificioUsd)}`],
    ['TOTAL GASTOS CONDOMINIO', `${fmtBs(totalEdificioBs)} Bs`, `$ ${fmtUsd(totalEdificioUsd)}`]
  )

  if (cargosApto.length > 0) {
    cargosApto.forEach(c => {
      const esNoSolvente = c.descripcion?.toUpperCase().includes('NO SOLVENTE') || c.tipo === 'donacion_espacio_exclusivo'
      subTotalesBody.push([
        esNoSolvente ? `🔴 DEUDA LOCAL: ${c.descripcion}` : `CARGO: ${TIPO_CARGO_LABELS[c.tipo] || c.tipo} — ${c.descripcion}`,
        `${fmtBs(getCargoMontoBs(c))} Bs`,
        `$ ${fmtUsd(c.monto_usd)}`
      ])
    })
  }

  // Fondos en Positivo del Edificio (General, Aporte de Locales y Total Recaudado)
  if (totalesFondos) {
    const hayLocalesPos = totalesFondos.fondoReservaLocalesPositivoUsd !== undefined
    const hayGeneralPos = totalesFondos.fondoReservaGeneralPositivoUsd !== undefined
    const hayTotalPos   = totalesFondos.totalRecaudadoPositivoUsd !== undefined

    if (hayLocalesPos) {
      subTotalesBody.push([
        'FONDO DE RESERVA POR APORTE DE LOCALES (EN POSITIVO)',
        `${fmtBs(totalesFondos.fondoReservaLocalesPositivoBs || 0)} Bs`,
        `$ ${fmtUsd(totalesFondos.fondoReservaLocalesPositivoUsd || 0)}`
      ])
    }
    if (hayGeneralPos) {
      subTotalesBody.push([
        'FONDO DE RESERVA GENERAL DEL EDIFICIO (EN POSITIVO)',
        `${fmtBs(totalesFondos.fondoReservaGeneralPositivoBs || 0)} Bs`,
        `$ ${fmtUsd(totalesFondos.fondoReservaGeneralPositivoUsd || 0)}`
      ])
    }
    if (hayTotalPos) {
      subTotalesBody.push([
        'TOTAL RECAUDADO EN POSITIVO (FONDOS DEL EDIFICIO)',
        `${fmtBs(totalesFondos.totalRecaudadoPositivoBs || 0)} Bs`,
        `$ ${fmtUsd(totalesFondos.totalRecaudadoPositivoUsd || 0)}`
      ])
    }
    if (totalesFondos.localAsignadoInfo) {
      const loc = totalesFondos.localAsignadoInfo
      if (loc.estadoPago === 'solvente') {
        subTotalesBody.push([
          `🟢 APORTE LOCAL: ${loc.nombre.toUpperCase()} — SOLVENTE (AL DÍA)`,
          '0.00 Bs',
          '$ 0.00'
        ])
      } else {
        subTotalesBody.push([
          `🔴 APORTE LOCAL: ${loc.nombre.toUpperCase()} — NO SOLVENTE (DEUDA PENDIENTE)`,
          `${fmtBs(loc.monto_bs)} Bs`,
          `$ ${fmtUsd(loc.monto_usd)}`
        ])
      }
    }
  }

  autoTable(doc, {
    startY: (doc as any).lastAutoTable.finalY,
    margin: { left: 12, right: 12 },
    tableWidth: 186,
    theme: 'grid',
    styles: { fontSize: 7.5, cellPadding: 1.8, textColor: [30, 41, 59], lineColor: [226, 232, 240], lineWidth: 0.2 },
    columnStyles: {
      0: { cellWidth: 116, halign: 'right', fontStyle: 'bold' },
      1: { halign: 'right', cellWidth: 42, fontStyle: 'bold' },
      2: { halign: 'right', cellWidth: 28, fontStyle: 'bold' }
    },
    didParseCell: (data) => {
      const rowContent = String((data.row.raw as any)?.[0] || '')
      if (rowContent.includes('TOTAL RECAUDADO EN POSITIVO') || rowContent.includes('FONDO DE RESERVA POR APORTE DE LOCALES')) {
        data.cell.styles.fillColor = [240, 253, 244]
        data.cell.styles.textColor = [22, 101, 52]
      } else if (rowContent.includes('NO SOLVENTE')) {
        data.cell.styles.fillColor = [254, 242, 242]
        data.cell.styles.textColor = [153, 27, 27]
      } else if (rowContent.includes('SOLVENTE (AL DÍA)')) {
        data.cell.styles.fillColor = [240, 253, 244]
        data.cell.styles.textColor = [22, 101, 52]
      }
    },
    body: subTotalesBody
  })

  // ── 5. TOTAL A PAGAR (CON ALÍCUOTA APLICADA) ──
  autoTable(doc, {
    startY: (doc as any).lastAutoTable.finalY,
    margin: { left: 12, right: 12 },
    tableWidth: 186,
    theme: 'grid',
    head: [[
      `TOTAL A PAGAR (ALÍCUOTA ${formatAlicuotaPct(apto.alicuota)})`,
      `${fmtBs(totalBs)} Bs`,
      `$ ${fmtUsd(totalUsd)}`
    ]],
    headStyles: {
      fillColor: cAccent,
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 9,
      cellPadding: 2.8
    },
    columnStyles: {
      0: { cellWidth: 116, halign: 'right' },
      1: { halign: 'right', cellWidth: 42 },
      2: { halign: 'right', cellWidth: 28 }
    }
  })

  // ── 5b. BLOQUE SEPARADO: GASTOS INFORMATIVOS / PAGOS EXTERNOS (NO SUMAN AL RECIBO) ──
  if (gastosInformativos.length > 0) {
    const infoBody: any[] = gastosInformativos.map(g => [
      g.descripcion,
      `${fmtBs(g.monto_bs)} Bs`,
      `$ ${fmtUsd(g.monto_usd)}`
    ])
    infoBody.push([
      {
        content: 'Egresos cubiertos con cuotas especiales o aportes externos; se muestran para transparencia y no afectan su cuota mensual.',
        colSpan: 3,
        styles: { fontStyle: 'italic', fontSize: 6.5, textColor: [7, 89, 133], fillColor: [224, 242, 254] }
      }
    ])

    autoTable(doc, {
      startY: (doc as any).lastAutoTable.finalY + 2.5,
      margin: { left: 12, right: 12 },
      tableWidth: 186,
      theme: 'grid',
      head: [['GASTOS INFORMATIVOS / PAGOS EXTERNOS (NO SUMAN AL RECIBO)', 'BOLIVARES', 'DOLAR $']],
      headStyles: {
        fillColor: [3, 105, 161],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        fontSize: 7.4,
        halign: 'center',
        cellPadding: 2.2
      },
      styles: { fontSize: 7, cellPadding: 1.7, textColor: [12, 74, 110], lineColor: [186, 230, 253], lineWidth: 0.25 },
      columnStyles: {
        0: { cellWidth: 116 },
        1: { halign: 'right', cellWidth: 42, fontStyle: 'normal' },
        2: { halign: 'right', cellWidth: 28, fontStyle: 'normal' }
      },
      alternateRowStyles: { fillColor: [240, 249, 255] },
      body: infoBody
    })
  }

  // ── 6. BANNER DE ADVERTENCIA O SOLVENCIA (Formato Imagen 2) ──
  let currentY = (doc as any).lastAutoTable.finalY + 2.5
  if (currentY > 245) {
    doc.addPage()
    currentY = 14
  }
  if (pagoInfo?.estado === 'pagado') {
    doc.setFillColor(220, 252, 231)
    doc.setDrawColor(34, 197, 94)
    doc.setLineWidth(0.4)
    doc.rect(12, currentY, 186, 7, 'FD')
    doc.setTextColor(22, 101, 52)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(7.2)
    doc.text(
      'RECIBO PAGADO Y VALIDADO POR LA ADMINISTRACION - CONSTANCIA DE SOLVENCIA',
      105, currentY + 4.7, { align: 'center' }
    )
  } else {
    doc.setFillColor(254, 243, 199)
    doc.setDrawColor(245, 158, 11)
    doc.setLineWidth(0.4)
    doc.rect(12, currentY, 186, 7, 'FD')
    doc.setTextColor(146, 64, 14)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(7.5)
    doc.text(
      `***** ATENCION: PAGAR  ${fmtUsd(totalUsd)}  $  ANCLADO AL $ BCV DEL DIA DE SU PAGO *****`,
      105, currentY + 4.7, { align: 'center' }
    )
  }

  // ── 7. NOTAS PARA LOS RESIDENTES (Editable por el Admin) ──
  currentY += 9.5
  doc.setFillColor(248, 250, 252)
  doc.setDrawColor(203, 213, 225)
  doc.setLineWidth(0.3)
  
  const textoNotas = (notasResidentes || DEFAULT_NOTAS_RECIBO).trim()
  const notasLineas = doc.splitTextToSize(textoNotas, 180)
  const notasHeight = Math.max(14, (notasLineas.length * 3.2) + 6.5)

  doc.rect(12, currentY, 186, notasHeight, 'FD')
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(7.2)
  doc.setTextColor(15, 23, 42)
  doc.text('NOTAS PARA LOS RESIDENTES:', 15, currentY + 4)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(6.5)
  doc.setTextColor(71, 85, 105)
  doc.text(notasLineas, 15, currentY + 8)

  currentY += notasHeight + 2.5

  // ── 8. TALÓN DE CONTROL DE PAGO (Formato Excel Imagen 2) ──
  doc.setFillColor(255, 255, 255)
  doc.setDrawColor(148, 163, 184)
  doc.setLineWidth(0.3)
  doc.rect(12, currentY, 186, 21, 'S')

  doc.setFillColor(241, 245, 249)
  doc.rect(12, currentY, 186, 4.2, 'F')
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(6.5)
  doc.setTextColor(51, 65, 85)
  doc.text('TALÓN DE CONTROL DE PAGO (REGISTRO DEL RESIDENTE / ADMINISTRACIÓN)', 105, currentY + 3, { align: 'center' })

  if (pagoInfo?.estado === 'pagado') {
    let sy = currentY + 7.5
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(6.5)
    doc.setTextColor(22, 101, 52)
    doc.text('PAGADO: SI (VALIDADO EN SISTEMA)', 16, sy)
    doc.setTextColor(71, 85, 105)
    doc.setFont('helvetica', 'normal')
    const fStr = pagoInfo.fecha_pago ? new Date(pagoInfo.fecha_pago).toLocaleDateString('es-VE') : 'Validado'
    doc.text(`FECHA: ${fStr}`, 110, sy)
    
    sy += 4.2
    doc.text(`BANCO: ${pagoInfo.banco || pagoInfo.banco_origen || config.banco || 'Bicentenario / Transferencia'}`, 16, sy)

    sy += 4.2
    doc.text(`MONTO: ${fmtBs(pagoInfo.monto_bs || totalBs)} Bs  ($ ${fmtUsd(pagoInfo.monto_usd || totalUsd)})`, 16, sy)
    const esHist = Boolean(
      (mesLabel && anio && `${anio}-${mesLabel}` < '2026-09') ||
      pagoInfo.referencia?.includes('HISTÓRICO') ||
      pagoInfo.referencia?.includes('DEUDA ATRASADA') ||
      tituloDoc?.includes('DEUDA ATRASADA')
    )
    const tasaPdf = (config.tasa_bcv_actual && config.tasa_bcv_actual > 1 && !esHist)
      ? config.tasa_bcv_actual
      : (totalUsd > 0 && totalBs > 0 ? totalBs / totalUsd : 0)
    if (tasaPdf > 0) {
      doc.text(`${esHist ? 'TASA HISTÓRICA' : 'DOLAR DEL DIA'}: ${fmtBs(tasaPdf)} Bs/$`, 110, sy)
    }

    sy += 4.2
    doc.text(`REFERENCIA: ${pagoInfo.referencia || 'VALIDADO'}`, 16, sy)
    doc.text(`CTA: ${config.cuenta_bancaria || 'Cuenta bancaria por configurar'}`, 110, sy)
  } else {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(6.5)
    doc.setTextColor(71, 85, 105)

    let sy = currentY + 7.5
    doc.text('PAGADO: ___________________________', 16, sy)
    doc.text('FECHA: ____________________________', 110, sy)
    
    sy += 4.2
    doc.text('BANCO: __________________________________________________________________________', 16, sy)

    sy += 4.2
    doc.text('MONTO: ____________________________', 16, sy)
    doc.text('DÓLAR DEL DÍA: _____________________', 110, sy)

    sy += 4.2
    doc.text('REFERENCIA: ________________________', 16, sy)
    doc.text('CTA: ______________________________', 110, sy)
  }

  // ── 9. FOOTER ──
  doc.setFontSize(6)
  doc.setTextColor(148, 163, 184)
  doc.text(`Generado el ${new Date().toLocaleDateString('es-VE')} · Sistema de Gestión de Condominios · ${config.nombre_edificio || 'Domus'}`, 105, 292, { align: 'center' })

  return doc
}

export interface ComprobantePagoItemPdfData {
  edificio: {
    nombre: string
    rif?: string | null
    direccion?: string | null
    emailContacto?: string | null
    cuentaBancaria?: string | null
  }
  apartamento: {
    numero: string
    alicuota: number
    propietarioNombre: string
  }
  tipoConcepto: 'recibo_mes' | 'cuota_especial' | 'deuda_anterior'
  conceptoLabel: string
  conceptoDescripcion?: string | null
  montoUsd: number
  montoBs: number
  monedaOriginal: 'USD' | 'BS'
  tasaBcv: number
  fechaPago: string
  fechaHoraRegistroIso?: string | null
  metodoPago: string
  referencia: string
  autorNombre: string
  notaAdmin?: string | null
}

/**
 * Genera un comprobante oficial en PDF para un pago individual manual
 * (recibo mensual sin desglose, cuota extraordinaria o deuda anterior).
 */
export async function generarPDFComprobantePagoItem(
  datos: ComprobantePagoItemPdfData
): Promise<JsPDFInstance> {
  const { jsPDF, autoTable } = await loadPdfLibs()
  const doc = new jsPDF({ format: 'a4', unit: 'mm' })
  const cDark: [number, number, number] = [15, 23, 42]
  const cAccent: [number, number, number] = [249, 115, 22]

  const tituloPorTipo =
    datos.tipoConcepto === 'cuota_especial'
      ? 'COMPROBANTE DE PAGO — CUOTA EXTRAORDINARIA'
      : datos.tipoConcepto === 'deuda_anterior'
        ? 'COMPROBANTE DE PAGO — DEUDA ANTERIOR'
        : 'COMPROBANTE DE PAGO — RECIBO MENSUAL'

  const categoriaLabel =
    datos.tipoConcepto === 'cuota_especial'
      ? 'Cuota Especial / Extraordinaria'
      : datos.tipoConcepto === 'deuda_anterior'
        ? 'Deuda Anterior / Histórica'
        : 'Recibo Mensual Ordinario'

  // Header
  doc.setFillColor(...cDark)
  doc.rect(0, 0, 210, 36, 'F')
  doc.setFillColor(...cAccent)
  doc.rect(0, 36, 210, 2, 'F')
  doc.rect(12, 10, 3, 16, 'F')

  doc.setFont('helvetica', 'bold')
  doc.setFontSize(8)
  doc.setTextColor(...cAccent)
  doc.text((datos.edificio.nombre || 'JUNTA DE CONDOMINIO').toUpperCase(), 18, 14)

  doc.setFontSize(11.5)
  doc.setTextColor(255, 255, 255)
  doc.text(tituloPorTipo, 18, 21)

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(7.5)
  doc.setTextColor(203, 213, 225)
  doc.text(
    `DIRECCIÓN: ${(datos.edificio.direccion || datos.edificio.nombre || 'ADMINISTRACIÓN').toUpperCase()}`,
    18,
    27
  )

  doc.setFont('helvetica', 'bold')
  doc.setFontSize(8.5)
  doc.setTextColor(...cAccent)
  doc.text(`RIF: ${datos.edificio.rif || 'J-00000000-0'}`, 198, 14, { align: 'right' })

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(7.5)
  doc.setTextColor(226, 232, 240)
  doc.text(`CORREO: ${datos.edificio.emailContacto || 'administracion@domus.ve'}`, 198, 20, { align: 'right' })

  // Sello verde PAGADO Y SOLVENTE
  doc.setFillColor(22, 163, 74)
  doc.roundedRect(160, 23, 38, 6.2, 1.8, 1.8, 'F')
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(7)
  doc.setTextColor(255, 255, 255)
  doc.text('PAGADO Y SOLVENTE', 179, 27.2, { align: 'center' })

  const esPH = datos.apartamento.numero.toUpperCase().includes('PH')

  // Cuadro del inmueble
  autoTable(doc, {
    startY: 43,
    margin: { left: 12, right: 12 },
    tableWidth: 186,
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 2.6, textColor: [30, 41, 59], lineColor: [203, 213, 225], lineWidth: 0.3 },
    head: [['APARTAMENTO', 'PROPIETARIO / RESPONSABLE', 'ALÍCUOTA', 'CATEGORÍA', 'ESTADO']],
    headStyles: { fillColor: [241, 245, 249], textColor: [71, 85, 105], fontStyle: 'bold', fontSize: 7.5, halign: 'center' },
    body: [[
      `Apto. ${datos.apartamento.numero}${esPH ? ' (PH)' : ''}`,
      datos.apartamento.propietarioNombre || 'Residente',
      formatAlicuotaPct(datos.apartamento.alicuota),
      categoriaLabel,
      'PAGADO',
    ]],
    bodyStyles: { fontStyle: 'bold', fontSize: 8.5, halign: 'center' },
    columnStyles: {
      0: { cellWidth: 28, textColor: cAccent },
      1: { cellWidth: 56, halign: 'left' },
      2: { cellWidth: 24 },
      3: { cellWidth: 52 },
      4: { cellWidth: 26, textColor: [22, 101, 52] },
    },
  })

  // Detalle del concepto liquidado
  const detalleConcepto = datos.conceptoDescripcion
    ? `${datos.conceptoLabel}\n${datos.conceptoDescripcion}`
    : datos.conceptoLabel

  autoTable(doc, {
    startY: (doc as any).lastAutoTable.finalY + 5,
    margin: { left: 12, right: 12 },
    tableWidth: 186,
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 3, textColor: [30, 41, 59], lineColor: [203, 213, 225], lineWidth: 0.3 },
    head: [['CONCEPTO LIQUIDADO', 'MONEDA BASE', 'TASA BCV', 'MONTO USD', 'MONTO BS']],
    headStyles: { fillColor: cDark, textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 8, halign: 'center' },
    body: [[
      detalleConcepto,
      datos.monedaOriginal === 'USD' ? 'Dólares (USD)' : 'Bolívares (Bs)',
      `${fmtBs(datos.tasaBcv)} Bs/$`,
      `$ ${fmtUsd(datos.montoUsd)}`,
      `Bs. ${fmtBs(datos.montoBs)}`,
    ]],
    columnStyles: {
      0: { cellWidth: 74, fontStyle: 'bold' },
      1: { cellWidth: 30, halign: 'center' },
      2: { cellWidth: 26, halign: 'right' },
      3: { cellWidth: 26, halign: 'right', fontStyle: 'bold', textColor: [22, 101, 52] },
      4: { cellWidth: 30, halign: 'right', fontStyle: 'bold' },
    },
  })

  // Banner verde de validación
  let currentY = (doc as any).lastAutoTable.finalY + 6
  doc.setFillColor(220, 252, 231)
  doc.setDrawColor(34, 197, 94)
  doc.setLineWidth(0.4)
  doc.rect(12, currentY, 186, 8, 'FD')
  doc.setTextColor(22, 101, 52)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(7.8)
  doc.text(
    'PAGO MANUAL VALIDADO POR LA ADMINISTRACIÓN — CONSTANCIA OFICIAL DE CANCELACIÓN',
    105,
    currentY + 5.2,
    { align: 'center' }
  )

  currentY += 13

  const fechaRegistroFmt = datos.fechaHoraRegistroIso
    ? new Date(datos.fechaHoraRegistroIso).toLocaleString('es-VE')
    : new Date().toLocaleString('es-VE')

  // Talón de control y verificación
  doc.setFillColor(255, 255, 255)
  doc.setDrawColor(148, 163, 184)
  doc.setLineWidth(0.3)
  doc.rect(12, currentY, 186, 34, 'S')

  doc.setFillColor(241, 245, 249)
  doc.rect(12, currentY, 186, 5.5, 'F')
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(7.2)
  doc.setTextColor(51, 65, 85)
  doc.text('TALÓN DE VERIFICACIÓN Y REGISTRO ADMINISTRATIVO', 105, currentY + 3.9, { align: 'center' })

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(7.5)
  doc.setTextColor(30, 41, 59)

  let sy = currentY + 10.5
  doc.text(`REFERENCIA: ${datos.referencia}`, 16, sy)
  doc.text(`FECHA DE PAGO: ${datos.fechaPago}`, 110, sy)

  sy += 5.5
  doc.text(`MÉTODO / CANAL: ${datos.metodoPago}`, 16, sy)
  doc.text(`REGISTRO: ${fechaRegistroFmt}`, 110, sy)

  sy += 5.5
  doc.text(`REGISTRADO POR: ${datos.autorNombre}`, 16, sy)
  doc.text(`CTA. RECEPTORA: ${datos.edificio.cuentaBancaria || 'Cuenta oficial del condominio'}`, 110, sy)

  if (datos.notaAdmin) {
    sy += 5.5
    const notaCorta = doc.splitTextToSize(`OBSERVACIÓN: ${datos.notaAdmin}`, 176)[0] || ''
    doc.text(notaCorta, 16, sy)
  }

  doc.setFontSize(6.5)
  doc.setTextColor(148, 163, 184)
  doc.text(
    `Generado el ${new Date().toLocaleDateString('es-VE')} · Sistema de Gestión de Condominios · ${datos.edificio.nombre || 'Domus'}`,
    105,
    288,
    { align: 'center' }
  )

  return doc
}

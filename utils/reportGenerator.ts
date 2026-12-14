// We use the global jspdf and jspdf-autotable from the CDN in index.html
declare const jspdf: any;
declare const google: any;
declare const XLSX: any;

import { UnitData, AppSettings, Sector, PersonnelData, MobileReference, RetenReplacement, isTacticoPPFFStatus, sourceSectorsFor } from '../types';

// Los valores numéricos iguales a 0 se muestran en blanco en los reportes
const blankZero = (v: number | string): string => {
  const n = Number(v);
  return n ? String(v) : '';
};

// EFECTIVO debe ser igual o mayor que la suma de INOPERATIVOS + PATRULLANDO + SIN PATRULLAR.
// Solo cuando la suma es inferior a la flota del sector la celda se marca como
// 'Pendiente'; si es igual o mayor se muestra el número de efectivo.
const PENDING = 'Pendiente';
const efectivoOrPending = (efectivo: number, suma: number): string =>
  suma >= efectivo ? blankZero(efectivo) : PENDING;

// Línea gruesa y negra de separación vertical entre los bloques
// INOPERATIVOS | SIN PATRULLAR cuando se dibujan lado a lado.
// boundaryColumn = índice de la primera columna del bloque SIN PATRULLAR.
// Se usa con los hooks willDrawPage/didDrawPage para cubrir la altura
// dibujada en cada página (títulos + cabeceras + filas).
const blockSeparatorHooks = (doc: any, boundaryColumn: number, width: number = 2.2) => {
  const pageTops = new Map<number, number>();
  const boundaryX = (data: any) => {
    const m = data.settings.margin;
    const left = typeof m === 'number' ? m : (m && m.left) || 10;
    let x = left;
    for (let i = 0; i < boundaryColumn && i < data.table.columns.length; i++) {
      x += data.table.columns[i].width;
    }
    return x;
  };
  return {
    willDrawPage: (data: any) => {
      pageTops.set(data.pageNumber, data.cursor.y);
    },
    didDrawPage: (data: any) => {
      const topY = pageTops.get(data.pageNumber);
      if (topY == null) return;
      const x = boundaryX(data);
      doc.setDrawColor(0, 0, 0);
      doc.setLineWidth(width);
      doc.line(x, topY, x, data.cursor.y);
      doc.setLineWidth(0.15);
    }
  };
};

// --- HELPERS COMPARTIDOS (evitar duplicación entre generadores) ---

// Fecha larga en español: "lunes, 5 de mayo de 2026"
const formatLongDate = (dateStr: string): string => {
  try {
    const d = new Date(dateStr + 'T12:00:00');
    return d.toLocaleDateString('es-ES', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    });
  } catch (e) {
    return dateStr;
  }
};

// Fecha corta: "5-may-2026"
const formatShortDate = (dateStr: string): string => {
  try {
    const d = new Date(dateStr + 'T12:00:00');
    const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    return `${d.getDate()}-${months[d.getMonth()]}-${d.getFullYear()}`;
  } catch (e) {
    return dateStr;
  }
};

// Normaliza texto a mayúsculas (para sectores, IDs, estados)
const normalizeText = (v: unknown) => String(v ?? '').trim().toUpperCase();

// Regla global de reportes: FIN APOYO no cuenta en NINGÚN estado
// (ni PATRULLANDO, ni SIN PATRULLAR, ni INOPERATIVOS). Coincide también
// con variantes como 'FIN DE APOYO'.
// Excepción: en Flota Renting y en los reportes de motos FIN APOYO se
// contabiliza como PATRULLANDO (ver generateFleetReport / reportes de motos).
const isFinApoyoStatus = (status: unknown): boolean => {
  const s = normalizeText(status);
  return s.includes('FIN') && s.includes('APOYO');
};

const isMotoSupportWithoutId = (unit: UnitData): boolean => {
  // FIN APOYO sí cuenta como PATRULLANDO, aunque no traiga ID.
  if (isFinApoyoStatus(unit.status)) return false;
  return normalizeText(unit.status).includes('APOYO') && normalizeText(unit.id) === '';
};

// Los reportes de motos reciben las unidades de getShiftData, que lee TODOS los
// buckets de sector. Al cambiar de sector, una unidad puede quedar almacenada en
// dos buckets a la vez y, como el sector se reasigna por el ID de la hoja DATA
// (mobileData), se contaría dos veces. Se conserva una sola copia por unidad,
// priorizando la que está guardada en el sector que manda la hoja DATA.
const dedupeUnitsByDataId = (units: UnitData[], mobileData: MobileReference[]): UnitData[] => {
  const dataSectorById = new Map<string, string>();
  mobileData.forEach(m => {
    const id = normalizeText(m.id);
    if (id && m.sector) dataSectorById.set(id, normalizeText(m.sector));
  });

  const keyOf = (u: UnitData): string => {
    const id = normalizeText(u.id);
    const type = normalizeText(u.type);
    if (id) return 'ID|' + id + '|' + type;
    const plate = normalizeText(u.plate);
    if (plate) return 'PLATE|' + plate + '|' + type;
    const indicative = normalizeText(u.indicative);
    if (indicative) return 'IND|' + indicative + '|' + type;
    const uid = String(u.unit_id || '').trim();
    if (uid) return 'UID|' + uid;
    return 'P1|' + normalizeText(u.personnel1) + '|' + type;
  };

  const best = new Map<string, UnitData>();
  units.forEach(u => {
    const key = keyOf(u);
    const current = best.get(key);
    if (!current) {
      best.set(key, u);
      return;
    }
    const dataSector = dataSectorById.get(normalizeText(u.id));
    if (!dataSector) return;
    const isPreferred = normalizeText(u.sector) === dataSector;
    const currentPreferred = normalizeText(current.sector) === dataSector;
    if (isPreferred && !currentPreferred) best.set(key, u);
  });

  return Array.from(best.values());
};

// Dedupe para el reporte de radios. La identidad de una radio tetra es su
// código, no el ID de la unidad que la porta: al deduplicar por unidad se perdían
// radios. Casos reales que el dedupe por unidad colapsaba:
//   - unidad reasignada de sector con la hoja DATA desactualizada: la radio
//     sobrevivía solo en su sector viejo y desaparecía del sector del turno.
//   - unidades sin ID, patente ni indicativo (serenos) y sin persona cargada:
//     todas caían en la misma clave y quedaban una sola.
// Como el sector de cada radio sale de la hoja DATA (no del registro del turno),
// una radio pertenece a un solo sector: la clave es el código y basta.
const dedupeRadiosByCode = (units: UnitData[]): UnitData[] => {
  const best = new Map<string, UnitData>();
  units.forEach(u => {
    const key = normalizeText(u.radio);
    if (!key) return;
    // Misma radio capturada dos veces: se conserva el primer registro.
    if (!best.has(key)) best.set(key, u);
  });
  return Array.from(best.values());
};

// Normaliza nombres de personal para matching exacto (sin puntos, comas ni espacios dobles)
const normalizeName = (val: any) => {
  return (val || '').toString()
    .trim()
    .toUpperCase()
    .replace(/\./g, '') // Remove dots (e.g., SOT. -> SOT)
    .replace(/,/g, '')  // Remove commas
    .replace(/\s+/g, ' '); // Normalize spaces
};

// Resuelve el operador del reporte: el pasado por parámetro o el del primer sector
const resolveOperator = (settingsMap: Record<string, any> | undefined, operatorName?: string) => {
  const first = ((settingsMap && Object.values(settingsMap)[0]) || { operador: '' }) as any;
  return operatorName || first.operador || '--';
};

// Supervisor CCO desde los ajustes del sector C4 (misma regla en todos los reportes)
const resolveC4Supervisor = (settingsMap: Record<string, any> | undefined) => {
  const map = settingsMap || {};
  const first = (Object.values(map)[0] || {}) as any;
  const c4Key = Object.keys(map).find(k => k.trim().toUpperCase().replace(/^SECTOR\s+/, '') === 'C4');
  const c4 = (c4Key ? (map as any)[c4Key] : null) || (map as any)['C4'] || (map as any)['SECTOR C4'] || null;
  return (((c4 as any)?.supervisor || '').trim() || first.supervisor || '').trim();
};

// Pie de página en TODAS las páginas: Generado el (izq.) alineado en la
// misma línea con SUPERVISOR CCO (der.), y OPERADOR CCO debajo
const stampReportFooter = (
  doc: any,
  pageWidth: number,
  pageHeight: number,
  margin: number,
  supervisor: string,
  operator: string,
  timestamp: string
) => {
  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFontSize(7);
    doc.setFont('helvetica', 'normal');
    doc.text(`Generado el: ${timestamp}`, margin, pageHeight - 9);
    doc.setFont('helvetica', 'bold');
    doc.text(`SUPERVISOR CCO: ${supervisor || '--'}`, pageWidth - margin, pageHeight - 9, { align: 'right' });
    doc.text(`OPERADOR CCO: ${operator || '--'}`, pageWidth - margin, pageHeight - 5, { align: 'right' });
  }
  doc.setPage(totalPages);
};

export const generateMotoReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  modelFilter: string = 'XTZ150',
  titleSuffix: string = 'YAMAHA XTZ150',
  operatorName?: string,
  mobileData: MobileReference[] = []
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;

  // Filter specifically for the selected model (tolerant: ignores spaces/punctuation
  // and uses the short model key, since DATA may store 'XTZ 150' instead of 'YAMAHA XTZ150')
  const normModel = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/[\s.\-_]+/g, '');
  const filterKeys = [normModel(modelFilter), normModel(titleSuffix)].filter(k => k);
  const motoUnits = dedupeUnitsByDataId(units, mobileData).filter(u => {
    if (u.type !== 'MOTO') return false;
    if (isMotoSupportWithoutId(u)) return false;
    const m = normModel(u.model);
    if (!m) return false;
    return filterKeys.some(k => m.includes(k) || k.includes(m));
  });
  // Matcher del modelo para la flota DATA (misma tolerancia que el filtro de registros)
  const isFleetModel = (model: unknown) => {
    const m = normModel(model);
    if (!m) return false;
    return filterKeys.some(k => m.includes(k) || k.includes(m));
  };

  // Normalizador de texto (declarado antes de su primer uso)
  const normalize = normalizeText;

  // El sector persistido en la unidad representa su asignación del turno.
  // DATA se usa solo como respaldo para registros antiguos sin sector.
  const sectorById = new Map<string, string>();
  mobileData.forEach(m => {
    const id = normalize(m.id);
    if (m.sector) sectorById.set(id, normalize(m.sector));
  });
  const getSector = (u: UnitData) => {
    return normalize(u.sector) || sectorById.get(normalize(u.id)) || '';
  };

  // --- HEADER ---
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(`REPORTE NUMÉRICO MOTOS ${titleSuffix}`, pageWidth / 2, 15, { align: 'center' });

  // Shift Box
  doc.setLineWidth(0.7);
  doc.rect(margin + 20, 20, pageWidth - (margin * 2) - 40, 15);
  doc.setFontSize(22);
  doc.text(`TURNO ${shift}`, pageWidth / 2, 31, { align: 'center' });

  // Date
  doc.setFontSize(12);
  doc.setFont('helvetica', 'normal');
  doc.text(formatLongDate(date).toUpperCase(), pageWidth / 2, 42, { align: 'center' });

  // --- SUMMARY TABLE ---
  const sectors = [
    '1A', '1B', '2A', '2B', '3',
    '4', '5', '6', '7', '8',
    '9A', '9B', 'GIR', 'OTRAS AREAS'
  ];

  // MANTENIMIENTO se considera PATRULLANDO (no inoperativo) en motos.
  const inoperativeStatuses = ['DESPERFECTOS', 'SINIESTRO'];
  const isPatrullandoStatus = (status: unknown, id?: unknown) => {
    const s = String(status || '').trim().toUpperCase();
    // FIN APOYO cuenta como PATRULLANDO (también variantes como 'FIN DE APOYO').
    if (isFinApoyoStatus(s)) return true;
    const isApoyo = s === 'APOYO' || s.includes('APOYO');
    return s === 'PATRULLANDO' || (isApoyo && normalizeText(id) !== '') || s === 'MANTENIMIENTO';
  };

  // Motos de DATA que no tienen registro en el turno: cuentan como SIN PATRULLAR
  const unregisteredRows: { id: string; sector: string; model: string }[] = [];

  const summaryRows = sectors.map(s => {
    const sectorCode = normalize(s);
    // OTRAS AREAS agrupa FISCA/ADM/TRANSITO (igual que el reporte de flota)
    const allowedSectors = sectorCode === 'OTRAS AREAS'
      ? sourceSectorsFor(s).map(x => normalize(x))
      : [sectorCode];
    const inSector = (sectorValue: unknown) => allowedSectors.includes(normalize(sectorValue));
    const sectorUnits = motoUnits.filter(u => inSector(getSector(u)));
    // EFECTIVO: total por sector desde la hoja DATA (mobileData), no cuenta registros.
    // Se matchea solo por modelo (sin exigir type=MOTO) para no excluir filas
    // DATA con la columna tipo vacía o mal rotulada.
    const dataRowsInSector = mobileData.filter(m => isFleetModel(m.model) && inSector(m.sector));
    const efectivo = dataRowsInSector.length;
    const inoperativos = sectorUnits.filter(u => inoperativeStatuses.includes((u.status || '').toUpperCase())).length;
    const patrullando = sectorUnits.filter(u => isPatrullandoStatus(u.status, u.id)).length;
    const sinPatrullarRegistrados = sectorUnits.filter(u => !isPatrullandoStatus(u.status, u.id) && !inoperativeStatuses.includes((u.status || '').toUpperCase())).length;
    // Las filas de DATA sin registro en el turno se suman a SIN PATRULLAR
    const remainingRegistered = new Set(sectorUnits.map(u => normalize(u.id)).filter(Boolean));
    dataRowsInSector.forEach(m => {
      const id = normalize(m.id);
      if (id && remainingRegistered.has(id)) { remainingRegistered.delete(id); return; }
      unregisteredRows.push({ id: id || '(sin ID)', sector: sectorCode, model: String(m.model || '') });
    });
    const sinPatrullar = Math.max(sinPatrullarRegistrados, efectivo - inoperativos - patrullando);
    const suma = inoperativos + patrullando + sinPatrullar;

    return [
      s,
      efectivoOrPending(efectivo, suma),
      blankZero(inoperativos),
      blankZero(patrullando),
      blankZero(sinPatrullar)
    ];
  });

  // Calculate Totals (los 'Pendiente' se acumulan como pendientes, no como cero)
  const totals = summaryRows.reduce((acc: number[], curr: any[]) => {
    acc[0] += curr[1] === PENDING ? 0 : (Number(curr[1]) || 0);
    acc[1] += Number(curr[2]) || 0;
    acc[2] += Number(curr[3]) || 0;
    acc[3] += Number(curr[4]) || 0;
    acc[4] += curr[1] === PENDING ? 1 : 0;
    return acc;
  }, [0, 0, 0, 0, 0]);

  summaryRows.push([
    'TOTALES',
    totals[4] > 0 ? PENDING : blankZero(totals[0]),
    blankZero(totals[1]),
    blankZero(totals[2]),
    blankZero(totals[3])
  ]);

  (doc as any).autoTable({
    startY: 48,
    head: [[
      { content: `PATRULLAJE MOTOS ${titleSuffix}`, colSpan: 5, styles: { halign: 'center', fillColor: [38, 70, 83] } }
    ], [
      'SECTORES', 'EFECTIVO', 'INOPERATIVOS', 'PATRULLANDO', 'SIN PATRULLAR'
    ]],
    body: summaryRows,
    theme: 'grid',
    styles: { fontSize: 9, fontStyle: 'bold', halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1 },
    headStyles: { fillColor: [42, 157, 143], textColor: [255, 255, 255], fontSize: 9 },
    columnStyles: {
      0: { cellWidth: 35, fillColor: [240, 240, 240] },
      1: { cellWidth: 25 },
      2: { cellWidth: 30 },
      3: { cellWidth: 30 },
      4: { cellWidth: 30 }
    },
    didParseCell: function (data: any) {
      if (data.row.section === 'body') {
        const isTotalRow = data.row.index === summaryRows.length - 1;

        // Color for 'EFECTIVO' column (Green)
        if (data.column.index === 1) {
          data.cell.styles.fillColor = [144, 238, 144]; // Light Green
        }
        // Color for 'INOPERATIVOS' column (Red)
        if (data.column.index === 2) {
          data.cell.styles.fillColor = [255, 182, 193]; // Light Coral
        }
        // Color for 'PATRULLANDO' and 'SIN PATRULLAR' (Yellowish)
        if (data.column.index >= 3) {
          data.cell.styles.fillColor = [255, 255, 224]; // Light Yellow
        }

        if (isTotalRow) {
          data.cell.styles.fillColor = [38, 70, 83];
          data.cell.styles.textColor = [255, 255, 255];
          if (data.column.index === 1) data.cell.styles.fillColor = [40, 167, 69];
          if (data.column.index === 2) data.cell.styles.fillColor = [220, 53, 69];
          if (data.column.index >= 3) data.cell.styles.fillColor = [255, 193, 7];
        }
      }
    },
    margin: { left: 30, right: 30 }
  });

  let finalY = (doc as any).lastAutoTable.finalY + 2;

  // --- PERMANENCIA (sin cuadro OPERADOR CCO) ---
  // Supervisor CCO debe provenir del sector C4 (requerimiento específico para reporte de motos)
  const c4Supervisor = resolveC4Supervisor(settingsMap) || (((Object.values(settingsMap)[0] || {}) as any).supervisor || '');
  const resolvedOperator = resolveOperator(settingsMap, operatorName);

  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.setDrawColor(0);

  finalY += 2;

  // --- DETAILS --- n° / unidad / estado / motivo
  const inopData = motoUnits
    .filter(u => !isPatrullandoStatus(u.status, u.id) && inoperativeStatuses.includes((u.status || '').toUpperCase()))
    .map((u, idx) => [String(idx + 1), u.indicative || u.id, normalize(u.status) || 'NO APLICA', (u.motivoEstado || u.mechanics || 'NO APLICA').toString().toUpperCase()]);

  const sinPatrullarData = motoUnits
    .filter(u => !isPatrullandoStatus(u.status, u.id) && !inoperativeStatuses.includes((u.status || '').toUpperCase()))
    .map((u, idx) => [String(idx + 1), u.indicative || u.id, normalize(u.status) || '', (u.motivoEstado || u.mechanics || '').toString().toUpperCase()]);
  unregisteredRows.forEach(r => {
    sinPatrullarData.push([String(sinPatrullarData.length + 1), r.id, 'SIN REGISTRO', 'NO REGISTRADO EN EL TURNO']);
  });

  // Una sola tabla de 8 columnas (dos bloques lado a lado) para que
  // INOPERATIVOS y SIN PATRULLAR siempre queden alineados,
  // incluso si el contenido fluye a más páginas
  const detailRows: any[][] = [];
  const maxDetailRows = Math.max(inopData.length, sinPatrullarData.length);
  for (let i = 0; i < maxDetailRows; i++) {
    detailRows.push([
      ...(inopData[i] || ['', '', '', '']),
      ...(sinPatrullarData[i] || ['', '', '', ''])
    ]);
  }

  // Bloques INOPERATIVOS | SIN PATRULLAR lado a lado con correlativo a la izquierda
  (doc as any).autoTable({
    startY: finalY,
    head: [[
      { content: 'INOPERATIVOS', colSpan: 4, styles: { halign: 'center', fillColor: [220, 53, 69] } },
      { content: 'SIN PATRULLAR', colSpan: 4, styles: { halign: 'center', fillColor: [255, 193, 7], textColor: [0, 0, 0] } }
    ], [
      'N°', 'UNIDAD', 'ESTADO', 'MOTIVO',
      'N°', 'UNIDAD', 'ESTADO', 'MOTIVO'
    ]],
    body: detailRows,
    theme: 'grid',
    styles: { fontSize: 7, cellPadding: 1, halign: 'center' },
    headStyles: { textColor: [255, 255, 255] },
    columnStyles: {
      0: { cellWidth: 8 }, 1: { cellWidth: 15 }, 2: { cellWidth: 24 },
      4: { cellWidth: 8 }, 5: { cellWidth: 14 }, 6: { cellWidth: 24 }
    },
    ...blockSeparatorHooks(doc, 4),
    margin: { left: margin, right: margin }
  });

  // --- FOOTER (mismo estilo que reporte renting) ---
  const footerY = pageHeight - 20;
  doc.setFontSize(7);
  doc.setFont('helvetica', 'bold');
  stampReportFooter(doc, pageWidth, pageHeight, margin, c4Supervisor, resolvedOperator, new Date().toLocaleString());

  // Timestamp
  // Timestamp integrado al pie de página (stampReportFooter)

  const fileName = `REPORTE_MOTOS_${titleSuffix.toUpperCase()}_${shift}_${date}.pdf`;
  doc.save(fileName);
};

export const generateConsolidatedMotoReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string,
  mobileData: MobileReference[] = []
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;

  // Normalizador de texto (declarado antes de su primer uso)
  const normalize = normalizeText;

  // El sector persistido en la unidad representa su asignación del turno.
  // DATA se usa solo como respaldo para registros antiguos sin sector.
  const sectorById = new Map<string, string>();
  mobileData.forEach(m => {
    const id = normalize(m.id);
    if (m.sector) sectorById.set(id, normalize(m.sector));
  });
  const getSector = (u: UnitData) => {
    return normalize(u.sector) || sectorById.get(normalize(u.id)) || '';
  };

  // Tolerant model matching (same criteria as the individual moto reports)
  const normModel = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/[\s.\-_]+/g, '');
  const modelKeysFor = (modelFilter: string, titleSuffix: string) =>
    [normModel(modelFilter), normModel(titleSuffix)].filter(k => k);
  const uniqueUnits = dedupeUnitsByDataId(units, mobileData);
  const motoUnitsFor = (modelFilter: string, titleSuffix: string) => {
    const filterKeys = modelKeysFor(modelFilter, titleSuffix);
    return uniqueUnits.filter(u => {
      if (u.type !== 'MOTO') return false;
      if (isMotoSupportWithoutId(u)) return false;
      const m = normModel(u.model);
      if (!m) return false;
      return filterKeys.some(k => m.includes(k) || k.includes(m));
    });
  };
  const yamahaUnits = motoUnitsFor('YAMAHA XTZ150', 'YAMAHA XTZ150');
  const hondaUnits = motoUnitsFor('HONDA SAHARA XRE 300', 'HONDA SAHARA XRE 300');
  // Matcher combinado Yamaha+Honda para contar la flota desde DATA
  const allModelKeys = [...modelKeysFor('YAMAHA XTZ150', 'YAMAHA XTZ150'), ...modelKeysFor('HONDA SAHARA XRE 300', 'HONDA SAHARA XRE 300')];
  const isFleetModel = (model: unknown) => {
    const m = normModel(model);
    if (!m) return false;
    return allModelKeys.some(k => m.includes(k) || k.includes(m));
  };

  // --- HEADER ---
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('REPORTE NUMÉRICO MOTOS', pageWidth / 2, 15, { align: 'center' });

  // Shift Box
  doc.setLineWidth(0.7);
  doc.rect(margin + 20, 20, pageWidth - (margin * 2) - 40, 15);
  doc.setFontSize(22);
  doc.text(`TURNO ${shift}`, pageWidth / 2, 31, { align: 'center' });

  // Date
  doc.setFontSize(12);
  doc.setFont('helvetica', 'normal');
  doc.text(formatLongDate(date).toUpperCase(), pageWidth / 2, 42, { align: 'center' });

  // --- SUMMARY TABLES ---
  const sectors = [
    '1A', '1B', '2A', '2B', '3',
    '4', '5', '6', '7', '8',
    '9A', '9B', 'GIR', 'OTRAS AREAS'
  ];

  // MANTENIMIENTO se considera PATRULLANDO (no inoperativo) en motos.
  const inoperativeStatuses = ['DESPERFECTOS', 'SINIESTRO'];
  const isPatrullandoStatus = (status: unknown, id?: unknown) => {
    const s = String(status || '').trim().toUpperCase();
    // FIN APOYO cuenta como PATRULLANDO (también variantes como 'FIN DE APOYO').
    if (isFinApoyoStatus(s)) return true;
    const isApoyo = s === 'APOYO' || s.includes('APOYO');
    return s === 'PATRULLANDO' || (isApoyo && normalizeText(id) !== '') || s === 'MANTENIMIENTO';
  };

  // Motos de DATA que no tienen registro en el turno: cuentan como SIN PATRULLAR
  const unregisteredRows: { id: string; sector: string; model: string }[] = [];

  const renderMotoSummary = (motoUnits: UnitData[], label: string, startY: number) => {
    const summaryRows = sectors.map(s => {
      const sectorCode = normalize(s);
      // OTRAS AREAS agrupa FISCA/ADM/TRANSITO (igual que el reporte de flota)
      const allowedSectors = sectorCode === 'OTRAS AREAS'
        ? sourceSectorsFor(s).map(x => normalize(x))
        : [sectorCode];
      const inSector = (sectorValue: unknown) => allowedSectors.includes(normalize(sectorValue));
      const sectorUnits = motoUnits.filter(u => inSector(getSector(u)));
      // EFECTIVO: total por sector desde la hoja DATA (mobileData), no cuenta registros
      const dataRowsInSector = mobileData.filter(m => isFleetModel(m.model) && inSector(m.sector));
      const efectivo = dataRowsInSector.length;
      const inoperativos = sectorUnits.filter(u => inoperativeStatuses.includes((u.status || '').toUpperCase())).length;
      const patrullando = sectorUnits.filter(u => isPatrullandoStatus(u.status, u.id)).length;
      const sinPatrullarRegistrados = sectorUnits.filter(u => !isPatrullandoStatus(u.status, u.id) && !inoperativeStatuses.includes((u.status || '').toUpperCase())).length;
      // Las filas de DATA sin registro en el turno se suman a SIN PATRULLAR
      const remainingRegistered = new Set(sectorUnits.map(u => normalize(u.id)).filter(Boolean));
      dataRowsInSector.forEach(m => {
        const id = normalize(m.id);
        if (id && remainingRegistered.has(id)) { remainingRegistered.delete(id); return; }
        unregisteredRows.push({ id: id || '(sin ID)', sector: sectorCode, model: String(m.model || '') });
      });
      const sinPatrullar = Math.max(sinPatrullarRegistrados, efectivo - inoperativos - patrullando);
      const suma = inoperativos + patrullando + sinPatrullar;

      return [
        sectorCode,
        efectivoOrPending(efectivo, suma),
        blankZero(inoperativos),
        blankZero(patrullando),
        blankZero(sinPatrullar)
      ];
    });

    // Calculate Totals (los 'Pendiente' se acumulan como pendientes, no como cero)
    const totals = summaryRows.reduce((acc: number[], curr: any[]) => {
      acc[0] += curr[1] === PENDING ? 0 : (Number(curr[1]) || 0);
      acc[1] += Number(curr[2]) || 0;
      acc[2] += Number(curr[3]) || 0;
      acc[3] += Number(curr[4]) || 0;
      acc[4] += curr[1] === PENDING ? 1 : 0;
      return acc;
    }, [0, 0, 0, 0, 0]);

    summaryRows.push([
      'TOTALES',
      totals[4] > 0 ? PENDING : blankZero(totals[0]),
      blankZero(totals[1]),
      blankZero(totals[2]),
      blankZero(totals[3])
    ]);

    (doc as any).autoTable({
      startY,
      head: [[
        { content: `PATRULLAJE MOTOS ${label}`, colSpan: 5, styles: { halign: 'center', fillColor: [38, 70, 83] } }
      ], [
        'SECTORES', 'EFECTIVO', 'INOPERATIVOS', 'PATRULLANDO', 'SIN PATRULLAR'
      ]],
      body: summaryRows,
      theme: 'grid',
      styles: { fontSize: 9, fontStyle: 'bold', halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1 },
      headStyles: { fillColor: [42, 157, 143], textColor: [255, 255, 255], fontSize: 9 },
      columnStyles: {
        0: { cellWidth: 35, fillColor: [240, 240, 240] },
        1: { cellWidth: 25 },
        2: { cellWidth: 30 },
        3: { cellWidth: 30 },
        4: { cellWidth: 30 }
      },
      didParseCell: function (data: any) {
        if (data.row.section === 'body') {
          const isTotalRow = data.row.index === summaryRows.length - 1;

          // Color for 'EFECTIVO' column (Green)
          if (data.column.index === 1) {
            data.cell.styles.fillColor = [144, 238, 144]; // Light Green
          }
          // Color for 'INOPERATIVOS' column (Red)
          if (data.column.index === 2) {
            data.cell.styles.fillColor = [255, 182, 193]; // Light Coral
          }
          // Color for 'PATRULLANDO' and 'SIN PATRULLAR' (Yellowish)
          if (data.column.index >= 3) {
            data.cell.styles.fillColor = [255, 255, 224]; // Light Yellow
          }

          if (isTotalRow) {
            data.cell.styles.fillColor = [38, 70, 83];
            data.cell.styles.textColor = [255, 255, 255];
            if (data.column.index === 1) data.cell.styles.fillColor = [40, 167, 69];
            if (data.column.index === 2) data.cell.styles.fillColor = [220, 53, 69];
            if (data.column.index >= 3) data.cell.styles.fillColor = [255, 193, 7];
          }
        }
      },
      margin: { left: 30, right: 30 }
    });

    return (doc as any).lastAutoTable.finalY + 2;
  };

  // Resumen único combinado Yamaha + Honda
  // (evita duplicados si una unidad matcheara ambos modelos)
  const seenMotoKeys = new Set<string>();
  const allMotoUnits = [...yamahaUnits, ...hondaUnits].filter(u => {
    const key = normalize(u.id) || normalize(u.plate) || normalize(u.indicative) || normalize(u.unit_id);
    if (key && seenMotoKeys.has(key)) return false;
    if (key) seenMotoKeys.add(key);
    return true;
  });
  let finalY = renderMotoSummary(allMotoUnits, 'YAMAHA + HONDA', 48);

  // --- FOOTER DATA ---
  // Supervisor CCO debe provenir del sector C4 (requerimiento específico para reporte de motos)
  const c4Supervisor = resolveC4Supervisor(settingsMap) || (((Object.values(settingsMap)[0] || {}) as any).supervisor || '');
  const resolvedOperator = resolveOperator(settingsMap, operatorName);

  finalY += 2;

  // --- DETAILS (combined Yamaha + Honda) --- n° / unidad / estado / motivo
  // Una sola tabla de 8 columnas (dos bloques lado a lado) para que
  // INOPERATIVOS y SIN PATRULLAR siempre queden al mismo nivel,
  // incluso si el contenido fluye a más páginas
  const inopRows = allMotoUnits
    .filter(u => !isPatrullandoStatus(u.status, u.id) && inoperativeStatuses.includes((u.status || '').toUpperCase()))
    .map((u, idx) => [String(idx + 1), u.indicative || u.id, normalize(u.status) || 'NO APLICA', (u.motivoEstado || u.mechanics || 'NO APLICA').toString().toUpperCase()]);

  const sinPatRows = allMotoUnits
    .filter(u => !isPatrullandoStatus(u.status, u.id) && !inoperativeStatuses.includes((u.status || '').toUpperCase()))
    .map((u, idx) => [String(idx + 1), u.indicative || u.id, normalize(u.status) || '', (u.motivoEstado || u.mechanics || '').toString().toUpperCase()]);
  unregisteredRows.forEach(r => {
    sinPatRows.push([String(sinPatRows.length + 1), r.id, 'SIN REGISTRO', 'NO REGISTRADO EN EL TURNO']);
  });

  const detailRows: any[][] = [];
  // Solo registros, sin filas en blanco de relleno
  const maxDetailRows = Math.max(inopRows.length, sinPatRows.length);
  for (let i = 0; i < maxDetailRows; i++) {
    detailRows.push([
      ...(inopRows[i] || ['', '', '', '']),
      ...(sinPatRows[i] || ['', '', '', ''])
    ]);
  }

  // Si el bloque de detalle no cabe en la página, empezar en una nueva
  if (finalY > pageHeight - 85) {
    doc.addPage();
    finalY = 15;
  }

  // Bloques INOPERATIVOS | SIN PATRULLAR lado a lado con correlativo a la izquierda
  (doc as any).autoTable({
    startY: finalY,
    head: [[
      { content: 'INOPERATIVOS', colSpan: 4, styles: { halign: 'center', fillColor: [220, 53, 69] } },
      { content: 'SIN PATRULLAR', colSpan: 4, styles: { halign: 'center', fillColor: [255, 193, 7], textColor: [0, 0, 0] } }
    ], [
      'N°', 'UNIDAD', 'ESTADO', 'MOTIVO',
      'N°', 'UNIDAD', 'ESTADO', 'MOTIVO'
    ]],
    body: detailRows,
    theme: 'grid',
    styles: { fontSize: 7, cellPadding: 1, halign: 'center' },
    headStyles: { textColor: [255, 255, 255] },
    columnStyles: {
      0: { cellWidth: 8 }, 1: { cellWidth: 15 }, 2: { cellWidth: 24 },
      4: { cellWidth: 8 }, 5: { cellWidth: 14 }, 6: { cellWidth: 24 }
    },
    ...blockSeparatorHooks(doc, 4),
    margin: { left: margin, right: margin }
  });

  // --- FOOTER (mismo estilo que reporte renting) ---
  const footerY = pageHeight - 20;
  doc.setFontSize(7);
  doc.setFont('helvetica', 'bold');
  stampReportFooter(doc, pageWidth, pageHeight, margin, c4Supervisor, resolvedOperator, new Date().toLocaleString());

  // Timestamp
  // Timestamp integrado al pie de página (stampReportFooter)

  const fileName = `REPORTE_MOTOS_CONSOLIDADO_${shift}_${date}.pdf`;
  doc.save(fileName);
};

export interface FleetReportOptions {
  fleetPredicate: (m: MobileReference) => boolean;
  title: string;
  tableHeader: string;
  camionetaHeader: string;
  filePrefix: string;
  // true = una sola tabla con todos los sectores (no separa FLOTA CAMIONETAS)
  singleTable?: boolean;
  // true = la flota usa retén; en la tabla INOPERATIVOS la columna RETEN
  // muestra 'NO APLICA' solo para esta flota (autos renting)
  retenAplica?: boolean;
  // true = FIN APOYO se contabiliza como PATRULLANDO (flota Renting)
  finApoyoAsPatrullando?: boolean;
  // true = unidades de DATA sin registro en el turno cuentan como SIN PATRULLAR
  missingAsSinPatrullar?: boolean;
}

const generateFleetReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName: string,
  mobileData: MobileReference[],
  retenData: RetenReplacement[] = [],
  opts: FleetReportOptions
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;

  // Filter for CHOFER units (Vehicles) belonging to the fleet (RENTING / SIPCOP)
  const normalize = normalizeText;

  // Vigencia del retén según hora actual: sigue vigente salvo que tenga salida
  // de taller registrada con fecha/hora ya pasada (el reemplazo ya terminó).
  // Sin salida registrada o con formato inválido se considera vigente.
  const reportNow = new Date().getTime();
  const parseRetenSalida = (r: RetenReplacement): number | null => {
    const fs = (r.fechaSalidaTaller || '').trim();
    if (!fs) return null;
    const hs = (r.horaSalidaTaller || '').trim() || '00:00';
    const d = new Date(`${fs}T${/^\d{2}:\d{2}$/.test(hs) ? hs + ':00' : hs}`);
    const t = d.getTime();
    return isNaN(t) ? null : t;
  };
  const isRetenActive = (r: RetenReplacement) => {
    const salida = parseRetenSalida(r);
    return salida === null || salida > reportNow;
  };
  // retenUnit -> tiene al menos un registro vigente (false = todos terminados)
  const retenHasActive = new Map<string, boolean>();
  (retenData || []).forEach(r => {
    const key = normalize(r.retenUnit);
    if (!key) return;
    if (isRetenActive(r)) retenHasActive.set(key, true);
    else if (!retenHasActive.has(key)) retenHasActive.set(key, false);
  });
  const fleetMobileIds = new Set(
    mobileData
      .filter(m => opts.fleetPredicate(m))
      .map(m => normalize(m.id))
  );
  // Evita contar dos veces una unidad que quedó guardada en más de un sector
  const uniqueUnits = dedupeUnitsByDataId(units, mobileData);
  const vehicleUnits = uniqueUnits.filter(u => u.type === 'CHOFER' && fleetMobileIds.has(normalize(u.id)));
  // Unidades de DATA sin registro en el turno: cuentan como SIN PATRULLAR
  const missingFleetRows: { id: string; sector: string }[] = [];

  // Solo cuentan como retenes de esta flota los AR- cuyo vehículo reemplazado
  // pertenece a la flota filtrada (ej. SIPCOP). Así un retén que reemplaza a
  // una unidad que NO es de la flota (p. ej. M-97) no se suma a PATRULLANDO
  // ni se atribuye a esta flota.
  const fleetRetenUnits = new Set<string>();
  (retenData || []).forEach(r => {
    if (!isRetenActive(r)) return;
    if (!fleetMobileIds.has(normalize(r.replacedUnit))) return;
    const key = normalize(r.retenUnit);
    if (key) fleetRetenUnits.add(key);
  });

  // --- HEADER ---
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(opts.title, pageWidth / 2, 12, { align: 'center' });

  // Shift Box
  doc.setLineWidth(0.5);
  doc.rect(margin + 20, 16, pageWidth - (margin * 2) - 40, 12);
  doc.setFontSize(22);
  doc.text(shift.toUpperCase(), pageWidth / 2, 25, { align: 'center' });

  // Date
  doc.setFontSize(11);
  doc.setFont('helvetica', 'normal');
  doc.text(formatLongDate(date), pageWidth / 2, 33, { align: 'center' });

  // --- SUMMARY TABLES (FLOTA VEHICULAR + FLOTA CAMIONETAS) ---
  // OTRAS AREAS agrupa la flota/unidades de los sectores FISCA, ADM y TRANSITO.
  // GIR, RESCATE y OTRAS AREAS van en una tabla aparte debajo: FLOTA CAMIONETAS.
  const mainSectors = [
    '1A', '1B', '2A', '2B', '3', '4', '5', '6', '7', '8', '9A', '9B'
  ];
  const camionetaSectors = ['GIR', 'RESCATE', 'OTRAS AREAS'];

  // MANTENIMIENTO se considera PATRULLANDO (no inoperativo) en vehículos.
  const inoperativeStatuses = ['DESPERFECTOS', 'SINIESTRO'];

  const buildFleetRow = (s: string, retenNA = false) => {
    const isOtrasAreas = normalize(s) === 'OTRAS AREAS';
    const sectorUnits = vehicleUnits.filter(u =>
      isOtrasAreas ? normalize(u.sector) === 'OTRAS AREAS' : normalize(u.sector).includes(s)
    );
    const fleetDataRows = mobileData.filter(u =>
      opts.fleetPredicate(u) &&
      (isOtrasAreas ? sourceSectorsFor(s).includes(normalize(u.sector)) : normalize(u.sector).includes(s))
    );
    const baseFleet = fleetDataRows.length;
    // Las filas de DATA sin registro en el turno se suman a SIN PATRULLAR
    if (opts.missingAsSinPatrullar) {
      const remainingRegistered = new Set(sectorUnits.map(u => normalize(u.id)).filter(Boolean));
      fleetDataRows.forEach(m => {
        const id = normalize(m.id);
        if (id && remainingRegistered.has(id)) { remainingRegistered.delete(id); return; }
        missingFleetRows.push({ id: id || '(sin ID)', sector: s });
      });
    }

    // Count Reten based on ID starting with AR- (replacement vehicles AR-1 to AR-12).
    // Un retén solo se contabiliza si el sector tiene flota de esa flota en DATA
    // (baseFleet > 0); si DATA no lista unidades de la flota en ese sector, no cuenta.
    const sectorChoferUnits = uniqueUnits.filter(u =>
      u.type === 'CHOFER' &&
      (isOtrasAreas ? normalize(u.sector) === 'OTRAS AREAS' : normalize(u.sector).includes(s))
    );
    // Solo cuentan los retenes vigentes: si su reemplazo ya terminó (salida de taller pasada), no cuenta
    const countReten = baseFleet > 0 ? sectorChoferUnits.filter(u => {
      const id = normalize(u.id);
      return id.startsWith('AR-') && fleetRetenUnits.has(id);
    }).length : 0;

    // Regular statuses only for non-AR units
    const regularUnits = sectorUnits.filter(u => !normalize(u.id).startsWith('AR-'));

    const countInoperativos = regularUnits.filter(u => inoperativeStatuses.includes(normalize(u.status))).length;
    // TACTICO PP.FF., MANTENIMIENTO y (en Renting) FIN APOYO se consideran PATRULLANDO
    const countPatrullando = regularUnits.filter(u =>
      normalize(u.status) === 'PATRULLANDO' ||
      normalize(u.status) === 'MANTENIMIENTO' ||
      (opts.finApoyoAsPatrullando && isFinApoyoStatus(u.status)) ||
      isTacticoPPFFStatus(u.status)
    ).length;
    // Las unidades retén (AR-) vigentes son unidades de respuesta: su reemplazo
    // cubre el patrullaje de la unidad que está en taller, por lo que suman a
    // PATRULLANDO. Solo cuando la tabla contempla retén (no en FLOTA CAMIONETAS).
    const countPatrullandoFinal = countPatrullando + (retenNA ? 0 : countReten);
    const countSinPatrullarRegistrados = regularUnits.filter(u =>
      normalize(u.status) !== 'PATRULLANDO' &&
      normalize(u.status) !== 'MANTENIMIENTO' &&
      !inoperativeStatuses.includes(normalize(u.status)) &&
      normalize(u.status) !== 'SIN VEHICULO' &&
      !isFinApoyoStatus(u.status) &&
      !isTacticoPPFFStatus(u.status)
    ).length;
    // Las unidades de DATA que no se registraron en el turno cuentan como SIN PATRULLAR
    const countSinPatrullar = opts.missingAsSinPatrullar
      ? Math.max(countSinPatrullarRegistrados, baseFleet - countInoperativos - countPatrullandoFinal)
      : countSinPatrullarRegistrados;

    const efectivo = baseFleet; // Usar flota base
    // Validación: EFECTIVO debe ser la suma de INOPERATIVOS + PATRULLANDO + SIN PATRULLAR
    const sumaEfectivo = countInoperativos + countPatrullandoFinal + countSinPatrullar;

    return [
      s,
      efectivoOrPending(efectivo, sumaEfectivo),
      blankZero(countInoperativos),
      blankZero(countPatrullandoFinal),
      blankZero(countSinPatrullar),
      // En FLOTA CAMIONETAS el retén no aplica
      retenNA ? 'NO APLICA' : blankZero(countReten)
    ];
  };

  // Calculate Totals (los 'Pendiente' se acumulan como pendientes, no como cero)
  const withTotals = (rows: any[][], retenNA: boolean) => {
    const totals = rows.reduce((acc: number[], curr: any[]) => {
      acc[0] += curr[1] === PENDING ? 0 : (Number(curr[1]) || 0);
      acc[1] += Number(curr[2]) || 0;
      acc[2] += Number(curr[3]) || 0;
      acc[3] += Number(curr[4]) || 0;
      acc[4] += Number(curr[5]) || 0;
      acc[5] += curr[1] === PENDING ? 1 : 0;
      return acc;
    }, [0, 0, 0, 0, 0, 0]);

    rows.push([
      'TOTALES',
      totals[5] > 0 ? PENDING : blankZero(totals[0]),
      blankZero(totals[1]),
      blankZero(totals[2]),
      blankZero(totals[3]),
      retenNA ? 'NO APLICA' : blankZero(totals[4])
    ]);
    return rows;
  };

  const renderFleetSummary = (title: string, rows: any[][], startY: number) => {
    (doc as any).autoTable({
      startY,
      head: [[
        { content: title, colSpan: 6, styles: { halign: 'center', fillColor: [38, 70, 83] } }
      ], [
        'SECTORES', 'EFECTIVO', 'INOPERATIVOS', 'PATRULLANDO', 'SIN PATRULLAR', 'RETEN'
      ]],
      body: rows,
      theme: 'grid',
      styles: { fontSize: 7.5, fontStyle: 'bold', halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1, cellPadding: 1 },
      headStyles: { fillColor: [42, 157, 143], textColor: [255, 255, 255], fontSize: 7.5 },
      columnStyles: {
        0: { cellWidth: 35, fillColor: [240, 240, 240] },
        1: { cellWidth: 25 },
        2: { cellWidth: 25 },
        3: { cellWidth: 25 },
        4: { cellWidth: 25 },
        5: { cellWidth: 25 }
      },
      didParseCell: function (data: any) {
        if (data.row.section === 'body') {
          const isTotalRow = data.row.index === rows.length - 1;

          if (data.column.index === 1) data.cell.styles.fillColor = [220, 255, 220];
          if (data.column.index === 2) data.cell.styles.fillColor = [255, 200, 200];
          if (data.column.index === 3) data.cell.styles.fillColor = [255, 255, 200];
          if (data.column.index === 4) data.cell.styles.fillColor = [255, 255, 200];
          if (data.column.index === 5) data.cell.styles.fillColor = [255, 230, 230];

          if (isTotalRow) {
            data.cell.styles.fillColor = [38, 70, 83];
            data.cell.styles.textColor = [255, 255, 255];
            if (data.column.index === 1) data.cell.styles.fillColor = [40, 167, 69];
            if (data.column.index === 2) data.cell.styles.fillColor = [220, 53, 69];
            if (data.column.index === 3) data.cell.styles.fillColor = [255, 193, 7];
            if (data.column.index === 4) data.cell.styles.fillColor = [255, 193, 7];
            if (data.column.index === 5) data.cell.styles.fillColor = [220, 160, 160];
          }
        }
      },
      margin: { left: 15, right: 15 }
    });
    return (doc as any).lastAutoTable.finalY;
  };

  if (opts.singleTable) {
    // Una sola tabla consolidada con todos los sectores (no se separa camionetas)
    const consolidatedRows = withTotals(
      [...mainSectors, ...camionetaSectors].map(s => buildFleetRow(s, false)),
      false
    );
    renderFleetSummary(opts.tableHeader, consolidatedRows, 38);
  } else {
    const summaryRows = withTotals(mainSectors.map(s => buildFleetRow(s, false)), false);
    const camionetaRows = withTotals(camionetaSectors.map(s => buildFleetRow(s, true)), true);
    renderFleetSummary(opts.tableHeader, summaryRows, 38);
    renderFleetSummary(opts.camionetaHeader, camionetaRows, (doc as any).lastAutoTable.finalY + 6);
  }

  let finalY = (doc as any).lastAutoTable.finalY + 2;

  // --- PERMANENCIA + OPERADOR CCO ---
  // Supervisor CCO debe provenir del sector C4 (mismo criterio que reporte motos)
  const c4Supervisor = resolveC4Supervisor(settingsMap) || (((Object.values(settingsMap)[0] || {}) as any).supervisor || '');
  const resolvedOperator = resolveOperator(settingsMap, operatorName);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  finalY += 2;

  // --- DETAILS TABLES ---
  const retenByUnit = new Map<string, string>();
  (retenData || []).forEach(r => {
    if (!isRetenActive(r)) return; // los terminados se agregan después con etiqueta
    const key = normalize(r.replacedUnit);
    if (key && !retenByUnit.has(key)) retenByUnit.set(key, String(r.retenUnit || '').trim());
  });
  // Reemplazos terminados: TERMINADO (hora salida taller)
  (retenData || []).forEach(r => {
    if (isRetenActive(r)) return;
    const key = normalize(r.replacedUnit);
    if (key && !retenByUnit.has(key)) {
      const hora = (r.horaSalidaTaller || '').trim() || (r.fechaSalidaTaller || '').trim();
      retenByUnit.set(key, hora ? `TERMINADO (${hora.toUpperCase()})` : 'TERMINADO');
    }
  });

  const inopData = vehicleUnits
    .filter(u => !normalize(u.id).startsWith('AR-') && inoperativeStatuses.includes(normalize(u.status)))
    .map((u, idx) => [
      String(idx + 1),
      u.id,
      (u.lugarEstado || 'NO APLICA').toString().toUpperCase(),
      (u.motivoEstado || u.mechanics || 'NO APLICA').toString().toUpperCase(),
      // 'NO APLICA' en RETEN para los sectores sin retén (GIR, RESCATE, OTRAS AREAS);
      // 'NO APLICA' por defecto para la flota de autos renting (retenAplica=false);
      // en SIPCOP/Consolidado se muestra '--' si no tiene retén asignado
      camionetaSectors.includes(normalize(u.sector))
        ? 'NO APLICA'
        : (opts.retenAplica === false
            ? (retenByUnit.get(normalize(u.id)) || 'NO APLICA')
            : (retenByUnit.get(normalize(u.id)) || '--'))
    ]);

  const sinPatrullarData = vehicleUnits
    .filter(u => {
      const status = normalize(u.status);
      const id = normalize(u.id);
      return (
        !id.startsWith('AR-') &&
        status !== 'PATRULLANDO' &&
        status !== 'MANTENIMIENTO' &&
        !inoperativeStatuses.includes(status) &&
        status !== 'SIN VEHICULO' &&
        !isFinApoyoStatus(u.status) &&
        !isTacticoPPFFStatus(u.status)
      );
    })
    .map((u, idx) => [String(idx + 1), u.id, normalize(u.status) || 'NO APLICA', (u.motivoEstado || u.mechanics || 'NO APLICA').toString().toUpperCase()]);
  missingFleetRows.forEach(r => {
    sinPatrullarData.push([String(sinPatrullarData.length + 1), r.id, 'SIN REGISTRO', 'NO REGISTRADO EN EL TURNO']);
  });

  // Una sola tabla de 9 columnas (dos bloques lado a lado) para que
  // INOPERATIVOS y SIN PATRULLAR siempre queden alineados,
  // incluso si el contenido fluye a más páginas
  const detailRows: any[][] = [];
  const maxDetailRows = Math.max(inopData.length, sinPatrullarData.length);
  for (let i = 0; i < maxDetailRows; i++) {
    detailRows.push([
      ...(inopData[i] || ['', '', '', '', '']),
      ...(sinPatrullarData[i] || ['', '', '', ''])
    ]);
  }

  (doc as any).autoTable({
    startY: finalY,
    head: [[
      { content: 'INOPERATIVOS', colSpan: 5, styles: { halign: 'center', fillColor: [220, 53, 69] } },
      { content: 'SIN PATRULLAR', colSpan: 4, styles: { halign: 'center', fillColor: [255, 193, 7], textColor: [0, 0, 0] } }
    ], [
      'N°', 'UNIDAD', 'LUGAR', 'MOTIVO', 'RETEN',
      'N°', 'UNIDAD', 'ESTADO', 'MOTIVO'
    ]],
    body: detailRows,
    theme: 'grid',
    styles: { fontSize: 6.5, cellPadding: 0.8, halign: 'center' },
    headStyles: { textColor: [255, 255, 255] },
    columnStyles: {
      0: { cellWidth: 8 }, 1: { cellWidth: 14 }, 2: { cellWidth: 22 }, 4: { cellWidth: 18 },
      5: { cellWidth: 8 }, 6: { cellWidth: 14 }, 7: { cellWidth: 28 }
    },
    ...blockSeparatorHooks(doc, 5),
    margin: { left: margin, right: margin }
  });

  const previousAutoTable = (doc as any).lastAutoTable;
  const finalDetailY = Math.max(previousAutoTable ? previousAutoTable.finalY : 0, finalY);

  // --- FOOTER ---
  const footerY = pageHeight - 20;
  doc.setFontSize(7);
  doc.setFont('helvetica', 'bold');
  stampReportFooter(doc, pageWidth, pageHeight, margin, c4Supervisor, resolvedOperator, new Date().toLocaleString());

  // Timestamp integrado al pie de página (stampReportFooter)

  const fileName = `${opts.filePrefix}_${shift.toUpperCase()}_${date}.pdf`;
  doc.save(fileName);
};

export const generateVehicleReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName: string,
  mobileData: MobileReference[],
  retenData: RetenReplacement[] = []
) => generateFleetReport(units, settingsMap, date, shift, operatorName, mobileData, retenData, {
  fleetPredicate: (m) => m.type === 'CHOFER' && String(m.propiedad ?? '').trim().toUpperCase() === 'RENTING',
  title: 'REPORTE NUMÉRICO DE VEHÍCULOS RENTING',
  tableHeader: 'FLOTA AUTOS',
  camionetaHeader: 'FLOTA CAMIONETAS',
  filePrefix: 'REPORTE_VEHICULOS_RENTING',
  retenAplica: true,
  finApoyoAsPatrullando: true,
  missingAsSinPatrullar: true
});

export const generateSipcopReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName: string,
  mobileData: MobileReference[],
  retenData: RetenReplacement[] = []
) => generateFleetReport(units, settingsMap, date, shift, operatorName, mobileData, retenData, {
  fleetPredicate: (m) => m.type === 'CHOFER' && String(m.sipcop ?? '').trim().toUpperCase() === 'SIPCOP',
  title: 'REPORTE NUMÉRICO DE VEHÍCULOS SIPCOP',
  tableHeader: 'FLOTA AUTOS SIPCOP',
  camionetaHeader: 'FLOTA CAMIONETAS SIPCOP',
  filePrefix: 'REPORTE_VEHICULOS_SIPCOP'
});

// Predicado del consolidado extraído para reutilizarlo en el diagnóstico
const consolidatedNorm = (v: unknown) => String(v ?? '').trim().toUpperCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const consolidatedFleetPredicate = (m: MobileReference) => {
  // Tipo desde la columna tipo de la hoja DATA (CAMIONETA, MINIVAN, AUTOMOVIL).
  // Fallback a CHOFER si el backend aún no envía el campo tipo (pre-redeploy).
  const t = consolidatedNorm(m.tipo);
  const tipoOk = t
    ? ['CAMIONETA', 'MINIVAN', 'AUTOMOVIL'].some(k => t.includes(k) || (t.length >= 3 && k.includes(t)))
    : consolidatedNorm(m.type) === 'CHOFER';
  if (!tipoOk) return false;
  const p = consolidatedNorm(m.propiedad);
  return ['RENTING', 'SURCO', 'LIMA'].some(k => p === k || p.includes(k));
};

export const generateConsolidatedMobileReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName: string,
  mobileData: MobileReference[],
  retenData: RetenReplacement[] = []
) => {
  return generateFleetReport(units, settingsMap, date, shift, operatorName, mobileData, retenData, {
  fleetPredicate: consolidatedFleetPredicate,
  title: 'REPORTE CONSOLIDADO UNIDADES MÓVILES',
  tableHeader: 'FLOTA CONSOLIDADA',
  camionetaHeader: 'FLOTA CAMIONETAS CONSOLIDADA',
  filePrefix: 'REPORTE_CONSOLIDADO_MOVILES',
  singleTable: true
  });
};

// Tabla "ASISTENCIA DEL PERSONAL" (consolidado + totales) usada por
// generatePersonnelAbsenceReport y replicada al final de
// generatePersonnelStatusReport. Devuelve la nueva posición Y.
const renderAttendanceConsolidated = (doc: any, units: UnitData[], personnel: PersonnelData[], allSectorSettings: Record<string, AppSettings>, currentY: number, margin: number, contentWidth: number): number => {
  const normalize = normalizeName;

  // C4 y COVV se consolidan en una sola fila; GIR se muestra como G.I.R.
  const sectorLabelFor = (raw: unknown) => {
    const n = normalize(raw).replace(/^SECTOR\s+/, '');
    if (n === 'C4' || n === 'COVV') return 'CCO y COVV';
    if (n === 'GIR') return 'G.I.R.';
    return n;
  };

  const attendanceBuckets = ['CHOFERES', 'MOTORIZADOS', 'SERENOS', 'SUPERVISION'] as const;
  type AttendanceCell = { efectivo: number; faltos: number; disponibles: number };
  const attendance = new Map<string, Record<string, AttendanceCell>>();
  const ensureAttendanceRow = (label: string) => {
    if (!attendance.has(label)) {
      attendance.set(label, {
        CHOFERES: { efectivo: 0, faltos: 0, disponibles: 0 },
        MOTORIZADOS: { efectivo: 0, faltos: 0, disponibles: 0 },
        SERENOS: { efectivo: 0, faltos: 0, disponibles: 0 },
        SUPERVISION: { efectivo: 0, faltos: 0, disponibles: 0 }
      });
    }
    return attendance.get(label)!;
  };

  // CONSOLIDADO según las condiciones solicitadas:
  //   1. Solo personal registrado en personal_1 (hoja Personal)
  //   2. DISPONIBLES = solo estados PATRULLANDO y SIN VEHICULO (no Apoyo ni otros)
  //   3. FALTOS = solo estado FALTO
  //   EFECTIVO = FALTOS + DISPONIBLES
  // Matching insensible a tildes (MÁRQUEZ = MARQUEZ): normalizeName no las elimina.
  const normMatch = (v: unknown) => normalize(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Mapa: nombre normalizado (hoja Personal) -> rol de origen
  const personnelRolByName = new Map<string, string>();
  personnel.forEach(p => {
    const name = normMatch(p.apellidos_nombres);
    if (!name) return;
    if (p.rol_operativo) personnelRolByName.set(name, String(p.rol_operativo));
  });

  const bucketFor = (u: UnitData) => {
    const t = (u.type || '').toString().toUpperCase();
    if (t === 'MOTO') return 'MOTORIZADOS' as const;
    if (t === 'CHOFER') return 'CHOFERES' as const;
    // Sin tipo registrado se infiere por el ID (misma regla que getUnitType en DATA):
    // los prefijos H- / A-G- corresponden a motos.
    if (!t) {
      const rawId = String(u.id || '').trim().toUpperCase();
      if (rawId.startsWith('H') || rawId.startsWith('A-G')) return 'MOTORIZADOS' as const;
    }
    // Fallback: rol de origen en la hoja Personal (cubre registros SIN VEHICULO
    // sin ID ni tipo, que no pueden inferirse de la unidad).
    const rol = (personnelRolByName.get(normMatch(u.personnel1)) || '').toString().toUpperCase();
    if (rol.includes('CHOFER')) return 'CHOFERES' as const;
    if (rol.includes('MOTORIZADO')) return 'MOTORIZADOS' as const;
    return 'SERENOS' as const;
  };

  // Clave canónica de sector (C4/COVV se unifican; GIR -> G.I.R.)
  const canonSector = (raw: unknown) => {
    const n = normalize(raw).replace(/^SECTOR\s+/, '');
    if (n === 'C4' || n === 'COVV') return 'CCO Y COVV';
    if (n === 'GIR') return 'G.I.R.';
    return n;
  };

  // Mapa: nombre normalizado (hoja Personal) -> sector de origen
  const originSectorByName = new Map<string, string>();
  personnel.forEach(p => {
    const name = normMatch(p.apellidos_nombres);
    if (!name) return;
    const origin = canonSector(p.sector_id);
    if (origin) originSectorByName.set(name, origin);
  });

  // Personas de SUPERVISION (supervisores y jefes de área): NUNCA cuentan en
  // CHOFERES / MOTORIZADOS / SERENOS, solo en la sección SUPERVISIÓN.
  //   - Configurados como supervisor o permanencia en settings (por sector)
  //   - O con rol de supervisión en la hoja Personal (SUPERVISOR / JEFE / ...)
  const supervisionNames = new Set<string>();
  personnel.forEach(p => {
    const rol = String(p.rol_operativo || '').toUpperCase();
    if (!/SUPERVISOR|JEFE|DESPACHADOR/.test(rol)) return;
    const name = normMatch(p.apellidos_nombres);
    if (name) supervisionNames.add(name);
  });
  Object.keys(allSectorSettings).forEach(sectorDisplay => {
    const s = allSectorSettings[sectorDisplay];
    [s.supervisor, s.permanencia].forEach(nv => {
      const name = normMatch(nv);
      if (name) supervisionNames.add(name);
    });
  });

  // Dedupe por persona: cada nombre cuenta UNA sola vez. Evita que una misma
  // persona sume dos veces por fichas duplicadas (registrada en más de un
  // sector) o por aparecer a la vez como unidad y como supervisor/permanencia.
  // Los supervisores y jefes de área se cuentan primero en su sección
  // SUPERVISION (según su estado en settings); si además tienen ficha como
  // unidad en el turno, esa ficha no vuelve a sumar para no duplicarlos.
  const counted = new Set<string>();

  // Sección SUPERVISION: supervisores y jefes de área (permanencia) por sector.
  // Mismas reglas de estado: FALTO -> FALTOS; PATRULLANDO / SIN VEHICULO -> DISPONIBLES.
  Object.keys(allSectorSettings).forEach(sectorDisplay => {
    const s = allSectorSettings[sectorDisplay];
    const rowKey = sectorLabelFor(sectorDisplay);
    if (!rowKey) return;
    const addSup = (nameVal: unknown, estado: unknown) => {
      if (!String(nameVal || '').trim()) return;
      const name = normMatch(nameVal);
      if (counted.has(name)) return;
      const st = String(estado || '').trim().toUpperCase();
      if (st === 'FALTO') {
        counted.add(name);
        ensureAttendanceRow(rowKey).SUPERVISION.faltos++;
      } else if (st === 'PATRULLANDO' || st === 'SIN VEHICULO') {
        counted.add(name);
        ensureAttendanceRow(rowKey).SUPERVISION.disponibles++;
      }
    };
    addSup(s.supervisor, s.supervisorEstado);
    addSup(s.permanencia, s.permanenciaEstado);
  });

  // Personal operativo (unidades del turno). El registro cuenta en la fila de
  // SU SECTOR DE ORIGEN (sector_id de la hoja Personal), no en el sector donde
  // quedó guardada la ficha.
  //   - Condición 1: personal_1 debe existir en la hoja Personal.
  //   - Condición 2: DISPONIBLES = solo PATRULLANDO y SIN VEHICULO.
  //   - Condición 3: FALTOS = solo FALTO.
  // Los supervisores y jefes de área (supervisionNames) se contabilizan en la
  // sección SUPERVISION, incluso si traen ficha de unidad en el turno; nunca
  // suman a SERENOS / MOTORIZADOS / CHOFERES.
  units.forEach(u => {
    const name = normMatch(u.personnel1);
    if (!name || counted.has(name)) return;
    const origin = originSectorByName.get(name);
    const rowKey = origin ? (origin === 'CCO Y COVV' ? 'CCO y COVV' : origin) : sectorLabelFor(u.sector);
    const status = (u.status || '').toString().trim().toUpperCase();

    let accion: 'faltos' | 'disponibles' | null = null;
    if (!origin) {
      // Sin personal_1 o fuera de la hoja Personal -> no cuenta
    } else if (status === 'FALTO') accion = 'faltos';
    else if (status === 'PATRULLANDO' || status === 'SIN VEHICULO') accion = 'disponibles';

    if (accion && rowKey) {
      counted.add(name);
      // Supervisores / jefes de área siempre a SUPERVISION, nunca a SERENOS.
      const bucket = supervisionNames.has(name) ? 'SUPERVISION' : bucketFor(u);
      ensureAttendanceRow(rowKey)[bucket][accion]++;
    }
  });

  // EFECTIVO = FALTOS + DISPONIBLES
  attendance.forEach(row => {
    attendanceBuckets.forEach(b => {
      row[b].efectivo = row[b].faltos + row[b].disponibles;
    });
  });

  const attendanceSectorOrder = ['1A', '1B', '2A', '2B', '3', '4', '5', '6', '7', '8', '9A', '9B', 'G.I.R.', 'RETEN', 'OPERACIONES', 'CCO y COVV'];
  const attendanceLabels = Array.from(attendance.keys()).sort((a, b) => {
    const ia = attendanceSectorOrder.indexOf(a);
    const ib = attendanceSectorOrder.indexOf(b);
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib) || a.localeCompare(b);
  });

  const blankIfZero = (n: number) => (n ? String(n) : '');
  const attendanceBody: any[][] = attendanceLabels.map(label => {
    const row = attendance.get(label)!;
    const cells: any[] = [label];
    attendanceBuckets.forEach(b => {
      const { efectivo, faltos, disponibles } = row[b];
      cells.push(blankIfZero(efectivo), blankIfZero(faltos), blankIfZero(disponibles));
    });
    return cells;
  });

  // Fila TOTALES
  const totalsRow: any[] = ['TOTALES'];
  attendanceBuckets.forEach(b => {
    let efectivo = 0, faltos = 0, disponibles = 0;
    attendance.forEach(row => {
      efectivo += row[b].efectivo;
      faltos += row[b].faltos;
      disponibles += row[b].disponibles;
    });
    totalsRow.push(String(efectivo), blankIfZero(faltos), blankIfZero(disponibles));
  });
  attendanceBody.push(totalsRow);

  (doc as any).autoTable({
    startY: currentY,
    head: [[
      { content: 'ASISTENCIA DEL PERSONAL', colSpan: 13, styles: { halign: 'center', fillColor: [38, 70, 83], textColor: [255, 255, 255], fontSize: 10 } }
    ], [
      { content: '', styles: { fillColor: [38, 70, 83] } },
      { content: 'CHOFERES', colSpan: 3, styles: { halign: 'center', fillColor: [62, 96, 111], textColor: [255, 255, 255], fontSize: 7.5 } },
      { content: 'MOTORIZADOS', colSpan: 3, styles: { halign: 'center', fillColor: [62, 96, 111], textColor: [255, 255, 255], fontSize: 7.5 } },
      { content: 'SERENOS', colSpan: 3, styles: { halign: 'center', fillColor: [62, 96, 111], textColor: [255, 255, 255], fontSize: 7.5 } },
      { content: 'SUPERVISIÓN', colSpan: 3, styles: { halign: 'center', fillColor: [13, 148, 136], textColor: [255, 255, 255], fontSize: 7.5 } }
    ], [
      { content: 'SECTORES', styles: { fillColor: [31, 78, 121], textColor: [255, 255, 255], fontSize: 6 } },
      ...['EFECTIVO', 'FALTOS', 'DISPONIBLES', 'EFECTIVO', 'FALTOS', 'DISPONIBLES', 'EFECTIVO', 'FALTOS', 'DISPONIBLES', 'EFECTIVO', 'FALTOS', 'DISPONIBLES'].map((t, i) => ({
        content: t,
        styles: {
          fillColor: i % 3 === 0 ? [67, 160, 71] : i % 3 === 1 ? [211, 47, 47] : [255, 235, 59],
          textColor: i % 3 === 2 ? [0, 0, 0] : [255, 255, 255],
          fontSize: 5.5
        }
      }))
    ]],
    body: attendanceBody,
    theme: 'grid',
    // Líneas visibles de filas y columnas (gris medio) para facilitar la lectura;
    // antes se usaba blanco y la cuadrícula no se apreciaba sobre el papel.
    // Columna 0 (26→24mm) y columnas de datos (18→13.5mm) para que las 13
    // columnas entren en el ancho útil de la página (190mm): 24 + 12×13.5 = 186mm.
    styles: { fontSize: 6.8, halign: 'center', cellPadding: 1, lineColor: [100, 116, 139], lineWidth: 0.25, textColor: [30, 41, 59] },
    columnStyles: {
      0: { cellWidth: 24, fontStyle: 'bold', fillColor: [31, 78, 121], textColor: [255, 255, 255] },
      1: { cellWidth: 13.5 }, 2: { cellWidth: 13.5 }, 3: { cellWidth: 13.5 },
      4: { cellWidth: 13.5 }, 5: { cellWidth: 13.5 }, 6: { cellWidth: 13.5 },
      7: { cellWidth: 13.5 }, 8: { cellWidth: 13.5 }, 9: { cellWidth: 13.5 },
      10: { cellWidth: 13.5 }, 11: { cellWidth: 13.5 }, 12: { cellWidth: 13.5 }
    },
    didParseCell: function (data: any) {
      if (data.row.section === 'body') {
        const isTotalRow = data.row.index === attendanceBody.length - 1;
        if (isTotalRow) {
          data.cell.styles.fillColor = [38, 70, 83];
          data.cell.styles.textColor = [255, 255, 255];
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fontSize = 7.5;
          // Marco más grueso alrededor de la fila TOTALES para cerrar la tabla
          data.cell.styles.lineWidth = 0.6;
        }
      }
    },
    margin: { left: margin, right: margin }
  });

  let y = (doc as any).lastAutoTable.finalY;

  // --- TABLA SIMPLE DE TOTALES GENERALES (EFECTIVO / FALTOS / DISPONIBLES) ---
  const grandTotals = { efectivo: 0, faltos: 0, disponibles: 0 };
  attendance.forEach(row => {
    attendanceBuckets.forEach(b => {
      grandTotals.efectivo += row[b].efectivo;
      grandTotals.faltos += row[b].faltos;
      grandTotals.disponibles += row[b].disponibles;
    });
  });

  (doc as any).autoTable({
    startY: y + 4,
    head: [[
      { content: 'EFECTIVO', styles: { halign: 'center', fillColor: [67, 160, 71], textColor: [255, 255, 255], fontSize: 9 } },
      { content: 'FALTOS', styles: { halign: 'center', fillColor: [211, 47, 47], textColor: [255, 255, 255], fontSize: 9 } },
      { content: 'DISPONIBLES', styles: { halign: 'center', fillColor: [255, 235, 59], textColor: [0, 0, 0], fontSize: 9 } }
    ]],
    body: [[String(grandTotals.efectivo), String(grandTotals.faltos), String(grandTotals.disponibles)]],
    theme: 'grid',
    styles: { halign: 'center', fontSize: 11, fontStyle: 'bold', cellPadding: 3, textColor: [30, 41, 59] },
    columnStyles: {
      0: { cellWidth: contentWidth / 3 },
      1: { cellWidth: contentWidth / 3 },
      2: { cellWidth: contentWidth / 3 }
    },
    margin: { left: margin, right: margin }
  });

  return (doc as any).lastAutoTable.finalY;
};

// Sección consolidada final de los reportes de asistencia/inasistencia.
// Para que el cuadro sea IDÉNTICO en ambos reportes: página nueva (solo si ya
// hay contenido previo, para no dejar páginas en blanco), el mismo encabezado
// (SURCO / CONSOLIDADO DE ASISTENCIA DEL PERSONAL) y la misma tabla
// ASISTENCIA DEL PERSONAL con los mismos valores (mismos datos de entrada).
const renderConsolidatedSection = (
  doc: any,
  units: UnitData[],
  personnel: PersonnelData[],
  allSectorSettings: Record<string, AppSettings>,
  shift: string,
  date: string,
  pageWidth: number,
  margin: number,
  currentY: number
): void => {
  const contentWidth = pageWidth - (margin * 2);
  let y = currentY;
  // Página nueva solo si ya se dibujó contenido (evita páginas en blanco)
  if (y > 10) {
    doc.addPage();
    y = 10;
  }

  // Encabezado principal
  doc.setFillColor(38, 70, 83);
  doc.rect(margin, y, contentWidth, 18, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(255, 255, 255);
  doc.text('SURCO', margin + 5, y + 11);
  doc.setFontSize(11);
  doc.text('CONSOLIDADO DE ASISTENCIA DEL PERSONAL', margin + 35, y + 11);
  doc.setFontSize(8);
  doc.text(formatLongDate(date).toUpperCase(), pageWidth - margin - 5, y + 7, { align: 'right' });
  doc.text(`TURNO: ${shift.toUpperCase()}`, pageWidth - margin - 5, y + 13, { align: 'right' });
  doc.setTextColor(0, 0, 0);

  y += 24;

  renderAttendanceConsolidated(doc, units, personnel, allSectorSettings, y, margin, contentWidth);
};

export const generatePersonnelAbsenceReport = (
  units: UnitData[],
  personnel: PersonnelData[],
  allSectorSettings: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;
  const contentWidth = pageWidth - (margin * 2);

  // Normaliza nombres para matching exacto (helper compartido)
  const normalize = normalizeName;

  // 1. Identify present vs explicitly absent personnel names
  const presentNames = new Set<string>();
  const explicitAbsentInUnits = new Set<string>();
  // Map name -> { sector, motivo } for absent people from units
  const nameToSector = new Map<string, string>();
  const nameToUnitMotivo = new Map<string, string>();

  units.forEach(u => {
    // Solo considerar registros con PERSONAL_1 llenado
    if (!u.personnel1 || String(u.personnel1).trim() === '') return;

    // Solo procesar personnel1, ignorar personnel2
    const name = normalize(u.personnel1);

    const sector = (u.sector || '').toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    const status = (u.status || '').toString().trim().toUpperCase();
    const motivo = (u.motivoEstado || '').toString().trim().toUpperCase();

    // SOLO considerar ESTADO: FALTO
    if (status === 'FALTO') {
      explicitAbsentInUnits.add(name);
      nameToSector.set(name, sector);
      nameToUnitMotivo.set(name, motivo || 'INASISTENCIA');
    }
  });

  // 1b. Add supervisor/permanencia with Falto from settings
  Object.keys(allSectorSettings).forEach(sectorDisplay => {
    const s = allSectorSettings[sectorDisplay];
    const sector = sectorDisplay.toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    const supName = normalize(s.supervisor);
    const permName = normalize(s.permanencia);
    const supEstado = (s.supervisorEstado || '').toString().trim().toUpperCase();
    const permEstado = (s.permanenciaEstado || '').toString().trim().toUpperCase();
    if (supName && supEstado === 'FALTO') {
      explicitAbsentInUnits.add(supName);
      nameToSector.set(supName, sector);
      nameToUnitMotivo.set(supName, (s.supervisorMotivo || '').toUpperCase() || 'INASISTENCIA');
    }
    if (permName && permEstado === 'FALTO') {
      explicitAbsentInUnits.add(permName);
      nameToSector.set(permName, sector);
      nameToUnitMotivo.set(permName, (s.permanenciaMotivo || '').toUpperCase() || 'INASISTENCIA');
    }
  });

  // 2. Filter personnel list (solo personal de la hoja Personal)
  const absents = personnel.filter(p => explicitAbsentInUnits.has(normalize(p.apellidos_nombres)));

  // NOTA: no se agregan ausentes sin ficha en Personal (solo hoja Personal)

  // 4. Group by regime and motif
  const getRegime = (p: any) => {
    const reg = (p.regimen_laboral || '').toString().toUpperCase();
    if (/276/.test(reg)) return '276';
    if (/728/.test(reg)) return '728';
    if (/1057.*INDETERMINADO/i.test(reg)) return '1057-INDETERMINADO';
    if (/1057.*DETERMINADO/i.test(reg)) return '1057-DETERMINADO';
    if (/1057.*CONFIANZA/i.test(reg)) return '1057-CONFIANZA';
    if (/1057|CAS/i.test(reg)) return '1057-OTRO';
    return 'OS';
  };

  const getRegimeLabel = (regimeKey: string) => {
    switch(regimeKey) {
        case '276': return 'PLANILLA D.L. N° 276';
        case '728': return 'PLANILLA D.L. N° 728';
        case '1057-CONFIANZA': return 'D.L. N° 1057 (Confianza)';
        case '1057-DETERMINADO': return 'D.L. N° 1057 (Determinado)';
        case '1057-INDETERMINADO': return 'D.L. N° 1057 (Indeterminado)';
        case '1057-OTRO': return 'D.L. N° 1057';
        case 'OS': return 'ORDEN DE SERVICIO';
        default: return regimeKey;
    }
  };

  const motifs = [
    'CAMBIO DE TURNO',
    'CAMBIO DESCANSO FISICO',
    'CITA MEDICA',
    'DESCANSO COMPENSATORIO',
    'DESCANSO FISICO',
    'DESCANSO MEDICO',
    'INASISTENCIA',
    'LICENCIA MATERNIDAD',
    'LICENCIA PATERNIDAD',
    'ONOMASTICO',
    'PERMISO',
    'VACACIONES'
  ];
  
  const resolvedOperator = operatorName || '--';
  let currentY = 10;
  let firstPage = true;

  motifs.forEach((motivo, motifIndex) => {
    const motifAbsents = absents.filter(p => {
        const nameNorm = normalize(p.apellidos_nombres);
        const m = nameToUnitMotivo.get(nameNorm) || 'INASISTENCIA';
        return m === motivo;
    });

    if (motifAbsents.length === 0) return;

    if (!firstPage) {
        doc.addPage();
        currentY = 10;
    }
    firstPage = false;

    // Draw Main Report Header
    doc.setFillColor(38, 70, 83);
    doc.rect(margin, currentY, contentWidth, 18, 'F');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(16);
    doc.setTextColor(255, 255, 255);
    doc.text('SURCO', margin + 5, currentY + 11);

    doc.setFontSize(11);
    doc.text(`REPORTE DE ${motivo} POR RÉGIMEN`, margin + 35, currentY + 11);

    doc.setFontSize(8);
    doc.text(formatLongDate(date).toUpperCase(), pageWidth - margin - 5, currentY + 7, { align: 'right' });
    doc.text(`TURNO: ${shift.toUpperCase()}`, pageWidth - margin - 5, currentY + 13, { align: 'right' });

    currentY += 22;

    // Sub-header: OPERADOR CCO
    doc.setFillColor(240, 240, 240);
    doc.rect(margin, currentY, contentWidth, 7, 'F');
    doc.setTextColor(50, 50, 50);
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.text('OPERADOR CCO:', margin + 3, currentY + 4.8);
    doc.setFont('helvetica', 'normal');
    doc.text(resolvedOperator, margin + 38, currentY + 4.8);
    doc.setTextColor(0, 0, 0);

    currentY += 11;

    const regimes = ['276', '728', '1057-CONFIANZA', '1057-DETERMINADO', '1057-INDETERMINADO', '1057-OTRO', 'OS'];
    
    regimes.forEach(regimeKey => {
        const data = motifAbsents.filter(p => getRegime(p) === regimeKey);
        if (data.length === 0) return;

        // Check if we need a new page
        if (currentY > 250) {
            doc.addPage();
            currentY = 20;
        }

        // Header de grupo (Sub-title)
        doc.setFillColor(0, 92, 187);
        doc.rect(margin, currentY, contentWidth, 7, 'F');
        doc.setTextColor(255, 255, 255);
        doc.setFontSize(9);
        doc.setFont("helvetica", "bold");
        doc.text(`${getRegimeLabel(regimeKey)}`, margin + 3, currentY + 4.8);
        doc.text(`TOTAL: ${data.length}`, margin + contentWidth - 3, currentY + 4.8, { align: 'right' });

        currentY += 7;

        const tableData = data.map(p => {
            const nameNorm = normalize(p.apellidos_nombres);
            return [
                p.apellidos_nombres?.toUpperCase() || '',
                (p.rol_operativo || '').toUpperCase() || '',
                shift.toUpperCase(),
                // Sector asignado originalmente (hoja Personal, columna sector_id);
                // fallback al sector del registro del turno
                (p.sector_id || '').toString().trim().toUpperCase().replace(/^SECTOR\s+/, '') || nameToSector.get(nameNorm) || '--'
            ];
        });

        (doc as any).autoTable({
            startY: currentY,
            head: [['APELLIDOS Y NOMBRES', 'CARGO', 'TURNO', 'SECTOR']],
            body: tableData,
            theme: 'grid',
            headStyles: {
                fillColor: [240, 240, 240],
                textColor: [50, 50, 50],
                fontSize: 8,
                fontStyle: 'bold',
                halign: 'center'
            },
            styles: {
                fontSize: 8,
                cellPadding: 1.5,
                valign: 'middle'
            },
            columnStyles: {
                0: { cellWidth: 'auto' },
                1: { cellWidth: 40, halign: 'center' },
                2: { cellWidth: 25, halign: 'center' },
                3: { cellWidth: 35, halign: 'center' }
            },
            margin: { left: margin, right: margin },
            didDrawPage: (data: any) => {
                currentY = data.cursor.y;
            }
        });

        currentY = (doc as any).lastAutoTable.finalY + 8;
    });
  });

  // --- TABLA CONSOLIDADA DE ASISTENCIA (EFECTIVO / FALTOS / DISPONIBLES por rol y sector) ---
  // Mismo cuadro, encabezado y valores que en el reporte de asistencia.
  renderConsolidatedSection(doc, units, personnel, allSectorSettings, shift, date, pageWidth, margin, currentY);

  // --- FOOTER (pie de página en todas las páginas) ---
  stampReportFooter(doc, pageWidth, pageHeight, margin, resolveC4Supervisor(allSectorSettings), resolvedOperator, new Date().toLocaleString());

  // Timestamp integrado al pie de página (stampReportFooter)

  doc.save(`REPORTE_ASISTENCIA_REGIMEN_${shift}_${date}.pdf`);
};

export const generatePersonnelStatusReport = (
  units: UnitData[],
  personnel: PersonnelData[],
  allSectorSettings: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;
  const contentWidth = pageWidth - (margin * 2);

  const normalize = normalizeName;

  const statusToReport = ['PATRULLANDO', 'SIN VEHICULO', 'SIN DOCUMENTOS'];
  const explicitInUnits = new Set<string>();
  const nameToSector = new Map<string, string>();
  const nameToStatus = new Map<string, string>();

  units.forEach(u => {
    // Solo considerar registros con PERSONAL_1 llenado
    if (!u.personnel1 || String(u.personnel1).trim() === '') return;

    // Solo procesar personnel1, ignorar personnel2
    const name = normalize(u.personnel1);

    const sector = (u.sector || '').toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    const status = (u.status || '').toString().trim().toUpperCase();

    if (statusToReport.includes(status)) {
      explicitInUnits.add(name);
      nameToSector.set(name, sector);
      nameToStatus.set(name, status);
    }
  });

  // 1b. Add supervisor/permanencia with matching status from settings
  Object.keys(allSectorSettings).forEach(sectorDisplay => {
    const s = allSectorSettings[sectorDisplay];
    const sector = sectorDisplay.toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    const supName = normalize(s.supervisor);
    const permName = normalize(s.permanencia);
    const supEstado = (s.supervisorEstado || '').toString().trim().toUpperCase();
    const permEstado = (s.permanenciaEstado || '').toString().trim().toUpperCase();
    if (supName && statusToReport.includes(supEstado)) {
      explicitInUnits.add(supName);
      nameToSector.set(supName, sector);
      nameToStatus.set(supName, supEstado);
    }
    if (permName && statusToReport.includes(permEstado)) {
      explicitInUnits.add(permName);
      nameToSector.set(permName, sector);
      nameToStatus.set(permName, permEstado);
    }
  });

  // Solo personal de la hoja Personal (no se agregan nombres sin ficha)
  const filteredPersonnel = personnel.filter(p => explicitInUnits.has(normalize(p.apellidos_nombres)));

  const getRegime = (p: any) => {
    const reg = (p.regimen_laboral || '').toString().toUpperCase();
    if (/276/.test(reg)) return '276';
    if (/728/.test(reg)) return '728';
    if (/1057.*INDETERMINADO/i.test(reg)) return '1057-INDETERMINADO';
    if (/1057.*DETERMINADO/i.test(reg)) return '1057-DETERMINADO';
    if (/1057.*CONFIANZA/i.test(reg)) return '1057-CONFIANZA';
    if (/1057|CAS/i.test(reg)) return '1057-OTRO';
    return 'OS';
  };

  const getRegimeLabel = (regimeKey: string) => {
    switch(regimeKey) {
        case '276': return 'PLANILLA D.L. N° 276';
        case '728': return 'PLANILLA D.L. N° 728';
        case '1057-CONFIANZA': return 'D.L. N° 1057 (Confianza)';
        case '1057-DETERMINADO': return 'D.L. N° 1057 (Determinado)';
        case '1057-INDETERMINADO': return 'D.L. N° 1057 (Indeterminado)';
        case '1057-OTRO': return 'D.L. N° 1057';
        case 'OS': return 'ORDEN DE SERVICIO';
        default: return regimeKey;
    }
  };

  const resolvedOperator = operatorName || '--';
  let currentY = 10;

  // Header
  doc.setFillColor(38, 70, 83);
  doc.rect(margin, currentY, contentWidth, 18, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(255, 255, 255);
  doc.text('SURCO', margin + 5, currentY + 11);
  doc.setFontSize(11);
  doc.text(`REPORTE DE ASISTENCIA POR RÉGIMEN (PRESENTES)`, margin + 35, currentY + 11);
  doc.setFontSize(8);
  doc.text(formatLongDate(date).toUpperCase(), pageWidth - margin - 5, currentY + 7, { align: 'right' });
  doc.text(`TURNO: ${shift.toUpperCase()}`, pageWidth - margin - 5, currentY + 13, { align: 'right' });

  currentY += 22;

  // Operator
  doc.setFillColor(240, 240, 240);
  doc.rect(margin, currentY, contentWidth, 7, 'F');
  doc.setTextColor(50, 50, 50);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.text('OPERADOR CCO:', margin + 3, currentY + 4.8);
  doc.setFont('helvetica', 'normal');
  doc.text(resolvedOperator, margin + 38, currentY + 4.8);
  doc.setTextColor(0, 0, 0);

  currentY += 11;

  const regimes = ['276', '728', '1057-CONFIANZA', '1057-DETERMINADO', '1057-INDETERMINADO', '1057-OTRO', 'OS'];
  
  regimes.forEach(regimeKey => {
      const data = filteredPersonnel.filter(p => getRegime(p) === regimeKey);
      if (data.length === 0) return;
      
      if (currentY > 250) {
          doc.addPage();
          currentY = 20;
      }

      doc.setFillColor(0, 92, 187);
      doc.rect(margin, currentY, contentWidth, 7, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(9);
      doc.setFont("helvetica", "bold");
      doc.text(`${getRegimeLabel(regimeKey)}`, margin + 3, currentY + 4.8);
      doc.text(`TOTAL: ${data.length}`, margin + contentWidth - 3, currentY + 4.8, { align: 'right' });

      currentY += 7;

      const tableData = data.map(p => {
          const nameNorm = normalize(p.apellidos_nombres);
          return [
              p.apellidos_nombres?.toUpperCase() || '',
              (p.rol_operativo || '').toUpperCase() || '',
              shift.toUpperCase(),
              // Sector asignado originalmente (hoja Personal, columna sector_id);
              // fallback al sector del registro del turno
              (p.sector_id || '').toString().trim().toUpperCase().replace(/^SECTOR\s+/, '') || nameToSector.get(nameNorm) || '--'
          ];
      });

      (doc as any).autoTable({
          startY: currentY,
          head: [['APELLIDOS Y NOMBRES', 'CARGO', 'TURNO', 'SECTOR']],
          body: tableData,
          theme: 'grid',
          headStyles: { fillColor: [240, 240, 240], textColor: [50, 50, 50], fontSize: 8, fontStyle: 'bold', halign: 'center' },
          styles: { fontSize: 8, cellPadding: 1.5, valign: 'middle' },
          columnStyles: {
              0: { cellWidth: 'auto' },
              1: { cellWidth: 40, halign: 'center' },
              2: { cellWidth: 25, halign: 'center' },
              3: { cellWidth: 35, halign: 'center' }
          },
          margin: { left: margin, right: margin },
          didDrawPage: (data: any) => { currentY = data.cursor.y; }
      });

      currentY = (doc as any).lastAutoTable.finalY + 8;
  });

  // Replica de la tabla consolidada (ASISTENCIA DEL PERSONAL) + totales al final.
  // Mismo cuadro, encabezado y valores que en el reporte de inasistencia.
  renderConsolidatedSection(doc, units, personnel, allSectorSettings, shift, date, pageWidth, margin, currentY);

  const footerY = pageHeight - 15;

  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(0, 0, 0); // Explicitly set text color to black
  // Pie de página en todas las páginas
  stampReportFooter(doc, pageWidth, pageHeight, margin, resolveC4Supervisor(allSectorSettings), resolvedOperator, new Date().toLocaleString());
  // Timestamp integrado al pie de página (stampReportFooter)

  doc.save(`REPORTE_PERSONAL_ESTADO_${shift}_${date}.pdf`);
};


export const generateAllRecordsReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 10;

  const rows: any[] = [];
  units.forEach(u => {
    const idStr = (u.id || '').toString();
    const p1Str = (u.personnel1 || '').toString();
    const p2Str = (u.personnel2 || '').toString();

    // Only include rows that have at least some data (ID or personnel)
    if (idStr.trim() === '' && p1Str.trim() === '' && p2Str.trim() === '') return;

    const sector = (u.sector || '').toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    const unitId = (idStr || '--').toUpperCase();
    const status = (u.status || '').toString().toUpperCase();
    const mechanics = (u.mechanics || '').toString().toUpperCase();
    const unitType = (u.type || '').toString().toUpperCase();
    const plate = (u.plate || '').toString().toUpperCase();

    // Combine radio
    const radioArr = [];
    if (u.radio) radioArr.push(`${u.radio}`);
    const radioStr = radioArr.join('\n');
    const cuadrante = (u.quadrant || '').toString().toUpperCase();
    const indicative = (u.indicative || '').toString().toUpperCase();

    // Combine personnel
    const persArr = [];
    if (p1Str) persArr.push(p1Str.toUpperCase());
    if (p2Str) {
      persArr.push(indicative ? `${p2Str.toUpperCase()} (IND: ${indicative})` : p2Str.toUpperCase());
    } else if (indicative) {
      persArr.push(`IND: ${indicative}`);
    }
    const personnel = persArr.join('\n');

    // Kilometraje
    let kmStr = '--';
    const start = (u.kmStart || '0').toString();
    const end = (u.kmEnd || '0').toString();
    const total = (u.totalKm || '0').toString();
    const recarga = (u.kmRecarga || '0').toString();

    if (start !== '0' || end !== '0' || total !== '0' || recarga !== '0') {
      kmStr = `INICIO:${start} FIN:${end}\nRECORRIDO:${total} RECARGA:${recarga}`;
    }

    // Combustible y Gasto
    const primaryFuel = `${(u.fuel || '').toString() || '--'}\n${(u.expense || '').toString() || 'S/ 0.00'}`;
    const secondFuel = u.fuel2
      ? `\n${u.fuel2.toString()}\n${(u.expense2 || '').toString() || 'S/ 0.00'}`
      : '';
    const fuelExp = `${primaryFuel}${secondFuel}`;

    rows.push({
      sector,
      unitType,
      unitId,
      plate,
      radioStr,
      cuadrante,
      personnel,
      status,
      lugarEstado: u.lugarEstado || '--',
      motivoEstado: u.motivoEstado || '--',
      kmStr,
      fuelExp,
      mechanics
    });
  });

  // Extract unique sectors and sort them
  const uniqueSectors = Array.from(new Set(rows.map(r => r.sector))).sort((a, b) => a.localeCompare(b));

  const firstSettings = Object.values(settingsMap)[0] || {} as AppSettings;
  const permanencia = firstSettings.permanencia || '--';
  const permanenciaLabel = 'PERMANENCIA';

  const resolvedOperator = operatorName || firstSettings.operador || '--';
  const dayOfWeek = new Date(date + 'T12:00:00').getDay();
  const showPermanencia = dayOfWeek === 0 || dayOfWeek === 6 || shift === 'NOCHE';

  let currentY = 15;

  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text(`REPORTE GENERAL DE REGISTROS - TURNO ${shift.toUpperCase()}`, pageWidth / 2, currentY, { align: 'center' });
  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  const permanenciaStr = showPermanencia ? `   |   ${permanenciaLabel}: ${permanencia}` : '';
  doc.text(`FECHA: ${formatShortDate(date)}${permanenciaStr}   |   OPERADOR CCO: ${resolvedOperator}`, pageWidth / 2, currentY + 5, { align: 'center' });

  currentY += 12;

  uniqueSectors.forEach((sector) => {
    // Header styling for the SECTOR
    if (currentY > doc.internal.pageSize.getHeight() - 20) {
      doc.addPage();
      currentY = 15;
    }

    const sectorSettings = settingsMap[sector] || settingsMap[`SECTOR ${sector}`] || {} as AppSettings;
    const operador = sectorSettings.operador || 'N/A';
    const supervisor = sectorSettings.supervisor || 'N/A';

    doc.setFillColor(38, 70, 83); // Dark slate background for sector title
    doc.rect(margin, currentY, pageWidth - (margin * 2), 7, 'F');
    doc.setFontSize(10);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(255, 255, 255);
    doc.text(`SECTOR: ${sector}`, margin + 5, currentY + 5);
    
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.text(`OPERADOR: ${operador.toUpperCase()}   |   SUPERVISOR: ${supervisor.toUpperCase()}`, pageWidth - margin - 5, currentY + 4.8, { align: 'right' });

    currentY += 9;
    doc.setTextColor(0, 0, 0); // Reset text color to black

    const sections = [
      { key: 'CHOFER', label: 'CHOFERES' },
      { key: 'MOTO', label: 'MOTORIZADOS' },
      { key: 'SERENO', label: 'SERENOS' }
    ];

    sections.forEach(sec => {
      // Filter rows for the current sector and unit type
      const sectorTypeRows = rows
        .filter(r => r.sector === sector && r.unitType === sec.key)
        .sort((a, b) => a.unitId.localeCompare(b.unitId));

      if (sectorTypeRows.length === 0) return;

      const totalEfectivos = sectorTypeRows.length;

      const tableData = sectorTypeRows.map(r => [
        r.unitId,
        r.plate,
        r.radioStr,
        r.cuadrante,
        r.personnel,
        r.status,
        r.lugarEstado,
        r.motivoEstado,
        r.kmStr,
        r.fuelExp,
        r.mechanics
      ]);

      // Add a total row
      tableData.push([
        { content: `TOTAL UNIDADES: ${totalEfectivos}`, colSpan: 5, styles: { fillColor: [240, 240, 240], fontStyle: 'bold', halign: 'right' } },
        { content: '', colSpan: 6, styles: { fillColor: [240, 240, 240] } }
      ]);

      if (currentY > doc.internal.pageSize.getHeight() - 25) {
        doc.addPage();
        currentY = 15;
      }

      (doc as any).autoTable({
        startY: currentY,
        head: [[
          { content: sec.label, colSpan: 11, styles: { halign: 'left', fillColor: [180, 180, 180], textColor: [0, 0, 0], fontSize: 8 } }
        ], [
          'UNIDAD', 'PLACA', 'RADIO', 'CUADRANTE', 'NOMBRES Y APELLIDOS / COPILOTO', 'ESTADO', 'LUGAR ESTADO', 'MOTIVO ESTADO', 'KILOMETRAJE', 'COMBUSTIBLE / GASTO', 'OBSERVACIONES'
        ]],
        body: tableData,
        theme: 'grid',
        styles: { fontSize: 6.5, halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1, cellPadding: 0.8 },
        headStyles: { fillColor: [220, 220, 220], textColor: [0, 0, 0], fontStyle: 'bold', fontSize: 6.5 },
        columnStyles: {
          0: { cellWidth: 14 },
          1: { cellWidth: 15 },
          2: { cellWidth: 12 },
          3: { cellWidth: 16 },
          4: { cellWidth: 50, halign: 'left' },
          5: { cellWidth: 18, halign: 'center' },
          6: { cellWidth: 18, halign: 'center' },
          7: { cellWidth: 18, halign: 'center' },
          8: { cellWidth: 22 },
          9: { cellWidth: 18 },
          10: { cellWidth: 'auto', halign: 'left' }
        },
        margin: { left: margin, right: margin }
      });

      currentY = (doc as any).lastAutoTable.finalY + 4;
    });

    currentY += 4;
  });

  // --- FOOTER ---
  const pageHeight = doc.internal.pageSize.getHeight();
  const footerY = pageHeight - 15;
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  // Pie de página en todas las páginas
  stampReportFooter(doc, pageWidth, pageHeight, margin, resolveC4Supervisor(settingsMap), resolvedOperator, new Date().toLocaleString());

  // Timestamp integrado al pie de página (stampReportFooter)

  doc.save(`REPORTE_GENERAL_${shift}_${date}.pdf`);
};

export const generateRetenReport = (
  replacements: any[],
  date: string,
  shift: string,
  operatorName?: string,
  settingsMap?: Record<string, AppSettings>
) => {
  if (!replacements || replacements.length === 0) {
    alert("No hay registros para generar el reporte.");
    return;
  }

  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;

  // Header
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('REPORTE DE RELEVOS - UNIDADES RETÉN (AR)', pageWidth / 2, 15, { align: 'center' });

  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(`FECHA: ${date}`, margin, 25);
  doc.text(`TURNO: ${shift.toUpperCase()}`, margin + 60, 25);

  const tableRows = replacements.map(r => [
    r.hora,
    r.turno,
    r.retenUnit,
    r.placaReten || '-',
    r.replacedUnit,
    r.placa,
    r.motivo || '-',
    r.fechaIngresoTaller ? `${r.fechaIngresoTaller} ${r.horaIngresoTaller || ''}` : '-',
    r.fechaSalidaTaller ? `${r.fechaSalidaTaller} ${r.horaSalidaTaller || ''}` : '-'
  ]);

  (doc as any).autoTable({
    startY: 30,
    head: [['HORA', 'TURNO', 'U. RETÉN', 'PLACA RETÉN', 'U. REEMPLAZADA', 'PLACA', 'MOTIVO', 'INGRESO TALLER', 'SALIDA TALLER']],
    body: tableRows,
    theme: 'grid',
    headStyles: { fillColor: [0, 61, 107], textColor: [255, 255, 255] },
    styles: { fontSize: 8, halign: 'center' },
    columnStyles: {
      6: { halign: 'left', cellWidth: 30 },
      7: { halign: 'left', cellWidth: 'auto' },
      8: { halign: 'left', cellWidth: 'auto' }
    }
  });

  // --- FOOTER (pie de página en todas las páginas) ---
  stampReportFooter(doc, pageWidth, pageHeight, margin, resolveC4Supervisor(settingsMap), operatorName || '______________________', new Date().toLocaleString());

  // Timestamp integrado al pie de página (stampReportFooter)

  doc.save(`REPORTE_RETEN_${shift}_${date}.pdf`);
};

export const generateRetenExcel = async (
  replacements: any[],
  date: string,
  shift: string
) => {
  const xlsxLib: any = (window as any).XLSX || (globalThis as any).XLSX;

  if (!xlsxLib) {
    alert("Error: La librería de Excel (SheetJS) no se ha cargado correctamente. Esto puede deberse a restricciones de red o a que el script fue bloqueado por el navegador. Por favor, intenta recargar la página.");
    return;
  }

  if (!replacements || replacements.length === 0) {
    alert("No hay registros para generar el reporte.");
    return;
  }

  const data = replacements.map(r => ({
    'FECHA': r.fecha,
    'HORA': r.hora,
    'TURNO': r.turno,
    'UNIDAD RETÉN': r.retenUnit,
    'PLACA RETÉN': r.placaReten || '-',
    'UNIDAD REEMPLAZADA': r.replacedUnit,
    'PLACA REEMPLAZADA': r.placa,
    'MOTIVO': r.motivo || '-',
    'FECHA INGRESO TALLER': r.fechaIngresoTaller || '-',
    'HORA INGRESO TALLER': r.horaIngresoTaller || '-',
    'FECHA SALIDA TALLER': r.fechaSalidaTaller || '-',
    'HORA SALIDA TALLER': r.horaSalidaTaller || '-'
  }));

  const worksheet = xlsxLib.utils.json_to_sheet(data);
  const now = new Date();
  xlsxLib.utils.sheet_add_aoa(worksheet, [['']], { origin: -1 });
  xlsxLib.utils.sheet_add_aoa(worksheet, [[`Generado el: ${now.toLocaleString()}`]], { origin: -1 });
  const workbook = xlsxLib.utils.book_new();
  xlsxLib.utils.book_append_sheet(workbook, worksheet, "Relevos Retén");

  xlsxLib.writeFile(workbook, `REPORTE_RETEN_${shift}_${date}.xlsx`);
};

export const generateTaserReport = (
  units: UnitData[],
  allSectorSettings: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string,
  taserCodesBySector?: Record<string, string[]>
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 10;

  const resolvedOperator = operatorName || '--';

  // Filter units with TASER or BODYCAM data
  const taserUnits = units.filter(u =>
    u.taser || u.bodycam || u.codigoTaser || u.codigoBodycam
  );

  const rows: any[] = [];
  taserUnits.forEach(u => {
    const sector = (u.sector || '').toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    const dateFormatted = formatShortDate(date);
    rows.push([
      dateFormatted,
      shift.toUpperCase(),
      sector,
      (u.id || '--').toUpperCase(),
      (u.personnel1 || '').toUpperCase(),
      (u.radio || '--'),
      u.taser === 'SI' ? 'SI' : (u.taser === 'NO' ? 'NO' : '--'),
      (u.codigoTaser || '--'),
      u.bodycam === 'SI' ? 'SI' : (u.bodycam === 'NO' ? 'NO' : '--'),
      (u.codigoBodycam || '--'),
      (u.obsBodycam || '')
    ]);
  });

  // Add supervisor/permanencia with equipment from settings
  const dateFormatted = formatShortDate(date);
  Object.keys(allSectorSettings).forEach(sectorDisplay => {
    const s = allSectorSettings[sectorDisplay];
    const sector = sectorDisplay.toString().trim().toUpperCase().replace(/^SECTOR\s+/, '');
    if (s.supervisorTaser === 'SI' || s.supervisorBodycam === 'SI' || s.supervisorCodigoTaser || s.supervisorCodigoBodycam) {
      rows.push([
        dateFormatted, shift.toUpperCase(), sector, '--',
        (s.supervisor || '').toUpperCase(),
        (s.supervisorRadio || '--'),
        s.supervisorTaser === 'SI' ? 'SI' : (s.supervisorTaser === 'NO' ? 'NO' : '--'),
        (s.supervisorCodigoTaser || '--'),
        s.supervisorBodycam === 'SI' ? 'SI' : (s.supervisorBodycam === 'NO' ? 'NO' : '--'),
        (s.supervisorCodigoBodycam || '--'), ''
      ]);
    }
    if (s.permanenciaTaser === 'SI' || s.permanenciaBodycam === 'SI' || s.permanenciaCodigoTaser || s.permanenciaCodigoBodycam) {
      rows.push([
        dateFormatted, shift.toUpperCase(), sector, '--',
        (s.permanencia || '').toUpperCase(),
        (s.permanenciaRadio || '--'),
        s.permanenciaTaser === 'SI' ? 'SI' : (s.permanenciaTaser === 'NO' ? 'NO' : '--'),
        (s.permanenciaCodigoTaser || '--'),
        s.permanenciaBodycam === 'SI' ? 'SI' : (s.permanenciaBodycam === 'NO' ? 'NO' : '--'),
        (s.permanenciaCodigoBodycam || '--'), ''
      ]);
    }
  });

  // Sort by sector then by unit ID
  rows.sort((a, b) => {
    const cmp = a[2].localeCompare(b[2]);
    if (cmp !== 0) return cmp;
    return a[3].localeCompare(b[3], undefined, { numeric: true });
  });

  // Totals (from rows to include supervisor/permanencia)
  const totalTaserSI = rows.filter(r => r[6] === 'SI').length;
  const totalTaserNO = rows.filter(r => r[6] === 'NO').length;
  const totalBodycamSI = rows.filter(r => r[8] === 'SI').length;
  const totalBodycamNO = rows.filter(r => r[8] === 'NO').length;
  const totalCodigosTaser = rows.filter(r => r[7] !== '--').length;
  const totalCodigosBodycam = rows.filter(r => r[9] !== '--').length;

  (doc as any).autoTable({
    startY: 15,
    head: [[
      { content: `REPORTE DE TASER Y BODYCAM - TURNO ${shift.toUpperCase()}`, colSpan: 11, styles: { halign: 'center', fillColor: [0, 94, 165], textColor: [255, 255, 255], fontSize: 11 } }
    ], [
      'FECHA', 'TURNO', 'SECTOR', 'UNIDAD', 'NOMBRE PERSONAL', 'RADIO', 'TASER', 'CÓDIGO TASER', 'BODYCAM', 'CÓDIGO BODYCAM', 'OBSERVACIÓN'
    ]],
    body: rows,
    foot: [[
      { content: 'TOTALES', colSpan: 6, styles: { halign: 'right', fontStyle: 'bold', fillColor: [220, 220, 220] } },
      { content: `SI: ${totalTaserSI} / NO: ${totalTaserNO}`, styles: { fontStyle: 'bold', fillColor: [220, 220, 220] } },
      { content: `${totalCodigosTaser} códigos`, styles: { fontStyle: 'bold', fillColor: [220, 220, 220] } },
      { content: `SI: ${totalBodycamSI} / NO: ${totalBodycamNO}`, styles: { fontStyle: 'bold', fillColor: [220, 220, 220] } },
      { content: `${totalCodigosBodycam} códigos`, styles: { fontStyle: 'bold', fillColor: [220, 220, 220] } },
      { content: '', styles: { fillColor: [220, 220, 220] } }
    ]],
    theme: 'grid',
    styles: { fontSize: 8, halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1 },
    headStyles: { fillColor: [220, 220, 220], textColor: [0, 0, 0], fontStyle: 'bold' },
    columnStyles: {
      0: { cellWidth: 22 },
      1: { cellWidth: 15 },
      2: { cellWidth: 15 },
      3: { cellWidth: 18 },
      4: { cellWidth: 55, halign: 'left' },
      5: { cellWidth: 18 },
      6: { cellWidth: 15 },
      7: { cellWidth: 30 },
      8: { cellWidth: 15 },
      9: { cellWidth: 30 },
      10: { cellWidth: 'auto', halign: 'left' }
    },
    margin: { left: margin, right: margin }
  });

  // --- CONSOLIDADO DE TASERS POR SECTOR ---
  // Total tasers por sector = códigos taser en hoja DATA (ST_BT sector)
  // ASIGNADOS = unidades del turno con TASER=SI y CODIGO_TASER tiene valor
  // NO ASIGNADOS = Total tasers (DATA) - ASIGNADOS (turno)
  const taserSectors = [
    '1A', '1B', '2A', '2B', '3',
    '4', '5', '6', '7', '8',
    '9A', '9B', 'GIR', 'OTRAS AREAS'
  ];

  const consolidateRows = taserSectors.map(s => {
    const sectorRows = rows.filter(r => r[2] === s);
    // Total tasers en el sector = códigos taser en DATA (ST_BT)
    const totalTasers = (taserCodesBySector?.[s]?.length) || 0;
    // ASIGNADOS = TASER=SI y CODIGO_TASER tiene valor (del turno)
    const asignados = sectorRows.filter(r => r[6] === 'SI' && r[7] !== '--').length;
    // NO ASIGNADOS = Total tasers (DATA) - ASIGNADOS (turno)
    const noAsignados = Math.max(0, totalTasers - asignados);
    return [s, String(asignados), String(noAsignados), String(totalTasers)];
  });

  // Add totals row
  const totalAsignados = consolidateRows.reduce((sum, r) => sum + Number(r[1]), 0);
  const totalNoAsignados = consolidateRows.reduce((sum, r) => sum + Number(r[2]), 0);
  const totalTasers = consolidateRows.reduce((sum, r) => sum + Number(r[3]), 0);
  consolidateRows.push(['TOTALES', String(totalAsignados), String(totalNoAsignados), String(totalTasers)]);

  // La tabla consolidada siempre va en una página aparte al final del PDF.
  doc.addPage();
  // Encabezado del consolidado: título, turno y fecha (mismo formato del reporte de radios).
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('REPORTE DE TASER Y BODYCAM', pageWidth / 2, 15, { align: 'center' });

  doc.setLineWidth(0.7);
  doc.rect(pageWidth / 2 - 75, 20, 150, 15);
  doc.setFontSize(22);
  doc.text(`TURNO ${shift.toUpperCase()}`, pageWidth / 2, 31, { align: 'center' });

  doc.setFontSize(12);
  doc.setFont('helvetica', 'normal');
  doc.text(formatLongDate(date).toUpperCase(), pageWidth / 2, 42, { align: 'center' });

  const consolidateStartY = 50;
  // Ancho total de la tabla: 50 + 40 + 40 + 40 = 170 mm.
  // Se calcula un margen simétrico para que quede centrada horizontalmente.
  const consolidateTableWidth = 170;
  const consolidateMargin = Math.max(margin, (pageWidth - consolidateTableWidth) / 2);

  (doc as any).autoTable({
    startY: consolidateStartY,
    head: [[
      { content: `CONSOLIDADO DE TASERS POR SECTOR - TURNO ${shift.toUpperCase()}`, colSpan: 4, styles: { halign: 'center', fillColor: [0, 94, 165], textColor: [255, 255, 255], fontSize: 11 } }
    ], [
      'SECTOR', 'ASIGNADOS', 'NO ASIGNADOS', 'TOTAL TASERS'
    ]],
    body: consolidateRows,
    theme: 'grid',
    styles: { fontSize: 9, fontStyle: 'bold', halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1 },
    headStyles: { fillColor: [42, 157, 143], textColor: [255, 255, 255], fontSize: 9 },
    columnStyles: {
      0: { cellWidth: 50, fillColor: [240, 240, 240] },
      1: { cellWidth: 40, fillColor: [144, 238, 144] }, // Light green for asignados
      2: { cellWidth: 40, fillColor: [255, 182, 193] }, // Light coral for no asignados
      3: { cellWidth: 40, fillColor: [200, 200, 255] }  // Light blue for total
    },
    didParseCell: function (data: any) {
      if (data.row.section === 'body') {
        const isTotalRow = data.row.index === consolidateRows.length - 1;
        if (isTotalRow) {
          data.cell.styles.fillColor = [38, 70, 83];
          data.cell.styles.textColor = [255, 255, 255];
          if (data.column.index === 1) data.cell.styles.fillColor = [40, 167, 69];
          if (data.column.index === 2) data.cell.styles.fillColor = [220, 53, 69];
          if (data.column.index === 3) data.cell.styles.fillColor = [0, 94, 165];
        }
      }
    },
    margin: { left: consolidateMargin, right: consolidateMargin }
  });

  // FOOTER
  const pageHeight = doc.internal.pageSize.getHeight();
  const footerY = pageHeight - 15;
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  // Pie de página en todas las páginas
  stampReportFooter(doc, pageWidth, pageHeight, margin, resolveC4Supervisor(allSectorSettings), resolvedOperator, new Date().toLocaleString());

  // Timestamp integrado al pie de página (stampReportFooter)

  doc.save(`REPORTE_TASER_${shift}_${date}.pdf`);
};

export const generateOperatividadReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string,
  mobileData: MobileReference[] = [],
  retenData: RetenReplacement[] = []
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;
  const normalize = normalizeText;

  // Mapa de sector desde hoja DATA (mobileData), con fallback a u.sector
  const sectorById = new Map<string, string>();
  mobileData.forEach(m => {
    const id = normalize(m.id);
    if (m.sector) sectorById.set(id, normalize(m.sector));
  });
  const getSector = (u: UnitData) => {
    const fromData = sectorById.get(normalize(u.id));
    return fromData || normalize(u.sector);
  };

  // Clasificación de estados operativos
  const inoperativeStatuses = ['DESPERFECTOS', 'SINIESTRO'];
  // Regla global de reportes: MANTENIMIENTO cuenta como PATRULLANDO,
  // igual que en los reportes de motos, vehículos y calendario mensual.
  const isPatrullando = (u: UnitData) => {
    const s = normalize(u.status);
    if (isFinApoyoStatus(s)) return false;
    return s === 'PATRULLANDO' || s === 'APOYO' || s.includes('APOYO') || s === 'MANTENIMIENTO' || isTacticoPPFFStatus(u.status);
  };
  const isInoperative = (u: UnitData) => {
    const s = normalize(u.status);
    return inoperativeStatuses.includes(s);
  };

  // Deduplicar registros de unidades
  const cleanUnits = dedupeUnitsByDataId(units, mobileData);

  // Mapeo de retenes activos: si el reemplazo ya tiene salida registrada
  // (fechaSalidaTaller/horaSalidaTaller), el retén terminó y no debe
  // considerarse en el reporte.
  const retenByUnit = new Map<string, string>();
  (retenData || []).forEach(r => {
    if ((r.fechaSalidaTaller || '').toString().trim()) return;
    const key = normalize(r.replacedUnit);
    if (key && !retenByUnit.has(key)) retenByUnit.set(key, String(r.retenUnit || '').trim());
  });

  // --- ENCABEZADO INSTITUCIONAL ---
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(0, 45, 90);
  doc.text('REPORTE CONSOLIDADO DE OPERATIVIDAD', pageWidth / 2, 13, { align: 'center' });
  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(100, 116, 139);
  doc.text('SUBGERENCIA DE SEGURIDAD CIUDADANA · CENTRO DE CONTROL DE OPERACIONES (CCO)', pageWidth / 2, 17.5, { align: 'center' });

  // Banner Turno
  doc.setDrawColor(0, 75, 147);
  doc.setLineWidth(0.6);
  doc.setFillColor(245, 248, 252);
  doc.roundedRect(margin + 25, 20.5, pageWidth - (margin * 2) - 50, 10, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(0, 75, 147);
  doc.text(`TURNO ${shift.toUpperCase()}`, pageWidth / 2, 27.5, { align: 'center' });

  // Fecha
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(71, 85, 105);
  doc.text(formatLongDate(date).toUpperCase(), pageWidth / 2, 35, { align: 'center' });

  // Agrupación compacta de la flota vehicular: PATRULLEROS · GIR · RESCATE · FISCALIZACION · MOTOS.
  // PATRULLEROS cuenta solo automóviles (tipo AUTOMOVIL); GIR, RESCATE y FISCALIZACION solo
  // camionetas (tipo CAMIONETA) en su sector; SERENO (a pie) queda excluido.
  const classGroupOf = (t: string, sec: string, rawTipo: string = ''): string | null => {
    if (t === 'MOTO') return 'MOTOS';
    if (t !== 'CHOFER') return null;
    if (sec === 'RETEN') return null;
    if (sec === 'GIR') return !rawTipo || rawTipo.includes('CAMIONETA') ? 'GIR' : null;
    if (sec === 'RESCATE') return !rawTipo || rawTipo.includes('CAMIONETA') ? 'RESCATE' : null;
    if (sec === 'FISCA') return !rawTipo || rawTipo.includes('CAMIONETA') ? 'FISCALIZACION' : null;
    return !rawTipo || rawTipo.includes('AUTOMOVIL') ? 'PATRULLEROS' : null;
  };
  const dataGroupOf = (m: MobileReference) => classGroupOf(normalize(m.type), normalize(m.sector), normalize(m.tipo));

  // Las unidades registradas en el turno se clasifican con los MISMOS filtros que DATA:
  // se busca su tipo crudo por ID en la hoja DATA. Si no está en DATA, no aplica restricción.
  const tipoByUnitId = new Map<string, string>();
  mobileData.forEach(m => tipoByUnitId.set(normalize(m.id), normalize(m.tipo)));
  const unitGroupOf = (u: UnitData) => classGroupOf(normalize(u.type), getSector(u), tipoByUnitId.get(normalize(u.id)) || '');

  const groups = ['PATRULLEROS', 'GIR', 'RESCATE', 'FISCALIZACION', 'MOTOS'];
  // IDs presentes en la hoja DATA: solo unidades de la flota de referencia
  // participan del conteo de estados (mismo criterio que el reporte de vehículos).
  const dataIds = new Set(mobileData.map(m => normalize(m.id)));

  // Matcheo de modelos de motos (mismo criterio que el reporte de motos):
  // la flota Yamaha es XTZ150 y la Honda SAHARA XRE 300.
  const normModel = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/[\s.\-_]+/g, '');
  const isYamaha = (m: unknown) => normModel(m).includes('XTZ') || normModel(m).includes('YAMAHA');
  const isHonda = (m: unknown) => normModel(m).includes('SAHARA') || normModel(m).includes('HONDA') || normModel(m).includes('XRE');
  const isFleetMoto = (m: unknown) => isYamaha(m) || isHonda(m);
  const groupRows: any[][] = [];
  let totalFlotaAcum = 0;
  let totalSinPatrullarAcum = 0;
  let totalPatrullandoAcum = 0;
  let totalInoperativasAcum = 0;
  let totalRetenAcum = 0;

  // La fila MOTOS del consolidado debe cuadrar con el reporte de motos
  // (Yamaha + Honda): mismo matcheo de modelos y misma clasificación de
  // estados con conteo directo (PATRULLANDO, APOYO* y MANTENIMIENTO cuentan
  // como patrullando; el resto no inoperativo cae en SIN PATRULLAR).
  // FIN APOYO también cuenta como PATRULLANDO, igual que en el reporte de
  // motos, para que esta fila no quede por debajo de dicho reporte.
  const isMotoPatrullando = (u: UnitData) => {
    const s = normalize(u.status);
    if (isFinApoyoStatus(s)) return true;
    return s === 'PATRULLANDO' || s.includes('APOYO') || s === 'MANTENIMIENTO';
  };

  groups.forEach(g => {
    // Flota de referencia DATA o unidades registradas en el turno
    const dataFleet = mobileData.filter(m => dataGroupOf(m) === g);
    const secUnits = cleanUnits.filter(u => unitGroupOf(u) === g);

    let efectivos: number;
    let inoperativos: number;
    let sinPatrullar: number;
    let patrullando: number;

    if (g === 'MOTOS') {
      // Solo motos Yamaha/Honda (descarta modelos ajenos a la flota de motos).
      // EFECTIVO se cuenta desde DATA solo por modelo, sin exigir type=MOTO,
      // igual que el reporte de motos (tolera filas DATA con tipo vacío/mal rotulado).
      const dataMotos = mobileData.filter(m => isFleetMoto(m.model));
      const motoUnits = secUnits.filter(u => isFleetMoto(u.model));
      efectivos = dataMotos.length > 0 ? dataMotos.length : motoUnits.length;
      inoperativos = motoUnits.filter(u => isInoperative(u)).length;
      patrullando = motoUnits.filter(u => isMotoPatrullando(u)).length;
      sinPatrullar = motoUnits.filter(u => !isMotoPatrullando(u) && !isInoperative(u)).length;
    } else {
      efectivos = dataFleet.length > 0 ? dataFleet.length : secUnits.length;
      // Mismos criterios que el reporte de vehículos (Renting/flota):
      // 1) Solo cuentan las unidades cuyo ID existe en la hoja DATA (igual que el
      //    filtro fleetMobileIds del reporte de vehículos); registros del turno no
      //    presentes en DATA inflarían SIN PATRULLAR sin restar al EFECTIVO.
      // 2) Las unidades retén (AR-) no cuentan en los estados regulares; van solo
      //    a la columna RETÉN y suman una vez a PATRULLANDO al final.
      const regularUnits = secUnits.filter(u => {
        const id = normalize(u.id);
        return dataIds.has(id) && !id.startsWith('AR-') && !isFinApoyoStatus(u.status);
      });
      inoperativos = regularUnits.filter(u => isInoperative(u)).length;
      // PATRULLANDO por conteo directo con el MISMO predicado del reporte de
      // vehículos: PATRULLANDO, MANTENIMIENTO y TÁCTICO PP.FF. cuentan como
      // patrullando (APOYO cae en SIN PATRULLAR, igual que allá).
      const isVehiculoPatrullando = (u: UnitData) => {
        const s = normalize(u.status);
        return s === 'PATRULLANDO' || s === 'MANTENIMIENTO' || isTacticoPPFFStatus(u.status);
      };
      patrullando = regularUnits.filter(u => isVehiculoPatrullando(u)).length;
      // SIN PATRULLAR: residuo idéntico al reporte de vehículos (excluye
      // SIN VEHICULO, que no cuenta en ninguna columna).
      sinPatrullar = regularUnits.filter(u =>
        !isVehiculoPatrullando(u) && !isInoperative(u) && normalize(u.status) !== 'SIN VEHICULO'
      ).length;
    }
    const retens = secUnits.filter(u => retenByUnit.has(normalize(u.id))).length;
    // Las unidades retén (AR-) vigentes son unidades de respuesta: cubren el
    // patrullaje de la unidad que está en taller, por lo que suman a PATRULLANDO
    // (igual que en el reporte de vehículos). Solo en PATRULLEROS; en FLOTA
    // CAMIONETAS (GIR/RESCATE/OTRAS AREAS) el retén no aplica.

    if (g === 'PATRULLEROS') patrullando += retens;

    totalFlotaAcum += efectivos;
    totalSinPatrullarAcum += sinPatrullar;
    totalPatrullandoAcum += patrullando;
    totalInoperativasAcum += inoperativos;
    totalRetenAcum += retens;

    groupRows.push([
      g,
      efectivos || '',
      sinPatrullar || '',
      patrullando || '',
      inoperativos || '',
      retens ? retens : 'No aplica'
    ]);
  });

  // Fila de totales
  groupRows.push([
    'TOTALES',
    totalFlotaAcum,
    totalSinPatrullarAcum,
    totalPatrullandoAcum,
    totalInoperativasAcum,
    totalRetenAcum
  ]);

  // Tabla 1: RESUMEN COMPACTO DE OPERATIVIDAD
  (doc as any).autoTable({
    startY: 37,
    head: [[
      { content: 'OPERATIVIDAD CONSOLIDADA DE LA FLOTA', colSpan: 6, styles: { halign: 'center', fillColor: [0, 45, 90], textColor: [255, 255, 255], fontSize: 8.5, fontStyle: 'bold' } }
    ], [
      { content: 'FLOTA / RECURSO', rowSpan: 2, styles: { valign: 'middle' } },
      { content: 'EFECTIVO', rowSpan: 2, styles: { valign: 'middle' } },
      { content: 'OPERATIVOS', colSpan: 2, styles: { halign: 'center' } },
      { content: 'INOPERATIVOS', rowSpan: 2, styles: { valign: 'middle' } },
      { content: 'RETEN', rowSpan: 2, styles: { valign: 'middle' } }
    ], [
      'SIN PATRULLAR', 'PATRULLANDO'
    ]],
    body: groupRows,
    theme: 'grid',
    styles: { fontSize: 8.5, fontStyle: 'bold', halign: 'center', textColor: [0, 0, 0], lineWidth: 0.15, cellPadding: 1.2 },
    headStyles: { textColor: [0, 0, 0], fontSize: 8.5 },
    columnStyles: {
      0: { cellWidth: 46, halign: 'left', fillColor: [241, 245, 249], fontStyle: 'bold' },
      1: { cellWidth: 26, fillColor: [240, 248, 255] },
      2: { cellWidth: 26, fillColor: [255, 250, 205] },
      3: { cellWidth: 26, fillColor: [220, 255, 220] },
      4: { cellWidth: 26, fillColor: [255, 220, 220] },
      5: { cellWidth: 26, fillColor: [245, 240, 255] }
    },
    didParseCell: function (data: any) {
      if (data.row.section === 'body' && data.row.index === groupRows.length - 1) {
        data.cell.styles.fillColor = [0, 45, 90];
        data.cell.styles.textColor = [255, 255, 255];
        if (data.column.index === 2) data.cell.styles.fillColor = [230, 140, 0];
        if (data.column.index === 3) data.cell.styles.fillColor = [40, 167, 69];
        if (data.column.index === 4) data.cell.styles.fillColor = [220, 53, 69];
        if (data.column.index === 5) data.cell.styles.fillColor = [13, 148, 136];
      }
    },
    margin: { left: margin, right: margin }
  });

  let currentY = (doc as any).lastAutoTable.finalY + 2.5;

  // Detalle de inoperativos separado por flota: Renting · Yamaha · Honda
  const propertyByUnitId = new Map<string, string>();
  mobileData.forEach(m => propertyByUnitId.set(normalize(m.id), normalize(m.propiedad)));
  const isRenting = (u: UnitData) => normalize(u.type) === 'CHOFER' && (propertyByUnitId.get(normalize(u.id)) || '').includes('RENTING');
  const motivoInop = (u: UnitData) => (u.motivoEstado || u.mechanics || u.reason || 'NO APLICA').toString().toUpperCase();

  const inopUnits = cleanUnits.filter(u => isInoperative(u));
  const rentingInop = inopUnits.filter(isRenting);
  const yamahaInop = inopUnits.filter(u => normalize(u.type) === 'MOTO' && isYamaha(u.model));
  const hondaInop = inopUnits.filter(u => normalize(u.type) === 'MOTO' && isHonda(u.model));

  // Tabla 3a: VEHÍCULOS RENTING INOPERATIVOS
  if (rentingInop.length > 0) {
    (doc as any).autoTable({
      startY: currentY,
      head: [[
        { content: `VEHÍCULOS RENTING INOPERATIVOS (${rentingInop.length})`, colSpan: 3, styles: { halign: 'center', fillColor: [220, 53, 69], textColor: [255, 255, 255], fontSize: 7.2, fontStyle: 'bold' } }
      ], [
        'ID', 'PLACA', 'MOTIVO / FALLA TÉCNICA'
      ]],
      body: rentingInop.map(u => [u.id || '', u.plate || '', motivoInop(u)]),
      theme: 'grid',
      styles: { fontSize: 6.5, halign: 'center', cellPadding: 0.8 },
      headStyles: { fillColor: [185, 28, 28], textColor: [255, 255, 255], fontSize: 6.5 },
      columnStyles: {
        0: { cellWidth: 22, fontStyle: 'bold' },
        1: { cellWidth: 24 },
        2: { cellWidth: 'auto', halign: 'left' }
      },
      margin: { left: margin, right: margin }
    });
    currentY = (doc as any).lastAutoTable.finalY + 2.5;
  }

  // Tabla 3b: MOTOS YAMAHA INOPERATIVAS
  if (yamahaInop.length > 0) {
    (doc as any).autoTable({
      startY: currentY,
      head: [[
        { content: `MOTOS YAMAHA INOPERATIVAS (${yamahaInop.length})`, colSpan: 2, styles: { halign: 'center', fillColor: [220, 53, 69], textColor: [255, 255, 255], fontSize: 7.2, fontStyle: 'bold' } }
      ], [
        'PLACA', 'MOTIVO / FALLA TÉCNICA'
      ]],
      body: yamahaInop.map(u => [u.plate || '', motivoInop(u)]),
      theme: 'grid',
      styles: { fontSize: 6.5, halign: 'center', cellPadding: 0.8 },
      headStyles: { fillColor: [185, 28, 28], textColor: [255, 255, 255], fontSize: 6.5 },
      columnStyles: {
        0: { cellWidth: 24 },
        1: { cellWidth: 'auto', halign: 'left' }
      },
      margin: { left: margin, right: margin }
    });
    currentY = (doc as any).lastAutoTable.finalY + 2.5;
  }

  // Tabla 3c: MOTOS HONDA INOPERATIVAS
  if (hondaInop.length > 0) {
    (doc as any).autoTable({
      startY: currentY,
      head: [[
        { content: `MOTOS HONDA INOPERATIVAS (${hondaInop.length})`, colSpan: 2, styles: { halign: 'center', fillColor: [220, 53, 69], textColor: [255, 255, 255], fontSize: 7.2, fontStyle: 'bold' } }
      ], [
        'PLACA', 'MOTIVO / FALLA TÉCNICA'
      ]],
      body: hondaInop.map(u => [u.plate || '', motivoInop(u)]),
      theme: 'grid',
      styles: { fontSize: 6.5, halign: 'center', cellPadding: 0.8 },
      headStyles: { fillColor: [185, 28, 28], textColor: [255, 255, 255], fontSize: 6.5 },
      columnStyles: {
        0: { cellWidth: 24 },
        1: { cellWidth: 'auto', halign: 'left' }
      },
      margin: { left: margin, right: margin }
    });
    currentY = (doc as any).lastAutoTable.finalY + 2.5;
  }

  // Pie de página en todas las páginas
  const c4Supervisor = resolveC4Supervisor(settingsMap) || (((Object.values(settingsMap)[0] || {}) as any).supervisor || '');
  const resolvedOperator = resolveOperator(settingsMap, operatorName);
  stampReportFooter(doc, pageWidth, pageHeight, margin, c4Supervisor, resolvedOperator, new Date().toLocaleString());

  const fileName = `REPORTE_OPERATIVIDAD_${shift.toUpperCase()}_${date}.pdf`;
  doc.save(fileName);
};

// ---------------------------------------------------------------------------
// CALENDARIO DE PATRULLAJE MENSUAL
// ---------------------------------------------------------------------------

export interface MonthlyPatrolData {
  yearMonth: string;
  daysInMonth: number;
  fleet: { id: string; type: string; tipo?: string; sector?: string }[];
  refs: { date: string; shift: string; units: { id: string; type: string; status: string; sector?: string }[] }[];
}

/**
 * Calendario mensual de patrullaje por unidad móvil: una columna por día
 * (1..N) y cada día dividido en los 3 turnos (M/T/N). Verde = patrulló,
 * rojo = no patrulló (incluye turnos sin registro).
 * El pie de página usa el sello estándar (SUPERVISOR CCO / OPERADOR CCO /
 * Generado el) en todas las páginas, como el resto de reportes.
 */
export const generateMonthlyPatrolReport = (
  monthData: MonthlyPatrolData,
  operatorName?: string,
  settingsMap: Record<string, AppSettings> = {}
) => {
  const doc = new jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();   // 297
  const pageH = doc.internal.pageSize.getHeight();  // 210
  const M = 7;
  const normalize = normalizeText;
  // Siempre 31 columnas (mes calendario completo) tal como se solicitó; los
  // días inexistentes de meses cortos (p. ej. 29-31 en febrero) quedan en rojo.
  const days = 31;

  // Mismo criterio que el reporte de operatividad: PATRULLANDO, APOYO*,
  // TÁCTICO PP.FF. y MANTENIMIENTO cuentan como patrullando.
  // FIN APOYO no cuenta como patrullado.
  const isPatrolled = (status: string) => {
    const s = normalize(status);
    if (isFinApoyoStatus(s)) return false;
    return s === 'PATRULLANDO' || s === 'MANTENIMIENTO' || s.includes('APOYO') || isTacticoPPFFStatus(status);
  };

  // Universo de unidades: vehículos tipo AUTOMÓVIL de los sectores de patrullaje
  // (regla estricta, evita la fuga de camionetas/serenos) MÁS todos los móviles
  // de los sectores GIR, RESCATE y FISCALIZACIÓN (FISCA en la hoja DATA): en esos
  // tres sectores el TIPO de DATA puede venir como CAMIONETA, SUV, PICKUP,
  // vacío o mal rotulado, así que solo se descarta MOTO y SERENO. Las unidades
  // de los turnos que no están en DATA se incluyen si su type es CHOFER.
  // La comparación de sector/TIPO ignora tildes, puntos y espacios
  // ('G.I.R.' → 'GIR', 'FISCALIZACIÓN' → 'FISCALIZACION').
  const canon = (v: unknown) => normalize(v)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9]/g, '');
  const tipoByUnitId = new Map<string, string>();
  const sectorByUnitId = new Map<string, string>();
  const dataRows = monthData?.fleet || [];
  dataRows.forEach(f => {
    const id = normalize(f.id);
    if (!id) return;
    tipoByUnitId.set(id, normalize(f.tipo || ''));
    sectorByUnitId.set(id, normalize(f.sector || ''));
  });
  const esAutomovilPorTipo = (rawTipo: string): boolean =>
    canon(rawTipo).includes('AUTOMOVIL');
  // GIR, RESCATE y FISCALIZACIÓN (FISCA / FISCALIZACION / FISCALIZACIÓN)
  const esSectorCamioneta = (rawSector: string): boolean => {
    const s = canon(rawSector);
    return s === 'GIR' || s === 'RESCATE' || s.startsWith('FISCA');
  };
  // Tipo admitido según el sector de la unidad en DATA: los sectores de
  // camioneta admiten cualquier tipo (el type ya descarta motos y serenos).
  const tipoAdmitido = (rawTipo: string, rawSector: string): boolean =>
    esSectorCamioneta(rawSector) ? true : esAutomovilPorTipo(rawTipo);
  const seen = new Map<string, string>(); // id normalizado → id visible
  dataRows.forEach(f => {
    const id = normalize(f.id);
    if (!id) return;
    const t = normalize(f.type);
    if (t === 'MOTO' || t === 'SERENO') return; // nunca motos ni serenos
    if (!tipoAdmitido(f.tipo, f.sector)) return;
    seen.set(id, id);
  });
  (monthData?.refs || []).forEach(ref => {
    (ref.units || []).forEach(u => {
      const id = normalize(u.id);
      if (!id) return;
      const t = normalize(u.type);
      if (t === 'MOTO' || t === 'SERENO') return;
      const dataTipo = tipoByUnitId.get(id);
      if (dataTipo !== undefined) {
        // está en DATA → manda el tipo de DATA con el sector de DATA
        if (!tipoAdmitido(dataTipo, sectorByUnitId.get(id) || u.sector || '')) return;
      } else if (t !== 'CHOFER') {
        return; // no está en DATA y no es CHOFER → no se confirma
      }
      seen.set(id, id);
    });
  });

  // Índice de patrullaje por turno: `date|shift` → id → patrulló?
  const patrolByRef = new Map<string, Map<string, boolean>>();
  (monthData?.refs || []).forEach(ref => {
    const map = new Map<string, boolean>();
    (ref.units || []).forEach(u => {
      const id = normalize(u.id);
      if (!id) return;
      if (u.type && normalize(u.type) === 'SERENO') return;
      map.set(id, isPatrolled(u.status));
    });
    patrolByRef.set(`${ref.date}|${ref.shift}`, map);
  });

  // Sector por unidad: prioridad a DATA (hoja), si no el sector más frecuente en
  // los registros del mes. Se usa para agrupar las filas por sector.
  const sectorCount = new Map<string, Map<string, number>>();
  (monthData?.refs || []).forEach(ref =>
    (ref.units || []).forEach(u => {
      const id = normalize(u.id);
      const s = normalize(u.sector || '');
      if (!id || !s) return;
      if (!sectorCount.has(id)) sectorCount.set(id, new Map<string, number>());
      const m = sectorCount.get(id)!;
      m.set(s, (m.get(s) || 0) + 1);
    })
  );
  const sectorById = new Map<string, string>();
  (monthData?.fleet || []).forEach(f => {
    const id = normalize(f.id);
    const s = normalize(f.sector);
    if (id && s) sectorById.set(id, s);
  });
  const sectorFor = (id: string): string => {
    const fromData = sectorById.get(id);
    if (fromData) return fromData;
    const counts = sectorCount.get(id);
    if (!counts) return '';
    let best = '';
    let bestN = 0;
    counts.forEach((n, s) => {
      if (n > bestN) {
        bestN = n;
        best = s;
      }
    });
    return best;
  };

  const monthNames = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
  const ymParts = (monthData?.yearMonth || '').split('-');
  const monthLabel = ymParts[1] ? `${monthNames[Number(ymParts[1]) - 1]} ${ymParts[0]}` : (monthData?.yearMonth || '');

  const sectorW = 12;
  const unitW = 18;
  const dayW = (pageW - 2 * M - sectorW - unitW) / days;
  const subW = dayW / 3;
  const rowH = 4.8;
  const G = [34, 197, 94];   // verde: patrulló
  const R = [239, 68, 68];   // rojo: no patrulló
  const FUTURE = [203, 213, 225]; // gris: turno/día futuro (aún no inicia — no cuenta como "no patrulló")

  // Dentro de cada día, los 3 turnos en fila: M | T | N lado a lado
  const SHIFTS = ['M', 'T', 'N'];
  const SHIFT_NAMES = ['MAÑANA', 'TARDE', 'NOCHE'];

  // Línea base para centrar verticalmente un texto (Helvetica; cap-height ≈ 0.717em)
  const centerBaseline = (cellY: number, cellH: number, pt: number) =>
    cellY + cellH / 2 + (pt * 0.3528 * 0.717) / 2;

  // Borde izquierdo del área de días (para las líneas verticales de separación)
  const dayX0 = M + sectorW + unitW;

  // Día/turno FUTURO = aún no inicia → se pinta gris (no rojo).
  // Determinación con la hora local al momento de generar el PDF.
  const now = new Date();
  const currentYM = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const reportYM = monthData?.yearMonth || '';
  const monthFuturo = reportYM > currentYM; // mes completo futuro
  const mesActual = reportYM === currentYM;
  const todayDay = now.getDate();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  // Hora de inicio de cada turno (MAÑANA 06:30, TARDE 14:30, NOCHE 22:00), misma
  // referencia de fecha de inicio que el backup (NOCHE usa la fecha de las 22:00).
  const SHIFT_START_MIN: Record<string, number> = { MAÑANA: 390, TARDE: 870, NOCHE: 1320 };
  const esFuturo = (d: number, shift: string): boolean => {
    if (monthFuturo) return true;
    if (!mesActual) return false; // mes ya pasado
    if (d > todayDay) return true;
    if (d < todayDay) return false;
    return nowMin < (SHIFT_START_MIN[shift] ?? 0); // hoy: turno aún sin iniciar
  };

  const drawTitle = () => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.setTextColor(0, 45, 90);
    doc.text('PARTE DIARIO DE LAS UNIDADES MOVILES', pageW / 2, 11, { align: 'center' });
    doc.setFontSize(10.5);
    doc.setTextColor(0, 75, 147);
    doc.text(`MES: ${monthLabel}`, pageW / 2, 18, { align: 'center' });
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text('SUBGERENCIA DE SEGURIDAD CIUDADANA · CENTRO DE CONTROL DE OPERACIONES (CCO)', pageW / 2, 23.5, { align: 'center' });

    // Leyenda
    const lx = M + 3;
    const ly = 29;
    doc.setFillColor(G[0], G[1], G[2]);
    doc.rect(lx, ly - 3.4, 4, 3.4, 'F');
    doc.setFillColor(R[0], R[1], R[2]);
    doc.rect(lx + 25, ly - 3.4, 4, 3.4, 'F');
    doc.setFillColor(FUTURE[0], FUTURE[1], FUTURE[2]);
    doc.rect(lx + 50, ly - 3.4, 4, 3.4, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(71, 85, 105);
    doc.text('PATRULLÓ', lx + 5, ly);
    doc.text('NO PATRULLÓ', lx + 30, ly);
    doc.text('FUTURO', lx + 55, ly);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.5);
    doc.text(`(1..${days} = día · M/T/N = turnos en fila dentro del día)`, lx + 72, ly);
    doc.text('AUTOMÓVILES + CAMIONETAS DE GIR / RESCATE / FISCALIZACIÓN', pageW - M - 3, ly, { align: 'right' });
    // Resumen de la leyenda de colores (el pie del documento lo ocupa el sello
    // estándar con SUPERVISOR CCO / OPERADOR CCO / Generado el)
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(100, 116, 139);
    doc.text('VERDE = PATRULLÓ · ROJO = NO PATRULLÓ · GRIS = TURNO FUTURO', pageW - M - 3, 35, { align: 'right' });
  };

  const drawDayHeader = (y: number) => {
    const headerH = 6.5;
    const bly = centerBaseline(y, headerH, 6.5);
    doc.setFillColor(241, 245, 249);
    doc.rect(M, y, pageW - 2 * M, headerH, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(71, 85, 105);
    doc.text('SECTOR', M + sectorW / 2, bly, { align: 'center' });
    doc.text('UNIDAD', M + sectorW + unitW / 2, bly, { align: 'center' });
    for (let d = 1; d <= days; d++) {
      doc.text(String(d), dayX0 + (d - 1) * dayW + dayW / 2, bly, { align: 'center' });
    }
    // Líneas verticales de separación entre días en la cabecera
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.08);
    for (let d = 0; d <= days; d++) {
      doc.line(dayX0 + d * dayW, y, dayX0 + d * dayW, y + headerH);
    }
    return y + headerH;
  };

  // La leyenda de colores se dibuja en el encabezado (drawTitle); el pie del
  // documento lo ocupa el sello estándar con SUPERVISOR CCO / OPERADOR CCO.

  // Ordenar agrupado por sector (vacíos al final) y por id dentro del sector
  const sortedUnits = Array.from(seen.values())
    .map(id => ({ id, sector: sectorFor(id) }))
    .sort((a, b) => {
      const sa = a.sector || 'ZZZZ';
      const sb = b.sector || 'ZZZZ';
      if (sa !== sb) return sa.localeCompare(sb);
      return a.id.localeCompare(b.id);
    });

  let y = 0;
  let firstPage = true;

  const ensureHeader = () => {
    // pageH - 12: deja libre la franja del pie (Generado el / SUPERVISOR CCO)
    if (y === 0 || y + rowH > pageH - 12) {
      if (!firstPage) doc.addPage();
      firstPage = false;
      drawTitle();
      y = drawDayHeader(40);
    }
  };

  let prevSector: string | null = null;
  const SECTOR_GAP = 3; // margen de separación entre sectores (mm)
  sortedUnits.forEach(({ id: u, sector: sec }) => {
    const sectorChanged = prevSector !== null && sec !== prevSector;
    // Espacio en blanco entre grupos de sector (si cabe en la página actual;
    // si no, el grupo pasa a la siguiente página sin margen sobrante)
    if (sectorChanged && y + rowH + SECTOR_GAP <= pageH - 12) {
      y += SECTOR_GAP;
    }
    ensureHeader();

    // Línea de separación: gruesa al cambiar de grupo de sector, fina entre filas
    doc.setDrawColor(sectorChanged ? 30 : 203, sectorChanged ? 41 : 213, sectorChanged ? 59 : 225);
    doc.setLineWidth(sectorChanged ? 0.5 : 0.1);
    doc.line(M, y, pageW - M, y);
    prevSector = sec;

    // Celda SECTOR
    doc.setFillColor(226, 232, 240);
    doc.rect(M, y, sectorW, rowH, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(5);
    doc.setTextColor(71, 85, 105);
    let secText = sec || '—';
    if (doc.getTextWidth(secText) > sectorW - 1.5) {
      while (secText.length > 1 && doc.getTextWidth(secText + '…') > sectorW - 1.5) {
        secText = secText.slice(0, -1);
      }
      secText += '…';
    }
    doc.text(secText, M + sectorW / 2, centerBaseline(y, rowH, 5), { align: 'center' });

    // Celda de unidad
    doc.setFillColor(241, 245, 249);
    doc.rect(M + sectorW, y, unitW, rowH, 'F');
    doc.setFontSize(6.5);
    doc.setTextColor(30, 41, 59);
    let idText = u;
    if (doc.getTextWidth(idText) > unitW - 3) {
      while (idText.length > 1 && doc.getTextWidth(idText + '…') > unitW - 3) {
        idText = idText.slice(0, -1);
      }
      idText += '…';
    }
    doc.text(idText, M + sectorW + unitW / 2, centerBaseline(y, rowH, 6.5), { align: 'center' });

    // Por día: los 3 turnos en fila (M | T | N) lado a lado dentro de la columna del día
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(4.3);
    doc.setTextColor(255, 255, 255);
    for (let d = 1; d <= days; d++) {
      const ds = `${ymParts[0]}-${String(Number(ymParts[1])).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dayX = dayX0 + (d - 1) * dayW;
      for (let s = 0; s < 3; s++) {
        const futuro = esFuturo(d, SHIFT_NAMES[s]);
        const map = patrolByRef.get(`${ds}|${SHIFT_NAMES[s]}`);
        const green = !!(map ? map.get(u) : undefined);
        const fill = futuro ? FUTURE : (green ? G : R);
        doc.setFillColor(fill[0], fill[1], fill[2]);
        doc.rect(dayX + s * subW, y, subW, rowH, 'F');
        doc.setTextColor(futuro ? 71 : 255, futuro ? 85 : 255, futuro ? 105 : 255);
        doc.text(SHIFTS[s], dayX + s * subW + subW / 2, centerBaseline(y, rowH, 4.3), { align: 'center' });
      }
    }
    // Líneas verticales de separación entre días
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.08);
    for (let d = 0; d <= days; d++) {
      doc.line(dayX0 + d * dayW, y, dayX0 + d * dayW, y + rowH);
    }

    y += rowH;
  });
  // Línea final debajo de la última fila
  if (sortedUnits.length > 0) {
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.1);
    doc.line(M, y, pageW - M, y);
  }

  // Pie de página estándar (SUPERVISOR CCO · OPERADOR CCO · Generado el) en
  // todas las páginas, igual que el resto de reportes. El supervisor sale del
  // sector C4 de los ajustes del turno seleccionado.
  const c4Supervisor = resolveC4Supervisor(settingsMap)
    || (((Object.values(settingsMap)[0] || {}) as any).supervisor || '');
  const resolvedOperator = resolveOperator(settingsMap, operatorName);
  stampReportFooter(doc, pageW, pageH, M, c4Supervisor, resolvedOperator, new Date().toLocaleString());

  const fileName = `PARTE_DIARIO_DE_LAS_UNIDADES_MOVILES_${monthData?.yearMonth || 'MES'}.pdf`;
  doc.save(fileName);
};

// Sectores del reporte de radios tetras, en el orden en que se imprimen.
// Se anteponen a cualquier sector extra que aparezca en los registros del turno.
const TETRA_SECTOR_ORDER = [
  '1A', '1B', '2A', '2B', '3', '4', '5', '6', '7', '8', '9A', '9B',
  'GIR', 'RESCATE', 'OTRAS AREAS'
];

// ST_RD de la hoja DATA marca con la letra 'U' las filas que son radios. Se usa
// solo para desempatar sector cuando un mismo código de radio aparece en dos
// filas; el EFECTIVO se cuenta por códigos de radio distintos, no por la marca.
const isRadioMarked = (value: unknown) => normalizeText(value) === 'U';

export const generateTetraRadioReport = (
  units: UnitData[],
  settingsMap: Record<string, AppSettings>,
  date: string,
  shift: string,
  operatorName?: string,
  mobileData: MobileReference[] = [],
  radioDataRows: Array<{ id: string; radio: string; stRd?: string; sector?: string }> = []
) => {
  const doc = new jspdf.jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 10;

  const normalize = normalizeText;
  // Etiqueta visible de cada sector en este reporte. El cruce (detalle,
  // consolidado y efectivo) sigue usando el código normalizado.
  const canonTetraSector = (s: string) => {
    const n = normalize(s).replace(/^SECTOR\s+/, '');
    return n === 'LOGISTICA' ? 'LOG' : n;
  };
  const TETRA_SECTOR_LABELS: Record<string, string> = { 'LOG': 'LOGISTICA' };
  const labelOfSector = (s: string) => TETRA_SECTOR_LABELS[normalize(s)] || s;

  // El sector de una radio es el que tiene asignado en la hoja DATA, no el que
  // quedó en el registro del turno: una unidad que cambió de sector a mitad de
  // turno, o un registro guardado en el bucket de otro sector, no deben mover la
  // radio de grupo. Se busca primero por código de radio (sirve para las radios
  // de unidades sin ID en DATA, como los serenos) y luego por ID de unidad.
  const sectorByRadio = new Map<string, string>();
  const sectorById = new Map<string, string>();
  const fuenteSectores = radioDataRows.length > 0 ? radioDataRows : mobileData;
  fuenteSectores.forEach((m: any) => {
    const stRdSector = m.stRd ? canonTetraSector(m.stRd) : '';
    const sectorFila = m.sector ? canonTetraSector(m.sector) : '';
    const sector = stRdSector || sectorFila;
    if (!sector) return;
    const id = normalize(m.id);
    if (id) sectorById.set(id, sector);
    const radio = normalize(m.radio);
    if (!radio) return;
    if (!sectorByRadio.has(radio)) {
      sectorByRadio.set(radio, sector);
    }
  });
  const sectorOfUnit = (u: UnitData) =>
    sectorByRadio.get(normalize(u.radio))
    || sectorById.get(normalize(u.id))
    || canonTetraSector(u.sector)
    || '';

  // Cualquier registro del turno con radio informada entra al detalle. Se deduplica
  // por código de radio: una radio es un recurso, aunque la unidad que la porta
  // haya cambiado de sector o de tipo dentro del turno.
  const radioUnits = dedupeRadiosByCode(units).filter(u => {
    const r = String(u.radio ?? '').trim().toUpperCase();
    return !!r && r !== '--';
  });

  // Sectores que ya cubre la lista fija. OTRAS AREAS absorbe los sectores
  // históricos de DATA (FISCA, ADM, TRANSITO) más BOM, COM, DC, FC, GM, GSEGC,
  // SGOSC, SIN, SSF y TR: sus etiquetas no se repiten como sector propio ni en
  // el detalle ni en el consolidado, solo suman dentro de OTRAS AREAS.
  // La lista es propia de este reporte: no se toca OTRAS_AREAS_SOURCE_SECTORS
  // porque la comparten los demás reportes.
  const OTRAS_AREAS = 'OTRAS AREAS';
  const SIN_SECTOR = 'SIN SECTOR';
  const TETRA_OTRAS_AREAS_EXTRA = ['BOM', 'COM', 'DC', 'FC', 'GM', 'GSEGC', 'SGOSC', 'SIN', 'SSF', 'TR'];
  // Sectores unidos: 3 con 4, y 9A con 9B. Cada par suma en una sola tabla del
  // detalle y una sola fila del consolidado, bajo la etiqueta combinada.
  const TETRA_MERGED_SECTORS: Record<string, string[]> = {
    '3-4': ['3', '4'],
    // En DATA y en los registros el sector 9 viene como '9': también suma aquí.
    '9A-9B': ['9A', '9B', '9']
  };
  const allowedSectorsFor = (sector: string): string[] => {
    if (sector === OTRAS_AREAS) {
      return [...sourceSectorsFor(OTRAS_AREAS), ...TETRA_OTRAS_AREAS_EXTRA].map(x => normalize(x));
    }
    const merged = TETRA_MERGED_SECTORS[normalize(sector)];
    if (merged) return merged.map(x => normalize(x));
    return [normalize(sector)];
  };

  // Orden de sectores: la lista fija primero (con 3-4 y 9A-9B ya unidos),
  // luego los extras de los registros.
  // Un registro sin sector no se descarta: cae en un bucket final para que la
  // radio no desaparezca del reporte.
  const covered = new Set<string>([
    ...TETRA_SECTOR_ORDER,
    ...allowedSectorsFor(OTRAS_AREAS)
  ]);
  // Los alias de los grupos unidos (ej. '9') tampoco generan tabla propia.
  Object.keys(TETRA_MERGED_SECTORS).forEach(k => {
    TETRA_MERGED_SECTORS[k].forEach(v => covered.add(normalize(v)));
  });
  // Sectores con efectivo en DATA aunque el turno no haya registrado radios de
  // ellos: igual aparecen en el consolidado con su EFECTIVO (ASIGNADO en blanco).
  const fuenteSectoresData = radioDataRows.length > 0 ? radioDataRows : mobileData;
  const dataSectors = new Set<string>();
  fuenteSectoresData.forEach((m: any) => {
    const s = m.stRd ? canonTetraSector(m.stRd) : '';
    if (s) dataSectors.add(s);
  });
  const extras = Array.from(new Set([
    ...radioUnits.map(u => sectorOfUnit(u)),
    ...Array.from(dataSectors)
  ]))
    .map(s => s || SIN_SECTOR)
    .filter(s => !covered.has(s))
    .sort();
  // La lista fija muestra 3-4 en lugar de 3 y 4 por separado, y 9A-9B en lugar
  // de 9A y 9B: los individuales ya quedan cubiertos por el grupo combinado.
  const baseOrder = TETRA_SECTOR_ORDER
    .map(s => (s === '3' ? '3-4' : s === '9A' ? '9A-9B' : s))
    .filter((s, i, a) => s !== '4' && s !== '9B' && a.indexOf(s) === i);
  const sectorOrder = [...baseOrder, ...extras];

  const unitsBySector = (sector: string) => {
    const allowed = allowedSectorsFor(sector);
    const bucket = sector === SIN_SECTOR ? '' : sector;
    return radioUnits
      .filter(u => (bucket ? allowed.includes(sectorOfUnit(u)) : sectorOfUnit(u) === ''))
      .sort((a, b) => {
        const byPto = normalize(a.id).localeCompare(normalize(b.id), undefined, { numeric: true });
        return byPto !== 0 ? byPto : normalize(a.radio).localeCompare(normalize(b.radio), undefined, { numeric: true });
      });
  };

  // --- HEADER (se reutiliza en la hoja del consolidado) ---
  const drawHeader = () => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text('REPORTE DE RADIOS TETRAS', pageWidth / 2, 15, { align: 'center' });

    doc.setLineWidth(0.7);
    doc.rect(margin + 20, 20, pageWidth - (margin * 2) - 40, 15);
    doc.setFontSize(22);
    doc.text(`TURNO ${shift.toUpperCase()}`, pageWidth / 2, 31, { align: 'center' });

    doc.setFontSize(12);
    doc.setFont('helvetica', 'normal');
    doc.text(formatLongDate(date).toUpperCase(), pageWidth / 2, 42, { align: 'center' });
  };
  drawHeader();

  let y = 50;

  // --- DETALLE: una tabla por sector ---
  const sectorsWithRows = sectorOrder.filter(s => unitsBySector(s).length > 0);

  if (sectorsWithRows.length === 0) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.text('NO SE REGISTRARON RADIOS EN EL TURNO', pageWidth / 2, y + 5, { align: 'center' });
    y += 12;
  }

  sectorsWithRows.forEach(sector => {
    const sectorUnits = unitsBySector(sector);
    const etiqueta = labelOfSector(sector);
    const body = sectorUnits.map((u, i) => [
      String(i + 1),
      String(u.radio ?? '').trim().toUpperCase(),
      etiqueta,
      normalize(u.id) || '--',
      normalize(u.personnel1) || '--'
    ]);

    (doc as any).autoTable({
      startY: y,
      head: [[
        { content: `RADIOS TETRAS - SECTOR ${etiqueta} (${sectorUnits.length})`, colSpan: 5, styles: { halign: 'center', fillColor: [38, 70, 83], textColor: [255, 255, 255], fontSize: 9 } }
      ], [
        'N°', 'RADIO', 'SECTOR', 'PTO', 'NOMBRE'
      ]],
      body,
      theme: 'grid',
      styles: { fontSize: 8, halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1 },
      headStyles: { fillColor: [42, 157, 143], textColor: [255, 255, 255], fontSize: 8 },
      columnStyles: {
        0: { cellWidth: 12 },
        1: { cellWidth: 30 },
        2: { cellWidth: 30 },
        3: { cellWidth: 28 },
        4: { cellWidth: 'auto', halign: 'left' }
      },
      margin: { left: margin, right: margin }
    });

    y = (doc as any).lastAutoTable.finalY + 6;
  });

  // --- CONSOLIDADO: EFECTIVO / ASIGNADO / SIN ASIGNAR por sector ---
  // Va siempre en hoja separada, con su propia cabecera.
  // EFECTIVO: filas de la hoja DATA cuyo ST_RD coincide con el sector.
  // ASIGNADO: radios registradas en el turno (las filas del detalle de arriba).
  // SIN ASIGNAR: el resto del efectivo que no se registró en el turno.
  // Las radios sin sector no se suman al consolidado: no se pueden cotejar contra
  // un sector de DATA. Aparecen solo en el detalle y se indican al pie de la tabla.
  (doc as any).addPage();
  drawHeader();
  y = 50;

  const sinSectorCount = unitsBySector(SIN_SECTOR).length;

  // EFECTIVO: filas de la hoja DATA donde ST_RD es igual al sector.
  // Cuenta filas, no códigos: una radio repetida en varias filas del mismo
  // sector suma una por fila, igual como se cuenta en la hoja DATA.
  const efectivoDe = (sector: string): number => {
    const allowed = allowedSectorsFor(sector);
    const fuente = radioDataRows.length > 0 ? radioDataRows : mobileData;
    let total = 0;
    fuente.forEach((m: any) => {
      const stRdSector = m.stRd ? canonTetraSector(m.stRd) : '';
      if (!stRdSector) return;
      if (!allowed.includes(stRdSector)) return;
      // radioRows ya solo trae filas con radio informada; en mobileData se exige aquí.
      if (!normalize(m.radio)) return;
      total++;
    });
    return total;
  };

  const summarySectors = sectorOrder.filter(s => {
    if (s === SIN_SECTOR) return false;
    const hasEfectivo = efectivoDe(s) > 0;
    return hasEfectivo || unitsBySector(s).length > 0;
  });
  // OTRAS AREAS cierra la tabla del consolidado, después del resto de sectores.
  summarySectors.sort((a, b) => (a === OTRAS_AREAS ? 1 : 0) - (b === OTRAS_AREAS ? 1 : 0));

  const summaryRows = summarySectors.map(s => {
    const efectivo = efectivoDe(s);
    // LOGISTICA, C4 y OTRAS AREAS solo muestran el EFECTIVO sumado: en ASIGNADO y
    // SIN ASIGNAR llevan '--' en lugar del detalle por sector. El total de
    // ASIGNADO del consolidado no los considera (solo las filas visibles).
    const sinDetalle = s === OTRAS_AREAS || normalize(s) === 'LOG' || normalize(s) === 'C4';
    const asignado = sinDetalle ? efectivo : unitsBySector(s).length;
    const sinAsignar = efectivo - asignado;
    return {
      sector: s,
      efectivo,
      asignado,
      sinDetalle,
      // Si el turno registró más radios que las que DATA tiene asignadas, el
      // efectivo no cuadra: se muestra 'Pendiente' en vez de un SIN ASIGNAR negativo.
      row: [
        labelOfSector(s),
        String(efectivo),
        sinDetalle ? '--' : blankZero(asignado),
        sinDetalle ? '--' : (asignado > efectivo ? PENDING : blankZero(sinAsignar))
      ]
    };
  });

  let totalEfectivo = 0, totalAsignado = 0, pendientes = 0;
  summaryRows.forEach(r => {
    totalEfectivo += r.efectivo;
    // El total de ASIGNADO solo considera las filas visibles: C4, LOGISTICA y
    // OTRAS AREAS muestran '--' y no aportan al total.
    if (!r.sinDetalle) totalAsignado += r.asignado;
    if (r.row[3] === PENDING) pendientes++;
  });

  const summaryBody = summaryRows.map(r => r.row);
  if (summaryRows.length > 0) {
    summaryBody.push([
      'TOTALES',
      String(totalEfectivo),
      blankZero(totalAsignado),
      pendientes > 0 ? PENDING : blankZero(totalEfectivo - totalAsignado)
    ]);
  }

  // Tabla centrada: 40 + 30 + 30 + 30 = 130 mm, márgenes iguales a cada lado.
  const summaryWidth = 130;
  const summaryMargin = (pageWidth - summaryWidth) / 2;
  (doc as any).autoTable({
    startY: y,
    head: [[
      { content: 'CONSOLIDADO DE RADIOS POR SECTOR', colSpan: 4, styles: { halign: 'center', fillColor: [38, 70, 83], textColor: [255, 255, 255], fontSize: 10 } }
    ], [
      'SECTORES', 'EFECTIVO', 'ASIGNADO', 'SIN ASIGNAR'
    ]],
    body: summaryBody,
    foot: sinSectorCount > 0 ? [[
      {
        content: `${sinSectorCount} radio(s) sin sector no se incluyen en el consolidado.`,
        colSpan: 4,
        styles: { halign: 'left', fontSize: 6.5, fontStyle: 'normal', textColor: [100, 116, 139] }
      }
    ]] : [],
    theme: 'grid',
    styles: { fontSize: 8, fontStyle: 'bold', halign: 'center', textColor: [0, 0, 0], lineWidth: 0.1 },
    headStyles: { fillColor: [42, 157, 143], textColor: [255, 255, 255], fontSize: 8 },
    footStyles: { fontSize: 6.5, fontStyle: 'normal', textColor: [100, 116, 139] },
    columnStyles: {
      0: { cellWidth: 40, fillColor: [240, 240, 240] },
      1: { cellWidth: 30 },
      2: { cellWidth: 30 },
      3: { cellWidth: 30 }
    },
    didParseCell: (data: any) => {
      if (data.section !== 'body' || !summaryRows.length) return;
      const isTotalRow = data.row.index === summaryRows.length;
      // EFECTIVO en verde, ASIGNADO en azul, SIN ASIGNAR en amarillo (patrón del resto de reportes)
      if (!isTotalRow && data.column.index === 1) data.cell.styles.fillColor = [144, 238, 144];
      if (!isTotalRow && data.column.index === 2) data.cell.styles.fillColor = [189, 215, 238];
      if (!isTotalRow && data.column.index === 3) data.cell.styles.fillColor = [255, 255, 224];
      if (isTotalRow) {
        data.cell.styles.fillColor = [38, 70, 83];
        data.cell.styles.textColor = [255, 255, 255];
        if (data.column.index === 1) data.cell.styles.fillColor = [40, 167, 69];
        if (data.column.index === 2) data.cell.styles.fillColor = [21, 101, 192];
        if (data.column.index === 3) data.cell.styles.fillColor = [255, 193, 7];
      }
    },
    margin: { left: summaryMargin, right: summaryMargin }
  });

  // Pie de página estándar (SUPERVISOR CCO · OPERADOR CCO · Generado el)
  const c4Supervisor = resolveC4Supervisor(settingsMap)
    || (((Object.values(settingsMap)[0] || {}) as any).supervisor || '');
  stampReportFooter(
    doc, pageWidth, pageHeight, margin, c4Supervisor,
    resolveOperator(settingsMap, operatorName), new Date().toLocaleString()
  );

  doc.save(`REPORTE_RADIOS_TETRAS_${shift}_${date}.pdf`);
};

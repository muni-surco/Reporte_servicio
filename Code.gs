const APP_CONFIG = {
  SHEETS: {
    settings: 'SHIFT_SETTINGS',
    unitData: 'UNIT_DATA',
    referenceData: 'DATA',
    retenLog: 'RETEN_LOG',
    auditLog: 'AUDIT_LOG',
  },
  EXTERNAL_PERSONNEL_SPREADSHEET_ID: '15Dd7IPUmG-HxK9S0QZefNov0sOVhaHgFSPrBC4WXROQ',
  MOBILE_DATA_SPREADSHEET_ID: '11j6Ipd3J6HjUnG91RCliCbjrgzJWhzUwktCgfnAESKU',
  VEHICLE_RQ_SPREADSHEET_ID: '1ZdHMyeGTrz6ylAhP3J-h3coTmN0w6w_KrDOFQo-T75k',
  WANTED_SPREADSHEET_ID: '1EWiRDCUbHEFuEPqG-z1AFhCWlY8aL1AaHKTKKohbs0o',
  FUEL_SPREADSHEET_ID: '1AxxSBf_KdCHjtGPxWmb10QMPAoAvpXGaAVI6d_-zcHM',
  WANTED_DRIVE_FOLDER_ID: '1faER1P0Pq7DaDmmeanw34WO6HPHa4L_d',
};

const SHIFT_HOURS = {
  MAÑANA: { start: 6.5, end: 14.5 },
  TARDE:  { start: 14.5, end: 22.5 },
  NOCHE:  { start: 22.5, end: 6.5 },
};

function cellToStr(val, tz) {
  if (val instanceof Date) {
    return tz ? Utilities.formatDate(val, tz, 'yyyy-MM-dd HH:mm') : String(val);
  }
  return String(val || '');
}

function getExternalPersonnelSpreadsheet() {
  return SpreadsheetApp.openById(APP_CONFIG.EXTERNAL_PERSONNEL_SPREADSHEET_ID);
}

function normalizeSectorValue(value) {
  return String(value || '').trim().toUpperCase();
}

function toStorageSector(value) {
  const normalized = normalizeSectorValue(value);
  if (!normalized) return '';
  if (normalized === 'RESCATE' || normalized === 'GIR') return normalized;
  // Handle cases like "SECTOR 1A" -> "1A"
  const cleaned = normalized.replace(/^SECTOR\s+/, '');
  // OTRAS AREAS uses underscore in storage to avoid spaces in RTDB keys
  if (cleaned === 'OTRAS AREAS') return 'OTRAS_AREAS';
  return cleaned;
}

function getUnitType(id, typeFromSheet, sector) {
  if (typeFromSheet) {
    const t = String(typeFromSheet).toUpperCase().trim();
    if (t.includes('MOTO')) return 'MOTO';
    if (t.includes('SERENO')) return 'SERENO';
    if (t.includes('CHOFER') || t.includes('MOVIL') || t.includes('VEHICULO')) return 'CHOFER';
  }

  // Si el sector es C4 o COVV, por defecto son SERENOS
  const s = toStorageSector(sector);
  if (s === 'C4' || s === 'COVV') return 'SERENO';

  const upperId = String(id || '').toUpperCase();
  if (upperId.startsWith('H') || upperId.startsWith('A-G')) return 'MOTO';
  // La lógica de prefijo 'S' ha sido eliminada por solicitud del usuario
  return 'CHOFER';
}

function pickRadioValue(tetraVal, radioVal) {
  const t = String(tetraVal || '').trim();
  const r = String(radioVal || '').trim();
  // '--' es el placeholder de radio no informada: si una columna lo trae, se
  // usa la otra. Sin esto, una fila con TETRA='--' y RADIO='21380' quedaba
  // registrada como '--' y el código verdadero nunca entraba al mapa.
  if (t && t !== '--') return t;
  if (r && r !== '--') return r;
  return t || r;
}

function toDisplaySector(value) {
  const stored = toStorageSector(value);
  // OTRAS_AREAS is stored with underscore; display uses space
  if (stored === 'OTRAS_AREAS') return 'OTRAS AREAS';
  return stored;
}

// Virtual sectors have a storage key that never existed in the legacy UNIT_DATA
// sheet (defaults come from the DATA sheet / RTDB). For them, the full-sheet
// fallback is guaranteed to find nothing, so it must be skipped to avoid slow scans.
function _isVirtualSector(storageSector) {
  return storageSector === 'OTRAS_AREAS';
}

// CacheService values are limited to 100KB. Full-shift payloads can exceed it,
// so cache writes must never throw (a throw would fail the whole backend call).
function _cachePutSafe(cache, key, value, ttlSeconds) {
  try {
    cache.put(key, value, ttlSeconds);
  } catch (e) {
    console.warn('[_cachePutSafe] skip cache for ' + key + ': ' + e);
  }
}

/**
 * CacheService limita cada clave a ~100 KB. Estos helpers guardan valores
 * grandes (p. ej. calendario mensual) partidos en varios trozos.
 */
function _cachePutLarge(cache, key, value, ttlSeconds) {
  try {
    const raw = String(value);
    const MAX = 90000;
    if (raw.length <= MAX) {
      cache.put(key, raw, ttlSeconds);
      cache.remove(key + '_META');
      return true;
    }
    const chunks = [];
    for (let i = 0; i < raw.length; i += MAX) chunks.push(raw.substring(i, i + MAX));
    if (chunks.length > 20) {
      console.warn('[_cachePutLarge] valor demasiado grande para cache: ' + key + ' (' + raw.length + ' chars)');
      return false;
    }
    for (let i = 0; i < chunks.length; i++) cache.put(key + '_C' + i, chunks[i], ttlSeconds);
    cache.put(key + '_META', JSON.stringify({ n: chunks.length }), ttlSeconds);
    return true;
  } catch (e) {
    console.warn('[_cachePutLarge] skip cache for ' + key + ': ' + e);
    return false;
  }
}

function _cacheGetLarge(cache, key) {
  try {
    const meta = cache.get(key + '_META');
    if (meta) {
      const n = Number(JSON.parse(meta).n) || 0;
      let out = '';
      for (let i = 0; i < n; i++) {
        const part = cache.get(key + '_C' + i);
        if (part === null) return null;
        out += part;
      }
      return out;
    }
    return cache.get(key);
  } catch (e) {
    return null;
  }
}

function _cacheRemoveLarge(cache, key) {
  try {
    const meta = cache.get(key + '_META');
    if (meta) {
      const n = Number(JSON.parse(meta).n) || 0;
      for (let i = 0; i < n; i++) cache.remove(key + '_C' + i);
      cache.remove(key + '_META');
    }
    cache.remove(key);
  } catch (e) { /* ignore */ }
}

/**
 * Parchea un snapshot UNITS_* cacheado sin borrarlo: aplica `mutator(units)`
 * y vuelve a guardarlo con el nuevo updatedAt. Así, tras un guardado, el
 * siguiente lector no tiene que re-descargar el turno/sector completo desde
 * RTDB solo porque cambió 1 unidad.
 *
 * Seguridad: el read-modify-write va bajo LockService (salvo que el caller ya
 * tenga el lock, skipLock=true) para que dos guardados concurrentes no se
 * pisen y el snapshot avance a un updatedAt que no refleja su contenido.
 * Devuelve false si no había snapshot utilizable (el caller debe borrar la
 * caché como fallback, comportamiento anterior).
 */
function _mutateUnitsCache(cache, key, updatedAt, ttlSeconds, mutator, skipLock) {
  var lock = null;
  try {
    if (!skipLock) {
      lock = LockService.getScriptLock();
      if (!lock.tryLock(3000)) return false;
    }
    try {
      var raw = _cacheGetLarge(cache, key);
      if (!raw) return false;
      var entry = JSON.parse(raw);
      if (!entry || Array.isArray(entry) || entry.updatedAt == null) return false;
      var units = Array.isArray(entry.units) ? entry.units : [];
      if (mutator(units) === false) return false;
      return _cachePutLarge(cache, key, JSON.stringify({ units: units, updatedAt: updatedAt }), ttlSeconds);
    } finally {
      if (lock) { try { lock.releaseLock(); } catch (eRel) { /* ignore */ } }
    }
  } catch (e) {
    try { console.warn('[_mutateUnitsCache] skip ' + key + ': ' + e); } catch (e2) { /* ignore */ }
    return false;
  }
}

function _patchUnitsCache(cache, key, unit, updatedAt, ttlSeconds, skipLock) {
  return _mutateUnitsCache(cache, key, updatedAt, ttlSeconds, function (units) {
    var uid = String((unit && unit.unit_id) || '');
    if (!uid) return false;
    for (var i = 0; i < units.length; i++) {
      if (String(units[i].unit_id || '') === uid) { units[i] = unit; return true; }
    }
    units.push(unit);
    return true;
  }, skipLock);
}

/**
 * INITIAL SETUP: Creates the database structure for historical persistence.
 * Run this function once from the GAS editor.
 */
function initialSetup() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  
  // 1. Setup SHIFT_SETTINGS (Operator, Supervisor per Shift/Date)
  let settingsSheet = ss.getSheetByName(APP_CONFIG.SHEETS.settings);
  if (!settingsSheet) {
    settingsSheet = ss.insertSheet(APP_CONFIG.SHEETS.settings);
  }
  settingsSheet.clear();
  const settingsHeaders = ['FECHA', 'TURNO', 'SECTOR', 'OPERADOR', 'SUPERVISOR', 'PERMANENCIA', 'SUP_TASER', 'SUP_BODYCAM', 'SUP_COD_TASER', 'SUP_COD_BODYCAM', 'PERM_TASER', 'PERM_BODYCAM', 'PERM_COD_TASER', 'PERM_COD_BODYCAM', 'SUP_ESTADO', 'SUP_RADIO', 'SUP_ENCARGADO', 'PERM_ESTADO', 'PERM_RADIO', 'PERM_ENCARGADO', 'SUP_MOTIVO', 'PERM_MOTIVO'];
  settingsSheet.getRange(1, 1, 1, settingsHeaders.length)
               .setValues([settingsHeaders])
               .setFontWeight('bold')
               .setBackground('#d9ead3');
  settingsSheet.setFrozenRows(1);

  // 2. Setup UNIT_DATA (The actual unit records per Shift/Date)
  let dataSheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData);
  if (!dataSheet) {
    dataSheet = ss.insertSheet(APP_CONFIG.SHEETS.unitData);
  }
  dataSheet.clear();
  const dataHeaders = [
    'FECHA', 'TURNO', 'SECTOR', 'ID', 'TIPO', 'MODELO', 'PERSONAL_1', 'PERSONAL_2', 
    'PLACA', 'INDICATIVO', 'RADIO', 'ESTADO', 'MOTIVO', 
    'KM_INICIO', 'KM_FIN', 'TOTAL_KM', 'KM_RECARGA', 'HORARIO', 'COMBUSTIBLE', 'GASTO', 'PARTES', 'CUADRANTE', 'MECANICA_OBS', 'UNIT_ID',
    'LUGAR_ESTADO', 'MOTIVO_ESTADO', 'AUDIT_LOG',
    'TASER', 'BODYCAM', 'CODIGO_BODYCAM', 'OBS_BODYCAM', 'CODIGO_TASER', 'COMBUSTIBLE_2', 'GASTO_2'
  ];
  dataSheet.getRange(1, 1, 1, dataHeaders.length)
           .setValues([dataHeaders])
           .setFontWeight('bold')
           .setBackground('#cfe2f3');
  dataSheet.setFrozenRows(1);

  // 3. Setup RETEN_LOG
  setupRetenLogSheet(ss);

  // 4. Setup AUDIT_LOG: se crea si no existe, pero NUNCA se limpia.
  setupAuditLogSheet(ss);

  SpreadsheetApp.getUi().alert(
    `Estructura de base de datos creada exitosamente. Las hojas ${APP_CONFIG.SHEETS.settings}, ${APP_CONFIG.SHEETS.unitData}, ${APP_CONFIG.SHEETS.retenLog} y ${APP_CONFIG.SHEETS.auditLog} están listas.`
  );
}

/**
 * Hoja de auditoria: un registro por alta/edicion de unidad y por cambio de
 * disponibilidad. Es append-only; initialSetup() la crea pero no borra filas.
 */
function setupAuditLogSheet(ss) {
  const spreadsheet = ss || SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  let sheet = spreadsheet.getSheetByName(APP_CONFIG.SHEETS.auditLog);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(APP_CONFIG.SHEETS.auditLog);
    const headers = ['FECHA_HORA', 'ACCION', 'USUARIO', 'NOMBRE', 'FECHA', 'TURNO', 'SECTOR', 'ENTIDAD', 'DETALLE'];
    sheet.getRange(1, 1, 1, headers.length)
         .setValues([headers])
         .setFontWeight('bold')
         .setBackground('#f3cccc');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function _auditActor(actor) {
  if (actor && typeof actor === 'object') {
    return {
      user: String(actor.user || '').trim(),
      nombre: String(actor.nombre || '').trim()
    };
  }
  return { user: String(actor || '').trim(), nombre: '' };
}

/**
 * Agrega un evento a AUDIT_LOG. Un fallo aqui nunca debe impedir el guardado.
 */
function _appendAuditLog(entry) {
  try {
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    let sheet = ss.getSheetByName(APP_CONFIG.SHEETS.auditLog);
    if (!sheet) sheet = setupAuditLogSheet(ss);
    const actor = _auditActor(entry && entry.actor);
    const timestamp = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm:ss');
    sheet.appendRow([
      timestamp,
      String((entry && entry.action) || ''),
      actor.user,
      actor.nombre,
      String((entry && entry.date) || ''),
      String((entry && entry.shift) || ''),
      String((entry && entry.sector) || ''),
      String((entry && entry.entity) || ''),
      String((entry && entry.detail) || '')
    ]);
    return true;
  } catch (e) {
    console.error('[AUDIT_LOG] No se pudo registrar el evento:', e && e.message ? e.message : e);
    return false;
  }
}

/**
 * Endpoint publico llamado por el cliente DESPUES de guardar. Se ejecuta en
 * paralelo: el guardado de la unidad no espera a esta escritura en Sheets.
 */
function appendAuditLog(entry) {
  return _appendAuditLog(entry);
}

/**
 * Setup RETEN_LOG sheet
 */
function setupRetenLogSheet(ss) {
  let retenSheet = ss.getSheetByName(APP_CONFIG.SHEETS.retenLog);
  if (!retenSheet) {
    retenSheet = ss.insertSheet(APP_CONFIG.SHEETS.retenLog);
  }
  retenSheet.clear();
  const retenHeaders = ['FECHA', 'TURNO', 'UNIDAD_RETEN', 'PLACA_RETEN', 'UNIDAD_REEMPLAZADA', 'PLACA', 'MOTIVO', 'HORA'];
  retenSheet.getRange(1, 1, 1, retenHeaders.length)
            .setValues([retenHeaders])
            .setFontWeight('bold')
            .setBackground('#fff2cc');
  retenSheet.setFrozenRows(1);
}

/**
 * Fetches all units and settings for a specific date, shift and sector.
 * Optimized to read only necessary columns for better performance.
 */
/**
 * Try reading settings from Firebase. Falls back to sheet for legacy data.
 */
function _loadSettings(dateStr, shift, sector, timeZone) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'SETTINGS_' + dateStr + '_' + shift;
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      const allSectorSettings = parsed.allSettings;
      const sectorDisplay = toDisplaySector(sector || '1A');
      const shiftSettings = allSectorSettings[sectorDisplay] || { turno: shift, operador: '', supervisor: '', supervisorRol: 'SUPERVISOR', nombrePuesto: sectorDisplay, permanencia: '', supervisorTaser: '', supervisorBodycam: '', supervisorCodigoTaser: '', supervisorCodigoBodycam: '', supervisorEstado: '', supervisorRadio: '', supervisorEncargado: '', permanenciaTaser: '', permanenciaBodycam: '', permanenciaCodigoTaser: '', permanenciaCodigoBodycam: '', permanenciaEstado: '', permanenciaRadio: '', permanenciaEncargado: '', supervisorMotivo: '', permanenciaMotivo: '' };
      return { settings: shiftSettings, allSettings: allSectorSettings, from: 'cache' };
    } catch (e) { /* invalid cache, fall through */ }
  }

  let shiftSettings = { turno: shift, operador: '', supervisor: '', supervisorRol: 'SUPERVISOR', nombrePuesto: toDisplaySector(sector || '1A'), permanencia: '', supervisorTaser: '', supervisorBodycam: '', supervisorCodigoTaser: '', supervisorCodigoBodycam: '', supervisorEstado: '', supervisorRadio: '', supervisorEncargado: '', permanenciaTaser: '', permanenciaBodycam: '', permanenciaCodigoTaser: '', permanenciaCodigoBodycam: '', permanenciaEstado: '', permanenciaRadio: '', permanenciaEncargado: '', supervisorMotivo: '', permanenciaMotivo: '' };
  const allSectorSettings = {};
  // TTL largo para fechas pasadas (inmutables), corto para la fecha actual.
  let _settingsTtl = 300;
  try {
    const _tz = timeZone || Session.getScriptTimeZone();
    const _today = Utilities.formatDate(new Date(), _tz, 'yyyy-MM-dd');
    if (String(dateStr || '') < _today) _settingsTtl = 21600;
  } catch (e) { /* keep default */ }

  try {
    const rtdbData = rtdbGet('shifts/' + dateStr + '_' + shift);
    if (rtdbData) {
      const fbSettings = Object.entries(rtdbData).map(([sectorKey, val]) => ({ sector: sectorKey, ...val }));
      fbSettings.forEach(s => {
        const sectorName = toDisplaySector(s.sector);
        if (sectorName) {
          allSectorSettings[sectorName] = { turno: s.shift || shift, operador: String(s.operador || ''), supervisor: String(s.supervisor || ''), supervisorRol: String(s.supervisorRol || 'SUPERVISOR'), nombrePuesto: sectorName, permanencia: String(s.permanencia || ''), supervisorTaser: String(s.supervisorTaser || ''), supervisorBodycam: String(s.supervisorBodycam || ''), supervisorCodigoTaser: String(s.supervisorCodigoTaser || ''), supervisorCodigoBodycam: String(s.supervisorCodigoBodycam || ''), supervisorEstado: String(s.supervisorEstado || ''), supervisorRadio: String(s.supervisorRadio || ''), supervisorEncargado: String(s.supervisorEncargado || ''), supervisorMotivo: String(s.supervisorMotivo || ''), permanenciaTaser: String(s.permanenciaTaser || ''), permanenciaBodycam: String(s.permanenciaBodycam || ''), permanenciaCodigoTaser: String(s.permanenciaCodigoTaser || ''), permanenciaCodigoBodycam: String(s.permanenciaCodigoBodycam || ''), permanenciaEstado: String(s.permanenciaEstado || ''), permanenciaRadio: String(s.permanenciaRadio || ''), permanenciaEncargado: String(s.permanenciaEncargado || ''), permanenciaMotivo: String(s.permanenciaMotivo || '') };
        }
        if (toStorageSector(sectorName) === toStorageSector(sector)) {
          shiftSettings = { turno: s.shift || shift, operador: String(s.operador || ''), supervisor: String(s.supervisor || ''), supervisorRol: String(s.supervisorRol || 'SUPERVISOR'), nombrePuesto: sectorName, permanencia: String(s.permanencia || ''), supervisorTaser: String(s.supervisorTaser || ''), supervisorBodycam: String(s.supervisorBodycam || ''), supervisorCodigoTaser: String(s.supervisorCodigoTaser || ''), supervisorCodigoBodycam: String(s.supervisorCodigoBodycam || ''), supervisorEstado: String(s.supervisorEstado || ''), supervisorRadio: String(s.supervisorRadio || ''), supervisorEncargado: String(s.supervisorEncargado || ''), supervisorMotivo: String(s.supervisorMotivo || ''), permanenciaTaser: String(s.permanenciaTaser || ''), permanenciaBodycam: String(s.permanenciaBodycam || ''), permanenciaCodigoTaser: String(s.permanenciaCodigoTaser || ''), permanenciaCodigoBodycam: String(s.permanenciaCodigoBodycam || ''), permanenciaEstado: String(s.permanenciaEstado || ''), permanenciaRadio: String(s.permanenciaRadio || ''), permanenciaEncargado: String(s.permanenciaEncargado || ''), permanenciaMotivo: String(s.permanenciaMotivo || '') };
        }
      });
      cache.put(cacheKey, JSON.stringify({ allSettings: allSectorSettings }), _settingsTtl);
      return { settings: shiftSettings, allSettings: allSectorSettings, from: 'rtdb' };
    }
  } catch (e) { /* fallback */ }

  // Fallback: legacy sheet
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const settingsSheet = ss.getSheetByName(APP_CONFIG.SHEETS.settings);
  if (settingsSheet) {
    const sLastRow = settingsSheet.getLastRow();
    const settingsRows = sLastRow > 1 ? settingsSheet.getRange(2, 1, sLastRow - 1, 22).getValues() : [];
    for (let i = 0; i < settingsRows.length; i++) {
      const row = settingsRows[i];
      if (!row[0]) continue;
      try {
        const rowDateStr = Utilities.formatDate(new Date(row[0]), timeZone, 'yyyy-MM-dd');
        if (rowDateStr !== dateStr || String(row[1]) !== shift) continue;
      } catch (e) { continue; }
      const sectorName = toDisplaySector(row[2]);
      if (sectorName) {
        allSectorSettings[sectorName] = { turno: String(row[1] || ''), operador: String(row[3] || ''), supervisor: String(row[4] || ''), supervisorRol: 'SUPERVISOR', nombrePuesto: sectorName, permanencia: String(row[5] || ''), supervisorTaser: String(row[6] || ''), supervisorBodycam: String(row[7] || ''), supervisorCodigoTaser: String(row[8] || ''), supervisorCodigoBodycam: String(row[9] || ''), supervisorEstado: String(row[14] || ''), supervisorRadio: String(row[15] || ''), supervisorEncargado: String(row[16] || ''), supervisorMotivo: String(row[20] || ''), permanenciaTaser: String(row[10] || ''), permanenciaBodycam: String(row[11] || ''), permanenciaCodigoTaser: String(row[12] || ''), permanenciaCodigoBodycam: String(row[13] || ''), permanenciaEstado: String(row[17] || ''), permanenciaRadio: String(row[18] || ''), permanenciaEncargado: String(row[19] || ''), permanenciaMotivo: String(row[21] || '') };
      }
      if (toStorageSector(sectorName) === toStorageSector(sector)) {
        shiftSettings = { turno: String(row[1] || ''), operador: String(row[3] || ''), supervisor: String(row[4] || ''), supervisorRol: 'SUPERVISOR', nombrePuesto: sectorName, permanencia: String(row[5] || ''), supervisorTaser: String(row[6] || ''), supervisorBodycam: String(row[7] || ''), supervisorCodigoTaser: String(row[8] || ''), supervisorCodigoBodycam: String(row[9] || ''), supervisorEstado: String(row[14] || ''), supervisorRadio: String(row[15] || ''), supervisorEncargado: String(row[16] || ''), supervisorMotivo: String(row[20] || ''), permanenciaTaser: String(row[10] || ''), permanenciaBodycam: String(row[11] || ''), permanenciaCodigoTaser: String(row[12] || ''), permanenciaCodigoBodycam: String(row[13] || ''), permanenciaEstado: String(row[17] || ''), permanenciaRadio: String(row[18] || ''), permanenciaEncargado: String(row[19] || ''), permanenciaMotivo: String(row[21] || '') };
      }
    }
  }
  cache.put(cacheKey, JSON.stringify({ allSettings: allSectorSettings }), _settingsTtl);
  return { settings: shiftSettings, allSettings: allSectorSettings, from: 'sheet' };
}

/**
 * Convert a Firestore unit doc (or sheet row) to the frontend UnitData format.
 */
function _toUnitData(obj) {
  return {
    id: String(obj.id || ''),
    unit_id: String(obj.unit_id || ''),
    sector: toDisplaySector(obj.sector || ''),
    type: String(obj.type || ''),
    model: String(obj.model || ''),
    personnel1: String(obj.personnel1 || ''),
    personnel2: String(obj.personnel2 || ''),
    plate: String(obj.plate || ''),
    indicative: String(obj.indicative || ''),
    radio: String(obj.radio || ''),
    status: String(obj.status || ''),
    // Ausencia del campo = disponible, para no alterar registros existentes.
    disponible: String(obj.disponible).toLowerCase() !== 'false',
    disponiblePor: String(obj.disponiblePor || ''),
    reason: String(obj.reason || ''),
    kmStart: String(obj.kmStart || '0'),
    kmEnd: String(obj.kmEnd || '0'),
    totalKm: String(obj.totalKm || '0'),
    kmRecarga: String(obj.kmRecarga || '0'),
    hours: String(obj.hours || ''),
    fuel: String(obj.fuel || '-- / --'),
    expense: String(obj.expense || 'S/ 0.00'),
    fuel2: String(obj.fuel2 || obj.combustible2 || obj.COMBUSTIBLE_2 || ''),
    expense2: String(obj.expense2 || obj.gasto2 || obj.GASTO_2 || ''),
    quadrant: String(obj.quadrant || ''),
    mechanics: String(obj.mechanics || ''),
    lugarEstado: String(obj.lugarEstado || ''),
    motivoEstado: String(obj.motivoEstado || ''),
    taser: String(obj.taser || ''),
    bodycam: String(obj.bodycam || ''),
    codigoBodycam: String(obj.codigoBodycam || ''),
    obsBodycam: String(obj.obsBodycam || ''),
    codigoTaser: String(obj.codigoTaser || '')
  };
}

function getShiftData(dateStr, shift, sector, lastShiftTimestamp) {
  try {
    console.log('[getShiftData] START — dateStr=' + dateStr + ' shift=' + shift);
    
    // 0. Conditional Check — se lee solo la hoja updatedAt (~30 B) y no el nodo
    // meta completo: `modified_units` crece con cada unidad modificada y llegó a
    // pesar ~36 KB, que se descargaban en cada carga solo para comparar un
    // timestamp.
    let metaUpdatedAt = null;
    try {
      metaUpdatedAt = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/updatedAt');
    } catch (e) { metaUpdatedAt = null; }
    if (lastShiftTimestamp && metaUpdatedAt && metaUpdatedAt === lastShiftTimestamp) {
      _fbLogUsage();
      return { noChanges: true };
    }

    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const timeZone = ss.getSpreadsheetTimeZone();
    const todayStr = Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd');
    const isPastDate = String(dateStr || '') < todayStr;
    // Fechas pasadas son inmutables: cache largo. Fecha actual: 1 h. El snapshot
    // guarda el updatedAt del turno y solo se sirve si coincide con el meta, así
    // que un TTL más largo no muestra datos viejos: evita redescargar los ~360 KB
    // del turno en cada apertura de la app.
    const unitsTtl = isPastDate ? 21600 : 3600;

    // 1. Settings
    const settingsResult = _loadSettings(dateStr, shift, sector, timeZone);
    const shiftSettings = settingsResult.settings;
    const allSectorSettings = settingsResult.allSettings;

    // 2. Units — try cache first.
    // El snapshot cacheado guarda el updatedAt del turno al que corresponde: si
    // coincide con el meta actual se responde desde cache aunque el cliente
    // mande su propio timestamp. Antes la cache solo se usaba en la primera
    // carga de cada cliente, asi que cada sondeo bajaba el turno completo.
    const cache = CacheService.getScriptCache();
    const cacheKey = 'UNITS_' + dateStr + '_' + shift;
    const cached = _cacheGetLarge(cache, cacheKey);
    if (cached) {
      try {
        const entry = JSON.parse(cached);
        const cachedUnits = Array.isArray(entry) ? entry : (entry.units || []);
        const cachedUpdatedAt = Array.isArray(entry) ? null : entry.updatedAt;
        // Si el meta no se pudo leer (cuota agotada) la cache es el mejor dato disponible.
        const snapshotFresh = !!cachedUpdatedAt && (!metaUpdatedAt || cachedUpdatedAt === metaUpdatedAt);
        // Entrada antigua (array plano) o turno sin meta: solo para la primera carga.
        const legacyUsable = !cachedUpdatedAt && !lastShiftTimestamp;
        if (snapshotFresh || legacyUsable) {
          console.log('[getShiftData] CACHE HIT — units=' + cachedUnits.length + ' fresh=' + snapshotFresh);
          _fbLogUsage();
          return { settings: shiftSettings, allSectorSettings: allSectorSettings, units: cachedUnits, updatedAt: cachedUpdatedAt || metaUpdatedAt || null };
        }
        // Delta desde snapshot: el meta cambió pero la caché tiene una foto
        // anterior; fusionar solo las unidades modificadas (modified_units)
        // en vez de re-descargar el turno completo (~360 KB).
        if (cachedUpdatedAt && metaUpdatedAt && cachedUpdatedAt !== metaUpdatedAt) {
          var deltaShift = _tryDeltaUnits(dateStr, shift, cachedUnits, cachedUpdatedAt, null, metaUpdatedAt);
          if (deltaShift) {
            var deltaShiftUnits = deltaShift.units;
            var deltaShiftMeta = metaUpdatedAt;
            if (!isPastDate) {
              deltaShiftUnits = _inheritLockedStatuses(deltaShiftUnits, dateStr, shift, null, timeZone);
              try {
                var mAfterDelta = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/updatedAt');
                if (mAfterDelta) deltaShiftMeta = mAfterDelta;
              } catch (eMetaDelta) { /* keep previous meta */ }
            }
            _cachePutLarge(cache, cacheKey, JSON.stringify({ units: deltaShiftUnits, updatedAt: deltaShiftMeta }), unitsTtl);
            console.log('[getShiftData] DELTA OK — units=' + deltaShiftUnits.length + ' from=' + cachedUpdatedAt);
            _fbLogUsage();
            return { settings: shiftSettings, allSectorSettings: allSectorSettings, units: deltaShiftUnits, updatedAt: deltaShiftMeta };
          }
        }
      } catch (e) { /* invalid cache, fall through */ }
    }

    // 3. Units — try RTDB
    let allUnits = [];
    let fromFirebase = false;
    try {
      const rtdbData = rtdbGet('units/' + dateStr + '_' + shift);
      if (rtdbData) {
        const fbUnits = [];
        Object.values(rtdbData).forEach(val => {
          if (val && typeof val === 'object') {
            if (val.id !== undefined) {
              fbUnits.push(val);
            } else {
              Object.values(val).forEach(u => {
                if (u && typeof u === 'object') fbUnits.push(u);
              });
            }
          }
        });
        allUnits = fbUnits.map(u => _toUnitData(u));
        fromFirebase = true;
      }
    } catch (e) {
      console.error('[getShiftData] RTDB read failed, falling back to UNIT_DATA:', e.message);
      allUnits = _readUnitsFromSheets(dateStr, shift);
      fromFirebase = false;
    }

    if (!allUnits || allUnits.length === 0) {
      try {
        const sheetUnits = _readUnitsFromSheets(dateStr, shift);
        if (sheetUnits && sheetUnits.length > 0) {
          allUnits = sheetUnits;
          fromFirebase = false;
        }
      } catch (e2) { /* ignore */ }
    }

    // Fechas pasadas: datos ya consolidados, se omite herencia (ahorra lectura del turno anterior).
    if (!isPastDate) {
      allUnits = _inheritLockedStatuses(allUnits, dateStr, shift, null, timeZone);
      // La herencia pudo escribir un updatedAt nuevo: releer la hoja del meta
      // (~30 B) para que el snapshot cacheado no quede marcado como viejo y
      // la siguiente lectura no re-descargue el turno completo.
      try {
        var mAfterInherit = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/updatedAt');
        if (mAfterInherit) metaUpdatedAt = mAfterInherit;
      } catch (eMetaInherit) { /* keep the meta read at the start */ }
    }

    // NOTA: el pre-poblado del índice de radios se eliminó del path de lectura
    // para evitar consumo excesivo de cuota UrlFetch (un rtdbSet por unidad).
    // El índice se construye de forma diferida al guardar (updateUnit).

    _cachePutLarge(cache, cacheKey, JSON.stringify({ units: allUnits, updatedAt: metaUpdatedAt || null }), unitsTtl);
    console.log('[getShiftData] OK — units=' + allUnits.length + ' src=' + (fromFirebase ? 'firebase' : 'sheets'));
    _fbLogUsage();
    return { settings: shiftSettings, allSectorSettings: allSectorSettings, units: allUnits, updatedAt: metaUpdatedAt || null, auth: _authInfo() };
  } catch (err) {
    console.error('[getShiftData] ERROR', err);
    throw err;
  }
}

/**
 * Índice mensual compacto: una entrada por unidad con solo los campos que usa
 * el calendario de patrullaje. Evita bajar los 93 turnos completos del mes
 * (~37 MB) cada vez que se genera el reporte.
 */
function _monthlyIndexKey(dateStr, shift, unitId) {
  const ym = String(dateStr || '').substring(0, 7);
  const d = String(dateStr || '').substring(0, 10);
  const s = String(shift || '').trim();
  const uid = _sanitizeRtdbKey(String(unitId || '').trim());
  if (!ym || !d || !s || !uid) return '';
  return 'monthly_index/' + ym + '/' + d + '_' + s + '/' + uid;
}

function _monthlyIndexEntry(unit, sectorStorage) {
  const u = unit || {};
  return {
    id: String(u.id || ''),
    type: String(u.type || ''),
    status: String(u.status || ''),
    sector: String(toDisplaySector(sectorStorage || u.sector || ''))
  };
}

/**
 * Marca el mes del índice mensual como modificado, dentro del mismo PATCH que
 * escribe la entrada. getMonthlyShiftData puede comparar este valor con el que
 * cacheó y así invalidar su caché sin releer el mes completo (~1,4 MB).
 */
function _monthlyIndexTouch(updates, dateStr, timestamp) {
  const ym = String(dateStr || '').substring(0, 7);
  if (!updates || !ym) return;
  updates['monthly_index/' + ym + '/__meta/updatedAt'] = timestamp;
}

/**
 * Monthly patrol-calendar data: reads all units for every date_SHIFT of a whole
 * month (from the compact monthly_index, or from RTDB the first time) and
 * returns a compact structure. It also includes the fleet reference (DATA) so
 * every mobile unit can be listed even if it had no records in the month.
 * @param {string} yearMonth — 'YYYY-MM' (mes a reportar)
 * @returns {object} { yearMonth, daysInMonth, fleet, refs }
 */
function getMonthlyShiftData(yearMonth) {
  if (!/^\d{4}-\d{2}$/.test(yearMonth || '')) {
    throw new Error('Formato de mes inválido. Use YYYY-MM');
  }
  const cache = CacheService.getScriptCache();
  const cacheKey = 'MONTHLY_SHIFT_' + yearMonth;
  const cached = _cacheGetLarge(cache, cacheKey);
  let cachedEntry = null;
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      // Formato nuevo: { updatedAt, result }. Formato viejo: resultado directo.
      cachedEntry = (parsed && parsed.result && parsed.updatedAt !== undefined)
        ? parsed
        : { updatedAt: null, result: parsed, legacy: true };
    } catch (e) { /* invalid cache */ }
  }

  const indexRoot = 'monthly_index/' + yearMonth;
  // Lectura barata del meta para validar cache (evita bajar el índice completo si no cambió).
  let meta = null;
  try { meta = rtdbGet(indexRoot + '/__meta'); } catch (eMeta) { meta = null; }
  const metaUpdatedAt = meta && meta.updatedAt ? String(meta.updatedAt) : null;
  const indexReady = !!(meta && meta.complete);

  if (cachedEntry && cachedEntry.result) {
    const sameMonth = cachedEntry.updatedAt && metaUpdatedAt && cachedEntry.updatedAt === metaUpdatedAt;
    // Cache legado (sin updatedAt): solo se reutiliza si el mes ya está cerrado respecto a hoy.
    const nowYm = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
    const legacySafe = !!cachedEntry.legacy && String(yearMonth) < nowYm;
    // Si no se pudo leer meta (cuota/timeout) pero hay cache, evitar bajar el índice completo.
    const metaUnreadable = !meta && !metaUpdatedAt;
    if (sameMonth || legacySafe || metaUnreadable) {
      console.log('[getMonthlyShiftData] CACHE HIT — month=' + yearMonth + (sameMonth ? ' (fresh)' : (legacySafe ? ' (legacy)' : ' (meta unavailable)')));
      return cachedEntry.result;
    }
  }

  console.log('[getMonthlyShiftData] START — month=' + yearMonth);
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const tz = ss.getSpreadsheetTimeZone();
  const parts = yearMonth.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]); // 1-based

  const daysInMonth = new Date(y, m, 0).getDate();

  // NOCHE se guarda con la fecha de INICIO del turno (22:00), igual que el backup
  const keys = [];
  for (let d = 1; d <= daysInMonth; d++) {
    // Mediodía: evita desfases de fecha si la TZ del servidor difiere de la hoja
    const ds = Utilities.formatDate(new Date(y, m - 1, d, 12), tz, 'yyyy-MM-dd');
    ['MAÑANA', 'TARDE', 'NOCHE'].forEach(s => keys.push(ds + '_' + s));
  }

  // Índice compacto del mes. Se construye una vez (lectura completa, mismo
  // costo que el método anterior) y desde entonces updateUnit y
  // _inheritLockedStatuses lo mantienen al día en sus PATCH existentes.
  let indexData = null;
  if (indexReady) {
    try { indexData = rtdbGet(indexRoot); } catch (eIdx) { indexData = null; }
    if (!indexData && cachedEntry && cachedEntry.result) {
      console.log('[getMonthlyShiftData] CACHE FALLBACK — index unreadable, month=' + yearMonth);
      return cachedEntry.result;
    }
  }
  const refs = [];
  if (indexReady && indexData) {
    for (let i = 0; i < keys.length; i++) {
      const shiftKey = keys[i];
      const bucket = indexData[shiftKey];
      if (!bucket || typeof bucket !== 'object') continue;
      const units = [];
      Object.keys(bucket).forEach(uid => {
        if (uid === '__meta') return;
        const e = bucket[uid];
        if (!e || typeof e !== 'object') return;
        units.push({
          id: String(e.id || ''),
          type: String(e.type || ''),
          status: String(e.status || ''),
          sector: String(e.sector || '')
        });
      });
      refs.push({
        date: shiftKey.substring(0, 10),
        shift: shiftKey.substring(11),
        units: units
      });
    }
    console.log('[getMonthlyShiftData] índice mensual usado — refs=' + refs.length);
  } else {
    // Sin índice (primer reporte del mes): lectura completa y construcción.
    // usa rtdbGetAll si Firebase.gs la expone; si no, la copia local
    // (_rtdbGetAllFallback) evita "ReferenceError: rtdbGetAll is not defined"
    const raw = ((typeof rtdbGetAll === 'function') ? rtdbGetAll : _rtdbGetAllFallback)(keys.map(k => 'units/' + k));
    const idxUpdates = {};
    for (let i = 0; i < keys.length; i++) {
      const data = raw[i];
      if (!data) continue; // 404 / sin datos ese turno
      const shiftKey = keys[i];
      const units = [];
      const addUnit = function (u, fallbackKey) {
        if (!u || typeof u !== 'object') return;
        units.push(u);
        const idxKey = _monthlyIndexKey(shiftKey.substring(0, 10), shiftKey.substring(11), u.unit_id || fallbackKey);
        if (idxKey) idxUpdates[idxKey] = _monthlyIndexEntry(u, u.sector || '');
      };
      Object.keys(data).forEach(key => {
        const val = data[key];
        if (!val || typeof val !== 'object') return;
        if (val.id !== undefined) {
          addUnit(val, key);
        } else {
          Object.keys(val).forEach(uk => {
            const u = val[uk];
            if (u && typeof u === 'object') addUnit(u, uk);
          });
        }
      });
      refs.push({
        date: shiftKey.substring(0, 10),
        shift: shiftKey.substring(11),
        units: units.map(u => ({
          id: String(u.id || ''),
          type: String(u.type || ''),
          status: String(u.status || ''),
          sector: String(toDisplaySector(u.sector || ''))
        }))
      });
    }
    const builtAt = new Date().toISOString();
    idxUpdates[indexRoot + '/__meta'] = { complete: true, builtAt: builtAt, updatedAt: builtAt };
    try {
      rtdbPatchMulti(idxUpdates);
      console.log('[getMonthlyShiftData] índice mensual construido — entradas=' + (Object.keys(idxUpdates).length - 1));
    } catch (eBuild) {
      console.warn('[getMonthlyShiftData] no se pudo guardar el índice mensual: ' + (eBuild && eBuild.message));
    }
  }

  // Flota de referencia (hoja DATA) para listar TODAS las unidades móviles
  let fleet = [];
  try {
    fleet = (getMobileData().mobiles || []).map(m => ({
      id: String(m.id || ''),
      type: String(m.type || ''),
      tipo: String(m.tipo || ''),
      sector: String(m.sector || '')
    }));
  } catch (e) {
    console.error('[getMonthlyShiftData] getMobileData falló: ' + e.message);
  }

  console.log('[getMonthlyShiftData] OK — refs=' + refs.length + ' fleet=' + fleet.length + ' days=' + daysInMonth);
  _fbLogUsage();
  const result = { yearMonth: yearMonth, daysInMonth: daysInMonth, fleet: fleet, refs: refs };
  // Un mes ya cerrado no cambia: cache 6 h. El mes en curso puede recibir
  // unidades nuevas, asi que se refresca cada 30 min.
  const currentMonth = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  const monthlyTtl = yearMonth < currentMonth ? 21600 : 1800;
  const resultUpdatedAt = (indexData && indexData.__meta && indexData.__meta.updatedAt)
    ? indexData.__meta.updatedAt
    : (metaUpdatedAt || new Date().toISOString());
  _cachePutLarge(cache, cacheKey, JSON.stringify({ updatedAt: resultUpdatedAt, result: result }), monthlyTtl);
  return result;
}

/**
 * RESGUARDO rtdbGetAll: si el proyecto desplegado conserva un Firebase.gs
 * antiguo (sin rtdbGetAll), el calendario mensual fallaba con
 * "ReferenceError: rtdbGetAll is not defined". Esta copia local se usa solo
 * cuando Firebase.gs no expone la función (la resolución se hace dentro de
 * getMonthlyShiftData). Debe mantenerse en espejo con Firebase.gs (rtdbGetAll).
 */
function _rtdbGetAllFallback(paths) {
  if (!paths || paths.length === 0) return [];
  const secret = (typeof _getRtdbSecret === 'function') ? _getRtdbSecret() : '';
  const token = secret ? '' : _getRTDBToken();
  const results = new Array(paths.length);
  const CHUNK = 60;
  for (let start = 0; start < paths.length; start += CHUNK) {
    const chunk = paths.slice(start, start + CHUNK);
    const requests = chunk.map(path => {
      const req = {
        url: RTDB_BASE + '/' + path + '.json' + (secret ? '?auth=' + encodeURIComponent(secret) : ''),
        method: 'get',
        muteHttpExceptions: true
      };
      if (!secret) req.headers = { Authorization: 'Bearer ' + token };
      return req;
    });
    const responses = UrlFetchApp.fetchAll(requests);
    for (let i = 0; i < responses.length; i++) {
      const code = responses[i].getResponseCode();
      const text = responses[i].getContentText();
      if (code === 404 || !text || text === 'null') {
        results[start + i] = null;
        continue;
      }
      if (code !== 200) {
        throw new Error('rtdbGetAll error (' + chunk[i] + '): ' + text);
      }
      results[start + i] = JSON.parse(text);
    }
  }
  return results;
}

/**
 * Like getShiftData but only returns units for the requested sector (faster).
 */
function getSectorData(dateStr, shift, sector, lastUpdatedAt) {
  try {
    console.log('[getSectorData] START — dateStr=' + dateStr + ' shift=' + shift + ' sector=' + sector);
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const timeZone = ss.getSpreadsheetTimeZone();
    const todayStr = Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd');
    const isPastDate = String(dateStr || '') < todayStr;
    const unitsTtl = isPastDate ? 21600 : 3600;
    const targetSectorStorage = toStorageSector(sector);

    // 0. Conditional Check (never let an RTDB failure abort the whole call)
    let meta = null;
    try {
      meta = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/' + targetSectorStorage);
    } catch (e) {
      console.warn('[getSectorData] meta read failed, continuing:', e && e.message);
      meta = null;
    }
    if (lastUpdatedAt && meta && meta.updatedAt === lastUpdatedAt) {
      _fbLogUsage();
      return { noChanges: true };
    }

    // 1. Settings (already falls back to sheet on RTDB failure)
    const settingsResult = _loadSettings(dateStr, shift, sector, timeZone);
    const shiftSettings = settingsResult.settings;
    const allSectorSettings = settingsResult.allSettings;

    // 2. Units — try cache first
    const cache = CacheService.getScriptCache();
    const cacheKey = 'UNITS_' + dateStr + '_' + shift + '_' + targetSectorStorage;
    // Un sector con unidades pesadas puede superar los 100 KB por clave: se lee
    // con el helper troceado, si no `cache.get` devolvía null y nunca había hit.
    const cached = _cacheGetLarge(cache, cacheKey);
    if (cached) {
      try {
        const entry = JSON.parse(cached);
        const cachedUnits = Array.isArray(entry) ? entry : (entry.units || []);
        const cachedUpdatedAt = Array.isArray(entry) ? null : entry.updatedAt;
        // La cache se usa solo si su snapshot corresponde al meta del sector:
        // el sondeo de los clientes deja de bajar el sector completo de RTDB.
        const snapshotFresh = !!cachedUpdatedAt && (!meta || cachedUpdatedAt === meta.updatedAt);
        const legacyUsable = !cachedUpdatedAt && !lastUpdatedAt;
        if (snapshotFresh || legacyUsable) {
          console.log('[getSectorData] CACHE HIT — units=' + cachedUnits.length + ' fresh=' + snapshotFresh);
          _fbLogUsage();
          return { settings: shiftSettings, allSectorSettings: allSectorSettings, units: cachedUnits, updatedAt: cachedUpdatedAt || (meta ? meta.updatedAt : null) };
        }
        // Delta desde snapshot del sector (mismo criterio que en getShiftData).
        if (cachedUpdatedAt && meta && meta.updatedAt && cachedUpdatedAt !== meta.updatedAt) {
          var deltaSec = _tryDeltaUnits(dateStr, shift, cachedUnits, cachedUpdatedAt, targetSectorStorage, meta.updatedAt);
          if (deltaSec) {
            var deltaSecUnits = deltaSec.units;
            var deltaSecMeta = meta;
            if (!isPastDate) {
              try { deltaSecUnits = _inheritLockedStatuses(deltaSecUnits, dateStr, shift, targetSectorStorage, timeZone); } catch (eInhDelta) { console.warn('[getSectorData] inherit (delta) failed:', eInhDelta && eInhDelta.message); }
              try {
                var mAfterDeltaSec = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/' + targetSectorStorage);
                if (mAfterDeltaSec && mAfterDeltaSec.updatedAt) deltaSecMeta = mAfterDeltaSec;
              } catch (eMetaDeltaSec) { /* keep previous meta */ }
            }
            _cachePutLarge(cache, cacheKey, JSON.stringify({ units: deltaSecUnits, updatedAt: deltaSecMeta ? deltaSecMeta.updatedAt : null }), unitsTtl);
            console.log('[getSectorData] DELTA OK — units=' + deltaSecUnits.length + ' from=' + cachedUpdatedAt);
            _fbLogUsage();
            return { settings: shiftSettings, allSectorSettings: allSectorSettings, units: deltaSecUnits, updatedAt: deltaSecMeta ? deltaSecMeta.updatedAt : null };
          }
        }
      } catch (e) { /* invalid cache, fall through */ }
    }

    // 3. Units — try RTDB, then fall back to the sheet on any failure (incl. QUOTA_EXCEEDED)
    let allUnits = [];
    let fromFirebase = false;
    let rtdbFailed = false;
    try {
      const nestedData = rtdbGet('units/' + dateStr + '_' + shift + '/' + targetSectorStorage);
      if (nestedData) {
        allUnits = Object.values(nestedData).map(u => _toUnitData(u));
        fromFirebase = true;
      }
    } catch (e) {
      console.warn('[getSectorData] nested RTDB read failed:', e && e.message);
      rtdbFailed = true;
    }

    if (!fromFirebase && !rtdbFailed) {
      // Fallback a estructura plana (turnos legacy): unidades colgando
      // directamente de `units/{date}_{shift}`. Antes se bajaba el turno
      // completo (~397 KB) en CADA sector vacío; ahora se sondea el layout una
      // sola vez por turno y se recuerda, de modo que el turno completo se lee
      // como máximo una vez por ventana de caché.
      const layoutKey = 'LAYOUT_' + dateStr + '_' + shift;
      const layout = _cacheGetLarge(cache, layoutKey);
      if (layout !== 'nested') {
        try {
          const flatData = rtdbGet('units/' + dateStr + '_' + shift);
          let detected = 'nested';
          // Turno sin datos todavía: re-sondear pronto por si se llena después.
          let layoutTtl = isPastDate ? 21600 : 900;
          if (flatData) {
            const vals = Object.values(flatData);
            const hasDirectUnits = vals.some(v => v && typeof v === 'object' && v.id !== undefined);
            detected = hasDirectUnits ? 'flat' : 'nested';
            layoutTtl = isPastDate ? 21600 : Math.max(unitsTtl, 3600);
            if (hasDirectUnits) {
              const fbUnits = [];
              vals.forEach(val => {
                if (val && typeof val === 'object') {
                  if (val.id !== undefined) {
                    fbUnits.push(val);
                  } else {
                    Object.values(val).forEach(u => {
                      if (u && typeof u === 'object') fbUnits.push(u);
                    });
                  }
                }
              });
              allUnits = fbUnits.filter(u => u.sector === targetSectorStorage).map(u => _toUnitData(u));
              fromFirebase = true;
            }
          }
          _cachePutLarge(cache, layoutKey, detected, layoutTtl);
        } catch (e) {
          console.warn('[getSectorData] flat RTDB read failed:', e && e.message);
          rtdbFailed = true;
        }
      }
    }

    // Fallback to sheet when RTDB is unavailable (quota exceeded, network, etc.)
    if (rtdbFailed || (!fromFirebase && (!allUnits || allUnits.length === 0))) {
      try {
        const sheetUnits = _readUnitsFromSheets(dateStr, shift)
          .filter(u => toStorageSector(u.sector) === targetSectorStorage);
        if (sheetUnits && sheetUnits.length > 0) {
          allUnits = sheetUnits;
          fromFirebase = false;
        }
      } catch (e2) { console.warn('[getSectorData] sheet fallback failed:', e2 && e2.message); }
    }

    if (!isPastDate) {
      try {
        allUnits = _inheritLockedStatuses(allUnits, dateStr, shift, targetSectorStorage, timeZone);
      } catch (e) { console.warn('[getSectorData] inherit failed:', e && e.message); }
      // La herencia pudo avanzar el meta del sector: releerlo (~30 B) para no
      // cachear el resultado con un updatedAt viejo (miss garantizado luego).
      try {
        var mAfterInheritSec = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/' + targetSectorStorage);
        if (mAfterInheritSec && mAfterInheritSec.updatedAt) meta = mAfterInheritSec;
      } catch (eMetaInheritSec) { /* keep the meta read at the start */ }
    }

    // Cachear también el resultado vacío (cuando hay meta): antes un sector sin
    // unidades se reconsultaba en cada carga. El updatedAt guardado hace que el
    // meta invalide la entrada en cuanto se guarde la primera unidad.
    if (!rtdbFailed && (allUnits.length > 0 || !!meta)) {
      _cachePutLarge(cache, cacheKey, JSON.stringify({ units: allUnits, updatedAt: meta ? meta.updatedAt : null }), unitsTtl);
    }
    console.log('[getSectorData] OK — units=' + allUnits.length + ' src=' + (fromFirebase ? 'firebase' : (rtdbFailed ? 'sheet-fallback' : 'empty')));
    _fbLogUsage();
    return { settings: shiftSettings, allSectorSettings: allSectorSettings, units: allUnits, updatedAt: meta ? meta.updatedAt : null };
  } catch (err) {
    console.error('[getSectorData] ERROR', err);
    // Last-resort: try to serve from sheet so the frontend never gets a hard failure
    try {
      const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
      const timeZone = ss.getSpreadsheetTimeZone();
      const targetSectorStorage = toStorageSector(sector);
      const sheetUnits = _readUnitsFromSheets(dateStr, shift)
        .filter(u => toStorageSector(u.sector) === targetSectorStorage);
      const settingsResult = _loadSettings(dateStr, shift, sector, timeZone);
      return { settings: settingsResult.settings, allSectorSettings: settingsResult.allSettings, units: sheetUnits, updatedAt: null };
    } catch (e2) {
      console.error('[getSectorData] last-resort failed:', e2);
    }
    throw err;
  }
}

/**
 * Normalizes a RETEN_LOG date cell to yyyy-MM-dd.
 */
function _normalizeRetenDate(value, timeZone) {
  if (!value) return '';
  if (value instanceof Date) {
    return Utilities.formatDate(value, timeZone, 'yyyy-MM-dd');
  }
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    return text.substring(0, 10);
  }
  const parsed = new Date(text);
  return isNaN(parsed.getTime()) ? text : Utilities.formatDate(parsed, timeZone, 'yyyy-MM-dd');
}

/**
 * Fetches reten replacement logs for a specific date and shift.
 * When shift is omitted, returns every shift for that date.
 */
function getRetenData(dateStr, shift) {
  try {
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.retenLog);
    if (!sheet) return [];

    const timeZone = ss.getSpreadsheetTimeZone();
    const rows = sheet.getDataRange().getValues();
    const results = [];
    
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row[0]) continue;
      
      try {
        const rowDate = _normalizeRetenDate(row[0], timeZone);
        const matchesShift = !shift || String(row[1]) === String(shift);
        if (rowDate === dateStr && matchesShift) {
          results.push({
            fecha: rowDate,
            turno: String(row[1] || ''),
            retenUnit: String(row[2] || ''),
            placaReten: String(row[3] || ''),
            replacedUnit: String(row[4] || ''),
            placa: String(row[5] || ''),
            motivo: String(row[6] || ''),
            hora: (row[7] instanceof Date) 
                  ? Utilities.formatDate(row[7], timeZone, 'HH:mm')
                  : String(row[7] || ''),
            fechaIngresoTaller: (row[8] instanceof Date) ? Utilities.formatDate(row[8], timeZone, 'yyyy-MM-dd') : String(row[8] || ''),
            horaIngresoTaller: (row[9] instanceof Date) ? Utilities.formatDate(row[9], timeZone, 'HH:mm') : String(row[9] || ''),
            fechaSalidaTaller: (row[10] instanceof Date) ? Utilities.formatDate(row[10], timeZone, 'yyyy-MM-dd') : String(row[10] || ''),
            horaSalidaTaller: (row[11] instanceof Date) ? Utilities.formatDate(row[11], timeZone, 'HH:mm') : String(row[11] || '')
          });
        }
      } catch (e) {
        continue;
      }
    }
    return results.reverse(); // Newest first
  } catch (err) {
    console.error('[getRetenData] ERROR', err);
    return [];
  }
}

/**
 * Saves a new reten replacement record.
 */
function saveRetenData(data) {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  let sheet = ss.getSheetByName(APP_CONFIG.SHEETS.retenLog);
  if (!sheet) {
    setupRetenLogSheet(ss);
    sheet = ss.getSheetByName(APP_CONFIG.SHEETS.retenLog);
  }

  // Prevent using the same reten unit twice on the same date and shift
  if (data.retenUnit) {
    const timeZone = ss.getSpreadsheetTimeZone();
    const rows = sheet.getDataRange().getValues();
    const retenUnit = String(data.retenUnit).trim().toUpperCase();

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row[0]) continue;

      const rowDate = _normalizeRetenDate(row[0], timeZone);
      const rowRetenUnit = String(row[2] || '').trim().toUpperCase();
      const fechaSalidaPrev = (row[10] instanceof Date)
        ? Utilities.formatDate(row[10], timeZone, 'yyyy-MM-dd')
        : String(row[10] || '').trim();
      if (rowDate === data.fecha &&
          String(row[1]) === String(data.turno) &&
          rowRetenUnit === retenUnit &&
          !fechaSalidaPrev) {
        return {
          success: false,
          error: 'La Unidad Retén ' + data.retenUnit + ' ya fue registrada para el turno ' + data.turno + ' del ' + data.fecha
        };
      }
    }
  }
  
  sheet.appendRow([
    data.fecha,
    data.turno,
    data.retenUnit,
    data.placaReten,
    data.replacedUnit,
    data.placa,
    data.motivo,
    data.hora,
    data.fechaIngresoTaller || '',
    data.horaIngresoTaller || '',
    data.fechaSalidaTaller || '',
    data.horaSalidaTaller || ''
  ]);
  
  return { success: true };
}

/**
 * Updates the exit date and time for a reten replacement record.
 */
function updateRetenSalida(data) {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.retenLog);
  if (!sheet) return { success: false, error: 'Sheet not found' };

  const timeZone = ss.getSpreadsheetTimeZone();
  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rowDate = _normalizeRetenDate(row[0], timeZone);
    const horaActual = (row[7] instanceof Date) ? Utilities.formatDate(row[7], timeZone, 'HH:mm') : String(row[7] || '');
    // Use composite key to find the record
    if (rowDate === data.fecha && 
        String(row[1]) === String(data.turno) && 
        String(row[2]) === String(data.retenUnit) && 
        String(row[4]) === String(data.replacedUnit) && 
        horaActual === String(data.hora || '')) {
      
      // The columns are: 0=fecha, 1=turno, 2=retenUnit, 3=placaReten, 4=replacedUnit, 5=placa, 6=motivo, 7=hora
      // 8=fechaIngreso, 9=horaIngreso, 10=fechaSalida, 11=horaSalida
      
      // Updates are 1-indexed, so row[10] -> column 11
      sheet.getRange(i + 1, 11).setValue(data.fechaSalidaTaller || '');
      sheet.getRange(i + 1, 12).setValue(data.horaSalidaTaller || '');
      
      return { success: true };
    }
  }
  return { success: false, error: 'Record not found' };
}

/**
 * Fetches mobile reference data (id, plate, radio, quadrant) PLUS unique list of Indicatives and Statuses from external "DATA" sheet.
 */
function getMobileData() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'MOBILE_DATA_V3';
  const cached = _cacheGetLarge(cache, cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* invalid cache */ }
  }

  const externalSS = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const sheet = externalSS.getSheetByName('DATA');
  
  if (!sheet) {
    console.error('Sheet DATA not found in external spreadsheet');
    return { mobiles: [], indicatives: [], statuses: [], personnel: [], quadrants: [], radios: [], radioRows: [] };
  }
  
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return { mobiles: [], indicatives: [], statuses: [], personnel: [], quadrants: [], radios: [], radioRows: [] };
  
  // Find column indices (case-insensitive)
  const headers = data[0].map(h => String(h).toLowerCase().trim());
  const movilIdx = headers.indexOf('movil');
  const placaIdx = headers.indexOf('placa');
  const radioIdx = headers.indexOf('radio');
  const stRdIdx = headers.indexOf('st_rd'); // Columna al costado de RADIO: marca los radios ('U')
  const tetraIdx = headers.indexOf('tetra'); // Nuevo
  const cuadranteIdx = headers.indexOf('cuadrante');
  const sectorIdx = headers.indexOf('sector');
  const indicativoIdx = headers.indexOf('indicativo');
  const estadoIdx = headers.indexOf('estado');
  const tipoIdx = headers.indexOf('tipo');
  const modeloIdx = headers.indexOf('modelo');
  const motivoTallerIdx = headers.indexOf('motivo_taller');
  const lugarIdx = headers.indexOf('lugar');
  const motivoFaltoIdx = headers.indexOf('motivo_falto');
  const motivoDesperfectosIdx = headers.indexOf('motivo_desperfectos');
  const motivoMantenimientoIdx = headers.indexOf('motivo_mantenimiento');
  const motivoSiniestroIdx = headers.indexOf('motivo_siniestro');
  const motivoSinDocumentosIdx = headers.indexOf('motivo_sin_documentos');
  const motivoSinVehiculoIdx = headers.indexOf('motivo_sin_vehiculo');
  const codigoBodycamIdx = headers.indexOf('codigo_bodycam');
  const codigoTaserIdx = headers.indexOf('codigo_taser');
  const stBtIdx = headers.indexOf('st_bt'); // Sector asociado al código taser
  const propiedadIdx = headers.indexOf('propiedad');
  const sipcopIdx = headers.indexOf('sipcop');
  
  const mobileData = [];
  const indicativesSet = new Set();
  const statusesSet = new Set();
  const quadrantsSet = new Set();
  const motivoTallerSet = new Set();
  const radiosSet = new Set();
  // Filas de radios con su sector, incluidas las que no tienen MOVIL.
  const radioRows = [];
  const lugarSet = new Set();
  const motivoFaltoSet = new Set();
  const motivoDesperfectosSet = new Set();
  const motivoMantenimientoSet = new Set();
  const motivoSiniestroSet = new Set();
  const motivoSinDocumentosSet = new Set();
  const motivoSinVehiculoSet = new Set();
  const codigoBodycamSet = new Set();
  const codigoTaserSet = new Set();
  // Mapa de códigos taser por sector (ST_BT)
  const taserCodesBySector = {};

  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    
    // Collect Mobile Data
    if (movilIdx !== -1 && row[movilIdx]) {
      const id = String(row[movilIdx]);
      const tetraVal = tetraIdx !== -1 ? row[tetraIdx] : '';
      const radioVal = radioIdx !== -1 ? row[radioIdx] : '';
      mobileData.push({
        id: id,
        plate: placaIdx !== -1 ? String(row[placaIdx] || '') : '',
        model: modeloIdx !== -1 ? String(row[modeloIdx] || '') : '',
        radio: pickRadioValue(tetraVal, radioVal),
        // Columna TETRA en crudo: se usa para prellenar la radio por defecto
        // en los sectores C4 y COVV al abrir un turno.
        tetra: tetraIdx !== -1 ? String(row[tetraIdx] || '').trim() : '',
        stRd: stRdIdx !== -1 ? String(row[stRdIdx] || '').trim().toUpperCase() : '',
        quadrant: cuadranteIdx !== -1 ? cellToStr(row[cuadranteIdx], externalSS.getSpreadsheetTimeZone()) : '',
        sector: sectorIdx !== -1 ? toDisplaySector(row[sectorIdx]) : '',
        status: estadoIdx !== -1 ? String(row[estadoIdx] || '').trim() : '',
        type: getUnitType(id, tipoIdx !== -1 ? row[tipoIdx] : null, sectorIdx !== -1 ? row[sectorIdx] : null),
        tipo: tipoIdx !== -1 ? String(row[tipoIdx] || '').trim() : '',
        propiedad: propiedadIdx !== -1 ? String(row[propiedadIdx] || '').trim() : '',
        sipcop: sipcopIdx !== -1 ? String(row[sipcopIdx] || '').trim() : ''
      });
    }

    // Filas que son radios, para el reporte de radios tetras. Se leen por
    // separado y SIN exigir MOVIL: hay radios en DATA que no están asignadas a
    // ningún móvil (serenos, radios de apoyo). Así el EFECTIVO cuenta todas las
    // radios por sector, incluso las que no aparecen en el listado de móviles.
    // Código: columna RADIO; si trae '--' se usa TETRA como respaldo.
    // Sector: SOLO columna ST_RD (nunca SECTOR).
    const rVal = radioIdx !== -1 ? String(row[radioIdx] || '').trim() : '';
    const tVal = tetraIdx !== -1 ? String(row[tetraIdx] || '').trim() : '';
    const radioValue = rVal
      ? ((rVal !== '--' || !tVal || tVal === '--') ? rVal : tVal)
      : '';
    if (radioValue) {
      radioRows.push({
        id: movilIdx !== -1 ? String(row[movilIdx] || '').trim() : '',
        radio: String(radioValue).trim(),
        stRd: stRdIdx !== -1 ? String(row[stRdIdx] || '').trim().toUpperCase() : '',
        sector: ''
      });
    }

    // Collect Unique Indicatives
    if (indicativoIdx !== -1 && row[indicativoIdx]) {
      indicativesSet.add(String(row[indicativoIdx]).trim());
    }

    // Collect Unique Statuses
    if (estadoIdx !== -1 && row[estadoIdx]) {
      statusesSet.add(String(row[estadoIdx]).trim());
    }

    // Collect Unique Quadrants
    if (cuadranteIdx !== -1 && row[cuadranteIdx]) {
      quadrantsSet.add(cellToStr(row[cuadranteIdx], externalSS.getSpreadsheetTimeZone()).trim());
    }

    // Collect Unique Motivo Taller
    if (motivoTallerIdx !== -1 && row[motivoTallerIdx]) {
      motivoTallerSet.add(String(row[motivoTallerIdx]).trim());
    }

    // Collect Unique Lugar
    if (lugarIdx !== -1 && row[lugarIdx]) {
      lugarSet.add(String(row[lugarIdx]).trim());
    }

    // Collect Unique Motivos by status
    if (motivoFaltoIdx !== -1 && row[motivoFaltoIdx]) {
      motivoFaltoSet.add(String(row[motivoFaltoIdx]).trim());
    }
    if (motivoDesperfectosIdx !== -1 && row[motivoDesperfectosIdx]) {
      motivoDesperfectosSet.add(String(row[motivoDesperfectosIdx]).trim());
    }
    if (motivoMantenimientoIdx !== -1 && row[motivoMantenimientoIdx]) {
      motivoMantenimientoSet.add(String(row[motivoMantenimientoIdx]).trim());
    }
    if (motivoSiniestroIdx !== -1 && row[motivoSiniestroIdx]) {
      motivoSiniestroSet.add(String(row[motivoSiniestroIdx]).trim());
    }
    if (motivoSinDocumentosIdx !== -1 && row[motivoSinDocumentosIdx]) {
      motivoSinDocumentosSet.add(String(row[motivoSinDocumentosIdx]).trim());
    }
    if (motivoSinVehiculoIdx !== -1 && row[motivoSinVehiculoIdx]) {
      motivoSinVehiculoSet.add(String(row[motivoSinVehiculoIdx]).trim());
    }

    // Collect Unique Codigo Bodycam
    if (codigoBodycamIdx !== -1 && row[codigoBodycamIdx]) {
      codigoBodycamSet.add(String(row[codigoBodycamIdx]).trim());
    }
    // Collect Unique Codigo Taser
    if (codigoTaserIdx !== -1 && row[codigoTaserIdx]) {
      const codigo = String(row[codigoTaserIdx]).trim();
      codigoTaserSet.add(codigo);
      // Asociar al sector ST_BT
      if (stBtIdx !== -1 && row[stBtIdx]) {
        const sector = String(row[stBtIdx]).trim().toUpperCase().replace(/^SECTOR\s+/, '');
        if (sector) {
          if (!taserCodesBySector[sector]) taserCodesBySector[sector] = new Set();
          taserCodesBySector[sector].add(codigo);
        }
      }
    }

    // Lista del campo radio: sale EXCLUSIVAMENTE de la columna RADIO de DATA
    // (nunca de TETRA). Incluye filas sin MOVIL. Se normaliza el valor
    // (string + trim + espacios no separables) para que radios como 20974
    // que están en la columna RADIO no se pierdan por formato de celda.
    if (radioIdx !== -1) {
      const rawRadio = row[radioIdx];
      const radioOpt = String(rawRadio == null ? '' : rawRadio).trim().replace(/\u00A0/g, ' ').trim();
      if (radioOpt && radioOpt !== '--') {
        radiosSet.add(radioOpt);
      }
    }
  }
  
  
  // Fetch External Personnel Data
  const personnelSet = new Set();
  const operatorsSet = new Set();
  const reportOperatorsSet = new Set();
  try {
    const extSS = getExternalPersonnelSpreadsheet();
    let extSheet = extSS.getSheetByName('Personal');
    if (!extSheet) {
      extSheet = extSS.getSheets()[0]; // Fallback to first sheet
    }
    
    const extData = extSheet.getDataRange().getValues();
    if (extData.length > 1) {
      const extHeaders = extData[0].map(h => String(h).toLowerCase().trim());
      const nameIdx = extHeaders.indexOf('apellidos_nombres');
      const estadoIdx = extHeaders.indexOf('estado');
      const funcionIdx = extHeaders.indexOf('funcion_actual');
      const rolSistemaIdx = extHeaders.indexOf('rol_sistema');
      
      const allowedRoles = [
        'ANALISTA C4', 'ASISTENTE ADMINISTRATIVO', 'CHOFER', 'JEFE AREA', 
        'JEFE OPERACIONES', 'MOTORIZADO', 'OPERADOR C4', 'OPERADOR RPAS', 
        'PERMANENCIA', 'SERENO A PIE', 'SERENO GIR', 'SUPERVISOR', 
        'PERIODISTA', 'FISCALIZADOR', 'RESCATE', 'INSPECTOR DE TRANSITO'
      ];
      if (nameIdx !== -1) {
        for (let i = 1; i < extData.length; i++) {
          const row = extData[i];
          const name = String(row[nameIdx] || '').trim();
          const estado = estadoIdx !== -1
            ? String(row[estadoIdx] || '').trim().toUpperCase().replace(/^ESTADO\s*:\s*/, '').trim()
            : 'ACTIVO';
          const funcion = funcionIdx !== -1 ? String(row[funcionIdx] || '').trim().toUpperCase() : '';
          const rolSistema = rolSistemaIdx !== -1 ? String(row[rolSistemaIdx] || '').trim().toUpperCase() : '';
          
          // General personnel suggestions
          if (name && estado === 'ACTIVO' && allowedRoles.includes(funcion)) {
            personnelSet.add(name);
          }
          
          // Specific operator suggestions
          if (name && estado === 'ACTIVO' && rolSistema === 'OPERADOR C4') {
            operatorsSet.add(name);
          }
          
          // Operator list for reports
          const reportRoles = [
            'ANALISTA C4', 'ASISTENTE ADMINISTRATIVO', 'JEFE AREA', 
            'JEFE OPERACIONES', 'OPERADOR C4', 'OPERADOR RPAS', 
            'PERMANENCIA', 'SUPERVISOR'
          ];
          if (name && estado === 'ACTIVO' && reportRoles.includes(funcion)) {
            reportOperatorsSet.add(name);
          }
        }
      }
    }
  } catch (e) {
    console.error('Error fetching external personnel for suggestions:', e);
  }

  console.log('[getMobileData] mobiles=' + mobileData.length + ' radioRows=' + radioRows.length);
  try {
    const norm = function (v) { return String(v || '').trim().toUpperCase(); };
    const stRdVals = {};
    radioRows.forEach(function (r) { stRdVals[norm(r.stRd)] = true; });
    const rows1A = radioRows.filter(function (r) { return norm(r.stRd) === '1A'; });
    const codes1A = {};
    rows1A.forEach(function (r) {
      const c = norm(r.radio);
      if (c && c !== '--') codes1A[c] = true;
    });
    console.log('[getMobileData] 1A: filas=' + rows1A.length + ' codigosDistintos=' + Object.keys(codes1A).length + ' stRdDistintos=' + Object.keys(stRdVals).join(','));
    // Radios con código pero sin sector (ST_RD y SECTOR vacíos): no se pueden
    // ubicar y caen al sector del registro del turno. Muestra de hasta 20.
    const huerfanas = radioRows.filter(function (r) { return !norm(r.stRd) && !norm(r.sector); }).map(function (r) { return norm(r.radio); });
    console.log('[getMobileData] huerfanas=' + huerfanas.length + ' muestra=' + huerfanas.slice(0, 20).join(','));
    // Cobertura TETRA para el prellenado de C4/COVV (solo esos sectores la usan).
    var conTetra = mobileData.filter(function (mm) { return mm.tetra && mm.tetra !== '--'; });
    var c4muestra = mobileData.filter(function (mm) { return String(mm.sector || '').trim().toUpperCase() === 'C4'; }).slice(0, 5).map(function (mm) { return (mm.id || '?') + '=' + (mm.tetra || '-'); });
    console.log('[getMobileData] tetra=' + conTetra.length + ' c4muestra=' + (c4muestra.length ? c4muestra.join(',') : 'SIN_FILAS_C4'));
  } catch (e2) { console.log('[getMobileData] diag error: ' + e2); }
  const result = {
    mobiles: mobileData,
    indicatives: Array.from(indicativesSet).sort(),
    statuses: Array.from(statusesSet).sort(),
    personnel: Array.from(personnelSet).sort(),
    operators: Array.from(operatorsSet).sort(),
    reportOperators: Array.from(reportOperatorsSet).sort(),
    quadrants: Array.from(quadrantsSet).sort(),
    motivoTallerOptions: Array.from(motivoTallerSet).sort(),
    lugarOptions: Array.from(lugarSet).sort(),
    motivoFaltoOptions: Array.from(motivoFaltoSet).sort(),
    motivoDesperfectosOptions: Array.from(motivoDesperfectosSet).sort(),
    motivoMantenimientoOptions: Array.from(motivoMantenimientoSet).sort(),
    motivoSiniestroOptions: Array.from(motivoSiniestroSet).sort(),
    motivoSinDocumentosOptions: Array.from(motivoSinDocumentosSet).sort(),
    motivoSinVehiculoOptions: Array.from(motivoSinVehiculoSet).sort(),
    radios: Array.from(radiosSet).sort(),
    codigoBodycamOptions: Array.from(codigoBodycamSet).sort(),
    codigoTaserOptions: Array.from(codigoTaserSet).sort(),
    // Códigos taser por sector (ST_BT)
    taserCodesBySector: Object.fromEntries(
      Object.entries(taserCodesBySector).map(([sector, set]) => [sector, Array.from(set).sort()])
    ),
    radioRows: radioRows
  };
  _cachePutLarge(cache, cacheKey, JSON.stringify(result), 3600);
  return result;
}

/**
 * Fetches the full list of personnel from the external spreadsheet.
 * `forceRefresh` ignora la cache para que un registro recién agregado a la
 * hoja aparezca de inmediato (Vista de Personal y botón Actualizar).
 */
function getPersonnelList(forceRefresh) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'PERSONNEL_LIST_V2';
  if (!forceRefresh) {
    const cached = _cacheGetLarge(cache, cacheKey);
    if (cached) {
      try { return JSON.parse(cached); } catch (e) { /* invalid cache */ }
    }
  }
  try { _cacheRemoveLarge(cache, 'PERSONNEL_LIST_V1'); } catch (e) { /* ignore */ }
  try {
    const extSS = getExternalPersonnelSpreadsheet();
    let extSheet = extSS.getSheetByName('Personal');
    if (!extSheet) {
      extSheet = extSS.getSheets()[0]; // Fallback to first sheet
    }
    const data = extSheet.getDataRange().getValues();
    if (data.length < 2) return [];

    const headers = data[0].map(h => String(h).toLowerCase().trim());
    
    // Mapping keys with fallbacks
    const findHeader = (target) => {
      const idx = headers.indexOf(target.toLowerCase());
      if (idx !== -1) return idx;
      // Fallbacks for common variations
      if (target === 'apellidos_nombres') {
        const alt = headers.findIndex(h => h.includes('nombre') || h.includes('personal') || h.includes('trabajador'));
        return alt;
      }
      if (target === 'regimen_laboral') {
        const alt = headers.findIndex(h => h.includes('regimen') || h.includes('planilla'));
        return alt;
      }
      if (target === 'codigo_interno') {
        const alt = headers.findIndex(h => h.includes('codigo') || h.includes('interno') || h.includes('cod'));
        return alt;
      }
      if (target === 'sector_id') {
        const alt = headers.findIndex(h => h.includes('sector') || h.includes('area'));
        return alt;
      }
      return -1;
    };

    const fieldIndices = {
      dni: findHeader('dni'),
      apellidos_nombres: findHeader('apellidos_nombres'),
      regimen_laboral: findHeader('regimen_laboral'),
      estado: findHeader('estado'),
      rol_operativo: findHeader('funcion_actual'), // Mapped to funcion_actual per user request
      codigo_interno: findHeader('codigo_interno'),
      sector_id: findHeader('sector_id'),
      foto_url: findHeader('foto_url')
    };

    const personnelList = [];
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const person = {};
      Object.keys(fieldIndices).forEach(key => {
        const idx = fieldIndices[key];
        let val = idx !== -1 ? row[idx] : '';
        // Format dates if they are Date objects
        if (val instanceof Date) {
          val = Utilities.formatDate(val, Session.getScriptTimeZone(), "yyyy-MM-dd");
        }
        // Normalizar espacios/saltos invisibles (p. ej. "ACTIVO ") para que el
        // filtro por estado de la Vista de Personal no descarte la fila.
        person[key] = String(val == null ? '' : val).trim();
      });
      personnelList.push(person);
    }
    // TTL corto: los cambios hechos a mano en la hoja se ven rápido aunque el
    // cliente no pida forceRefresh.
    _cachePutLarge(cache, cacheKey, JSON.stringify(personnelList), 300);
    return personnelList;
  } catch (e) {
    console.error('Error in getPersonnelList:', e);
    return [];
  }
}

/**
 * Valida usuario / PIN operativo contra la hoja Personal del spreadsheet externo.
 * Se lee la hoja en cada intento (las credenciales nunca se cachean).
 * Devuelve { ok: true, user, nombre } o { ok: false, error }.
 */
function validateLogin(user, pin) {
  try {
    const inputUser = String(user == null ? '' : user).trim().toUpperCase();
    const inputPin = String(pin == null ? '' : pin).trim();
    if (!inputUser || !inputPin) {
      return { ok: false, error: 'Ingrese usuario y PIN.' };
    }

    const extSS = getExternalPersonnelSpreadsheet();
    const sheet = extSS.getSheetByName('Personal') || extSS.getSheets()[0];
    if (!sheet) {
      return { ok: false, error: 'No se encontró la hoja Personal.' };
    }

    const data = sheet.getDataRange().getValues();
    if (data.length < 2) {
      return { ok: false, error: 'La hoja Personal no tiene registros.' };
    }

    const headers = data[0].map(h => String(h == null ? '' : h).toLowerCase().trim());
    const idxUser = headers.indexOf('persona_id');
    const idxPin = headers.indexOf('pin_operativo');
    const idxEstado = headers.indexOf('estado');
    const idxNombre = headers.indexOf('apellidos_nombres');
    if (idxUser === -1 || idxPin === -1 || idxEstado === -1) {
      console.error('[validateLogin] Faltan columnas persona_id / pin_operativo / estado. Headers:', headers.join(', '));
      return { ok: false, error: 'Configuración de acceso incompleta. Contacte al administrador.' };
    }

    let matchedRow = null;
    let hasInactiveUser = false;
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const rowUser = String(row[idxUser] == null ? '' : row[idxUser]).trim().toUpperCase();
      if (rowUser !== inputUser) continue;

      const estado = String(row[idxEstado] == null ? '' : row[idxEstado]).trim().toUpperCase();
      if (estado !== 'ACTIVO') {
        hasInactiveUser = true;
        continue;
      }

      const rowPin = String(row[idxPin] == null ? '' : row[idxPin]).trim();
      if (rowPin === inputPin) {
        matchedRow = row;
        break;
      }
    }

    if (!matchedRow) {
      return {
        ok: false,
        error: hasInactiveUser
          ? 'El usuario no está ACTIVO. Contacte a su supervisor.'
          : 'Usuario o PIN incorrectos.'
      };
    }

    const sessionToken = Utilities.getUuid();
    CacheService.getScriptCache().put('LOGIN_SESSION_' + sessionToken, inputUser, 21600);
    return {
      ok: true,
      user: inputUser,
      nombre: idxNombre !== -1 ? String(matchedRow[idxNombre] == null ? '' : matchedRow[idxNombre]).trim() : '',
      sessionToken: sessionToken
    };
  } catch (e) {
    console.error('[validateLogin] Error:', e);
    return { ok: false, error: 'No se pudo validar el acceso. Intente nuevamente.' };
  }
}

function revokeLoginSession(sessionToken) {
  const token = String(sessionToken || '').trim();
  if (token) CacheService.getScriptCache().remove('LOGIN_SESSION_' + token);
  return { success: true };
}

function fmtDateSimple(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'dd/MM/yyyy');
  }
  var s = String(val || '').trim();
  if (!s) return '';
  // If it looks like "day month year HH:MM:SS GMT" (JS default), format it
  var d = new Date(s);
  if (!isNaN(d.getTime()) && s.indexOf('/') === -1) {
    return Utilities.formatDate(d, Session.getScriptTimeZone(), 'dd/MM/yyyy');
  }
  // Remove trailing time portion like "00:00:00"
  return s.replace(/\s+00:00:00.*$/, '').replace(/T.*$/, '');
}

function fmtTimeSimple(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'HH:mm');
  }
  var s = String(val || '').trim();
  if (!s) return '';
  // If full datetime string, extract time
  var d = new Date(s);
  if (!isNaN(d.getTime())) {
    return Utilities.formatDate(d, Session.getScriptTimeZone(), 'HH:mm');
  }
  // Keep only HH:MM portion
  var m = s.match(/(\d{1,2}):(\d{2})/);
  return m ? m[1] + ':' + m[2] : s;
}

/**
 * Fetches wanted persons from the external spreadsheet with photo file IDs from Drive.
 */
function getWantedPersons() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'WANTED_PERSONS_V1';
  const cached = cache.get(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* invalid cache */ }
  }
  try {
    const ss = SpreadsheetApp.openById(APP_CONFIG.WANTED_SPREADSHEET_ID);
    const sheet = ss.getSheetByName('Hoja1');
    if (!sheet) return [];

    const data = sheet.getDataRange().getValues();
    if (data.length < 2) return [];

    const headers = data[0].map(h => String(h).trim().toUpperCase());

    // Build photo map is now replaced by reading directly from URL and FILE_ID columns
    const colMap = {};
    headers.forEach(function(h, i) { colMap[h] = i; });

    const persons = [];
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      if (!row[colMap['NOMBRE']]) continue;

      var nombre = String(row[colMap['NOMBRE']] || '').trim();
      var dnice = String(row[colMap['DNICE']] || '').trim().toUpperCase();

      persons.push({
        buscado_por: String(row[colMap['BUSCADO POR']] || ''),
        edad: String(row[colMap['EDAD']] || ''),
        nombre: nombre,
        dnice: dnice,
        sexo: String(row[colMap['SEXO']] || ''),
        fecha_hecho: fmtDateSimple(row[colMap['FECHA DEL HECHO']]),
        hora_hecho: fmtTimeSimple(row[colMap['HORA DEL HECHO']]),
        lugar_intervencion: String(row[colMap['LUGAR DE LA INTERVENCIÓN U ORIGEN']] || ''),
        habilitacion_urbana: String(row[colMap['HABILITACIÓN URBANA']] || ''),
        nacionalidad: String(row[colMap['NACIONALIDAD']] || ''),
        recompensa: String(row[colMap['RECOMPENSA']] || ''),
        fuente: String(row[colMap['FUENTE']] || ''),
        estado: String(row[colMap['ESTADO']] || ''),
        sade: String(row[colMap['SADE']] || ''),
        dependencia_policial: String(row[colMap['DEPENDENCIA POLICIAL']] || ''),
        caracteristicas: String(row[colMap['CARACTERISTICAS']] || ''),
        vestimenta: String(row[colMap['VESTIMENTA']] || ''),
        circunstancias: String(row[colMap['CIRCUNSTANCIAS']] || ''),
        cumple_analitica: String(row[colMap['CUMPLE ANALITICA']] || ''),
        video: String(row[colMap['VIDEO']] || ''),
        caso: String(row[colMap['CASO']] || ''),
        reincidente: String(row[colMap['REINCIDENTE']] || ''),
        photoUrl: row[colMap['URL']] || '',
        photoFileId: row[colMap['FILE_ID']] || ''
      });
    }

    var matched = persons.filter(function(p) { return p.photoUrl; }).length;
    console.log('[getWantedPersons] OK — ' + persons.length + ' registros, ' + matched + ' con foto');
    if (persons.length > 0) {
      console.log('[getWantedPersons] Primer registro: NOMBRE="' + persons[0].nombre + '" foto=' + (persons[0].photoUrl ? 'SI' : 'NO'));
    }
    _cachePutSafe(cache, cacheKey, JSON.stringify(persons), 3600);
    return persons;
  } catch (e) {
    console.error('Error in getWantedPersons:', e);
    return [];
  }
}



/**
 * Saves all units and settings for a specific date and shift.
 * Uses Firestore for storage.
 */
/**
 * Saves only header settings (operador, supervisor, permanencia) without modifying unit data.
 */
function getQuadrantsData() {
  if (typeof QUADRANTS_GEOJSON !== 'undefined') {
    return QUADRANTS_GEOJSON;
  }
  return '{"type":"FeatureCollection","features":[]}';
}

function saveShiftSettings(dateStr, shift, settings) {
  const targetSector = toStorageSector(settings.nombrePuesto || '1A');
  const path = 'shifts/' + dateStr + '_' + shift + '/' + targetSector;

  const data = {
    date: dateStr,
    shift: shift,
    sector: targetSector,
    operador: settings.operador || '',
    supervisor: settings.supervisor || '',
    supervisorRol: settings.supervisorRol || 'SUPERVISOR',
    permanencia: settings.permanencia || '',
    supervisorTaser: settings.supervisorTaser || '',
    supervisorBodycam: settings.supervisorBodycam || '',
    supervisorCodigoTaser: settings.supervisorCodigoTaser || '',
    supervisorCodigoBodycam: settings.supervisorCodigoBodycam || '',
    supervisorEstado: settings.supervisorEstado || '',
    supervisorRadio: settings.supervisorRadio || '',
    supervisorEncargado: settings.supervisorEncargado || '',
    supervisorMotivo: settings.supervisorMotivo || '',
    permanenciaTaser: settings.permanenciaTaser || '',
    permanenciaBodycam: settings.permanenciaBodycam || '',
    permanenciaCodigoTaser: settings.permanenciaCodigoTaser || '',
    permanenciaCodigoBodycam: settings.permanenciaCodigoBodycam || '',
    permanenciaEstado: settings.permanenciaEstado || '',
    permanenciaRadio: settings.permanenciaRadio || '',
    permanenciaEncargado: settings.permanenciaEncargado || '',
    permanenciaMotivo: settings.permanenciaMotivo || '',
    updatedAt: Utilities.formatDate(new Date(), SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID).getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm:ss')
  };

  rtdbSet(path, data);
  CacheService.getScriptCache().remove('SETTINGS_' + dateStr + '_' + shift);
  _fbLogUsage();
  return { success: true };
}

/**
 * Helper to determine the previous shift and date.
 */
function getPreviousShift(dateStr, shift, timeZone) {
  const shiftOrder = ['MAÑANA', 'TARDE', 'NOCHE'];
  let idx = shiftOrder.indexOf(shift);
  if (idx > 0) {
    return { date: dateStr, shift: shiftOrder[idx - 1] };
  } else {
    // Go to previous day
    let date = new Date(dateStr + 'T12:00:00');
    date.setDate(date.getDate() - 1);
    let prevDateStr = Utilities.formatDate(date, timeZone, "yyyy-MM-dd");
    return { date: prevDateStr, shift: 'NOCHE' };
  }
}

var _LOCKED_STATUSES = { DESPERFECTOS: true, SINIESTRO: true, MANTENIMIENTO: true };

function _normUnitId(id) {
  return String(id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
}

/**
 * Reads the previous shift's units (optionally filtered by sector) from RTDB.
 */
function _readPrevShiftUnits(prevDateStr, prevShift, sectorStorage, timeZone) {
  var out = [];
  try {
    var cache = CacheService.getScriptCache();
    var cacheKey = 'PREVUNITS_' + prevDateStr + '_' + prevShift + '_' + (sectorStorage || 'ALL');
    var cached = _cacheGetLarge(cache, cacheKey);
    if (cached) {
      try { return JSON.parse(cached); } catch (e) { /* cache invalido */ }
    }
    var raw = sectorStorage
      ? rtdbGet('units/' + prevDateStr + '_' + prevShift + '/' + sectorStorage)
      : rtdbGet('units/' + prevDateStr + '_' + prevShift);
    if (raw && typeof raw === 'object') {
      if (sectorStorage) {
        Object.values(raw).forEach(function(u) {
          if (u && typeof u === 'object' && u.id !== undefined) out.push(_toUnitData(u));
        });
      } else {
        Object.values(raw).forEach(function(sec) {
          if (sec && typeof sec === 'object') {
            Object.values(sec).forEach(function(u) {
              if (u && typeof u === 'object' && u.id !== undefined) out.push(_toUnitData(u));
            });
          }
        });
      }
    }
    if (out.length) {
      // Turno anterior ya cerrado: cache largo si su fecha es pasada.
      let _prevTtl = 3600;
      try {
        const _tz = Session.getScriptTimeZone();
        const _today = Utilities.formatDate(new Date(), _tz, 'yyyy-MM-dd');
        if (String(prevDateStr || '') < _today) _prevTtl = 21600;
      } catch (e) { /* keep */ }
      _cachePutLarge(cache, cacheKey, JSON.stringify(out), _prevTtl);
      return out;
    }
  } catch (e) { /* fallback */ }

  return [];
}

function _buildLockedInheritedUnit(prevU, unitId) {
  return {
    id: String(prevU.id || ''),
    unit_id: unitId,
    sector: String(prevU.sector || ''),
    type: String(prevU.type || ''),
    model: String(prevU.model || ''),
    personnel1: '',
    personnel2: '',
    plate: String(prevU.plate || ''),
    indicative: String(prevU.indicative || ''),
    radio: String(prevU.radio || ''),
    status: String(prevU.status || ''),
    reason: '',
    kmStart: '0',
    kmEnd: '0',
    totalKm: '0',
    kmRecarga: '0',
    hours: '--:-- - --:--',
    fuel: '-- / --',
    expense: 'S/ 0.00',
    fuel2: '',
    expense2: '',
    quadrant: String(prevU.quadrant || ''),
    mechanics: String(prevU.mechanics || ''),
    lugarEstado: String(prevU.lugarEstado || ''),
    motivoEstado: String(prevU.motivoEstado || ''),
    taser: '',
    bodycam: '',
    codigoBodycam: '',
    obsBodycam: '',
    codigoTaser: ''
  };
}

/**
 * If a unit was in DESPERFECTOS / SINIESTRO / MANTENIMIENTO in the previous shift,
 * it inherits that status in the current shift whenever its status is still empty.
 * Units absent from the current shift but locked in the previous one are re-added.
 */
function _inheritLockedStatuses(allUnits, dateStr, shift, sectorStorage, timeZone) {
  try {
    var prevInfo = getPreviousShift(dateStr, shift, timeZone);
    var prevUnits = _readPrevShiftUnits(prevInfo.date, prevInfo.shift, sectorStorage, timeZone);
    if (!prevUnits || prevUnits.length === 0) return allUnits;

    var prevByNorm = {};
    prevUnits.forEach(function(u) {
      var idNorm = _normUnitId(u.id);
      var sNorm = String(u.sector || '').trim().toUpperCase();
      if (idNorm && _LOCKED_STATUSES[String(u.status || '').toUpperCase()]) {
        prevByNorm[sNorm + '|' + idNorm] = u;
      }
    });
    if (Object.keys(prevByNorm).length === 0) return allUnits;

    var result = allUnits.slice();
    var idxByNorm = {};
    result.forEach(function(o, i) {
      if (o && String(o.id || '').trim()) {
        idxByNorm[String(o.sector || '').trim().toUpperCase() + '|' + _normUnitId(o.id)] = i;
      }
    });

    var updates = {};
    var hasUpdates = false;
    var timestamp = Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd HH:mm:ss');

    for (var k in prevByNorm) {
      var prevU = prevByNorm[k];
      if (idxByNorm[k] !== undefined) {
        var cur = result[idxByNorm[k]];
        if (!String(cur.status || '').trim()) {
          cur.status = String(prevU.status || '');
          cur.reason = String(cur.reason || prevU.reason || '');
          cur.lugarEstado = String(prevU.lugarEstado || '');
          cur.motivoEstado = String(prevU.motivoEstado || '');
          cur.mechanics = String(prevU.mechanics || '');
          if (cur.unit_id) {
            var curSectorStorage = toStorageSector(cur.sector || prevU.sector || '');
            var curPath = 'units/' + dateStr + '_' + shift + '/' + curSectorStorage + '/' + _sanitizeRtdbKey(cur.unit_id);
            updates[curPath] = {
              status: cur.status,
              reason: cur.reason,
              lugarEstado: cur.lugarEstado,
              motivoEstado: cur.motivoEstado,
              mechanics: cur.mechanics,
              updatedAt: timestamp
            };
            updates['_meta/units/' + dateStr + '_' + shift + '/updatedAt'] = timestamp;
            updates['_meta/units/' + dateStr + '_' + shift + '/' + curSectorStorage + '/updatedAt'] = timestamp;
            updates['_meta/units/' + dateStr + '_' + shift + '/modified_units/' + _sanitizeRtdbKey(cur.unit_id)] = { sector: curSectorStorage, updatedAt: timestamp };
            var curMonthlyIdx = _monthlyIndexKey(dateStr, shift, cur.unit_id);
            if (curMonthlyIdx) updates[curMonthlyIdx] = _monthlyIndexEntry(cur, curSectorStorage);
            hasUpdates = true;
          }
        }
      } else {
        var cleanId = k.split('|')[1];
        var uid = 'INH-' + String(prevU.sector || '').trim().toUpperCase().replace(/\s+/g, '') + '-' + cleanId + '-' + dateStr.replace(/-/g, '') + '-' + shift;
        result.push(_buildLockedInheritedUnit(prevU, uid));
        var inhSectorStorage = toStorageSector(prevU.sector || '');
        var inhPath = 'units/' + dateStr + '_' + shift + '/' + inhSectorStorage + '/' + _sanitizeRtdbKey(uid);
        updates[inhPath] = {
          date: dateStr,
          shift: shift,
          sector: inhSectorStorage,
          id: String(prevU.id || '').trim(),
          type: String(prevU.type || ''),
          model: String(prevU.model || ''),
          personnel1: '',
          personnel2: '',
          plate: String(prevU.plate || ''),
          indicative: String(prevU.indicative || ''),
          radio: String(prevU.radio || ''),
          status: String(prevU.status || ''),
          reason: '',
          kmStart: '0',
          kmEnd: '0',
          totalKm: '0',
          kmRecarga: '0',
          hours: '--:-- - --:--',
          fuel: '-- / --',
          expense: 'S/ 0.00',
          fuel2: '',
          expense2: '',
          partes: '0',
          quadrant: String(prevU.quadrant || ''),
          mechanics: String(prevU.mechanics || ''),
          unit_id: uid,
          lugarEstado: String(prevU.lugarEstado || ''),
          motivoEstado: String(prevU.motivoEstado || ''),
          taser: '',
          bodycam: '',
          codigoBodycam: '',
          obsBodycam: '',
          codigoTaser: '',
          auditLog: 'HERENCIA ESTADO BLOQUEADO @ ' + timestamp,
          updatedAt: timestamp
        };
        updates['_meta/units/' + dateStr + '_' + shift + '/updatedAt'] = timestamp;
        updates['_meta/units/' + dateStr + '_' + shift + '/' + inhSectorStorage + '/updatedAt'] = timestamp;
        updates['_meta/units/' + dateStr + '_' + shift + '/modified_units/' + _sanitizeRtdbKey(uid)] = { sector: inhSectorStorage, updatedAt: timestamp };
        var inhMonthlyIdx = _monthlyIndexKey(dateStr, shift, uid);
        if (inhMonthlyIdx) updates[inhMonthlyIdx] = _monthlyIndexEntry(updates[inhPath], inhSectorStorage);
        hasUpdates = true;
      }
    }

    if (hasUpdates) {
      try {
        _monthlyIndexTouch(updates, dateStr, timestamp);
        rtdbPatchMulti(updates);
      } catch (ePersist) {
        console.error('[inheritLockedStatuses] persist failed:', ePersist && ePersist.message);
      }
    }

    return result;
  } catch (e) {
    console.error('[inheritLockedStatuses] ERROR', e);
    return allUnits;
  }
}

/**
 * Gets the last recorded KM Final for a unit in a specific sector,
 * ensuring it's from a previous shift/day.
 */
/**
 * Lightweight check for shift timestamp changes.
 */
function checkShiftTimestamp(dateStr, shift) {
  const updatedAt = rtdbGet('_meta/units/' + dateStr + '_' + shift + '/updatedAt');
  _fbLogUsage();
  return { updatedAt: updatedAt || null };
}

/**
 * Devuelve las unidades del turno que se modificaron desde `sinceTimestamp`.
 * Lee solo el índice `modified_units` (muy pequeño: un entry por unidad cambiada),
 * no el turno completo (~397 KB).
 * @param {string} dateStr — 'YYYY-MM-DD'
 * @param {string} shift — 'MAÑANA' | 'TARDE' | 'NOCHE'
 * @param {string|null} sinceTimestamp — ISO string; si es null devuelve todas las modificadas
 * @returns {Array<{unitId:string, sector:string, updatedAt:string}>}
 */
function getChangedUnits(dateStr, shift, sinceTimestamp) {
  const result = _getChangedUnitsRaw(dateStr, shift, sinceTimestamp);
  _fbLogUsage();
  return result;
}

function _getChangedUnitsRaw(dateStr, shift, sinceTimestamp) {
  const metaPath = '_meta/units/' + dateStr + '_' + shift + '/modified_units';
  const data = rtdbGet(metaPath);
  if (!data || typeof data !== 'object') return [];
  const result = [];
  const since = sinceTimestamp ? new Date(sinceTimestamp).getTime() : 0;
  for (const unitId in data) {
    if (!Object.prototype.hasOwnProperty.call(data, unitId)) continue;
    const entry = data[unitId];
    if (!entry || typeof entry !== 'object') continue;
    const entryTime = entry.updatedAt ? new Date(entry.updatedAt).getTime() : 0;
    if (entryTime > since) {
      result.push({ unitId: unitId, sector: entry.sector || '', updatedAt: entry.updatedAt || '' });
    }
  }
  return result;
}

/**
 * Lee varias unidades individuales del turno en batch (rtdbGetAll).
 * @param {string} dateStr — 'YYYY-MM-DD'
 * @param {string} shift — 'MAÑANA' | 'TARDE' | 'NOCHE'
 * @param {Array<{unitId:string, sector:string}>} unitIds
 * @returns {Array<object>} unidades encontradas (con _unitId y _sector adjuntos)
 */
function getUnitsByIds(dateStr, shift, unitIds) {
  const out = _getUnitsByIdsRaw(dateStr, shift, unitIds);
  _fbLogUsage();
  return out;
}

function _getUnitsByIdsRaw(dateStr, shift, unitIds) {
  if (!unitIds || unitIds.length === 0) return [];
  const paths = unitIds.map(function(item) {
    return 'units/' + dateStr + '_' + shift + '/' + item.sector + '/' + item.unitId;
  });
  const results = rtdbGetAll(paths);
  const out = [];
  for (let i = 0; i < paths.length; i++) {
    const data = results[i];
    if (data && typeof data === 'object') {
      const unit = _toUnitData(data);
      unit._unitId = unitIds[i].unitId;
      unit._sector = unitIds[i].sector;
      out.push(unit);
    }
  }
  return out;
}

/**
 * Delta desde snapshot cacheado: fusiona sobre `cachedUnits` solo las unidades
 * modificadas desde `cachedUpdatedAt` (vía modified_units + lectura puntual),
 * en vez de re-descargar el turno/sector completo tras cada guardado.
 * Devuelve { units, updatedAt } o null si no es seguro aplicar delta (el
 * caller cae a la descarga completa de siempre).
 * sectorStorage=null → snapshot de turno completo; si no, solo ese sector.
 */
function _tryDeltaUnits(dateStr, shift, cachedUnits, cachedUpdatedAt, sectorStorage, resultMetaUpdatedAt) {
  try {
    if (!Array.isArray(cachedUnits) || !cachedUpdatedAt) return null;
    if (isNaN(new Date(cachedUpdatedAt).getTime())) return null;
    if (_rtdbQuotaDown()) return null;
    // Sin unit_id en el snapshot no se puede fusionar de forma fiable.
    for (var ci = 0; ci < cachedUnits.length; ci++) {
      if (!String(cachedUnits[ci].unit_id || '').trim()) return null;
    }
    var changed = _getChangedUnitsRaw(dateStr, shift, cachedUpdatedAt);
    if (!changed || changed.length === 0 || changed.length > 150) return null;

    var cachedIds = {};
    cachedUnits.forEach(function(u) { cachedIds[String(u.unit_id || '')] = true; });
    var relevant = changed.filter(function(e) {
      if (!sectorStorage) return true;
      // Del sector buscado, o una unidad que estaba en este snapshot (mudanza fuera).
      return toStorageSector(e.sector || '') === sectorStorage || !!cachedIds[String(e.unitId || '')];
    });
    if (relevant.length === 0) return null;

    var fetched = _getUnitsByIdsRaw(dateStr, shift, relevant);
    // Las unidades nunca se borran en esta app: si falta alguna pedida, algo
    // falló (cuota/red); no fusionar a medias → fallback a descarga completa.
    if (!fetched || fetched.length !== relevant.length) return null;

    var fetchedById = {};
    fetched.forEach(function(u) { fetchedById[String(u._unitId || u.unit_id || '')] = u; });

    var merged = [];
    var seen = {};
    cachedUnits.forEach(function(u) {
      var uid = String(u.unit_id || '');
      var ch = fetchedById[uid];
      if (ch) {
        seen[uid] = 1;
        var clean = _toUnitData(ch);
        if (!sectorStorage || toStorageSector(clean.sector || '') === sectorStorage) merged.push(clean);
        // Si cambió de sector y ya no pertenece a este snapshot, se retira.
      } else {
        merged.push(u);
      }
    });
    fetched.forEach(function(u) {
      var uid = String(u._unitId || u.unit_id || '');
      if (uid && !seen[uid] && !cachedIds[uid]) {
        var clean2 = _toUnitData(u);
        if (!sectorStorage || toStorageSector(clean2.sector || '') === sectorStorage) merged.push(clean2);
        seen[uid] = 1;
      }
    });
    return { units: merged, updatedAt: resultMetaUpdatedAt || cachedUpdatedAt };
  } catch (e) {
    console.warn('[delta] no aplicable, fallback a lectura completa:', e && e.message);
    return null;
  }
}

function getPreviousKmEnd(currentDateStr, currentShift, unitId, sector) {
  if (!unitId) return '0';
  const kmCache = CacheService.getScriptCache();
  let kmCacheKey = '';
  try {
    const searchId = String(unitId).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    let timeZone = 'America/Lima';
    try {
      timeZone = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID).getSpreadsheetTimeZone();
    } catch (err) {}

    // El turno previo puede tener más de un registro para la misma unidad (p.ej.
    // una copia antigua con unit_id genérico y el registro real). Se recorre el
    // bucket del sector buscando por id móvil y se prioriza el registro más
    // reciente (updatedAt) que tenga un kmStart válido.
    const prevShiftInfo = getPreviousShift(currentDateStr, currentShift, timeZone);
    const targetSector = toStorageSector(sector || '');
    kmCacheKey = 'PREVKM_' + prevShiftInfo.date + '_' + prevShiftInfo.shift + '_' + targetSector + '_' + searchId;
    const cachedKm = kmCache.get(kmCacheKey);
    if (cachedKm !== null && cachedKm !== undefined) return String(cachedKm);

    const kmPrev = _pickPrevKm(prevShiftInfo.date, prevShiftInfo.shift, targetSector, searchId);
    if (kmPrev !== null) {
      kmCache.put(kmCacheKey, String(kmPrev), 3600);
      return kmPrev;
    }

    // Fallback: read directly by the canonical unit_id path (1 specific read).
    const prevUnitId = prevShiftInfo.date.replace(/-/g, '') + '_' + prevShiftInfo.shift + '_' + targetSector + '_' + searchId;
    const found = rtdbGet('units/' + prevShiftInfo.date + '_' + prevShiftInfo.shift + '/' + targetSector + '/' + prevUnitId);
    if (found && found.kmStart) {
      kmCache.put(kmCacheKey, String(found.kmStart), 3600);
      return String(found.kmStart);
    }

    // Fallback: latest_km (kmEnd de la ultima unidad guardada con ese movil).
    const latest = rtdbGet('latest_km/' + searchId);
    const legacyKm = latest ? (latest.kmStart || latest.kmEnd) : '';
    if (legacyKm && String(legacyKm) !== '0') {
      kmCache.put(kmCacheKey, String(legacyKm), 3600);
      return String(legacyKm);
    }
  } catch (e) {
    console.error('Error in getPreviousKmEnd:', e);
  }
  // Cache corta del "sin dato" para no repetir lecturas por unidades nuevas.
  if (kmCacheKey) { try { kmCache.put(kmCacheKey, '0', 300); } catch (e2) {} }
  return '0';
}

/**
 * Busca en el bucket del turno previo el kmStart de la unidad por id móvil.
 * Si hay varias copias del mismo móvil, devuelve la del registro más reciente
 * (updatedAt); sin timestamps, se queda con el kmStart mayor (registro vigente).
 * Devuelve null si no encuentra ningún kmStart válido.
 */
function _pickPrevKm(prevDateStr, prevShift, targetSector, searchId) {
  try {
    // El turno anterior ya esta cerrado: su bucket por sector no cambia y se
    // reutiliza entre todas las unidades (antes: 1 lectura RTDB por unidad).
    const cache = CacheService.getScriptCache();
    const cacheKey = 'PREVSHIFT_' + prevDateStr + '_' + prevShift + '_' + targetSector;
    let bucket = null;
    const cached = _cacheGetLarge(cache, cacheKey);
    if (cached) {
      try { bucket = JSON.parse(cached); } catch (e) { bucket = null; }
    }
    if (!bucket) {
      bucket = rtdbGet('units/' + prevDateStr + '_' + prevShift + '/' + targetSector);
      if (bucket && typeof bucket === 'object') {
        let _kmBucketTtl = 3600;
        try {
          const _tz = Session.getScriptTimeZone();
          const _today = Utilities.formatDate(new Date(), _tz, 'yyyy-MM-dd');
          if (String(prevDateStr || '') < _today) _kmBucketTtl = 21600;
        } catch (e) { /* keep */ }
        _cachePutLarge(cache, cacheKey, JSON.stringify(bucket), _kmBucketTtl);
      }
    }
    if (!bucket || typeof bucket !== 'object') return null;

    let best = null; // { km, ts }
    Object.values(bucket).forEach(function(u) {
      if (!u || typeof u !== 'object') return;
      const uId = String(u.id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
      if (uId !== searchId) return;
      const km = String(u.kmStart || '').trim();
      if (!km || km === '0') return;
      const ts = String(u.updatedAt || '').trim();
      if (!best) { best = { km: km, ts: ts }; return; }
      if (ts && (!best.ts || ts > best.ts)) {
        best = { km: km, ts: ts };
      } else if (!best.ts && !ts) {
        if (parseFloat(km) > parseFloat(best.km)) best = { km: km, ts: ts };
      }
    });
    return best ? best.km : null;
  } catch (e) {
    console.error('[_pickPrevKm] ERROR', e);
    return null;
  }
}

/**
 * Gets the last taller entry (ingreso) for a unit that has no exit registered.
 * Searches all records in RETEN_LOG from newest to oldest.
 */
function getLastUnitTallerEntry(unitId) {
  try {
    if (!unitId) return null;
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.retenLog);
    if (!sheet) return null;

    const timeZone = ss.getSpreadsheetTimeZone();
    const rows = sheet.getDataRange().getValues();
    const searchId = String(unitId).trim().toUpperCase();

    // Search from bottom (newest) to top (oldest)
    for (let i = rows.length - 1; i >= 1; i--) {
      const row = rows[i];
      const replacedUnit = String(row[4] || '').trim().toUpperCase();
      const fechaIngreso = (row[8] instanceof Date) ? Utilities.formatDate(row[8], timeZone, 'yyyy-MM-dd') : String(row[8] || '').trim();
      const horaIngreso = (row[9] instanceof Date) ? Utilities.formatDate(row[9], timeZone, 'HH:mm') : String(row[9] || '').trim();
      const fechaSalida = (row[10] instanceof Date) ? Utilities.formatDate(row[10], timeZone, 'yyyy-MM-dd') : String(row[10] || '').trim();

      if (replacedUnit === searchId && fechaIngreso) {
        if (!fechaSalida) {
          return {
            fechaIngresoTaller: fechaIngreso,
            horaIngresoTaller: horaIngreso
          };
        }
        return null;
      }
    }
    return null;
  } catch (err) {
    console.error('[getLastUnitTallerEntry] ERROR', err);
    return null;
  }
}

/**
 * Makes a value safe to use as a single RTDB path token (key).
 * RTDB keys cannot contain . # $ [ ] / nor ASCII control chars (they corrupt
 * the path/URL). Whitespace is also collapsed since paths are concatenated
 * into fetch URLs.
 */
function _sanitizeRtdbKey(value) {
  var key = String(value === undefined || value === null ? '' : value);
  var banned = ['.', '#', '$', '[', ']', '/'];
  for (var i = 0; i < banned.length; i++) {
    key = key.split(banned[i]).join('_');
  }
  return key.replace(/\s+/g, '_').replace(/[\u0000-\u001F\u007F]/g, '_').trim();
}

/**
 * Fast single-unit save: always appends a new row. No locks, no timeouts.
 * The frontend deduplicates by unit_id on load, taking the most recent row.
 */
function _normalizePersonnelName(val) {
  return String(val || '').trim().toUpperCase().replace(/\./g, '').replace(/,/g, '').replace(/\s+/g, ' ').trim();
}

function _parseFuelValue(value) {
  const parts = String(value || '').split('/').map(function (part) { return part.trim(); });
  const type = parts[0] && parts[0] !== '--' ? parts[0] : '';
  const quantity = parts[1] && parts[1] !== '0' ? parts[1] : '';
  return { type: type, quantity: quantity };
}

function _parseAmount(value) {
  const amount = String(value || '').replace(/[^0-9.,-]/g, '').replace(',', '.');
  const parsed = parseFloat(amount);
  return isNaN(parsed) ? '' : parsed;
}

// Índice puntual de personal por turno: una hoja por (nombre, sector, tipo, rol)
// para validar duplicados sin leer el bucket completo del sector en cada guardado.
// role: 'P1' (personnel1) | 'P2' (personnel2/copiloto). El paseo de roles espeja
// las reglas actuales: P1 duplica contra P1 (y contra P2 si el tipo es CHOFER);
// P2 (solo CHOFER) duplica contra P1/P2 de CHOFER del mismo sector.
function _personnelIndexKey(nameNorm, sectorStorage, typeNorm, role) {
  var n = _sanitizeRtdbKey(nameNorm || '');
  if (!n) return '';
  return n + '_' + _sanitizeRtdbKey(sectorStorage || '') + '_' + _sanitizeRtdbKey(String(typeNorm || '').toUpperCase()) + '_' + role;
}
function _personnelIndexPath(dateStr, shift, key) {
  return 'personnel_index/' + dateStr + '_' + shift + '/' + key;
}

function _radioIndexPath(dateStr, shift, radio) {
  const r = String(radio || '').trim().toUpperCase();
  if (!r || r === '--') return null;
  const key = _sanitizeRtdbKey(r);
  if (!key) return null;
  return 'radio_index/' + dateStr + '_' + shift + '/' + key;
}

function _getRadioIndex(dateStr, shift, radio) {
  const path = _radioIndexPath(dateStr, shift, radio);
  if (!path) return null;
  try { return rtdbGet(path); } catch (e) { console.error('[radio_index] get error', e); return null; }
}

function _setRadioIndex(dateStr, shift, radio, data) {
  const path = _radioIndexPath(dateStr, shift, radio);
  if (!path) return;
  try {
    rtdbSet(path, data == null ? null : data);
  } catch (e) { console.error('[radio_index] set error', e); }
}

// Elimina las entradas del índice de radios que pertenecen a una unidad
// determinada y que ya no corresponden a la radio nueva (p. ej. cuando se
// borra la radio para reusarla en otra unidad). Evita que queden entradas
// "huérfanas" que bloquean la reutilización.
function _cleanupRadioIndexForUnit(dateStr, shift, unit_id, newRadioNorm) {
  try {
    const node = rtdbGet('radio_index/' + dateStr + '_' + shift);
    if (!node || typeof node !== 'object') return;
    const selfSan = _sanitizeRtdbKey(String(unit_id || '').trim());
    if (!selfSan) return;
    const newNorm = String(newRadioNorm || '').trim().toUpperCase();
    for (var radioKey in node) {
      if (!node.hasOwnProperty(radioKey)) continue;
      const entry = node[radioKey];
      if (!entry || typeof entry !== 'object') continue;
      const entryUid = _sanitizeRtdbKey(String(entry.unit_id || '').trim());
      if (!entryUid || entryUid !== selfSan) continue;
      const entryRadio = String(radioKey).trim().toUpperCase();
      if (entryRadio !== newNorm) {
        _setRadioIndex(dateStr, shift, entryRadio, null);
      }
    }
  } catch (e) { console.error('[radio_index cleanup] ERROR', e); }
}

function _readUnitsFromSheets(dateStr, shift) {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'SHEET_UNITS_' + dateStr + '_' + shift;
  const cached = _cacheGetLarge(cache, cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* cache invalido */ }
  }
  try {
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData);
    if (!sheet) return [];
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return [];
    const lastCol = Math.max(sheet.getLastColumn(), 34);
    // La hoja acumula meses de registros; leerla completa bloquea la carga
    // varios segundos cuando RTDB no responde. Se leen solo las ultimas filas
    // (los turnos en curso siempre estan al final).
    const MAX_ROWS = 3000;
    const startRow = Math.max(2, lastRow - MAX_ROWS + 1);
    let data = sheet.getRange(startRow, 1, lastRow - startRow + 1, lastCol).getValues();
    let firstDataRow = startRow;

    const collect = (rows) => {
      const units = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.length === 0) continue;
        if (String(row[0] || '').trim() !== String(dateStr || '').trim()) continue;
        if (String(row[1] || '').trim() !== String(shift || '').trim()) continue;
        const obj = {
          date: row[0],
          shift: row[1],
          sector: toStorageSector(row[2]),
          id: row[3],
          type: row[4],
          model: row[5],
          personnel1: row[6],
          personnel2: row[7],
          plate: row[8],
          indicative: row[9],
          radio: row[10],
          status: row[11],
          reason: row[12],
          kmStart: row[13],
          kmEnd: row[14],
          totalKm: row[15],
          kmRecarga: row[16],
          hours: row[17],
          fuel: row[18],
          expense: row[19],
          partes: row[20],
          quadrant: row[21],
          mechanics: row[22],
          unit_id: row[23],
          lugarEstado: row[24],
          motivoEstado: row[25],
          auditLog: row[26],
          taser: row[27],
          bodycam: row[28],
          codigoBodycam: row[29],
          obsBodycam: row[30],
          codigoTaser: row[31],
          fuel2: row[32],
          expense2: row[33]
        };
        try { units.push(_toUnitData(obj)); } catch (e) { units.push(obj); }
      }
      return units;
    };

    let units = collect(data);
    // Fecha antigua fuera de la ventana: se lee la hoja completa una vez.
    if (units.length === 0 && firstDataRow > 2) {
      data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
      units = collect(data);
    }
    _cachePutLarge(cache, cacheKey, JSON.stringify(units), 120);
    return units;
  } catch (e) {
    console.error('[_readUnitsFromSheets] ERROR', e);
    return [];
  }
}

function _saveUnitToSheetsFallback(dateStr, shift, sector, unitData, unitId, timestamp, auditLog) {
  try {
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData);
    if (!sheet) throw new Error('UNIT_DATA no encontrada');
    const lastRow = sheet.getLastRow();
    const lastCol = Math.max(sheet.getLastColumn(), 34);
    const MAX_ROWS = 3000;
    const startRow = Math.max(2, lastRow - MAX_ROWS + 1);
    const data = (lastRow >= startRow)
      ? sheet.getRange(startRow, 1, lastRow - startRow + 1, lastCol).getValues()
      : [];
    const uid = String(unitId || '').trim();
    const targetSectorDisp = toDisplaySector(sector);
    // Buscar por unit_id (col 23) solo en la ventana reciente
    for (let i = 0; i < data.length; i++) {
      if (String(data[i][23] || '').trim() === uid && uid) {
        // Actualizar fila
        const row = data[i].slice();
        row[0] = dateStr;
        row[1] = shift;
        row[2] = targetSectorDisp;
        row[3] = String(unitData.id || '').trim();
        row[4] = unitData.type || '';
        row[5] = unitData.model || '';
        row[6] = unitData.personnel1 || '';
        row[7] = unitData.personnel2 || '';
        row[8] = unitData.plate || '';
        row[9] = unitData.indicative || '';
        row[10] = unitData.radio || '';
        row[11] = unitData.status || '';
        row[12] = unitData.reason || '';
        row[13] = unitData.kmStart || '0';
        row[14] = unitData.kmEnd || '0';
        row[15] = unitData.totalKm || '0';
        row[16] = unitData.kmRecarga || '0';
        row[17] = unitData.hours || '';
        row[18] = unitData.fuel || '';
        row[19] = unitData.expense || '';
        row[20] = unitData.partes || '0';
        row[21] = unitData.quadrant || '';
        row[22] = unitData.mechanics || '';
        row[23] = uid;
        row[24] = unitData.lugarEstado || '';
        row[25] = unitData.motivoEstado || '';
        row[26] = auditLog || timestamp || '';
        row[27] = unitData.taser || '';
        row[28] = unitData.bodycam || '';
        row[29] = unitData.codigoBodycam || '';
        row[30] = unitData.obsBodycam || '';
        row[31] = unitData.codigoTaser || '';
        row[32] = unitData.fuel2 || '';
        row[33] = unitData.expense2 || '';
        sheet.getRange(startRow + i, 1, 1, 34).setValues([row]);
        _cacheRemoveLarge(CacheService.getScriptCache(), 'SHEET_UNITS_' + dateStr + '_' + shift);
        return { updated: true };
      }
    }
    // Crear nueva fila
    sheet.appendRow([
      dateStr,
      shift,
      targetSectorDisp,
      String(unitData.id || '').trim(),
      unitData.type || '',
      unitData.model || '',
      unitData.personnel1 || '',
      unitData.personnel2 || '',
      unitData.plate || '',
      unitData.indicative || '',
      unitData.radio || '',
      unitData.status || '',
      unitData.reason || '',
      unitData.kmStart || '0',
      unitData.kmEnd || '0',
      unitData.totalKm || '0',
      unitData.kmRecarga || '0',
      unitData.hours || '',
      unitData.fuel || '',
      unitData.expense || '',
      unitData.partes || '0',
      unitData.quadrant || '',
      unitData.mechanics || '',
      uid,
      unitData.lugarEstado || '',
      unitData.motivoEstado || '',
      auditLog || timestamp || '',
      unitData.taser || '',
      unitData.bodycam || '',
      unitData.codigoBodycam || '',
      unitData.obsBodycam || '',
      unitData.codigoTaser || '',
      unitData.fuel2 || '',
      unitData.expense2 || ''
    ]);
    _cacheRemoveLarge(CacheService.getScriptCache(), 'SHEET_UNITS_' + dateStr + '_' + shift);
    return { created: true };
  } catch (e) {
    console.error('[_saveUnitToSheetsFallback] ERROR', e);
    throw e;
  }
}

/**
 * Sincroniza registros que quedaron guardados SOLO en la hoja (Sheets) durante
 * un corte de cuota RTDB hacia Firebase. Se ejecuta cuando vuelve la cuota.
 * Body doPost: { action: "resyncSheetsToRtdb", apiKey, dateStr, shift }
 */
function resyncSheetsToRtdb(dateStr, shift) {
  try {
    const units = _readUnitsFromSheets(dateStr, shift) || [];
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const timeZone = ss.getSpreadsheetTimeZone();
    const timestamp = Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd HH:mm:ss');
    const updates = {};
    let written = 0;

    units.forEach(function (u) {
      const normId = String(u.id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
      const cleanSector = String(u.sector || '').trim().toUpperCase().replace(/\s+/g, '_');
      const unitId = String(u.unit_id || '').trim() || (normId ? dateStr.replace(/-/g, '') + '_' + shift + '_' + cleanSector + '_' + normId : '');
      if (!unitId) return;
      const p = 'units/' + dateStr + '_' + shift + '/' + cleanSector + '/' + unitId;
      updates[p] = {
        date: u.date || dateStr, shift: u.shift || shift, sector: u.sector || cleanSector,
        id: String(u.id || '').trim(), type: u.type || '', model: u.model || '',
        personnel1: u.personnel1 || '', personnel2: u.personnel2 || '', plate: u.plate || '',
        indicative: u.indicative || '', radio: u.radio || '', status: u.status || '', reason: u.reason || '',
        kmStart: u.kmStart || '0', kmEnd: u.kmEnd || '0', totalKm: u.totalKm || '0', kmRecarga: u.kmRecarga || '0',
        hours: u.hours || '', fuel: u.fuel || '', expense: u.expense || '',
        fuel2: u.fuel2 || '', expense2: u.expense2 || '', partes: u.partes || '0', quadrant: u.quadrant || '',
        mechanics: u.mechanics || '', unit_id: unitId, lugarEstado: u.lugarEstado || '', motivoEstado: u.motivoEstado || '',
        taser: u.taser || '', bodycam: u.bodycam || '', codigoBodycam: u.codigoBodycam || '', obsBodycam: u.obsBodycam || '',
        codigoTaser: u.codigoTaser || '', auditLog: u.auditLog || timestamp, updatedAt: u.updatedAt || timestamp
      };
      updates['_meta/units/' + dateStr + '_' + shift + '/updatedAt'] = timestamp;
      updates['_meta/units/' + dateStr + '_' + shift + '/' + cleanSector + '/updatedAt'] = timestamp;
      const resyncIdxKey = _monthlyIndexKey(dateStr, shift, unitId);
      if (resyncIdxKey) updates[resyncIdxKey] = _monthlyIndexEntry(updates[p], cleanSector);
      if (String(u.kmEnd || '') && String(u.kmEnd) !== '0') {
        const sid = String(u.id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
        if (sid) updates['latest_km/' + sid] = { kmEnd: u.kmEnd, updatedAt: timestamp };
      }
      written++;
    });

    if (!written) return { ok: false, escrito: 0, motivo: 'Sin unidades leidas para ' + dateStr + '_' + shift };

    _monthlyIndexTouch(updates, dateStr, timestamp);
    const res = rtdbPatchMulti(updates);
    return { ok: true, escrito: written, res: res };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function _normalizeFuelHeader(value) {
  return String(value || '').trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function _fuelVehicleType(unit) {
  const sourceType = String(unit.type || '').trim().toUpperCase();
  const model = String(unit.model || '').trim().toUpperCase();
  if (sourceType === 'MOTO' || model.indexOf('MOTO') !== -1) return 'MOTOCICLETA';
  if (model.indexOf('CAMIONETA') !== -1 || model.indexOf('PICKUP') !== -1 || model.indexOf('SUV') !== -1) return 'CAMIONETA';
  return 'AUTOMOVIL';
}

function _getFuelVehicleReference(unit) {
  const lookupKey = String(unit.id || unit.plate || '').trim().toUpperCase();
  const fallback = { brand: unit.brand || '', model: unit.model || '', year: unit.year || '', propiedad: '' };
  if (!lookupKey) return fallback;

  const cache = CacheService.getScriptCache();
  const cacheKey = 'FUEL_VEHICLE_' + lookupKey.replace(/[^A-Z0-9_-]/g, '_');
  const cached = cache.get(cacheKey);
  if (cached) {
    try { return Object.assign(fallback, JSON.parse(cached)); } catch (e) {}
  }

  try {
    const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.referenceData);
    if (!sheet) return fallback;
    const values = sheet.getDataRange().getValues();
    if (values.length < 2) return fallback;

    const headers = values[0].map(function (header) { return _normalizeFuelHeader(header); });
    const findColumn = function (names) {
      for (let i = 0; i < names.length; i++) {
        const index = headers.indexOf(_normalizeFuelHeader(names[i]));
        if (index !== -1) return index;
      }
      return -1;
    };
    const idIndex = findColumn(['MOVIL', 'CODIGO', 'ID']);
    const plateIndex = findColumn(['PLACA']);
    const brandIndex = findColumn(['MARCA']);
    const modelIndex = findColumn(['MODELO']);
    const yearIndex = findColumn(['AÑO', 'ANO', 'YEAR']);
    const propiedadIndex = findColumn(['PROPIEDAD']);

    for (let i = 1; i < values.length; i++) {
      const rowId = idIndex === -1 ? '' : String(values[i][idIndex] || '').trim().toUpperCase();
      const rowPlate = plateIndex === -1 ? '' : String(values[i][plateIndex] || '').trim().toUpperCase();
      if (rowId !== lookupKey && rowPlate !== lookupKey) continue;

      const reference = {
        brand: brandIndex === -1 ? fallback.brand : String(values[i][brandIndex] || '').trim(),
        model: modelIndex === -1 ? fallback.model : String(values[i][modelIndex] || '').trim(),
        year: yearIndex === -1 ? fallback.year : String(values[i][yearIndex] || '').trim(),
        propiedad: propiedadIndex === -1 ? fallback.propiedad : String(values[i][propiedadIndex] || '').trim()
      };
      cache.put(cacheKey, JSON.stringify(reference), 3600);
      return Object.assign(fallback, reference);
    }
  } catch (e) {
    console.error('[fuel vehicle reference] ERROR', e);
  }
  return fallback;
}

function _fuelCellDateEquals(cell, dateStr, timeZone) {
  try {
    var target = Utilities.parseDate(String(dateStr), timeZone, 'yyyy-MM-dd');
    var d = null;
    if (Object.prototype.toString.call(cell) === '[object Date]') {
      d = cell;
    } else if (cell) {
      var s = String(cell).trim().substring(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        d = Utilities.parseDate(s, timeZone, 'yyyy-MM-dd');
      } else if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(s)) {
        d = new Date(cell);
      }
    }
    if (!d || isNaN(d.getTime())) return false;
    return d.getFullYear() === target.getFullYear() &&
      d.getMonth() === target.getMonth() &&
      d.getDate() === target.getDate();
  } catch (e) { return false; }
}

function _appendFuelRecords(settings, unit, dateStr, targetSector, previousUnit, optShift, optUnitId) {
  // Toda la sincronizacion va dentro de try/catch: un error del spreadsheet
  // nunca debe bloquear el guardado en Firebase ni dejar al cliente colgado.
  try {
    const shift = optShift || '';
    const finalUnitId = String(optUnitId || unit.unit_id || '');
    const unitCode = String(unit.id || '').trim();
    const sectorNorm = String(targetSector || '').trim().toUpperCase();

    // 1. Combustibles vigentes (sin llamadas API).
    var fuels = [
      { value: unit.fuel, amount: unit.expense },
      { value: unit.fuel2, amount: unit.expense2 }
    ];
    var validFuels = [];
    fuels.forEach(function (fuel) {
      var parsed = _parseFuelValue(fuel.value);
      if (parsed.type && parsed.quantity) validFuels.push(fuel);
    });

    const fuelSpreadsheet = SpreadsheetApp.openById(APP_CONFIG.FUEL_SPREADSHEET_ID);
    let sheet = fuelSpreadsheet.getSheetByName('ABASTECIMIENTO');
    if (!sheet) sheet = fuelSpreadsheet.insertSheet('ABASTECIMIENTO');
    const spreadsheetTimeZone = fuelSpreadsheet.getSpreadsheetTimeZone();

    // Layout base solo para hoja nueva. La unica columna nueva que este codigo
    // necesita es UNIT_ID. En hojas existentes NO se agrega nada mas: si la hoja
    // usa la columna combinada 'OPERADOR C4' se respeta tal cual.
    const baseHeaders = ['OPERADOR C4', 'FECHA', 'PROPIEDAD', 'TIPO', 'SECTOR', 'MARCA', 'MODELO', 'PLACA', 'AÑO', 'CODIGO', 'CONDUCTOR', 'ODOMETRO', 'COMBUSTIBLE', 'GALONES', 'MONTO', 'HORA REGISTRO', 'UNIT_ID'];
    var lastColumn;
    var headerRow;
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, baseHeaders.length).setValues([baseHeaders]).setFontWeight('bold');
      sheet.setFrozenRows(1);
      headerRow = baseHeaders.slice();
      lastColumn = baseHeaders.length;
    } else {
      headerRow = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      // Solo agregar UNIT_ID si falta. Nada mas.
      var existingNorm = headerRow.map(function (h) { return _normalizeFuelHeader(h); });
      if (existingNorm.indexOf(_normalizeFuelHeader('UNIT_ID')) === -1) {
        sheet.getRange(1, headerRow.length + 1).setValue('UNIT_ID').setFontWeight('bold');
        headerRow = headerRow.concat(['UNIT_ID']);
      }
      lastColumn = headerRow.length;
    }
    const columnByHeader = {};
    headerRow.forEach(function (header, index) {
      const normalizedHeader = _normalizeFuelHeader(header);
      if (normalizedHeader && columnByHeader[normalizedHeader] === undefined) columnByHeader[normalizedHeader] = index;
    });
    var resolveCol = function (names) {
      for (var i = 0; i < names.length; i++) {
        var c = columnByHeader[_normalizeFuelHeader(names[i])];
        if (c !== undefined) return c;
      }
      return undefined;
    };

    const unitIdCol = resolveCol(['UNIT_ID']);
    const fechaCol = resolveCol(['FECHA']);
    const codigoCol = resolveCol(['CODIGO', 'COD', 'MOVIL']);
    const sectorCol = resolveCol(['SECTOR']);
    const turnoCol = resolveCol(['TURNO']); // defensivo: solo si existiera de antes
    const horaRegistroCol = resolveCol(['HORA REGISTRO', 'HORA_REGISTRO', 'HORAREGISTRO', 'HORA DE REGISTRO']);
    const operadorC4Col = resolveCol(['OPERADOR C4', 'OPERADORC4', 'OPERADOR_C4']);
    const operadorCol = resolveCol(['OPERADOR']);
    const c4Col = resolveCol(['C4']);

    // 2. Filas actuales de la unidad por UNIT_ID (barato, busqueda del servidor).
    var lastRow = sheet.getLastRow();
    var hitRows = [];
    if (lastRow > 1 && unitIdCol !== undefined && finalUnitId) {
      try {
        var idHits = sheet.getRange(2, unitIdCol + 1, lastRow - 1, 1)
          .createTextFinder(finalUnitId).matchEntireCell(true).matchCase(true).findAll();
        for (var i = 0; i < idHits.length; i++) hitRows.push(idHits[i].getRow());
      } catch (e) { hitRows = []; }
    }
    hitRows.sort(function (a, b) { return a - b; });

    // 3. Filas legacy (sin UNIT_ID) de la misma unidad: solo se buscan si aun
    // no hay filas con UNIT_ID (tras la primera sincronizacion ya no hace falta).
    // Nunca se toca una fila con UNIT_ID de otra unidad. Inspeccion acotada.
    if (!hitRows.length && lastRow > 1 && codigoCol !== undefined && unitCode) {
      try {
        var codeHits = sheet.getRange(2, codigoCol + 1, lastRow - 1, 1)
          .createTextFinder(unitCode).matchEntireCell(true).matchCase(false).findAll();
        var inspected = 0;
        for (var j = codeHits.length - 1; j >= 0 && inspected < 15; j--) {
          var rowNum = codeHits[j].getRow();
          inspected++;
          var rowVals = sheet.getRange(rowNum, 1, 1, lastColumn).getValues()[0];
          var rowUnitId = unitIdCol !== undefined ? String(rowVals[unitIdCol] || '').trim() : '';
          if (rowUnitId && rowUnitId !== finalUnitId) continue;
          if (fechaCol === undefined || !_fuelCellDateEquals(rowVals[fechaCol], dateStr, spreadsheetTimeZone)) continue;
          if (sectorCol !== undefined && String(rowVals[sectorCol] || '').trim().toUpperCase() !== sectorNorm) continue;
          if (turnoCol !== undefined && String(rowVals[turnoCol] || '').trim() && String(rowVals[turnoCol] || '').trim() !== String(shift || '').trim()) continue;
          hitRows.push(rowNum);
        }
      } catch (e) { console.error('[fuel sync] ERROR buscando filas legacy', e); }
      hitRows.sort(function (a, b) { return a - b; });
    }

    // 4. Si no hay combustible vigente: borrar filas previas (si las hay) y listo.
    // No se consulta la referencia vehicular.
    if (!validFuels.length) {
      if (hitRows.length) {
        try {
          hitRows.sort(function (a, b) { return b - a; });
          hitRows.forEach(function (rowNum) { sheet.deleteRow(rowNum); });
        } catch (e) { console.error('[fuel sync] ERROR borrando registros previos', e); }
      }
      return;
    }

    // 5. Si los datos de combustible son identicos a los ya guardados y la
    // cantidad de filas coincide, no hay nada que escribir (ediciones de otros
    // campos no tocan el spreadsheet).
    var prev = previousUnit || {};
    var norm = function (v) { return String(v || '').trim(); };
    var sameAsPrevious = hitRows.length === validFuels.length &&
      norm(unit.fuel) === norm(prev.fuel) &&
      norm(unit.expense) === norm(prev.expense) &&
      norm(unit.fuel2) === norm(prev.fuel2) &&
      norm(unit.expense2) === norm(prev.expense2) &&
      norm(unit.personnel1) === norm(prev.personnel1) &&
      norm(unit.plate) === norm(prev.plate) &&
      norm(unit.indicative) === norm(prev.indicative) &&
      norm(unit.kmRecarga) === norm(prev.kmRecarga) &&
      norm(unit.kmEnd) === norm(prev.kmEnd) &&
      norm(targetSector) === norm(prev.sector);
    if (sameAsPrevious) return;

    // 6. Solo aqui se consulta la referencia vehicular (hoja DATA).
    const recordDate = Utilities.parseDate(String(dateStr), spreadsheetTimeZone, 'yyyy-MM-dd');
    // Hora explicita de Lima: la zona horaria del spreadsheet puede ser otra (daba 2h menos).
    const horaRegistro = Utilities.formatDate(new Date(), 'America/Lima', 'HH:mm:ss');
    const vehicleReference = _getFuelVehicleReference(unit);
    const vehicleType = _fuelVehicleType(Object.assign({}, unit, { model: vehicleReference.model }));
    const buildRow = function (fuel) {
      const parsed = _parseFuelValue(fuel.value);
      const row = new Array(lastColumn).fill('');
      var setVal = function (col, v) { if (col !== undefined) row[col] = v; };
      // Columna combinada 'OPERADOR C4' o columnas separadas, segun la hoja.
      if (operadorC4Col !== undefined) {
        setVal(operadorC4Col, settings.operador || '');
      } else {
        setVal(operadorCol, settings.operador || '');
        setVal(c4Col, unit.indicative || '');
      }
      setVal(fechaCol, recordDate);
      setVal(resolveCol(['PROPIEDAD']), vehicleReference.propiedad);
      setVal(resolveCol(['TIPO']), vehicleType);
      setVal(sectorCol, targetSector);
      setVal(resolveCol(['MARCA']), vehicleReference.brand);
      setVal(resolveCol(['MODELO']), vehicleReference.model);
      setVal(resolveCol(['PLACA']), unit.plate || '');
      setVal(resolveCol(['AÑO', 'ANO']), vehicleReference.year);
      setVal(codigoCol, unit.id || '');
      setVal(resolveCol(['CONDUCTOR']), unit.personnel1 || '');
      setVal(resolveCol(['ODOMETRO']), unit.kmRecarga || unit.kmEnd || '');
      setVal(resolveCol(['COMBUSTIBLE']), parsed.type);
      setVal(resolveCol(['GALONES']), parseFloat(parsed.quantity) || parsed.quantity);
      setVal(resolveCol(['MONTO']), _parseAmount(fuel.amount));
      setVal(horaRegistroCol, horaRegistro);
      setVal(unitIdCol, finalUnitId);
      return row;
    };
    const newRows = [];
    validFuels.forEach(function (fuel) { newRows.push(buildRow(fuel)); });

    // 7. Reconciliar en el lugar: sobrescribir las filas existentes (sin el
    // costo de deleteRow que reordena la hoja), borrar sobrantes e insertar
    // faltantes al final.
    try {
      var overwriteCount = Math.min(hitRows.length, newRows.length);
      for (var k = 0; k < overwriteCount; k++) {
        sheet.getRange(hitRows[k], 1, 1, lastColumn).setValues([newRows[k]]);
      }
      if (hitRows.length > newRows.length) {
        var extras = hitRows.slice(newRows.length).sort(function (a, b) { return b - a; });
        extras.forEach(function (rowNum) { sheet.deleteRow(rowNum); });
      } else if (newRows.length > hitRows.length) {
        var missing = newRows.slice(hitRows.length);
        sheet.getRange(sheet.getLastRow() + 1, 1, missing.length, lastColumn).setValues(missing);
      }
    } catch (e) { console.error('[fuel sync] ERROR escribiendo registros', e); }
  } catch (e) { console.error('[fuel sync] ERROR general, se guarda solo Firebase', e); }
}

function updateUnit(dateStr, shift, settings, unit) {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const fuel2Value = String(unit.fuel2 || '').trim();
  const expense2Value = String(unit.expense2 || '').trim();
  console.log('[updateUnit] recibido: ' + JSON.stringify({
    date: dateStr,
    shift: shift,
    sector: unit.sector || '',
    unit_id: unit.unit_id || '',
    id: unit.id || '',
    fuel: unit.fuel || '',
    expense: unit.expense || '',
    fuel2: unit.fuel2,
    expense2: unit.expense2,
    fuel2Normalized: fuel2Value,
    expense2Normalized: expense2Value
  }));

  const targetSector = unit.sector ? toStorageSector(unit.sector) : toStorageSector(settings.nombrePuesto || '1A');
  const timeZone = ss.getSpreadsheetTimeZone();
  let previousUnit = null;
  if (unit.unit_id) {
    const previousUnitId = _sanitizeRtdbKey(unit.unit_id);
    const previousPath = 'units/' + dateStr + '_' + shift + '/' + targetSector + '/' + previousUnitId;
    try {
      previousUnit = rtdbGet(previousPath);
    } catch (ePrev) {
      console.warn('[updateUnit] previousUnit read failed, continuing:', ePrev && ePrev.message);
      previousUnit = null;
    }
  }

  // --- Validación anti-duplicado de personal: índice puntual por hoja ---
  // Regla (sin cambios): mismo sector + misma sección (CHOFER/MOTO/SERENO) no
  // permite el mismo nombre (personnel1, y personnel2 como copiloto en CHOFER).
  // Antes se leía el bucket completo del sector en CADA guardado; ahora se lee
  // solo la hoja personnel_index/{turno}/{nombre_sector_tipo_rol}. El escaneo
  // del bucket queda como respaldo único por turno/sector (datos previos al
  // índice): la primera vez escanea, valida con el método anterior y puebla
  // el índice en el mismo PATCH; después solo se consultan hojas.
  var newNameNorm = _normalizePersonnelName(unit.personnel1);
  var newName2Norm = _normalizePersonnelName(unit.personnel2);
  var targetTypeNorm = String(unit.type || '').trim().toUpperCase();
  var statusNorm = String(unit.status || '').trim().toUpperCase();
  var isNoPersonnelStatus = ['SIN CONDUCTOR','MANTENIMIENTO','DESPERFECTOS','SIN DOCUMENTOS','SINIESTRO','FIN APOYO','SIN OPERADOR'].indexOf(statusNorm) !== -1 || statusNorm.replace(/[.\s]/g,'') === 'TACTICOPPFF';
  var personnelIndexWrites = {};      // paths del índice a escribir en el PATCH (backfill)
  var personnelStaleToClear = [];     // hojas huérfanas detectadas al validar
  var prevPersonnelLeavesToClear = [];// hojas de la versión anterior de esta unidad
  var personnelScanDoneNow = false;   // se marca el scan solo tras PATCH exitoso
  var personnelScanKey = 'PERSONNEL_SCAN_' + dateStr + '_' + shift + '_' + targetSector;
  try {
    var personnelDupError = null;
    var selfUidForIndex = _sanitizeRtdbKey(unit.unit_id);
    // Hojas de la versión anterior (previousUnit) que este guardado reemplaza:
    // se leen solo si nombre/sector/tipo cambió (si no, el PATCH las sobrescribe).
    if (previousUnit) {
      var prevUidSan = _sanitizeRtdbKey(previousUnit.unit_id || unit.unit_id || '');
      var prevSectorForIdx = toStorageSector(previousUnit.sector || targetSector);
      var prevTypeForIdx = String(previousUnit.type || '').trim().toUpperCase();
      var prevIdxItems = [
        { name: _normalizePersonnelName(previousUnit.personnel1), role: 'P1', newName: newNameNorm },
        { name: _normalizePersonnelName(previousUnit.personnel2), role: 'P2', newName: (targetTypeNorm === 'CHOFER' ? newName2Norm : '') }
      ];
      prevIdxItems.forEach(function (it) {
        if (!it.name || !prevUidSan) return;
        var prevKey = _personnelIndexKey(it.name, prevSectorForIdx, prevTypeForIdx, it.role);
        var newKey = _personnelIndexKey(it.newName || '', targetSector, targetTypeNorm, it.role);
        if (!prevKey || prevKey === newKey) return;
        var prevEntry = null;
        try { prevEntry = rtdbGet(_personnelIndexPath(dateStr, shift, prevKey)); } catch (ePrevLeaf) { prevEntry = null; }
        if (prevEntry && _sanitizeRtdbKey(String(prevEntry.unit_id || '')) === prevUidSan) {
          prevPersonnelLeavesToClear.push(_personnelIndexPath(dateStr, shift, prevKey));
        }
      });
    }
    var checkPersonnelLeaf = function (nameNorm, role) {
      if (personnelDupError || !nameNorm) return;
      var leafKey = _personnelIndexKey(nameNorm, targetSector, targetTypeNorm, role);
      if (!leafKey) return;
      var entry = null;
      try { entry = rtdbGet(_personnelIndexPath(dateStr, shift, leafKey)); } catch (eLeaf) { entry = null; }
      if (!entry || typeof entry !== 'object') return;
      var entryUid = _sanitizeRtdbKey(String(entry.unit_id || '').trim());
      if (selfUidForIndex && entryUid === selfUidForIndex) return; // yo mismo
      var realUnit = null;
      try {
        var eSector = String(entry.sector || '').trim();
        realUnit = rtdbGet('units/' + dateStr + '_' + shift + '/' + (eSector ? toStorageSector(eSector) : targetSector) + '/' + entryUid);
      } catch (eReal) { realUnit = null; }
      var roleField = role === 'P2' ? 'personnel2' : 'personnel1';
      var isReal = !!(realUnit && typeof realUnit === 'object'
        && _normalizePersonnelName(realUnit[roleField]) === nameNorm
        && toStorageSector(realUnit.sector || entry.sector || targetSector) === targetSector
        && String(realUnit.type || '').trim().toUpperCase() === targetTypeNorm);
      if (!isReal) { personnelStaleToClear.push(_personnelIndexPath(dateStr, shift, leafKey)); return; }
      // Mismo móvil y mismo sector/sección: es esta misma unidad (su unit_id
      // pudo regenerarse); no tratarlo como duplicado de otro.
      if (_normUnitId(realUnit.id) && _normUnitId(realUnit.id) === _normUnitId(unit.id)) return;
      if (role === 'P2') {
        personnelDupError = nameNorm === newName2Norm
          ? 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel2 + '" ya está registrado en el sector ' + targetSector + ' - sección CHOFER.'
          : 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel1 + '" ya está registrado como copiloto en el sector ' + targetSector + ' - sección CHOFER.';
      } else {
        personnelDupError = nameNorm === newName2Norm
          ? 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel2 + '" ya está registrado en el sector ' + targetSector + ' - sección CHOFER.'
          : 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel1 + '" ya está registrado en el sector ' + targetSector + ' - sección ' + targetTypeNorm + '. No se permite duplicar personal en el mismo sector y sección.';
      }
    };
    if (newNameNorm && !isNoPersonnelStatus) {
      checkPersonnelLeaf(newNameNorm, 'P1');
      if (targetTypeNorm === 'CHOFER') checkPersonnelLeaf(newNameNorm, 'P2');
      if (!personnelDupError && targetTypeNorm === 'CHOFER' && newName2Norm && newName2Norm !== newNameNorm) {
        checkPersonnelLeaf(newName2Norm, 'P1');
        checkPersonnelLeaf(newName2Norm, 'P2');
      }
      if (personnelDupError) return { success: false, error: personnelDupError };
      var scanAlreadyDone = false;
      try { scanAlreadyDone = !!CacheService.getScriptCache().get(personnelScanKey); } catch (eScanFlag) { scanAlreadyDone = false; }
      if (!scanAlreadyDone) {
      var existingBySector = rtdbGet('units/' + dateStr + '_' + shift + '/' + targetSector);
      if (existingBySector) {
        var newUnitIdNorm = _sanitizeRtdbKey(unit.unit_id);
        for (var key in existingBySector) {
          if (!existingBySector.hasOwnProperty(key)) continue;
          var ex = existingBySector[key];
          if (!ex) continue;
          // Skip self (mismo unit_id)
          if (newUnitIdNorm && String(ex.unit_id || '').trim() === newUnitIdNorm) continue;
          var exTypeNorm = String(ex.type || '').trim().toUpperCase();
          // Backfill del índice puntual con lo que ya existe en el bucket
          // (se escribe en el PATCH de este mismo guardado, sin lecturas extra).
          var exStatusNorm = String(ex.status || '').trim().toUpperCase();
          var exNoPersonnel = ['SIN CONDUCTOR','MANTENIMIENTO','DESPERFECTOS','SIN DOCUMENTOS','SINIESTRO','FIN APOYO','SIN OPERADOR'].indexOf(exStatusNorm) !== -1 || exStatusNorm.replace(/[.\s]/g,'') === 'TACTICOPPFF';
          if (!exNoPersonnel) {
            var exUidForIdx = String(ex.unit_id || key || '').trim();
            var exP1NormB = _normalizePersonnelName(ex.personnel1);
            if (exP1NormB) {
              personnelIndexWrites[_personnelIndexPath(dateStr, shift, _personnelIndexKey(exP1NormB, targetSector, exTypeNorm, 'P1'))] = { unit_id: exUidForIdx, sector: targetSector, type: exTypeNorm, role: 'P1', id: String(ex.id || '') };
            }
            if (exTypeNorm === 'CHOFER') {
              var exP2NormB = _normalizePersonnelName(ex.personnel2);
              if (exP2NormB) {
                personnelIndexWrites[_personnelIndexPath(dateStr, shift, _personnelIndexKey(exP2NormB, targetSector, exTypeNorm, 'P2'))] = { unit_id: exUidForIdx, sector: targetSector, type: exTypeNorm, role: 'P2', id: String(ex.id || '') };
              }
            }
          }
          if (exTypeNorm !== targetTypeNorm) continue;
          var exNameNorm = _normalizePersonnelName(ex.personnel1);
          if (!exNameNorm) continue;
          if (exNameNorm === newNameNorm) {
            return { success: false, error: 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel1 + '" ya está registrado en el sector ' + targetSector + ' - sección ' + targetTypeNorm + '. No se permite duplicar personal en el mismo sector y sección.' };
          }
          if (targetTypeNorm === 'CHOFER') {
            var exP2Norm = _normalizePersonnelName(ex.personnel2);
            if (exP2Norm && exP2Norm === newNameNorm) {
              return { success: false, error: 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel1 + '" ya está registrado como copiloto en el sector ' + targetSector + ' - sección CHOFER.' };
            }
          }
        }
        // Validar personnel2 (copiloto) también
        if (targetTypeNorm === 'CHOFER' && newName2Norm) {
          if (newName2Norm === newNameNorm) {
            return { success: false, error: 'DUPLICATE_PERSONNEL: El chofer y copiloto no pueden ser la misma persona.' };
          }
          for (var key2 in existingBySector) {
            if (!existingBySector.hasOwnProperty(key2)) continue;
            var ex2 = existingBySector[key2];
            if (!ex2) continue;
            if (newUnitIdNorm && String(ex2.unit_id || '').trim() === newUnitIdNorm) continue;
            if (String(ex2.type || '').trim().toUpperCase() !== 'CHOFER') continue;
            var ex2P1 = _normalizePersonnelName(ex2.personnel1);
            var ex2P2 = _normalizePersonnelName(ex2.personnel2);
            if (ex2P1 === newName2Norm || ex2P2 === newName2Norm) {
              return { success: false, error: 'DUPLICATE_PERSONNEL: El nombre "' + unit.personnel2 + '" ya está registrado en el sector ' + targetSector + ' - sección CHOFER.' };
            }
          }
        }
        // Escaneo de respaldo completado (sin error): el índice queda poblado
        // para este sector; recién tras el PATCH exitoso se marca el flag.
        personnelScanDoneNow = true;
        }
      }
    }
  } catch (e) { /* no bloquear guardado por error de validación, loggear */ console.error('[updateUnit duplicate check] ERROR', e); }

  // --- Validación anti-duplicado de radio: una radio no puede estar registrada
  // en dos unidades del turno, sin importar el sector (2A, COVV, etc.).
  // Usa índice radio_index/{turno}/{radio} para evitar leer todo el árbol del turno.
  var oldRadioNorm = previousUnit ? String(previousUnit.radio || '').trim().toUpperCase() : '';
  var newRadioNorm = String(unit.radio || '').trim().toUpperCase();
  // Entrada "huerfana" del indice de radios que debe borrarse; se acumula aqui
  // para incluirla en el PATCH multiple (evita un rtdbSet extra).
  var staleRadioToClear = '';
  // Lecturas puntuales del índice (antes: nodo radio_index completo en cada
  // guardado). Solo se lee la hoja de la radio nueva y, si cambió, la de la
  // radio anterior de esta unidad (previousUnit) para limpiarla en el PATCH
  // únicamente si apunta a esta misma unidad.
  var oldRadioEntryIsSelf = false;
   // Escaneo del turno completo (respaldo para datos previos al índice) como
   // máximo una vez por turno (flag en cache). Si la hoja de la radio existe,
   // el índice está en uso y se omite el escaneo marcando el flag.
   var _radioScanDone = false;
   try { _radioScanDone = !!CacheService.getScriptCache().get('RADIO_SCAN_' + dateStr + '_' + shift); } catch (eRs) { _radioScanDone = false; }
  try {
    if (oldRadioNorm && oldRadioNorm !== '--' && oldRadioNorm !== newRadioNorm) {
      var oldRadioEntry = null;
      try { oldRadioEntry = rtdbGet('radio_index/' + dateStr + '_' + shift + '/' + _sanitizeRtdbKey(oldRadioNorm)); } catch (eOldRadio) { oldRadioEntry = null; }
      var selfUidForRadio = _sanitizeRtdbKey(unit.unit_id);
      if (oldRadioEntry && selfUidForRadio && _sanitizeRtdbKey(String(oldRadioEntry.unit_id || '')) === selfUidForRadio) {
        oldRadioEntryIsSelf = true;
      }
    }
    if (newRadioNorm && newRadioNorm !== '--') {
      var selfUidNorm = _sanitizeRtdbKey(unit.unit_id);
      var radioIdxEntry = null;
      try { radioIdxEntry = rtdbGet('radio_index/' + dateStr + '_' + shift + '/' + _sanitizeRtdbKey(newRadioNorm)); } catch (eRi) { radioIdxEntry = null; }
      if (radioIdxEntry) {
        try { CacheService.getScriptCache().put('RADIO_SCAN_' + dateStr + '_' + shift, '1', 21600); } catch (eFlag0) { /* ignore */ }
        var idxUid = String(radioIdxEntry.unit_id || '').trim();
        var idxUidSan = _sanitizeRtdbKey(idxUid);
        var selfUidSan = selfUidNorm;
        if (idxUidSan && selfUidSan && idxUidSan !== selfUidSan) {
          // Verificar si la entrada es "huérfana": la unidad referenciada
          // ya no tiene esa radio (p. ej. se borró para reusarla). En ese
          // caso se limpia el índice y se permite la reutilización.
          var isStale = false;
          try {
            var staleSector = String(radioIdxEntry.sector || '').trim();
            var stalePath = 'units/' + dateStr + '_' + shift + '/' + (staleSector ? toStorageSector(staleSector) : '') + '/' + _sanitizeRtdbKey(idxUid);
            var staleUnit = rtdbGet(stalePath);
            if (staleUnit && typeof staleUnit === 'object') {
              var staleRadio = String(staleUnit.radio || '').trim().toUpperCase();
              if (staleRadio !== newRadioNorm) isStale = true;
            } else {
              // La unidad ya no existe: entrada huérfana.
              isStale = true;
            }
          } catch (eStale) { isStale = true; }
          if (isStale) {
            staleRadioToClear = newRadioNorm;
          } else {
            var dupSector = String(radioIdxEntry.sector || '').trim();
            var dupMovil = String(radioIdxEntry.id || radioIdxEntry.movil || '').trim();
            var dupMsg = 'DUPLICATE_RADIO: Radio ya registrada.';
            if (dupMovil) dupMsg += ' Móvil: ' + dupMovil + '.';
            if (dupSector) dupMsg += ' Sector: ' + dupSector.toUpperCase().replace(/^SECTOR\s+/, '').replace(/_/g, ' ') + '.';
            return { success: false, error: dupMsg };
          }
        }
      } else if (!_radioScanDone) {
        // Índice vacío: construirlo una sola vez leyendo todo el turno y registrar entradas
        // (se ejecuta como máximo una vez por turno gracias al flag en cache).
        try {
          var shiftTreeIdx = rtdbGet('units/' + dateStr + '_' + shift);
          if (shiftTreeIdx) {
            for (var secKeyI in shiftTreeIdx) {
              if (!shiftTreeIdx.hasOwnProperty(secKeyI)) continue;
              var bucketI = shiftTreeIdx[secKeyI];
              if (!bucketI || typeof bucketI !== 'object') continue;
              for (var ukeyI in bucketI) {
                if (!bucketI.hasOwnProperty(ukeyI)) continue;
                var exuI = bucketI[ukeyI];
                if (!exuI || typeof exuI !== 'object') continue;
                var exuUid = String(exuI.unit_id || ukeyI || '').trim();
                if (selfUidNorm && _sanitizeRtdbKey(exuUid) === selfUidNorm) continue;
                var exr = String(exuI.radio || '').trim().toUpperCase();
                if (exr && exr !== '--') {
                  // (no se escribe indice aqui para ahorrar urlfetch)
                  if (exr === newRadioNorm) {
                    var dupSector2 = String(exuI.sector || secKeyI).trim();
                    var dupMovil2 = String(exuI.id || '').trim();
                    var dupMsg2 = 'DUPLICATE_RADIO: Radio ya registrada.';
                    if (dupMovil2) dupMsg2 += ' Móvil: ' + dupMovil2 + '.';
                    if (dupSector2) dupMsg2 += ' Sector: ' + dupSector2.toUpperCase().replace(/^SECTOR\s+/, '').replace(/_/g, ' ') + '.';
                    return { success: false, error: dupMsg2 };
                  }
                }
              }
            }
          }
        } catch (e2) { console.error('[updateUnit radio index build] ERROR', e2); }
        // Marcar el escaneo como realizado para no repetirlo en este turno.
        try { CacheService.getScriptCache().put('RADIO_SCAN_' + dateStr + '_' + shift, '1', 21600); } catch (eFlag) { /* ignore */ }
      }
    }
  } catch (e) { /* no bloquear guardado por error de validación, loggear */ console.error('[updateUnit radio duplicate check] ERROR', e); }

  const email = Session.getActiveUser().getEmail();
  const timestamp = Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd HH:mm:ss');
  let auditLog = timestamp;
  if (email) auditLog = email + ' @ ' + auditLog;
  if (settings && settings.operador && settings.operador.trim()) auditLog = settings.operador.trim() + ' / ' + auditLog;

  let unit_id = unit.unit_id || '';
  if (!unit_id || unit_id === 'undefined' || unit_id.startsWith('TEMP-') || unit_id.startsWith('UID-') || unit_id.startsWith('DEF-') || unit_id.startsWith('LEGACY-') || !unit_id.includes(shift)) {
    const cleanDate = dateStr.replace(/-/g, '');
    const cleanId = String(unit.id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    const cleanSector = String(targetSector || '').trim().toUpperCase().replace(/\s+/g, '_');
    if (cleanId) {
      unit_id = cleanDate + '_' + shift + '_' + cleanSector + '_' + cleanId;
    } else if (!unit_id || unit_id === 'undefined' || unit_id.startsWith('TEMP-') || unit_id.startsWith('LEGACY-') || !unit_id.includes(shift)) {
      // Sin id movil: se genera un unit_id unico y escopado por fecha+turno+sector.
      // Antes se conservaba un id generico (LEGACY-0, TEMP-...) que se repetia entre
      // sectores/turnos y hacia que el backup descartara esos registros.
      unit_id = 'UID-' + cleanDate + '_' + shift + '_' + cleanSector + '-' + Utilities.getUuid().substring(0, 8).toUpperCase();
    }
    // Si ya venia un UID-/DEF- bien formado (con turno) se conserva para no duplicar.
  }
  unit_id = _sanitizeRtdbKey(unit_id);

  const data = {
    date: dateStr,
    shift: shift,
    sector: targetSector,
    id: String(unit.id || '').trim(),
    type: unit.type,
    model: unit.model || '',
    personnel1: unit.personnel1 || '',
    personnel2: unit.personnel2 || '',
    plate: unit.plate || '',
    indicative: unit.indicative || '',
    radio: unit.radio || '',
    status: unit.status || '',
    disponible: previousUnit ? previousUnit.disponible !== false : true,
    disponiblePor: previousUnit && previousUnit.disponible === false ? String(previousUnit.disponiblePor || '') : '',
    reason: unit.reason || '',
    kmStart: unit.kmStart || '0',
    kmEnd: unit.kmEnd || '0',
    totalKm: unit.totalKm || '0',
    kmRecarga: unit.kmRecarga || '0',
    hours: unit.hours || '',
    fuel: unit.fuel || '',
    expense: unit.expense || '',
    fuel2: fuel2Value,
    expense2: expense2Value,
    partes: '0',
    quadrant: unit.quadrant || '',
    mechanics: unit.mechanics || '',
    unit_id: unit_id,
    lugarEstado: unit.lugarEstado || '',
    motivoEstado: unit.motivoEstado || '',
    taser: unit.taser || '',
    bodycam: unit.bodycam || '',
    codigoBodycam: unit.codigoBodycam || '',
    obsBodycam: unit.obsBodycam || '',
    codigoTaser: unit.codigoTaser || '',
    auditLog: auditLog,
    updatedAt: timestamp
  };

  const unitPath = 'units/' + dateStr + '_' + shift + '/' + targetSector + '/' + unit_id;
  console.log('[updateUnit] Persisting unit ' + unitPath + ' fuel2=' + fuel2Value + ' expense2=' + expense2Value);

  // Multi-path PATCH: una sola llamada UrlFetch para unidad + meta +
  // latest_km + indice de radios (+ puente KM).
  const updates = {};
  updates[unitPath] = data;
  // Claves no solapadas: se escribe solo el campo updatedAt (PATCH mezcla),
  // evitando perder los metadatos de los demas sectores.
  updates['_meta/units/' + dateStr + '_' + shift + '/updatedAt'] = timestamp;
  updates['_meta/units/' + dateStr + '_' + shift + '/' + targetSector + '/updatedAt'] = timestamp;
  // Índice de unidades modificadas desde el último sondeo: permite al frontend
  // descargar solo las unidades que cambiaron en lugar de todo el turno (~397 KB).
  updates['_meta/units/' + dateStr + '_' + shift + '/modified_units/' + unit_id] = {
    sector: targetSector,
    updatedAt: timestamp
  };
  // Índice mensual compacto para el calendario de patrullaje: viaja en el mismo
  // PATCH, sin peticiones extra.
  const monthlyIdxKey = _monthlyIndexKey(dateStr, shift, unit_id);
  if (monthlyIdxKey) {
    updates[monthlyIdxKey] = _monthlyIndexEntry(data, targetSector);
    _monthlyIndexTouch(updates, dateStr, timestamp);
  }

  if (unit.id && unit.kmEnd && unit.kmEnd !== '0') {
    const searchId = String(unit.id).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    updates['latest_km/' + searchId] = { kmEnd: unit.kmEnd, updatedAt: timestamp };
  }

  try {
    // Limpieza de la radio anterior de ESTA unidad (hoja verificada arriba)
    // en vez de recorrer el índice completo buscando entradas suyas.
    if (oldRadioEntryIsSelf) {
      updates['radio_index/' + dateStr + '_' + shift + '/' + _sanitizeRtdbKey(oldRadioNorm)] = null;
    }
    if (staleRadioToClear) {
      updates['radio_index/' + dateStr + '_' + shift + '/' + _sanitizeRtdbKey(staleRadioToClear)] = null;
    }
    if (newRadioNorm && newRadioNorm !== '--') {
      updates['radio_index/' + dateStr + '_' + shift + '/' + _sanitizeRtdbKey(newRadioNorm)] = {
        unit_id: unit_id,
        sector: targetSector,
        id: String(unit.id || '').trim()
      };
    }
  } catch (eIdx) { console.warn('[updateUnit radio index update] ERROR', eIdx && eIdx.message); }

  // Mantenimiento del índice puntual de personal en el mismo PATCH.
  try {
    personnelStaleToClear.forEach(function (p) { updates[p] = null; });
    prevPersonnelLeavesToClear.forEach(function (p) { updates[p] = null; });
    for (var bwKey in personnelIndexWrites) {
      if (personnelIndexWrites.hasOwnProperty(bwKey)) updates[bwKey] = personnelIndexWrites[bwKey];
    }
    var finTypeNorm = String(data.type || '').trim().toUpperCase();
    var finStatusNorm = String(data.status || '').trim().toUpperCase();
    var finNoPersonnel = ['SIN CONDUCTOR','MANTENIMIENTO','DESPERFECTOS','SIN DOCUMENTOS','SINIESTRO','FIN APOYO','SIN OPERADOR'].indexOf(finStatusNorm) !== -1 || finStatusNorm.replace(/[.\s]/g,'') === 'TACTICOPPFF';
    if (!finNoPersonnel) {
      var finP1 = _normalizePersonnelName(data.personnel1);
      if (finP1) {
        updates[_personnelIndexPath(dateStr, shift, _personnelIndexKey(finP1, targetSector, finTypeNorm, 'P1'))] = { unit_id: unit_id, sector: targetSector, type: finTypeNorm, role: 'P1', id: String(data.id || '') };
      }
      if (finTypeNorm === 'CHOFER') {
        var finP2 = _normalizePersonnelName(data.personnel2);
        if (finP2) {
          updates[_personnelIndexPath(dateStr, shift, _personnelIndexKey(finP2, targetSector, finTypeNorm, 'P2'))] = { unit_id: unit_id, sector: targetSector, type: finTypeNorm, role: 'P2', id: String(data.id || '') };
        }
      }
    }
  } catch (ePersIdx) { console.warn('[updateUnit personnel index update] ERROR', ePersIdx && ePersIdx.message); }

  let prevShiftInfo = null;
  if (unit.id && unit.kmStart && unit.kmStart !== '0') {
    prevShiftInfo = getPreviousShift(dateStr, shift, timeZone);
    try {
      const cleanId = String(unit.id).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
      const prevUnitId = prevShiftInfo.date.replace(/-/g, '') + '_' + prevShiftInfo.shift + '_' + targetSector + '_' + cleanId;
      const prevPath = 'units/' + prevShiftInfo.date + '_' + prevShiftInfo.shift + '/' + targetSector + '/' + prevUnitId;
      const found = rtdbGet(prevPath);
      if (found && found.kmStart) {
        const newKmEnd = parseFloat(unit.kmStart) || 0;
        const origKmStart = parseFloat(found.kmStart) || 0;
        found.kmEnd = unit.kmStart;
        found.totalKm = newKmEnd >= origKmStart ? (newKmEnd - origKmStart).toFixed(1) : '0';
        found.updatedAt = timestamp;
        updates[prevPath] = found;
        updates['_meta/units/' + prevShiftInfo.date + '_' + prevShiftInfo.shift + '/updatedAt'] = timestamp;
      }
    } catch (ePrevKm) { console.warn('[updateUnit] prev km bridge skipped:', ePrevKm && ePrevKm.message); }
  }

  try {
    rtdbPatchMulti(updates);
  } catch (eRtdb) {
    console.error('[updateUnit] RTDB fallo, usando fallback a Sheets:', eRtdb.message);
    try {
      _saveUnitToSheetsFallback(dateStr, shift, targetSector, data, unit_id, timestamp, auditLog);
    } catch (eSh) {
      console.error('[updateUnit] Sheets fallback tambien fallo:', eSh.message);
      throw eRtdb;
    }
    try {
      const cache2 = CacheService.getScriptCache();
      _cacheRemoveLarge(cache2, 'UNITS_' + dateStr + '_' + shift);
      _cacheRemoveLarge(cache2, 'UNITS_' + dateStr + '_' + shift + '_' + targetSector);
      _cacheRemoveLarge(cache2, 'SHEET_UNITS_' + dateStr + '_' + shift);
    } catch (c) {}
    _fbLogUsage();
    return {
      success: true,
      unit_id: unit_id,
      created: true,
      fuel2: fuel2Value,
      expense2: expense2Value,
      source: 'sheets_fallback',
      auth: _authInfo()
    };
  }

  // Optimizacion: no abrir la hoja de combustible si ni la unidad actual ni la
  // anterior tienen combustible (caso tipico de serenos en C4/COVV).
  var _hasFuelNow = !!_parseFuelValue(unit.fuel).type || !!_parseFuelValue(unit.fuel2).type;
  var _prevU = previousUnit || {};
  var _hasFuelPrev = !!_parseFuelValue(_prevU.fuel).type || !!_parseFuelValue(_prevU.fuel2).type;
  if (_hasFuelNow || _hasFuelPrev) {
    _appendFuelRecords(settings || {}, unit, dateStr, targetSector, previousUnit, shift, unit_id);
  }

  // El PATCH ya persistió el backfill del índice: marcar el escaneo como hecho.
  if (personnelScanDoneNow) {
    try { CacheService.getScriptCache().put(personnelScanKey, '1', 21600); } catch (eScanSet) { /* ignore */ }
  }

  const cache = CacheService.getScriptCache();
  // Parchear los snapshots cacheados con la unidad recién guardada en vez de
  // borrarlos: el siguiente lector encuentra la caché al día (o aplica delta
  // desde ella) en vez de re-descargar turno/sector completos desde RTDB.
  // Si no había snapshot utilizable, se borra (comportamiento anterior).
  var _unitsCacheTtl = (String(dateStr || '') < Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd')) ? 21600 : 3600;
  var _patchedUnitForCache = _toUnitData(data);
  if (!_patchUnitsCache(cache, 'UNITS_' + dateStr + '_' + shift, _patchedUnitForCache, timestamp, _unitsCacheTtl)) {
    _cacheRemoveLarge(cache, 'UNITS_' + dateStr + '_' + shift);
  }
  if (!_patchUnitsCache(cache, 'UNITS_' + dateStr + '_' + shift + '_' + targetSector, _patchedUnitForCache, timestamp, _unitsCacheTtl)) {
    _cacheRemoveLarge(cache, 'UNITS_' + dateStr + '_' + shift + '_' + targetSector);
  }
  // Si la unidad venía de otro sector, la caché del sector anterior queda obsoleta.
  if (previousUnit && previousUnit.sector && toStorageSector(previousUnit.sector) !== targetSector) {
    _cacheRemoveLarge(cache, 'UNITS_' + dateStr + '_' + shift + '_' + toStorageSector(previousUnit.sector));
  }
  _cacheRemoveLarge(cache, 'SHEET_UNITS_' + dateStr + '_' + shift);
  if (prevShiftInfo) {
    try { _cacheRemoveLarge(cache, 'UNITS_' + prevShiftInfo.date + '_' + prevShiftInfo.shift); } catch (e) {}
  }
  _fbLogUsage();
  return {
    success: true,
    unit_id: unit_id,
    created: true,
    fuel2: fuel2Value,
    expense2: expense2Value,
    auth: _authInfo()
  };
}

/**
 * Toggle rápido de disponibilidad desde la vista del despachador.
 * Es una marca independiente del estado operativo: no modifica `status`
 * y, por lo tanto, no afecta la operatividad ni los reportes.
 */
function setUnitAvailability(dateStr, shift, sector, unitId, disponible, sessionToken) {
  const token = String(sessionToken || '').trim();
  const authenticatedUser = token
    ? String(CacheService.getScriptCache().get('LOGIN_SESSION_' + token) || '').trim().toUpperCase()
    : '';
  if (!authenticatedUser) {
    return { success: false, error: 'La sesión venció o no es válida. Cierre sesión e ingrese nuevamente.' };
  }

  const date = String(dateStr || '').trim();
  const turno = String(shift || '').trim().toUpperCase();
  const storageSector = toStorageSector(sector);
  const key = _sanitizeRtdbKey(unitId);

  if (!date || !turno || !storageSector || !key) {
    return { success: false, error: 'Parámetros incompletos para cambiar la disponibilidad.' };
  }

  const value = disponible !== false;
  const unitPath = 'units/' + date + '_' + turno + '/' + storageSector + '/' + key;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return { success: false, error: 'No se pudo cambiar la disponibilidad porque hay otra actualización en curso.' };
  }
  // Milisegundos para que dos clics de usuarios distintos en el mismo segundo
  // también disparen el sondeo de los demas.
  const timestamp = new Date().toISOString();

  try {
    const current = rtdbGet(unitPath);
    if (!current || typeof current !== 'object') {
      return { success: false, error: 'No se encontró la unidad ' + key + ' en el turno indicado.' };
    }

    const owner = String(current.disponiblePor || '').trim().toUpperCase();
    if (current.disponible === false && !owner) {
      return { success: false, error: 'Este recurso fue deshabilitado sin registrar al operador. Solicite apoyo a un supervisor.' };
    }
    if (current.disponible === false && owner !== authenticatedUser) {
      return { success: false, error: 'Solo el operador que deshabilitó este recurso puede habilitarlo.' };
    }

    const metaBase = '_meta/units/' + date + '_' + turno;
    const updates = {};
    updates[unitPath + '/disponible'] = value;
    updates[unitPath + '/disponiblePor'] = value ? null : authenticatedUser;
    // Sin estos metas el polling (global y por sector) respondería `noChanges`.
    updates[metaBase + '/updatedAt'] = timestamp;
    updates[metaBase + '/' + storageSector + '/updatedAt'] = timestamp;
    // Índice de unidades modificadas: permite sondeo selectivo por unidad.
    updates[metaBase + '/modified_units/' + key] = {
      sector: storageSector,
      updatedAt: timestamp
    };
    rtdbPatchMulti(updates);

    const cache = CacheService.getScriptCache();
    // Parchear snapshots (esta función ya tiene el ScriptLock) en vez de
    // borrarlos; si no había snapshot utilizable, borrar como antes.
    var _availTtl = (String(date || '') < Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd')) ? 21600 : 3600;
    var _patchAvail = function (units) {
      var foundAvail = false;
      for (var ai = 0; ai < units.length; ai++) {
        if (String(units[ai].unit_id || '') === key) {
          units[ai].disponible = value;
          units[ai].disponiblePor = value ? '' : authenticatedUser;
          foundAvail = true;
        }
      }
      return foundAvail;
    };
    if (!_mutateUnitsCache(cache, 'UNITS_' + date + '_' + turno, timestamp, _availTtl, _patchAvail, true)) {
      _cacheRemoveLarge(cache, 'UNITS_' + date + '_' + turno);
    }
    if (!_mutateUnitsCache(cache, 'UNITS_' + date + '_' + turno + '_' + storageSector, timestamp, _availTtl, _patchAvail, true)) {
      _cacheRemoveLarge(cache, 'UNITS_' + date + '_' + turno + '_' + storageSector);
    }
    _cacheRemoveLarge(cache, 'SHEET_UNITS_' + date + '_' + turno);
    _fbLogUsage();
    return { success: true, disponible: value, auth: _authInfo() };
  } catch (e) {
    console.error('[setUnitAvailability] ERROR', e && e.message ? e.message : e);
    return { success: false, error: 'No se pudo guardar la disponibilidad: ' + (e && e.message ? e.message : String(e)) };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Searches VEHICULOS_RQ sheet by plate (partial match).
 */
function searchVehicles(searchTerm, marcaFilter, modeloFilter) {
  const ss = SpreadsheetApp.openById(APP_CONFIG.VEHICLE_RQ_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('RQ');
  if (!sheet) return [];

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];

  const headers = data[0].map(function(h) { return String(h).toLowerCase().trim(); });
  var colMap = {};
  headers.forEach(function(h, i) { colMap[h] = i; });

  // Columna de imagen: 'url_img' exacto o variante (URL IMG, IMAGEN, FOTO...)
  var urlImgIdx = colMap['url_img'];
  if (urlImgIdx === undefined) {
    for (var uhi = 0; uhi < headers.length; uhi++) {
      var uhh = String(headers[uhi]).toLowerCase().trim();
      if ((uhh.indexOf('url') !== -1 && uhh.indexOf('img') !== -1) || uhh === 'imagen' || uhh === 'foto' || uhh === 'fotografia') {
        urlImgIdx = uhi;
        break;
      }
    }
  }

  var term = String(searchTerm || '').toLowerCase().trim();
  var marcaF = String(marcaFilter || '').toLowerCase().trim();
  var modeloF = String(modeloFilter || '').toLowerCase().trim();
  var results = [];

  for (var i = 1; i < data.length; i++) {
    var row = data[i];
    var plate = colMap['placa'] !== undefined ? String(row[colMap['placa']] || '').toLowerCase().trim() : '';
    var marca = colMap['marca'] !== undefined ? String(row[colMap['marca']] || '').toLowerCase().trim() : '';
    var modelo = colMap['modelo'] !== undefined ? String(row[colMap['modelo']] || '').toLowerCase().trim() : '';

    // Búsqueda solo por placa (se ignoran guiones/espacios: ABC123 = ABC-123)
    // más filtros aparte de marca y modelo (vacíos = sin filtro)
    var plateNorm = plate.replace(/[^a-z0-9]/g, '');
    var termNorm = term.replace(/[^a-z0-9]/g, '');
    var okPlate = !term || (termNorm && plateNorm.indexOf(termNorm) !== -1);
    var okMarca = !marcaF || marca.indexOf(marcaF) !== -1;
    var okModelo = !modeloF || modelo.indexOf(modeloF) !== -1;
    if (okPlate && okMarca && okModelo) {
      results.push({
        operador: colMap['operador'] !== undefined ? String(row[colMap['operador']] || '') : '',
        sade: colMap['sade'] !== undefined ? cellToStr(row[colMap['sade']], ss.getSpreadsheetTimeZone()) : '',
        fecha: colMap['fecha'] !== undefined ? cellToStr(row[colMap['fecha']], ss.getSpreadsheetTimeZone()) : '',
        tipo: colMap['tipo'] !== undefined ? String(row[colMap['tipo']] || '') : '',
        marca: colMap['marca'] !== undefined ? String(row[colMap['marca']] || '') : '',
        modelo: colMap['modelo'] !== undefined ? String(row[colMap['modelo']] || '') : '',
        color: colMap['color'] !== undefined ? String(row[colMap['color']] || '') : '',
        placa: colMap['placa'] !== undefined ? String(row[colMap['placa']] || '') : '',
        estado: colMap['estado'] !== undefined ? String(row[colMap['estado']] || '') : '',
        relato: colMap['relato'] !== undefined ? String(row[colMap['relato']] || '') : '',
        tipoDelito: colMap['tipo_delito'] !== undefined ? String(row[colMap['tipo_delito']] || '') : '',
        subtipoDelito: colMap['subtipo_delito'] !== undefined ? String(row[colMap['subtipo_delito']] || '') : '',
        sector: colMap['sector'] !== undefined ? String(row[colMap['sector']] || '') : '',
        cuadrante: colMap['cuadrante'] !== undefined ? cellToStr(row[colMap['cuadrante']], ss.getSpreadsheetTimeZone()) : '',
        urlImg: (urlImgIdx === undefined || urlImgIdx === -1) ? '' : String(row[urlImgIdx] || ''),
        propietario: colMap['propietario'] !== undefined ? String(row[colMap['propietario']] || '') : '',
        origen: colMap['origen'] !== undefined ? String(row[colMap['origen']] || '') : '',
        // Número de fila en la hoja (1-based, incluida la cabecera): permite editar el registro
        _row: i + 1,
      });
    }
  }

  return results;
}

/**
 * Returns all unique plates from VEHICULOS_RQ for autocomplete.
 */
function getVehiclePlates() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.VEHICLE_RQ_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('RQ');
  if (!sheet) return [];

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];

  const headers = data[0].map(function(h) { return String(h).toLowerCase().trim(); });
  var placaIdx = headers.indexOf('placa');
  if (placaIdx === -1) return [];

  var plates = [];
  var seen = {};
  for (var i = 1; i < data.length; i++) {
    var plate = String(data[i][placaIdx] || '').trim().toUpperCase();
    if (plate && !seen[plate]) {
      seen[plate] = true;
      plates.push(plate);
    }
  }
  return plates.sort();
}

/**
 * Returns all unique marca values from VEHICULOS_RQ for the brand filter.
 */
function getVehicleMarcas() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.VEHICLE_RQ_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('RQ');
  if (!sheet) return [];

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];

  const headers = data[0].map(function(h) { return String(h).toLowerCase().trim(); });
  var marcaIdx = headers.indexOf('marca');
  if (marcaIdx === -1) return [];

  var marcas = [];
  var seen = {};
  for (var i = 1; i < data.length; i++) {
    var marca = String(data[i][marcaIdx] || '').trim().toUpperCase();
    if (marca && !seen[marca]) {
      seen[marca] = true;
      marcas.push(marca);
    }
  }
  return marcas.sort();
}

/**
 * Returns distinct tipo_delito values and subtipos grouped by tipo from VEHICULOS_RQ.
 */
function getVehicleDelitos() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.VEHICLE_RQ_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('RQ');
  if (!sheet) return { tipos: [], porTipo: {} };

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return { tipos: [], porTipo: {} };

  const headers = data[0].map(function(h) { return String(h).toLowerCase().trim(); });
  var tipoIdx = headers.indexOf('tipo_delito');
  var subIdx = headers.indexOf('subtipo_delito');

  var tipoSeen = {};
  var porTipo = {};
  for (var i = 1; i < data.length; i++) {
    var t = tipoIdx !== -1 ? String(data[i][tipoIdx] || '').trim().toUpperCase() : '';
    var s = subIdx !== -1 ? String(data[i][subIdx] || '').trim().toUpperCase() : '';
    if (t) tipoSeen[t] = true;
    if (t && s) {
      if (!porTipo[t]) porTipo[t] = [];
      if (porTipo[t].indexOf(s) === -1) porTipo[t].push(s);
    }
  }
  var tipos = Object.keys(tipoSeen).sort();
  Object.keys(porTipo).forEach(function(k) { porTipo[k].sort(); });
  return { tipos: tipos, porTipo: porTipo };
}

/**
 * Returns all unique cuadrante values from the DATA sheet for autocomplete.
 */
function getQuadrantList() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.referenceData);
  if (!sheet) return [];

  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];

  const headers = data[0].map(function(h) { return String(h).toLowerCase().trim(); });
  const cuadranteIdx = headers.indexOf('cuadrante');
  if (cuadranteIdx === -1) return [];

  var seen = {};
  var list = [];
  for (var i = 1; i < data.length; i++) {
    var val = String(data[i][cuadranteIdx] || '').trim();
    if (val && !seen[val]) {
      seen[val] = true;
      list.push(val);
    }
  }
  return list.sort();
}

/**
 * Mapa de campos del vehículo -> nombre de columna en la hoja RQ.
 * Compartido por saveVehicleRQ (alta) y updateVehicleRQ (edición).
 */
var VEHICLE_RQ_FIELDS = {
  operador: 'operador',
  sade: 'sade',
  fecha: 'fecha',
  tipo: 'tipo',
  marca: 'marca',
  modelo: 'modelo',
  color: 'color',
  placa: 'placa',
  estado: 'estado',
  relato: 'relato',
  tipoDelito: 'tipo_delito',
  subtipoDelito: 'subtipo_delito',
  sector: 'sector',
  cuadrante: 'cuadrante',
  urlImg: 'url_img',
  propietario: 'propietario',
  origen: 'origen'
};

/**
 * Abre la hoja RQ y devuelve sus cabeceras con el mapa de columnas
 * (nombre en minúsculas -> índice 1-based).
 * @param {boolean} createMissing - Crea URL_IMG / ORIGEN si no existen.
 */
function getVehicleRQSheet(createMissing) {
  const ss = SpreadsheetApp.openById(APP_CONFIG.VEHICLE_RQ_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('RQ');
  if (!sheet) throw new Error('Sheet RQ not found');

  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var colMap = {};
  headers.forEach(function(h, i) { colMap[String(h).toLowerCase().trim()] = i + 1; });

  // Columnas nuevas se crean solas si no existen (url_img, origen)
  if (createMissing) {
    ['url_img', 'origen'].forEach(function(colName) {
      if (colMap[colName] !== undefined) return;
      var foundUrlCol = -1;
      for (var hi = 0; hi < headers.length; hi++) {
        var hh = String(headers[hi]).toLowerCase().trim();
        if (colName === 'url_img' && ((hh.indexOf('url') !== -1 && hh.indexOf('img') !== -1) || hh === 'imagen' || hh === 'foto' || hh === 'fotografia')) {
          foundUrlCol = hi + 1;
          break;
        }
      }
      if (foundUrlCol !== -1) {
        colMap[colName] = foundUrlCol;
      } else {
        sheet.getRange(1, headers.length + 1).setValue(colName === 'url_img' ? 'URL_IMG' : 'ORIGEN');
        headers.push(colName === 'url_img' ? 'URL_IMG' : 'ORIGEN');
        colMap[colName] = headers.length;
      }
    });
  }

  return { sheet: sheet, headers: headers, colMap: colMap };
}

/**
 * Appends a new vehicle record to the RQ sheet.
 * @param {Object} data - Vehicle data with all fields.
 */
function saveVehicleRQ(data) {
  var ref = getVehicleRQSheet(true);
  var headers = ref.headers;
  var colMap = ref.colMap;

  var row = [];
  for (var i = 0; i < headers.length; i++) {
    row.push('');
  }

  Object.keys(VEHICLE_RQ_FIELDS).forEach(function(key) {
    var colIdx = colMap[VEHICLE_RQ_FIELDS[key]];
    if (colIdx !== undefined) {
      row[colIdx - 1] = String(data[key] || '');
    }
  });

  ref.sheet.appendRow(row);
  return { success: true };
}

/**
 * Updates an existing vehicle record of the RQ sheet in place.
 * The target row comes from data._row (as returned by searchVehicles).
 * @param {Object} data - Vehicle data with all fields plus _row.
 */
function updateVehicleRQ(data) {
  var rowNum = parseInt(data && data._row, 10);
  if (!rowNum || rowNum < 2) return { success: false, error: 'Registro no identificado' };

  var ref = getVehicleRQSheet(true);
  if (rowNum > ref.sheet.getLastRow()) return { success: false, error: 'El registro ya no existe' };

  // Se reescribe la fila completa desde cero: las columnas no mapeadas quedan vacías
  // (ninguna de ellas tiene datos) y así se hace en una sola llamada.
  var row = [];
  for (var i = 0; i < ref.headers.length; i++) row.push('');

  Object.keys(VEHICLE_RQ_FIELDS).forEach(function(key) {
    var colIdx = ref.colMap[VEHICLE_RQ_FIELDS[key]];
    if (colIdx !== undefined) {
      row[colIdx - 1] = String(data[key] || '');
    }
  });

  ref.sheet.getRange(rowNum, 1, 1, ref.headers.length).setValues([row]);
  return { success: true };
}

/**
 * Sube una imagen JPG (máx. 200KB) a Drive y devuelve su URL para el campo URL_IMG.
 */
function uploadVehicleImage(dataUrl, fileName) {
  if (!dataUrl) throw new Error('Sin imagen para subir');
  var matches = String(dataUrl).match(/^data:(image\/jpeg|image\/jpg);base64,(.+)$/);
  if (!matches) throw new Error('La imagen debe estar en formato JPG');
  var bytes = Utilities.base64Decode(matches[2]);
  if (bytes.length > 200 * 1024) throw new Error('La imagen supera los 200KB');
  var blob = Utilities.newBlob(bytes, 'image/jpeg', fileName || 'vehiculo.jpg');
  // Carpeta fija de imágenes RQ (ID proporcionado por el usuario)
  var folder = DriveApp.getFolderById('11p2y-Z95zzMp4vXq475Yoz_uYg40Yq34');
  var file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return file.getUrl();
}

var GEMINI_MODEL = 'gemini-3.6-flash';

/**
 * Extrae datos del vehículo desde una captura (p.ej. SUNARP) usando Gemini.
 * La API key se configura en Propiedades del script: GEMINI_API_KEY.
 * Devuelve {placa, placaVigente, marca, modelo, color, propietario, tipo}.
 */
function extractVehicleFromImage(dataUrl) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) throw new Error('Falta configurar GEMINI_API_KEY en las propiedades del script (Configuración del proyecto)');
  var m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
  if (!m) throw new Error('La imagen debe ser JPG o PNG');
  var prompt = 'Eres un extractor de datos. Analiza la imagen (captura de consulta vehicular SUNARP del Perú) y devuelve SOLO un objeto JSON válido, sin markdown ni texto extra, con exactamente estas claves: {"placa":"","placaVigente":"","marca":"","modelo":"","color":"","propietario":"","tipo":""}. ' +
    'placa = N° PLACA. placaVigente = PLACA VIGENTE (si existe, si no ""). ' +
    'marca, modelo, color, propietario (PROPIETARIO(S)) tal cual aparecen, en mayúsculas. ' +
    'tipo = clasifica el vehículo según marca/modelo en exactamente uno de: AUTO, CAMIONETA, MOTOTAXI, MOTO. Si no estás seguro, deja "". ' +
    'Si un dato no aparece o no es legible, deja "".';
  var payload = {
    contents: [{ parts: [
      { text: prompt },
      { inline_data: { mime_type: m[1].toLowerCase(), data: m[2] } }
    ] }],
    generationConfig: { temperature: 0, response_mime_type: 'application/json' }
  };
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + GEMINI_MODEL + ':generateContent?key=' + encodeURIComponent(apiKey);
  var options = { method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true };
  // Reintentos con espera progresiva ante saturación (503/429: picos temporales)
  var lastErr = '';
  for (var attempt = 1; attempt <= 3; attempt++) {
    var resp = UrlFetchApp.fetch(url, options);
    var code = resp.getResponseCode();
    if (code === 200) {
      var json = JSON.parse(resp.getContentText());
      var parts = json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts
        ? json.candidates[0].content.parts : [];
      var text = parts.map(function(p) { return p.text || ''; }).join('').replace(/```json|```/g, '').trim();
      var parsed = JSON.parse(text);
      var obj = Array.isArray(parsed) ? (parsed[0] || {}) : (parsed || {});
      if (typeof obj !== 'object') obj = {};
      // Normaliza nombres de clave (el modelo a veces varía: placa_vigente, propietarios...)
      var normKey = function(k) {
        return String(k).toLowerCase().replace(/[áàäâ]/g, 'a').replace(/[éèëê]/g, 'e')
          .replace(/[íìïî]/g, 'i').replace(/[óòöô]/g, 'o').replace(/[úùüû]/g, 'u').replace(/ñ/g, 'n')
          .replace(/[^a-z]/g, '');
      };
      var ALIASES = {
        placa: ['placa', 'nplaca', 'numeroplaca', 'nrodeplaca', 'numplaca', 'matricula'],
        placaVigente: ['placavigente', 'placaactual', 'vigente', 'placanueva'],
        marca: ['marca', 'brand'],
        modelo: ['modelo', 'model'],
        color: ['color', 'colour', 'colores'],
        propietario: ['propietario', 'propietarios', 'dueno', 'duenos', 'titular', 'titulares', 'owner', 'propietary'],
        tipo: ['tipo', 'tipovehiculo', 'clase', 'clasevehiculo', 'categoria', 'type']
      };
      var out = { placa: '', placaVigente: '', marca: '', modelo: '', color: '', propietario: '', tipo: '' };
      Object.keys(obj).forEach(function(k) {
        var nk = normKey(k);
        Object.keys(ALIASES).forEach(function(canon) {
          if (!out[canon] && typeof obj[k] === 'string' && ALIASES[canon].indexOf(nk) !== -1) {
            out[canon] = obj[k].trim();
          }
        });
      });
      out._raw = String(text).substring(0, 500);
      return out;
    }
    lastErr = 'Error Gemini (' + code + '): ' + String(resp.getContentText()).substring(0, 200);
    if ((code === 503 || code === 429) && attempt < 3) {
      Utilities.sleep(attempt * 2000);
    } else {
      break;
    }
  }
  if (lastErr.indexOf('(503)') !== -1 || lastErr.indexOf('(429)') !== -1) {
    // Fallback automático: OCR de Drive (gratis, sin cuotas de modelo)
    try {
      return extractVehicleOCR(dataUrl);
    } catch (ocrErr) {
      throw new Error('Extracción saturada y OCR no disponible: ' + String((ocrErr && ocrErr.message) || ocrErr));
    }
  }
  throw new Error(lastErr);
}

/**
 * Fallback sin IA: OCR nativo de Drive + parseo por etiquetas del formato SUNARP.
 * Requiere activar el Servicio Avanzado de Drive (Editor > Servicios > Drive API).
 * Devuelve el mismo objeto que extractVehicleFromImage.
 */
function extractVehicleOCR(dataUrl) {
  var m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
  if (!m) throw new Error('La imagen debe ser JPG o PNG');
  if (typeof Drive === 'undefined' || !Drive.Files) {
    throw new Error('Activa el servicio avanzado de Drive (Editor > Servicios > Drive API)');
  }
  var bytes = Utilities.base64Decode(m[2]);
  var blob = Utilities.newBlob(bytes, 'image/jpeg', 'ocr-tmp.jpg');
  var inserted = Drive.Files.insert({ title: 'ocr-tmp', mimeType: 'image/jpeg' }, blob, { ocr: true, ocrLanguage: 'es' });
  try {
    var text = DocumentApp.openById(inserted.id).getBody().getText();
    return parseSunarpOCR(text);
  } finally {
    try { Drive.Files.remove(inserted.id); } catch (e) {}
  }
}

var OCR_MOTO_KW = ['XTZ', 'XRE', 'XR150', 'XR190', 'CB125', 'CB190', 'CBR', 'NINJA', 'Z400', 'MT03', 'MT15', 'FZ', 'FAZER', 'YBR', 'GN125', 'DR150', 'PULSAR', 'DOMINAR', 'BOXER', 'DISCOVER', 'DT175', 'AX4', 'NMAX', 'XMAX', 'PCX', 'ELITE', 'NAVI', 'WAVE', 'CRYPTON', 'AGILITY', 'APACHE', 'GIXXER', 'HUNK', 'TORNADO', 'TWISTER', 'KLX', 'DUKE', 'RC200', 'TNT', 'TRK', 'SPLENDOR', 'HAYATE', 'INTRUDER'];
var OCR_MOTOTAXI_KW = ['TORITO', 'BAJAJ RE', 'TVS KING', 'KING'];
var OCR_CAMIONETA_KW = ['HILUX', 'RANGER', 'FRONTIER', 'NAVARA', 'DMAX', 'D-MAX', 'L200', 'AMAROK', 'NP300', 'T60', 'T8', 'POER', 'WINGLE', 'F-150', 'F150', 'RAM 1500', 'SILVERADO', 'COLORADO', 'S10', 'MONTANA', 'SAVEIRO', 'OROCH', 'TORO', 'STRADA', 'ACTYON', 'KYRON', 'REXTON'];
var OCR_AUTO_MARCAS = ['TOYOTA', 'NISSAN', 'KIA', 'HYUNDAI', 'VOLKSWAGEN', 'CHEVROLET', 'MAZDA', 'MITSUBISHI', 'FORD', 'RENAULT', 'PEUGEOT', 'VOLVO', 'SUBARU', 'JEEP', 'DODGE', 'FIAT', 'SEAT', 'SKODA', 'MG', 'CHERY', 'GEELY', 'HAVAL', 'JAC', 'BYD', 'DONGFENG', 'GREAT WALL', 'CITROEN', 'OPEL', 'LEXUS', 'AUDI', 'BMW', 'MERCEDES'];

function parseSunarpOCR(text) {
  var lines = String(text || '').split(/\r?\n/).map(function(l) { return l.trim(); }).filter(function(l) { return l; });
  var out = { placa: '', placaVigente: '', marca: '', modelo: '', color: '', propietario: '', tipo: '' };
  // Corta restos de la marca de agua que el OCR mezcla en los valores
  var cleanVal = function(s) {
    return String(s || '').split(/sunarp|esta informaci|constituye|publicidad|registral|titularidad|cargando/gi)[0].trim();
  };
  var getLine = function(re) {
    for (var i = 0; i < lines.length; i++) {
      var mm = lines[i].match(re);
      if (mm) {
        var v = cleanVal(mm[1] || '');
        if (!v && i + 1 < lines.length && lines[i + 1].indexOf(':') === -1) v = cleanVal(lines[i + 1]);
        return v;
      }
    }
    return '';
  };
  out.placaVigente = getLine(/^PLACA\s+VIGENTE\s*:?\s*([A-Z0-9][A-Z0-9\-\s]*)/i);
  out.placa = getLine(/^N[o°º0]?\s*PLACA(?!\s*(VIGENTE|ANTERIOR))\s*:?\s*([A-Z0-9][A-Z0-9\-\s]*)/i);
  // Si el grupo 1 trajo el N° por el prefijo opcional, usa el grupo 2
  if (!out.placa) {
    for (var j = 0; j < lines.length; j++) {
      var m2 = lines[j].match(/^N[o°º0]?\s*PLACA(?!\s*(VIGENTE|ANTERIOR))\s*:?\s*(.+)$/i);
      if (m2) { out.placa = cleanVal(m2[2] || m2[1] || ''); break; }
    }
  }
  out.marca = getLine(/^MARCA\s*:?\s*(.+)$/i);
  out.modelo = getLine(/^MODELO\s*:?\s*(.+)$/i);
  out.color = getLine(/^COLOR\s*:?\s*(.+)$/i);
  out.propietario = getLine(/^PROPIETARIO(?:\(S\))?\s*:?\s*(.*)$/i);
  // Tipo por palabras clave de marca+modelo
  var mm = (out.marca + ' ' + out.modelo).toUpperCase();
  var hasAny = function(list) {
    for (var k = 0; k < list.length; k++) { if (mm.indexOf(list[k]) !== -1) return true; }
    return false;
  };
  if (hasAny(OCR_MOTOTAXI_KW)) out.tipo = 'MOTOTAXI';
  else if (hasAny(OCR_MOTO_KW)) out.tipo = 'MOTO';
  else if (hasAny(OCR_CAMIONETA_KW)) out.tipo = 'CAMIONETA';
  else if (hasAny(OCR_AUTO_MARCAS)) out.tipo = 'AUTO';
  out._raw = 'OCR:' + String(text || '').substring(0, 300);
  return out;
}

/**
 * Serves the web application.
 */
/**
 * Cleanup: removes test data created by StressTestFirebase and loadtest.
 * Run from editor: cleanupTestData()
 */
function cleanupTestData() {
  const testPrefixes = ['STRESS-FB-', 'STRESS-BATCH-', 'LOAD-', 'TEST-T', 'PYTEST-', 'LTEST-', 'CTEST-'];
  const testOpPrefixes = ['TEST', 'STRESS', 'OP_STRESS', 'OP_FINAL', 'PYOP-', 'LOP-', 'SUP-', 'COP-', 'CSUP-'];
  const tz = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID).getSpreadsheetTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const shifts = ['MAÑANA', 'TARDE', 'NOCHE'];
  const testDates = [];

  // Collect dates with test data (today and recent days)
  testDates.push(today);
  for (let d = 1; d <= 7; d++) {
    const date = new Date();
    date.setDate(date.getDate() - d);
    testDates.push(Utilities.formatDate(date, tz, 'yyyy-MM-dd'));
  }

  let delUnits = 0, delShifts = 0;

  for (const dateStr of testDates) {
    for (const shift of shifts) {
      // Clean units
      const units = fbQuery('units', [
        { field: 'date', value: dateStr },
        { field: 'shift', value: shift }
      ]);
      for (const unit of units || []) {
        const id = (unit.id || '').toUpperCase();
        const isTestPrefix = testPrefixes.some(p => id.startsWith(p));
        const isEmptyId = !unit.id || unit.id.trim() === '';
        const isTestOp = testOpPrefixes.some(p => (unit.operador || '').toUpperCase().startsWith(p));
        if (isTestPrefix || (isEmptyId && isTestOp)) {
          try { fbDelete('units', unit._id); delUnits++; } catch (e) { console.error('Error deleting unit: ' + e); }
        }
      }

      // Clean shifts
      const shiftsData = fbQuery('shifts', [
        { field: 'date', value: dateStr },
        { field: 'shift', value: shift }
      ]);
      for (const s of shiftsData || []) {
        const op = (s.operador || '').toUpperCase();
        const sup = (s.supervisor || '').toUpperCase();
        if (testOpPrefixes.some(p => op.startsWith(p)) || testOpPrefixes.some(p => sup.startsWith(p))) {
          try { fbDelete('shifts', s._id); delShifts++; } catch (e) { console.error('Error deleting shift: ' + e); }
        }
      }
    }
  }

  console.log('Cleaned up: ' + delUnits + ' units, ' + delShifts + ' shifts');
}

/**
 * One-time migration: copies all UNIT_DATA and SHIFT_SETTINGS from Sheets to Firestore.
 * Run once from the GAS editor after configuring Firebase.
 */
function migrateToFirebase() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const timeZone = ss.getSpreadsheetTimeZone();

  // Migrate SHIFT_SETTINGS
  console.log('[migrate] Starting SHIFT_SETTINGS migration...');
  const settingsSheet = ss.getSheetByName(APP_CONFIG.SHEETS.settings);
  if (settingsSheet) {
    const rows = settingsSheet.getDataRange().getValues();
    let count = 0;
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r[0]) continue;
      try {
        const dateStr = Utilities.formatDate(new Date(r[0]), timeZone, 'yyyy-MM-dd');
        const shift = String(r[1] || '');
        const sector = toStorageSector(r[2] || '');
        const docId = dateStr + '_' + shift + '_' + sector;
        fbSet('shifts', docId, {
          date: dateStr, shift: shift, sector: sector,
          operador: String(r[3] || ''), supervisor: String(r[4] || ''), permanencia: String(r[5] || ''),
          supervisorTaser: String(r[6] || ''), supervisorBodycam: String(r[7] || ''),
          supervisorCodigoTaser: String(r[8] || ''), supervisorCodigoBodycam: String(r[9] || ''),
          permanenciaTaser: String(r[10] || ''), permanenciaBodycam: String(r[11] || ''),
          permanenciaCodigoTaser: String(r[12] || ''), permanenciaCodigoBodycam: String(r[13] || ''),
          supervisorEstado: String(r[14] || ''), supervisorRadio: String(r[15] || ''), supervisorEncargado: String(r[16] || ''),
          supervisorMotivo: String(r[20] || ''),
          permanenciaEstado: String(r[17] || ''), permanenciaRadio: String(r[18] || ''), permanenciaEncargado: String(r[19] || ''),
          permanenciaMotivo: String(r[21] || ''),
          updatedAt: Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd HH:mm:ss')
        });
        count++;
      } catch (e) { console.error('migrate settings row ' + i + ': ' + e); }
    }
    console.log('[migrate] SHIFT_SETTINGS: ' + count + ' docs migrated');
  }

  // Migrate UNIT_DATA
  console.log('[migrate] Starting UNIT_DATA migration...');
  const dataSheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData);
  if (dataSheet) {
    const rows = dataSheet.getDataRange().getValues();
    const batchSize = 20;
    let total = 0;

    for (let start = 1; start < rows.length; start += batchSize) {
      const end = Math.min(start + batchSize, rows.length);
      const batch = [];

      for (let i = start; i < end; i++) {
        const r = rows[i];
        if (!r[0]) continue;
        try {
          const dateStr = Utilities.formatDate(new Date(r[0]), timeZone, 'yyyy-MM-dd');
          const unit_id = String(r[23] || '');
          if (!unit_id) continue;

          batch.push({
            collection: 'units',
            docId: unit_id,
            data: {
              date: dateStr, shift: String(r[1] || ''), sector: String(r[2] || ''),
              id: String(r[3] || ''), type: String(r[4] || ''), model: String(r[5] || ''),
              personnel1: String(r[6] || ''), personnel2: String(r[7] || ''),
              plate: String(r[8] || ''), indicative: String(r[9] || ''), radio: String(r[10] || ''),
              status: String(r[11] || ''), reason: String(r[12] || ''),
              kmStart: String(r[13] || '0'), kmEnd: String(r[14] || '0'), totalKm: String(r[15] || '0'),
              kmRecarga: String(r[16] || '0'), hours: String(r[17] || ''),
              fuel: String(r[18] || ''), expense: String(r[19] || ''), partes: String(r[20] || '0'),
              fuel2: String(r[32] || ''), expense2: String(r[33] || ''),
              quadrant: cellToStr(r[21], timeZone), mechanics: String(r[22] || ''),
              unit_id: unit_id, lugarEstado: String(r[24] || ''), motivoEstado: String(r[25] || ''),
              auditLog: String(r[26] || ''),
              updatedAt: Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd HH:mm:ss')
            }
          });
        } catch (e) { /* skip row */ }
      }

      if (batch.length > 0) {
        fbSetAll(batch);
        total += batch.length;
      }
    }
    console.log('[migrate] UNIT_DATA: ' + total + ' docs migrated');
  }

  return { success: true, message: 'Migration complete. Settings + Units copied to Firestore.' };
}

/**
 * Migrate data from Firestore to RTDB.
 * Copy all units and shifts docs to RTDB with the new path format.
 * Run once from GAS editor after switching to RTDB.
 * Ejecutar: migrateFirestoreToRTDB()
 */
function migrateFirestoreToRTDB() {
  console.log('[migrateFirestoreToRTDB] START');
  let totalUnits = 0, totalShifts = 0;

  // Shifts
  try {
    const shifts = fbQuery('shifts', []);
    for (let i = 0; i < shifts.length; i++) {
      const s = shifts[i];
      if (s.date && s.shift && s.sector) {
        const path = 'shifts/' + s.date + '_' + s.shift + '/' + s.sector;
        rtdbSet(path, s);
        totalShifts++;
      }
    }
    console.log('[migrateFirestoreToRTDB] shifts: ' + totalShifts);
  } catch (e) {
    console.error('[migrateFirestoreToRTDB] ERROR reading shifts:', e);
  }

  // Units
  const monthsTouched = {};
  try {
    const units = fbQuery('units', []);
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.date && u.shift && u.sector && u.unit_id) {
        const sectorKey = toStorageSector(u.sector);
        const path = 'units/' + u.date + '_' + u.shift + '/' + sectorKey + '/' + u.unit_id;
        rtdbSet(path, u);
        const idxKey = _monthlyIndexKey(u.date, u.shift, u.unit_id);
        if (idxKey) {
          rtdbSet(idxKey, _monthlyIndexEntry(u, sectorKey));
          monthsTouched[String(u.date).substring(0, 7)] = true;
        }
        totalUnits++;
      }
    }
    console.log('[migrateFirestoreToRTDB] units: ' + totalUnits);
  } catch (e) {
    console.error('[migrateFirestoreToRTDB] ERROR reading units:', e);
  }

  // Un solo toque por mes para que el calendario invalide su caché.
  const touchedAt = new Date().toISOString();
  Object.keys(monthsTouched).forEach(function (ym) {
    try { rtdbSet('monthly_index/' + ym + '/__meta/updatedAt', touchedAt); } catch (e) { /* ignore */ }
  });

  console.log('[migrateFirestoreToRTDB] DONE — shifts=' + totalShifts + ' units=' + totalUnits);
  return { success: true, shifts: totalShifts, units: totalUnits };
}

/**
 * STRESS TEST for Firebase backend.
 * Ejecutar desde el editor GAS: StressTestFirebase()
 */
function StressTestFirebase() {
  const now = new Date();
  const dateStr = Utilities.formatDate(now, SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID).getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  const shift = 'MAÑANA';
  const sector = '2A';

  console.log('[StressTestFirebase] START — ' + dateStr + ' ' + shift + ' ' + sector);

  // Test 1: 50 updateUnit saves
  console.log('[StressTest] Test 1: 50x updateUnit...');
  const ids = [];
  let ok = 0, fail = 0;
  for (let i = 0; i < 50; i++) {
    const result = updateUnit(dateStr, shift, { nombrePuesto: sector, operador: 'STRESS' }, {
      id: 'STRESS-FB-' + i, type: 'CHOFER', status: 'ACTIVO',
      kmStart: String(100 + i), sector: sector
    });
    if (result.success) { ids.push(result.unit_id); ok++; }
    else { fail++; console.error('FAIL ' + i + ': ' + result.error); }
  }
  console.log('[StressTest] Test 1 OK: ' + ok + ' success, ' + fail + ' fail');

  // Test 2: saveShiftSettings
  console.log('[StressTest] Test 3: saveShiftSettings...');
  const setResult = saveShiftSettings(dateStr, shift, {
    nombrePuesto: sector, operador: 'OP_FINAL', supervisor: 'SUP_FINAL', permanencia: '3H'
  });
  console.log('[StressTest] Test 3: ' + JSON.stringify(setResult));

  // Verification
  console.log('[StressTest] Verification: reading back...');
  const data = getSectorData(dateStr, shift, sector);
  const unitIdCounts = {};
  data.units.forEach(u => {
    unitIdCounts[u.unit_id] = (unitIdCounts[u.unit_id] || 0) + 1;
  });
  const dupes = Object.entries(unitIdCounts).filter(([k, v]) => v > 1);
  console.log('[StressTest] Verify — ' + data.units.length + ' rows, ' + Object.keys(unitIdCounts).length + ' unique unit_ids, ' + dupes.length + ' duplicates');

  const settingsRead = data.settings;
  console.log('[StressTest] Settings: ' + JSON.stringify(settingsRead));

  return {
    updateUnitOK: ok, updateUnitFAIL: fail,
    totalUnits: data.units.length, uniqueUnitIds: Object.keys(unitIdCounts).length,
    duplicates: dupes.length,
    settingsOperador: settingsRead.operador
  };
}

/**
 * runLoadTest — Prueba de carga desde GAS (no necesita navegador).
 * Corre en el editor de GAS o desde doPost.
 * 
 * @param {number} numWorkers — cuantos workers simultaneos (default 10)
 * @param {number} savesPerWorker — saves por worker (default 10)
 * @returns {object} resultados con timing
 */
function runLoadTest(numWorkers, savesPerWorker) {
  numWorkers = numWorkers || 15;
  savesPerWorker = savesPerWorker || 1;
  const now = new Date();
  const tz = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID).getSpreadsheetTimeZone();
  const dateStr = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  const shift = 'MAÑANA';

  // All 14 sectors
  const sectors = ['1A', '1B', '2A', '2B', '3', '4', '5', '6', '7', '8', '9A', '9B', 'RESCATE', 'GIR'];

  // Per sector: which sections and how many units of each
  // [sectionType, idPrefix, count]
  const sectionDefs = {
    '1A':      [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '1B':      [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '2A':      [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '2B':      [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '3':       [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '4':       [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '5':       [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '6':       [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '7':       [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '8':       [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '9A':      [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    '9B':      [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
    'RESCATE': [['CHOFER', 'C', 10]],
    'GIR':     [['CHOFER', 'C', 10], ['MOTO', 'H', 10], ['SERENO', 'S', 10]],
  };

  const statuses = ['ACTIVO', 'COMISION', 'PATIO', 'TALLER', 'DESPACHADO'];
  const reasons = ['TRASLADO', 'MANTENIMIENTO', 'DESCANSO', 'COMBUSTIBLE', 'OTROS'];
  const models = ['TOYOTA HILUX', 'NISSAN NP300', 'HYUNDAI TUCSON', 'KIA SPORTAGE', 'FORD RANGER'];
  const personnels = ['Juan Perez', 'Maria Garcia', 'Carlos Lopez', 'Ana Martinez', 'Pedro Ramirez', 'Lucia Fernandez'];

  const unitsPerSector = Object.values(sectionDefs).reduce((sum, defs) => sum + defs.reduce((s, d) => s + d[2], 0), 0);
  const totalWrites = numWorkers * (sectors.length + unitsPerSector * savesPerWorker);

  console.log('[runLoadTest] START — ' + numWorkers + ' workers, ' + sectors.length + ' sectores, ' + unitsPerSector + ' unidades c/u, ' + savesPerWorker + ' veces = ' + totalWrites + ' writes');
  const startTime = Date.now();

  const allItems = [];
  for (let w = 1; w <= numWorkers; w++) {
    for (let s = 0; s < savesPerWorker; s++) {
      const ts = Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm:ss');

      for (const sector of sectors) {
        const defs = sectionDefs[sector];
        if (!defs) continue;

        // Settings doc (shifts collection) — one per sector per save
        if (s === 0) {
          const settingsDocId = dateStr + '_' + shift + '_' + sector;
          allItems.push({ collection: 'shifts', docId: settingsDocId, data: {
            date: dateStr, shift: shift, sector: sector,
            operador: 'LOP-W' + w,
            supervisor: 'SUP-W' + w,
            permanencia: String(Math.floor(Math.random() * 8) + 1) + 'H',
            updatedAt: ts
          }});
        }

        // Units per section
        let idx = 0;
        for (const [type, prefix, count] of defs) {
          for (let u = 0; u < count; u++) {
            idx++;
            const unitRawId = prefix + String(100 + (s * 100) + idx);
            const unitId = 'LTEST-W' + w + '-' + sector + '-' + unitRawId;
            const cleanId = String(unitId).trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
            const finalUnitId = dateStr.replace(/-/g, '') + '_' + shift + '_' + sector + '_' + cleanId;
            const status = statuses[Math.floor(Math.random() * statuses.length)];

            allItems.push({ collection: 'units', docId: finalUnitId, data: {
              date: dateStr, shift: shift, sector: sector,
              id: unitId,
              type: type,
              model: models[Math.floor(Math.random() * models.length)],
              personnel1: personnels[Math.floor(Math.random() * personnels.length)],
              personnel2: personnels[Math.floor(Math.random() * personnels.length)],
              plate: 'ABC-' + String(1000 + w * 100 + idx),
              indicative: (sector + '-' + unitRawId).toUpperCase(),
              radio: 'RAD-' + String(1000 + w * 100 + idx),
              status: status,
              reason: status !== 'ACTIVO' ? reasons[Math.floor(Math.random() * reasons.length)] : '',
              kmStart: String(Math.floor(Math.random() * 500) + 100),
              kmEnd: String(Math.floor(Math.random() * 200) + 600),
              totalKm: String(Math.floor(Math.random() * 300) + 50),
              kmRecarga: String(Math.floor(Math.random() * 100)),
              hours: String(Math.floor(Math.random() * 12) + 1) + 'H',
              fuel: String(Math.floor(Math.random() * 50) + 10) + 'GL',
              expense: String(Math.floor(Math.random() * 200) + 20),
              partes: '0',
              quadrant: String(Math.floor(Math.random() * 4) + 1),
              mechanics: Math.random() > 0.7 ? 'MEC-' + String(100 + w) : '',
              unit_id: finalUnitId,
              lugarEstado: status !== 'ACTIVO' ? 'SECTOR ' + sector : '',
              motivoEstado: status !== 'ACTIVO' ? reasons[Math.floor(Math.random() * reasons.length)] : '',
              auditLog: 'LOP-W' + w + ' / test@test.com @ ' + ts,
              updatedAt: ts
            }});
          }
        }
      }
    }
  }

  console.log('[runLoadTest] Preparados ' + allItems.length + ' documentos. Enviando...');

  let ok = 0, fail = 0;
  for (let i = 0; i < allItems.length; i += 50) {
    const batch = allItems.slice(i, i + 50);
    try {
      const results = fbSetAll(batch);
      ok += results.length;
    } catch (e) {
      fail += batch.length;
      console.error('[runLoadTest] Batch error: ' + e);
    }
  }

  const elapsed = (Date.now() - startTime) / 1000;

  console.log('[runLoadTest] DONE — ' + elapsed + 's, ' + ok + ' OK, ' + fail + ' FAIL');

  return {
    total: totalWrites, written: ok, failed: fail,
    elapsedSeconds: elapsed,
    opsPerSecond: Math.round(totalWrites / elapsed),
    workers: numWorkers, sectors: sectors.length, unitsPerSector: unitsPerSector, savesPerWorker: savesPerWorker
  };
}

/**
 * Web app doGet — sirve la app embedida en GAS
 */
function doGet() {
  return HtmlService.createTemplateFromFile('index')
    .evaluate()
    .setTitle('Sistema Integrado de Control Operativo')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * Generates and stores a random API key for doPost authentication.
 * Run once from GAS editor: setupApiKey()
 * Then use the key in all POST requests: { action: "...", apiKey: "..." }
 */
function setupApiKey() {
  const key = Utilities.getUuid();
  PropertiesService.getScriptProperties().setProperty('API_KEY', key);
  console.log('[API] Key generated: ' + key);
  return { success: true, apiKey: key };
}

/**
 * Returns the stored API key (requires the current key to verify).
 */
function getApiKey(currentKey) {
  const stored = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!stored) return { success: false, error: 'No API key configured. Run setupApiKey() first.' };
  if (currentKey !== stored) return { success: false, error: 'Invalid API key' };
  return { success: true, apiKey: stored };
}

function _checkApiKey(provided) {
  const stored = PropertiesService.getScriptProperties().getProperty('API_KEY');
  if (!stored) return false;
  return provided === stored;
}

/**
 * Web app doPost — endpoint HTTP para pruebas de concurrencia externas.
 * Body JSON con { action, dateStr, shift, settings, units, unit, apiKey }.
 * Ej: { action: "updateUnit", apiKey: "...", dateStr: "2026-06-01", shift: "MAÑANA", settings: {...}, unit: {...} }
 */
function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const action = data.action;
    let result;

    // Public actions (no API key required)
    switch (action) {
      case 'ping':
        return ContentService
          .createTextOutput(JSON.stringify({ success: true, pong: true, timestamp: new Date().toISOString() }))
          .setMimeType(ContentService.MimeType.JSON);
      case 'setupApiKey':
        result = setupApiKey();
        return ContentService
          .createTextOutput(JSON.stringify(result))
          .setMimeType(ContentService.MimeType.JSON);
    }

    // All other actions require API key
    if (!_checkApiKey(data.apiKey)) {
      return ContentService
        .createTextOutput(JSON.stringify({ success: false, error: 'Unauthorized: invalid or missing API key' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    switch (action) {
      case 'getApiKey':
        result = getApiKey(data.apiKey);
        break;
      case 'updateUnit':
        result = updateUnit(data.dateStr, data.shift, data.settings || {}, data.unit);
        break;
      case 'setUnitAvailability':
        result = setUnitAvailability(data.dateStr, data.shift, data.sector, data.unitId, data.disponible, data.sessionToken);
        break;
      case 'saveShiftSettings':
        result = saveShiftSettings(data.dateStr, data.shift, data.settings || {});
        break;
      case 'getQuadrantsData':
        result = getQuadrantsData();
        break;
      case 'getSectorData':
        result = getSectorData(data.dateStr, data.shift, data.sector);
        break;
      case 'getShiftData':
        result = getShiftData(data.dateStr, data.shift, data.sector);
        break;
      case 'getChangedUnits':
        result = getChangedUnits(data.dateStr, data.shift, data.sinceTimestamp || null);
        break;
      case 'getUnitsByIds':
        result = getUnitsByIds(data.dateStr, data.shift, data.unitIds || []);
        break;
      case 'setupFirebase':
        result = setupFirebaseFromString(data.jsonKey);
        break;
      case 'resyncSheetsToRtdb':
        result = resyncSheetsToRtdb(data.dateStr, data.shift);
        break;
      case 'migrateToFirebase':
        result = migrateToFirebase();
        break;
      case 'migrateFirestoreToRTDB':
        result = migrateFirestoreToRTDB();
        break;
      case 'StressTestFirebase':
        result = StressTestFirebase();
        break;
      case 'runLoadTest':
        result = runLoadTest(data.numWorkers || 15, data.savesPerWorker || 10);
        break;
      case 'firebaseUsage':
        // Diagnostico de consumo de Firebase por ejecucion (contadores se reinician en cada ejecucion).
        result = getFirebaseUsage();
        break;
      case 'cleanupTestData':
        result = cleanupTestData();
        break;
      case 'backupFirestore':
        result = backupFirestoreToSheets();
        break;
      case 'setupBackupTrigger':
        result = setupBackupTrigger();
        break;
      default:
        result = { success: false, error: 'Unknown action: ' + action };
    }

    return ContentService
      .createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ success: false, error: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function _getLastThreeShiftRefs(baseDateStr, baseShift, timeZone) {
  const refs = [{ date: baseDateStr, shift: baseShift }];
  const tz = timeZone || SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID).getSpreadsheetTimeZone();
  let cursorDate = baseDateStr;
  let cursorShift = baseShift;

  for (let i = 0; i < 2; i++) {
    const prev = getPreviousShift(cursorDate, cursorShift, tz);
    refs.push({ date: prev.date, shift: prev.shift });
    cursorDate = prev.date;
    cursorShift = prev.shift;
  }

  return refs;
}

function getAutoTurno() {
  const now = new Date();
  const hours = now.getHours();
  const minutes = now.getMinutes();
  const totalMinutes = hours * 60 + minutes;

  if (totalMinutes >= 390 && totalMinutes < 870) return 'MAÑANA';
  if (totalMinutes >= 870 && totalMinutes < 1350) return 'TARDE';
  return 'NOCHE';
}

/**
 * Builds the duplicate-detection key for the backup.
 * A unit is unique by date+shift+sector+id (that is exactly how it is stored in
 * RTDB), NOT by unit_id alone. Using only unit_id globally made records without a
 * mobile id skip each other whenever their generic unit_id repeated across
 * sectors/turnos (LEGACY-0, TEMP-..., ids without fecha/turno, etc.).
 */
function _backupKey(dateVal, shiftVal, sectorVal, idVal, timeZone) {
  var dateStr;
  if (Object.prototype.toString.call(dateVal) === '[object Date]') {
    dateStr = Utilities.formatDate(dateVal, timeZone, 'yyyy-MM-dd');
  } else {
    dateStr = String(dateVal || '').trim().substring(0, 10);
  }
  return dateStr + '|' + String(shiftVal || '').trim().toUpperCase() + '|' +
    String(toDisplaySector(sectorVal || '') || '').trim().toUpperCase() + '|' +
    String(idVal || '').trim();
}

/**
 * Offset (ms) que `timeZone` aplica en el instante indicado, leído de la misma
 * fuente que usa Utilities.formatDate (formato 'Z' -> "-0600").
 */
function _tzOffsetMsAt(instantMs, timeZone) {
  const z = Utilities.formatDate(new Date(instantMs), timeZone, 'Z');
  const sign = String(z).charAt(0) === '-' ? -1 : 1;
  const hh = parseInt(String(z).substring(1, 3), 10) || 0;
  const mm = parseInt(String(z).substring(3, 5), 10) || 0;
  return sign * (hh * 3600000 + mm * 60000);
}

/**
 * Ventana UTC [start, end) del día calendario `dateStr` (yyyy-MM-dd) en
 * `timeZone`. Se resuelve con pocas llamadas a Utilities.formatDate (offset
 * refinado hasta punto fijo) en vez de una por celda.
 *
 * El padding de ±1 h es intencional: esta ventana SOLO filtra filas candidatas
 * (un cambio de horario de verano a medianoche podría dejarla corta y eso sí
 * generaría duplicados). La fecha definitiva de cada fila candidata se
 * confirma después con Utilities.formatDate, así que un margen de más no
 * cambia el resultado.
 */
function _dayWindowUtc(dateStr, timeZone) {
  const noonUtc = Date.parse(dateStr + 'T12:00:00Z');
  if (isNaN(noonUtc)) return null;
  let start = noonUtc - 43200000 - _tzOffsetMsAt(noonUtc, timeZone);
  for (let i = 0; i < 3; i++) {
    const next = noonUtc - 43200000 - _tzOffsetMsAt(start, timeZone);
    if (next === start) break;
    start = next;
  }
  return { date: dateStr, start: start - 3600000, end: start + 86400000 + 3600000 };
}

/**
 * Builds the duplicate-detection key set WITHOUT loading the whole sheet into
 * memory. Only rows whose date matches one of `targetDates` are read, because
 * the backup only processes those dates and the key always includes the date —
 * older rows can never collide with them.
 *
 * Antes se usaba getDataRange().getValues() sobre toda la hoja. Como el backup
 * solo agrega filas, UNIT_DATA crece sin límite y leer la matriz completa cada
 * noche agotaba la memoria del motor (error INTERNAL tras ~9 min). Ahora solo
 * se lee la columna de fechas (1 columna) y, de esas, únicamente las filas que
 * corresponden a las fechas objetivo, en span contiguos pequeños.
 *
 * RENDIMIENTO: comparar cada celda contra las fechas objetivo se hace con
 * ventanas UTC precalculadas (_dayWindowUtc) en vez de con
 * Utilities.formatDate por celda. Con ~15 000 filas en SHIFT_SETTINGS esa
 * versión hacía ~15 000 llamadas a formatDate y esa hoja sola consumía 12 min
 * (17:25 → 17:38 en el log); ahora son ~12 llamadas para el filtro más una
 * por fila candidata, y la lectura baja a segundos. El error "Exceeded maximum
 * execution time" venía de ahí, no de la red ni de la escritura.
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
 * @param {number} idColumn 1-based column with the unit id used in the key; 0 = no id
 * @param {string[]} targetDates yyyy-MM-dd dates being processed
 * @param {string} timeZone spreadsheet timezone
 * @returns {{keys: Set, lastRow: number}}
 */
function _buildBackupKeySet(sheet, idColumn, targetDates, timeZone) {
  const keys = new Set();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return { keys, lastRow: 1 };

  const targets = (targetDates || [])
    .map(function (d) { return String(d || '').trim().substring(0, 10); })
    .filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); });
  const targetSet = new Set(targets);
  const windows = targets
    .map(function (d) { return _dayWindowUtc(d, timeZone); })
    .filter(function (w) { return w !== null; });

  const dateCol = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  const wanted = []; // {row, dateStr} en orden ascendente de fila
  for (let i = 0; i < dateCol.length; i++) {
    const v = dateCol[i][0];
    let ds = '';
    if (Object.prototype.toString.call(v) === '[object Date]') {
      // La ventana solo FILTRA (es más ancha que el día para no perder filas en
      // cambios de horario); la fecha definitiva se confirma con formatDate,
      // pero únicamente para las pocas filas candidatas.
      const ms = v.getTime();
      for (let w = 0; w < windows.length; w++) {
        if (ms >= windows[w].start && ms < windows[w].end) {
          const exact = Utilities.formatDate(v, timeZone, 'yyyy-MM-dd');
          if (targetSet.has(exact)) ds = exact;
          break;
        }
      }
    } else {
      const s = String(v || '').trim().substring(0, 10);
      if (targetSet.has(s)) ds = s;
    }
    if (ds) wanted.push({ row: i + 2, date: ds }); // fila absoluta en la hoja (1-based)
  }

  if (wanted.length > 0) {
    const lastCol = Math.min(idColumn > 0 ? idColumn : 4, sheet.getLastColumn());
    const addKey = function (rowValues, dateStr) {
      const idVal = idColumn > 0 ? rowValues[idColumn - 1] : '';
      if (idColumn > 0 && !idVal) return;
      keys.add(_backupKey(dateStr, rowValues[1], rowValues[2], idVal, timeZone));
    };

    const firstRow = wanted[0].row;
    const totalSpan = wanted[wanted.length - 1].row - firstRow + 1;
    if (totalSpan <= 3000) {
      // Las filas objetivo caben en una sola lectura: una llamada a getValues
      // en vez de una por span disperso.
      const vals = sheet.getRange(firstRow, 1, totalSpan, lastCol).getValues();
      for (let j = 0; j < wanted.length; j++) {
        addKey(vals[wanted[j].row - firstRow], wanted[j].date);
      }
    } else {
      let spanStart = 0;
      for (let k = 1; k <= wanted.length; k++) {
        if (k < wanted.length && wanted[k].row === wanted[k - 1].row + 1) continue;
        // span contiguo wanted[spanStart..k-1]
        const r1 = wanted[spanStart].row;
        const r2 = wanted[k - 1].row;
        const vals = sheet.getRange(r1, 1, r2 - r1 + 1, lastCol).getValues();
        for (let j = spanStart; j < k; j++) {
          addKey(vals[wanted[j].row - r1], wanted[j].date);
        }
        spanStart = k;
      }
    }
  }

  console.log('[backup] ' + sheet.getName() + ': ' + wanted.length + ' filas en fechas objetivo (de ' + lastRow + ' totales)');
  return { keys, lastRow };
}

/**
 * Incremental backup: appends only new records from RTDB to UNIT_DATA and SHIFT_SETTINGS.
 * It only processes the latest 3 turnos to keep network and quota usage low.
 *
 * El trigger se serializa con LockService (antes dos corridas simultáneas
 * podían escribir las mismas filas) y respeta un presupuesto de tiempo: si se
 * agota, corta limpio y loguea en vez de morir con "Exceeded maximum execution
 * time". Lo que ya se escribió es append-only y deduplicado por clave, así que
 * la siguiente corrida continúa exactamente donde quedó esta.
 */
function backupFirestoreToSheets() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    console.log('[backup] Omitido: hay otra corrida de backup en curso.');
    return { success: true, skipped: 'lock' };
  }
  try {
    return _runBackup();
  } finally {
    lock.releaseLock();
  }
}

// Presupuesto suave por corrida: por debajo del límite de ejecución de Apps
// Script (6 min en cuentas de consumo / 30 min en Workspace) para que el corte
// sea controlado y quede registrado en el log.
const BACKUP_TIME_BUDGET_MS = 4 * 60 * 1000;

function _runBackup() {
  const startedAt = Date.now();
  const elapsed = () => ((Date.now() - startedAt) / 1000).toFixed(1) + 's';
  const outOfTime = () => Date.now() - startedAt > BACKUP_TIME_BUDGET_MS;

  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const timeZone = ss.getSpreadsheetTimeZone();
  const nowDate = new Date();
  const now = Utilities.formatDate(nowDate, timeZone, 'yyyy-MM-dd HH:mm:ss');
  const currentDate = Utilities.formatDate(nowDate, timeZone, 'yyyy-MM-dd');
  const currentShift = getAutoTurno();

  // Adjust: NOCHE shift data is saved with the previous day's date (starts at 22:00)
  let baseDate = currentDate;
  if (currentShift === 'NOCHE') {
    var d = new Date(nowDate);
    d.setDate(d.getDate() - 1);
    baseDate = Utilities.formatDate(d, timeZone, 'yyyy-MM-dd');
  }

  const shiftRefs = _getLastThreeShiftRefs(baseDate, currentShift, timeZone);
  console.log('[backup] Starting incremental backup at ' + now);
  console.log('[backup] Processing refs: ' + JSON.stringify(shiftRefs));

  // Una sola lectura por hoja de RTDB: los 3 turnos se piden en paralelo con
  // rtdbGetAll en vez de 3 rtdbGet secuenciales (menos viajes, mismo dato).
  const shiftPaths = shiftRefs.map(ref => 'shifts/' + ref.date + '_' + ref.shift);
  const unitPaths = shiftRefs.map(ref => 'units/' + ref.date + '_' + ref.shift);
  const shiftsByRef = rtdbGetAll(shiftPaths);
  console.log('[backup] RTDB shifts leídos en ' + elapsed());

  // --- Incremental SHIFT_SETTINGS ---
  const settingsSheet = ss.getSheetByName(APP_CONFIG.SHEETS.settings);
  if (settingsSheet) {
    const refDates = shiftRefs.map(ref => ref.date);
    const keySet = _buildBackupKeySet(settingsSheet, 0, refDates, timeZone);
    const existingKeys = keySet.keys;
    const existingDataLength = keySet.lastRow;

    const newRows = [];
    shiftRefs.forEach((ref, i) => {
      if (outOfTime()) {
        console.log('[backup] SHIFT_SETTINGS: corte por presupuesto, ref ' + ref.date + ' ' + ref.shift + ' pendiente');
        return;
      }
      const shifts = shiftsByRef[i] || {};
      Object.keys(shifts).forEach(sectorKey => {
        const s = shifts[sectorKey] || {};
        const key = _backupKey(s.date || ref.date || '', s.shift || ref.shift || '', s.sector || sectorKey || '', '', timeZone);
        if (existingKeys.has(key)) return;
        existingKeys.add(key);
        newRows.push([
          s.date || ref.date || '',
          s.shift || ref.shift || '',
          toDisplaySector(s.sector || sectorKey || ''),
          s.operador || '',
          s.supervisor || '',
          s.permanencia || '',
          s.supervisorTaser || '',
          s.supervisorBodycam || '',
          s.supervisorCodigoTaser || '',
          s.supervisorCodigoBodycam || '',
          s.permanenciaTaser || '',
          s.permanenciaBodycam || '',
          s.permanenciaCodigoTaser || '',
          s.permanenciaCodigoBodycam || '',
          s.supervisorEstado || '',
          s.supervisorRadio || '',
          s.supervisorEncargado || '',
          s.permanenciaEstado || '',
          s.permanenciaRadio || '',
          s.permanenciaEncargado || '',
          s.supervisorMotivo || '',
          s.permanenciaMotivo || ''
        ]);
      });
    });

    if (newRows.length > 0) {
      const startRow = existingDataLength + 1;
      settingsSheet.getRange(startRow, 1, newRows.length, 22).setValues(newRows);
    }
    console.log('[backup] SHIFT_SETTINGS: ' + newRows.length + ' new rows (' + elapsed() + ')');
  }

  // --- Incremental UNIT_DATA ---
  const dataSheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData);
  if (dataSheet) {
    const refDates = shiftRefs.map(ref => ref.date);
    // Col 24 (row[23]) guarda el unit_id, usado en la clave de deduplicación.
    const keySet = _buildBackupKeySet(dataSheet, 24, refDates, timeZone);
    const existingKeys = keySet.keys;
    const existingDataLength = keySet.lastRow;
    // Las filas archivadas mantienen las mismas claves: también se escanean para
    // que un reproceso manual de fechas antiguas no duplique registros.
    const archiveSheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData + '_ARCHIVO');
    if (archiveSheet) {
      const archiveKeys = _buildBackupKeySet(archiveSheet, 24, refDates, timeZone).keys;
      archiveKeys.forEach(k => existingKeys.add(k));
    }

    const newRows = [];
    const unitsByRef = rtdbGetAll(unitPaths);
    console.log('[backup] RTDB units leídos en ' + elapsed());
    shiftRefs.forEach((ref, i) => {
      if (outOfTime()) {
        console.log('[backup] UNIT_DATA: corte por presupuesto, ref ' + ref.date + ' ' + ref.shift + ' pendiente');
        return;
      }
      const unitsBySector = unitsByRef[i] || {};
      Object.keys(unitsBySector).forEach(sectorKey => {
        const sectorUnits = unitsBySector[sectorKey] || {};
        Object.keys(sectorUnits).forEach(unitId => {
          const u = sectorUnits[unitId] || {};
          const uid = u.unit_id || unitId || '';
          const key = _backupKey(u.date || ref.date || '', u.shift || ref.shift || '', u.sector || sectorKey || '', uid, timeZone);
          if (existingKeys.has(key)) return;
          existingKeys.add(key);
          newRows.push([
            u.date || ref.date || '',
            u.shift || ref.shift || '',
            toDisplaySector(u.sector || sectorKey || ''),
            u.id || '',
            u.type || '',
            u.model || '',
            u.personnel1 || '',
            u.personnel2 || '',
            u.plate || '',
            u.indicative || '',
            u.radio || '',
            u.status || '',
            u.reason || '',
            u.kmStart || '0',
            u.kmEnd || '0',
            u.totalKm || '0',
            u.kmRecarga || '0',
            u.hours || '',
            u.fuel || '',
            u.expense || '',
            u.partes || '0',
            u.quadrant || '',
            u.mechanics || '',
            uid,
            u.lugarEstado || '',
            u.motivoEstado || '',
            u.auditLog || '',
            u.taser || '',
            u.bodycam || '',
            u.codigoBodycam || '',
            u.obsBodycam || '',
            u.codigoTaser || '',
            u.fuel2 || '',
            u.expense2 || ''
          ]);
        });
      });
    });

    if (newRows.length > 0) {
      const startRow = existingDataLength + 1;
      const chunkSize = 500;
      for (let chunkStart = 0; chunkStart < newRows.length; chunkStart += chunkSize) {
        const chunk = newRows.slice(chunkStart, chunkStart + chunkSize);
        dataSheet.getRange(startRow + chunkStart, 1, chunk.length, 34).setValues(chunk);
      }
    }
    console.log('[backup] UNIT_DATA: ' + newRows.length + ' new rows (' + elapsed() + ')');
  }

  console.log('[backup] Backup completed at ' + now + ' — total ' + elapsed());
  return { success: true, elapsedMs: Date.now() - startedAt };
}

/**
 * Archiva filas viejas de UNIT_DATA a la hoja UNIT_DATA_ARCHIVO (misma
 * estructura de 34 columnas). El proceso es siempre: copiar → verificar →
 * borrar; nunca se borra directo. Solo se archivan turnos con fecha anterior
 * a `olderThanDays` días (30 por defecto). Los registros NO se eliminan: quedan
 * completos en la hoja de archivo.
 * Ejecutar manualmente una vez: archiveUnitData() — o programarlo con
 * setupArchiveTrigger() (cada 30 días).
 */
function archiveUnitData(olderThanDays = 30) {
  const ss = SpreadsheetApp.openById(APP_CONFIG.MOBILE_DATA_SPREADSHEET_ID);
  const dataSheet = ss.getSheetByName(APP_CONFIG.SHEETS.unitData);
  if (!dataSheet) {
    console.log('[archive] UNIT_DATA no encontrada');
    return { success: false, message: 'UNIT_DATA no encontrada' };
  }

  const COLS = 34;
  const ARCHIVE_NAME = APP_CONFIG.SHEETS.unitData + '_ARCHIVO';
  let archSheet = ss.getSheetByName(ARCHIVE_NAME);
  if (!archSheet) {
    archSheet = ss.insertSheet(ARCHIVE_NAME);
    const header = dataSheet.getRange(1, 1, 1, COLS).getValues();
    archSheet.getRange(1, 1, 1, COLS).setValues(header);
    archSheet.setFrozenRows(1);
    archSheet.getRange(1, 1, 1, COLS).setFontWeight('bold').setBackground('#f1f5f9');
    SpreadsheetApp.flush();
    console.log('[archive] Hoja ' + ARCHIVE_NAME + ' creada con encabezado');
  }

  const lastRow = dataSheet.getLastRow();
  if (lastRow < 2) {
    console.log('[archive] UNIT_DATA sin datos que archivar');
    return { success: true, archivedRows: 0 };
  }

  // Fecha límite: turnos con fecha anterior a (hoy - olderThanDays)
  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - olderThanDays);
  const cutoffMs = cutoff.getTime();

  // Solo se lee la columna de fechas para ubicar filas viejas (memoria acotada)
  const dateCol = dataSheet.getRange(2, 1, lastRow - 1, 1).getValues();
  const toArchive = [];
  for (let i = 0; i < dateCol.length; i++) {
    const v = dateCol[i][0];
    let t = -1;
    if (Object.prototype.toString.call(v) === '[object Date]') {
      t = v.getTime();
    } else {
      const s = String(v || '').trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
        t = new Date(s.substring(0, 10) + 'T00:00:00').getTime();
      }
    }
    if (t >= 0 && t < cutoffMs) toArchive.push(i + 2); // fila absoluta en la hoja
  }

  if (toArchive.length === 0) {
    console.log('[archive] Nada que archivar (' + lastRow + ' filas en UNIT_DATA)');
    return { success: true, archivedRows: 0 };
  }

  // Spans contiguos de filas a archivar
  const spans = [];
  let spanStart = 0;
  for (let k = 1; k <= toArchive.length; k++) {
    if (k < toArchive.length && toArchive[k] === toArchive[k - 1] + 1) continue;
    spans.push([toArchive[spanStart], toArchive[k - 1]]);
    spanStart = k;
  }

  let archived = 0;
  try {
    // 1) COPIAR en chunks de 500 y VERIFICAR cada chunk antes de seguir
    for (const span of spans) {
      const r1 = span[0];
      const r2 = span[1];
      const n = r2 - r1 + 1;
      for (let c = 0; c < n; c += 500) {
        const size = Math.min(500, n - c);
        const chunk = dataSheet.getRange(r1 + c, 1, size, COLS).getValues();
        const targetRow = archSheet.getLastRow() + 1;
        archSheet.getRange(targetRow, 1, size, COLS).setValues(chunk);
        // Verificación ligera: la 1ª columna escrita debe coincidir con la copiada
        const check = archSheet.getRange(targetRow, 1, size, 1).getValues();
        for (let i = 0; i < size; i++) {
          if (String(check[i][0]) !== String(chunk[i][0])) {
            throw new Error('Verificación de archivado falló en fila ' + (targetRow + i));
          }
        }
        SpreadsheetApp.flush();
        archived += size;
      }
    }

    // 2) BORRAR del origen de abajo hacia arriba (los índices no se corren)
    for (let i = spans.length - 1; i >= 0; i--) {
      dataSheet.deleteRows(spans[i][0], spans[i][1] - spans[i][0] + 1);
    }
    SpreadsheetApp.flush();

    console.log('[archive] Archiviadas ' + archived + ' filas > ' + olderThanDays +
      ' días (UNIT_DATA → ' + ARCHIVE_NAME + '). Quedan ' + dataSheet.getLastRow() + ' filas.');
    return { success: true, archivedRows: archived };
  } catch (e) {
    // Si algo falló en la copia/verificación, NO se borró nada del origen
    console.error('[archive] ERROR: ' + e.message + ' — no se borraron filas de UNIT_DATA.');
    return { success: false, message: String(e.message) };
  }
}

/**
 * Returns true if a given hour (0-23) is safe (outside the first 3 hours of any shift).
 */
function _isSafeBackupHour(hour) {
  const critical = [
    { start: 6.5, end: 9.5 },   // MAÑANA first 3h: 06:30-09:30
    { start: 14.5, end: 17.5 }, // TARDE first 3h: 14:30-17:30
    { start: 22.5, end: 1.5 },  // NOCHE first 3h: 22:30-01:30
  ];
  for (const c of critical) {
    if (c.start <= c.end) {
      if (hour >= c.start && hour < c.end) return false;
    } else {
      // wraps past midnight (NOCHE)
      if (hour >= c.start || hour < c.end) return false;
    }
  }
  return true;
}

/**
 * Creates time-driven triggers for backupFirestoreToSheets at safe hours.
 * Runs at 02:00, 10:00, 18:00 — one per turno, all outside the first 3 critical hours.
 * Run once from GAS editor: setupBackupTrigger()
 */
function setupBackupTrigger() {
  const safeHours = [4, 12, 20];
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(t => {
    if (t.getHandlerFunction() === 'backupFirestoreToSheets') {
      ScriptApp.deleteTrigger(t);
    }
  });
  for (const hour of safeHours) {
    ScriptApp.newTrigger('backupFirestoreToSheets')
      .timeBased()
      .atHour(hour)
      .everyDays(1)
      .inTimezone(Session.getScriptTimeZone())
      .create();
  }
  // También se agenda el archivado mensual de UNIT_DATA (idempotente)
  setupArchiveTrigger();
  console.log('[setupBackupTrigger] Triggers created at hours: ' + safeHours.join(', '));
  return { success: true, safeHours: safeHours };
}

/**
 * Crea el trigger mensual (cada 30 días) para archivar UNIT_DATA a las 03:00.
 * La primera corrida es 30 días después de la creación.
 * Ejecutar una vez desde el editor de GAS: setupArchiveTrigger()
 * (setupBackupTrigger() ya lo incluye).
 */
function setupArchiveTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(t => {
    if (t.getHandlerFunction() === 'archiveUnitData') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('archiveUnitData')
    .timeBased()
    .atHour(3)
    .everyDays(30)
    .inTimezone(Session.getScriptTimeZone())
    .create();
  console.log('[setupArchiveTrigger] Trigger mensual creado para archiveUnitData (03:00, cada 30 días).');
  return { success: true };
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * Script para migrar fotos de Drive a columnas URL y FILE_ID.
 * Ejecutar solo una vez.
 */
function populateWantedMetadata() {
  const ss = SpreadsheetApp.openById(APP_CONFIG.WANTED_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('Hoja1');
  const data = sheet.getDataRange().getValues();
  const headers = data[0].map(h => String(h).trim().toUpperCase());
  
  const colNombre = headers.indexOf('NOMBRE');
  const colDnice = headers.indexOf('DNICE');
  const colUrl = headers.indexOf('URL');
  const colFileId = headers.indexOf('FILE_ID');

  if (colUrl === -1 || colFileId === -1) {
    Logger.log("Error: Asegúrate de tener las columnas 'URL' y 'FILE_ID' en el encabezado.");
    return;
  }

  // Función mejorada: ahora convierte guiones bajos (_) y otros separadores en espacios
  function normalize(str) {
    if (!str) return '';
    return String(str).toUpperCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // Quita acentos
      .replace(/[_]/g, ' ')   // Cambia guiones bajos por espacios
      .replace(/[,;.]/g, ' ') // Cambia comas y puntos por espacios
      .replace(/\s+/g, ' ')   // Reduce espacios múltiples a uno
      .trim();
  }

  const photoMap = {};
  function scanFolder(folder) {
    var files = folder.getFiles();
    while (files.hasNext()) {
      var file = files.next();
      var name = normalize(file.getName().replace(/\.[^.]+$/, '')); 
      photoMap[name] = { id: file.getId(), url: 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w200' };
    }
    var subfolders = folder.getFolders();
    while (subfolders.hasNext()) scanFolder(subfolders.next());
  }
  
  scanFolder(DriveApp.getFolderById(APP_CONFIG.WANTED_DRIVE_FOLDER_ID));

  const updates = [];
  for (let i = 1; i < data.length; i++) {
    const nombre = normalize(data[i][colNombre]);
    const dnice = normalize(data[i][colDnice]);
    
    // Busca primero por DNI, si no, por el nombre normalizado
    const match = photoMap[dnice] || photoMap[nombre];
    
    updates.push([match ? match.url : '', match ? match.id : '']);
  }

  sheet.getRange(2, colUrl + 1, updates.length, 2).setValues(updates);
  Logger.log("Migración completada con normalización avanzada (incluye guiones bajos).");
}

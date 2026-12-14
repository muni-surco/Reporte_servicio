import React, { useState, useEffect, useRef, useMemo } from 'react';
// Eliminados imports de jspdf y autotable para usar CDN

import Sidebar from './components/Sidebar';
import Header from './components/Header';
import UnitSection from './components/UnitSection';
import VisualizationView from './components/VisualizationView';
import ReportGeneratorView from './components/ReportGeneratorView';
import PersonnelView from './components/PersonnelView';
import StatisticsView from './components/StatisticsView';
import RetenManagementView from './components/RetenManagementView';
import VehicleSearchView from './components/VehicleSearchView';
import MapView from './components/MapView';
import WantedView from './components/WantedView';
import { usePersonnel } from './hooks/usePersonnel';
import { useUnitSaveQueue } from './hooks/useUnitSaveQueue';
import { logAuditEvent } from './utils/auditLogger';
import { UnitData, AppSettings, UnitStatus, Sector, ViewMode, MobileReference, PersonnelData, LoginSession, SECTORS, RetenReplacement, sourceSectorsFor, isOtrasAreasSector } from './types';
import { Users, LayoutDashboard, FileText, TriangleAlert } from 'lucide-react';
import ConfirmModal from './components/ConfirmModal';
import LoginScreen from './components/LoginScreen';

declare const google: any;

const SESSION_KEY = 'control_operativo_session';

const readStoredSession = (): LoginSession | null => {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LoginSession;
    return parsed && parsed.user && (parsed.dev || parsed.sessionToken) ? parsed : null;
  } catch {
    return null;
  }
};

// Snapshots en sessionStorage: sobreviven a la recarga del iframe de GAS
// (donde los refs en memoria se pierden y todo se re-descargaba). Al restaurar
// se vuelve a pedir al servidor con el timestamp guardado: si no cambió,
// responde noChanges y no hay descarga RTDB del turno/sector.
const SNAP_PREFIX = 'rpt_snap_';
const snapSave = (key: string, payload: any) => {
  try { sessionStorage.setItem(SNAP_PREFIX + key, JSON.stringify(payload)); } catch { /* storage no disponible */ }
};
const snapLoad = (key: string): any | null => {
  try {
    const raw = sessionStorage.getItem(SNAP_PREFIX + key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
};
const snapClearAll = () => {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(SNAP_PREFIX)) keys.push(k);
    }
    keys.forEach(k => sessionStorage.removeItem(k));
  } catch { /* ignore */ }
};
// Fusiona unidades puntuales (sondeo selectivo) en el arreglo crudo guardado.
const mergeSnapshotUnits = (snapUnits: any[], changed: any[]): any[] => {
  const byId = new Map<string, any>();
  (snapUnits || []).forEach(u => {
    const id = String(u?.unit_id || '');
    if (id) byId.set(id, u);
  });
  (changed || []).forEach(u => {
    const clean: any = { ...(u || {}) };
    delete clean._unitId;
    delete clean._sector;
    const id = String(clean.unit_id || '');
    if (id) byId.set(id, clean);
  });
  return Array.from(byId.values());
};

type ReportGenerators = typeof import('./utils/reportGenerator');
declare global {
  interface Window {
    reportGenerators?: ReportGenerators;
  }
}

const getAutoTurno = () => {
  const now = new Date();
  const hours = now.getHours();
  const minutes = now.getMinutes();
  const totalMinutes = hours * 60 + minutes;

  if (totalMinutes >= 390 && totalMinutes < 870) return 'MAÑANA';
  if (totalMinutes >= 870 && totalMinutes < 1350) return 'TARDE';
  return 'NOCHE';
};

const generateUnitId = (type: string, id: string, sector: string, date: string, shift: string) => {
  const cleanId = String(id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  const cleanSector = String(sector || '').replace(/^SECTOR\s+/, '').replace(/\s+/g, '').trim().toUpperCase();
  const cleanDate = date.replace(/-/g, '');
  const cleanShift = shift.toUpperCase();
  const cleanType = String(type || 'UNIT').trim().toUpperCase();

  if (!cleanId) {
    const ts = Date.now().toString(36).toUpperCase();
    const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
    return `NEW_${cleanType}_${cleanSector}_${cleanDate}_${cleanShift}_${ts}${rand}`;
  }

  return `${cleanType}_${cleanId}_${cleanSector}_${cleanDate}_${cleanShift}`;
};

// Strips characters not allowed in a Firebase RTDB path token (., #, $, [, ], /
// and whitespace) from the id portion of a unit key.
const cleanUnitIdPart = (id: string) => String(id || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');

const selectMobileDefaults = (mobile: MobileReference[], sectorName: string) => {
  const sources = sourceSectorsFor(sectorName);
  return mobile.filter(m => sources.includes((m.sector || '').trim().toUpperCase()));
};

// Normaliza el sector de una unidad para las vistas agregadas: los sectores
// historicos (FISCA, ADM, ...) se agrupan en OTRAS AREAS.
const OTRAS_AREAS_SOURCES = sourceSectorsFor('OTRAS AREAS');
const normalizeUnitSector = (value: unknown): Sector => {
  const sec = String(value ?? '').trim().toUpperCase();
  if ((SECTORS as string[]).includes(sec)) return sec as Sector;
  if (OTRAS_AREAS_SOURCES.includes(sec)) return 'OTRAS AREAS';
  return sec as Sector;
};


const App: React.FC = () => {
  const [units, setUnits] = useState<UnitData[]>([]);
  const [currentSector, setCurrentSector] = useState<Sector>('1A');
  const [currentView, setCurrentView] = useState<ViewMode>('DASHBOARD');
  const [selectedDate, setSelectedDate] = useState<string>(new Date().toLocaleDateString('en-CA'));
  const [settings, setSettings] = useState<AppSettings>({
    nombrePuesto: '1A',
    operador: '',
    supervisor: '',
    supervisorRol: 'SUPERVISOR',
    permanencia: '',
    turno: getAutoTurno(),
    ipServidor: '10.20.0.1',
    version: 'v2.5.0-PRO'
  });
  const [mobileData, setMobileData] = useState<MobileReference[]>([]);
  const [radioDataRows, setRadioDataRows] = useState<Array<{ id: string; radio: string; stRd: string; sector: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [headerSaveStatus, setHeaderSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingViewChange, setPendingViewChange] = useState<ViewMode | null>(null);
  const [visualizationSectorsData, setVisualizationSectorsData] = useState<Record<string, { units: UnitData[], settings: AppSettings }>>({});
  const [togglingUnitId, setTogglingUnitId] = useState<string | null>(null);
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);
  const [session, setSession] = useState<LoginSession | null>(readStoredSession);
  const lastSavedRef = useRef<string>('');
  const loadingIdRef = useRef(0);
  const togglingUnitIdRef = useRef<string | null>(null);

  const [sectorSettingsMap, setSectorSettingsMap] = useState<Record<string, AppSettings>>({});
  const lastFetchedAtMap = useRef<Record<string, string>>({});
  // Ref persistente para evitar disparos duplicados del sondeo de meta (no es estado, no dispara re-renders).
  const lastPollRef = useRef<number>(0);

  const [indicativeOptions, setIndicativeOptions] = useState<string[]>([]);
  const [statusOptions, setStatusOptions] = useState<string[]>([]);
  const [personnelOptions, setPersonnelOptions] = useState<string[]>([]);
  const [operatorOptions, setOperatorOptions] = useState<string[]>([]);
const [reportOperatorOptions, setReportOperatorOptions] = useState<string[]>([]);
  const [quadrantOptions, setQuadrantOptions] = useState<string[]>([]);
  const [motivoTallerOptions, setMotivoTallerOptions] = useState<string[]>([]);
  const [codigoBodycamOptions, setcodigoBodycamOptions] = useState<string[]>([]);
  const [codigoTaserOptions, setCodigoTaserOptions] = useState<string[]>([]);
  const [taserCodesBySector, setTaserCodesBySector] = useState<Record<string, string[]>>({});
  const [radioOptions, setRadioOptions] = useState<string[]>([]);
  const [lugarOptions, setLugarOptions] = useState<string[]>([]);
  const [motivoFaltoOptions, setMotivoFaltoOptions] = useState<string[]>([]);
  const [motivoDesperfectosOptions, setMotivoDesperfectosOptions] = useState<string[]>([]);
  const [motivoMantenimientoOptions, setMotivoMantenimientoOptions] = useState<string[]>([]);
  const [motivoSiniestroOptions, setMotivoSiniestroOptions] = useState<string[]>([]);
  const [motivoSinDocumentosOptions, setMotivoSinDocumentosOptions] = useState<string[]>([]);
  const [motivoSinVehiculoOptions, setMotivoSinVehiculoOptions] = useState<string[]>([]);
  const { personnelList, setPersonnelList, loadingPersonnel, loadPersonnel } = usePersonnel(currentView);
  const [isGeneratingStructuredReport, setIsGeneratingStructuredReport] = useState(false);

  // KM reminder toast
  const [kmToastList, setKmToastList] = useState<{ id: string, name: string }[]>([]);
  const [kmToastVisible, setKmToastVisible] = useState(false);
  const [kmToastClosing, setKmToastClosing] = useState(false);
  const kmToastVisibleRef = useRef(false);
  const kmToastClosingRef = useRef(false);
  const kmToastDismissedAt = useRef(0);
  const kmToastIntervalRef = useRef<number | null>(null);
  useEffect(() => { kmToastVisibleRef.current = kmToastVisible; }, [kmToastVisible]);
  useEffect(() => { kmToastClosingRef.current = kmToastClosing; }, [kmToastClosing]);

  const handleLoginSuccess = (next: LoginSession) => {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(next)); } catch (e) { /* almacenamiento bloqueado */ }
    setSession(next);
  };

  const handleLogout = () => {
    if (session?.sessionToken && typeof google !== 'undefined' && google.script && google.script.run) {
      google.script.run
        .withFailureHandler((err: any) => console.warn('No se pudo cerrar la sesión en el servidor:', err?.message || err))
        .revokeLoginSession(session.sessionToken);
    }
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
    setSession(null);
  };

  const auditActor = { user: session?.user || '', nombre: session?.nombre || '' };

  const isReadOnly = (() => {
    const today = new Date().toLocaleDateString('en-CA');
    const now = new Date();
    const totalMinutes = now.getHours() * 60 + now.getMinutes();
    const currentShift = getAutoTurno();

    let activeShiftDate = today;
    if (currentShift === 'NOCHE' && totalMinutes < 390) {
      const d = new Date();
      d.setDate(d.getDate() - 1);
      activeShiftDate = d.toLocaleDateString('en-CA');
    }

    if (selectedDate !== activeShiftDate) return true;
    return settings.turno !== currentShift;
  })();

  useEffect(() => {
    if (mobileData.length === 0) return;
    const timer = setTimeout(() => {
      loadData(selectedDate, settings.turno, currentView);
    }, 300);
    return () => clearTimeout(timer);
  }, [selectedDate, settings.turno, currentSector, mobileData.length, currentView]);

  // Al cambiar fecha/turno/sector el timestamp anterior deja de ser valido:
  // evita que getShiftData responda `noChanges` y se muestren datos viejos.
  useEffect(() => {
    lastShiftTimestampRef.current = null;
    lastStatsTimestampRef.current = null;
    lastFetchedAtMap.current = {};
  }, [selectedDate, settings.turno, currentSector]);

  useEffect(() => {
    if (typeof google !== 'undefined' && google.script && google.script.run) {
      google.script.run
        .withSuccessHandler((data: { mobiles: MobileReference[], indicatives: string[], statuses: string[], personnel?: string[], operators?: string[], quadrants?: string[], radios?: string[], radioRows?: Array<{ id: string; radio: string; stRd: string; sector: string }>, motivoTallerOptions?: string[], lugarOptions?: string[], motivoFaltoOptions?: string[], motivoDesperfectosOptions?: string[], motivoMantenimientoOptions?: string[], motivoSiniestroOptions?: string[], motivoSinDocumentosOptions?: string[], motivoSinVehiculoOptions?: string[],         codigoBodycamOptions?: string[], codigoTaserOptions?: string[], taserCodesBySector?: Record<string, string[]> }) => {
          setMobileData(data.mobiles);
          setIndicativeOptions(data.indicatives);
          setStatusOptions(data.statuses);
           if (data.personnel) setPersonnelOptions(data.personnel);
           if (data.operators) setOperatorOptions(data.operators);
           if (data.reportOperators) setReportOperatorOptions(data.reportOperators);
           if (data.quadrants) setQuadrantOptions(data.quadrants);
          if (data.motivoTallerOptions) setMotivoTallerOptions(data.motivoTallerOptions);
          if (data.radios) setRadioOptions(data.radios);
          if (data.lugarOptions) setLugarOptions(data.lugarOptions);
          if (data.motivoFaltoOptions) setMotivoFaltoOptions(data.motivoFaltoOptions);
          if (data.motivoDesperfectosOptions) setMotivoDesperfectosOptions(data.motivoDesperfectosOptions);
          if (data.motivoMantenimientoOptions) setMotivoMantenimientoOptions(data.motivoMantenimientoOptions);
          if (data.motivoSiniestroOptions) setMotivoSiniestroOptions(data.motivoSiniestroOptions);
          if (data.motivoSinDocumentosOptions) setMotivoSinDocumentosOptions(data.motivoSinDocumentosOptions);
          if (data.motivoSinVehiculoOptions) setMotivoSinVehiculoOptions(data.motivoSinVehiculoOptions);
          if (data.codigoBodycamOptions) setcodigoBodycamOptions(data.codigoBodycamOptions);
          if (data.codigoTaserOptions) setCodigoTaserOptions(data.codigoTaserOptions);
          if (data.taserCodesBySector) setTaserCodesBySector(data.taserCodesBySector);
          if (data.radioRows) setRadioDataRows(data.radioRows);
          // Cargar lista de personal para regimen laboral
          google.script.run
            .withSuccessHandler((personnel: PersonnelData[]) => {
              setPersonnelList(personnel);
            })
            .withFailureHandler(() => {})
            .getPersonnelList(true);
        })
        .withFailureHandler((err: any) => {
          console.error('Failed to get mobile data', err);
          setMobileData([]);
          loadData(selectedDate, settings.turno, currentView);
        })
        .getMobileData();
    } else {
      console.log('MOCK: No GAS environment, setting empty mobile data');
      setMobileData([]);
      setStatusOptions(Object.values(UnitStatus));
      loadData(selectedDate, settings.turno, currentView);
    }
  }, []);

  // Poll removed: triggered on demand now
  const loadDataRef = useRef<typeof loadData>(null as any);
  const lastStatsTimestampRef = useRef<string | null>(null);
  
  const getFetchKey = (dateStr: string, shiftVal: string, sectorVal: string) => 
    dateStr + '|' + shiftVal + '|' + (sectorVal || '').trim().toUpperCase(); 

  // Aplica un payload completo de turno (getShiftData) a la vista de
  // Visualización. Se reutiliza tanto en la carga normal como al restaurar
  // el snapshot de sessionStorage tras una recarga.
  const applyVisualizationData = (data: any, dateStr: string, shift: string) => {
    const bySector: Record<string, UnitData[]> = {};
    (data.units || []).forEach((u: UnitData) => {
      const sec = normalizeUnitSector(u.sector);
      if (!bySector[sec]) bySector[sec] = [];
      bySector[sec].push(u);
    });

    const visData: Record<string, { units: UnitData[], settings: AppSettings }> = {};
    const allSectorSettings: Record<string, AppSettings> = data.allSectorSettings || {};
    let finalSettings = settings;

    SECTORS.forEach((s, sIndex) => {
      const sNorm = String(s).trim().toUpperCase();
      const safeSettings = buildSafeSettings(allSectorSettings[s] || data.settings, s, shift);
      visData[s] = { units: bySector[sNorm] || [], settings: safeSettings };
      allSectorSettings[s] = safeSettings;
      if (sIndex === 0) finalSettings = { ...settings, ...safeSettings, turno: shift };
    });

    setVisualizationSectorsData(visData);
    setSectorSettingsMap(allSectorSettings);
    setSettings(finalSettings);
    if (data.updatedAt) lastShiftTimestampRef.current = data.updatedAt;
  };

  // Igual que applyVisualizationData pero para Estadísticas/Mapa.
  const applyStatsData = (data: any, shift: string) => {
    const aggregatedUnits: UnitData[] = (data.units || [])
      .map((u: UnitData) => ({ ...u, sector: normalizeUnitSector(u.sector) }))
      .filter((u: UnitData) => !u.sector || (SECTORS as string[]).includes(u.sector));
    const aggregatedSettings: Record<string, AppSettings> = data.allSectorSettings || {};
    SECTORS.forEach((s) => {
      if (!aggregatedSettings[s]) aggregatedSettings[s] = buildSafeSettings(data.settings, s, shift);
    });
    setUnits(aggregatedUnits);
    setSectorSettingsMap(aggregatedSettings);
    if (data.updatedAt) lastStatsTimestampRef.current = data.updatedAt;
    return aggregatedUnits;
  };

  const loadData = (dateStr: string, shift: string, view?: string, silent?: boolean, force?: boolean) => {
    const loadId = ++loadingIdRef.current;
    if (!silent) setLoading(true);
    if (force) {
      // Refresco explicito: descartar timestamps para forzar lectura completa.
      lastFetchedAtMap.current = {};
      lastShiftTimestampRef.current = null;
      lastStatsTimestampRef.current = null;
      snapClearAll();
    }
    if (typeof google !== 'undefined' && google.script && google.script.run) {
      if (view === 'VISUALIZATION') {
        const currentLoadId = loadId;

        // Restaurar snapshot de la pestaña tras una recarga: se aplica la
        // foto guardada y luego se confirma contra el servidor con su
        // timestamp (si no cambió, noChanges y cero descarga del turno).
        const visSnap = snapLoad('shift|' + dateStr + '|' + shift);
        if (visSnap && Array.isArray(visSnap.units) && visSnap.updatedAt) {
          try {
            applyVisualizationData({ units: visSnap.units, allSectorSettings: visSnap.allSectorSettings || {}, settings: visSnap.settings, updatedAt: visSnap.updatedAt }, dateStr, shift);
          } catch (eSnapVis) { /* snapshot no utilizable: sigue la carga normal */ }
        }

        google.script.run
          .withSuccessHandler((data: any) => {
            if (currentLoadId !== loadingIdRef.current) return;
            if (!data) { setLoading(false); return; }

            if (data.noChanges) {
              // Whole shift unchanged: keep existing visualization data
              setLoading(false);
              return;
            }

            try {
              applyVisualizationData(data, dateStr, shift);
              console.info('[App] getShiftData (visualizacion) auth=' + JSON.stringify(data.auth) + ' units=' + (data.units?.length || 0));
              if (data.updatedAt) {
                snapSave('shift|' + dateStr + '|' + shift, { updatedAt: data.updatedAt, units: data.units || [], allSectorSettings: data.allSectorSettings || {}, settings: data.settings });
              }
            } catch (e) {
              console.error('Error aggregating sector data:', e);
            } finally {
              setLoading(false);
            }
          })
          .withFailureHandler((err: any) => {
            if (currentLoadId !== loadingIdRef.current) return;
            console.error('Failed to get shift data for visualization', err);
            setLoading(false);
          })
          .getShiftData(dateStr, shift, currentSector, lastShiftTimestampRef.current);

        // Safety timeout: force stop loading after 15 seconds to prevent hanging
        setTimeout(() => {
          if (loadingIdRef.current === currentLoadId) {
            console.warn('Loading sector data timed out.');
            setLoading(false);
          }
        }, 15000);

        return;
      }

      if (view === 'STATISTICS' || view === 'MAP') {
        const currentLoadId = loadId;

        const statsSnap = snapLoad('shift|' + dateStr + '|' + shift);
        if (statsSnap && Array.isArray(statsSnap.units) && statsSnap.updatedAt) {
          try {
            applyStatsData({ units: statsSnap.units, allSectorSettings: statsSnap.allSectorSettings || {}, settings: statsSnap.settings, updatedAt: statsSnap.updatedAt }, shift);
          } catch (eSnapStats) { /* snapshot no utilizable: sigue la carga normal */ }
        }

        google.script.run
          .withSuccessHandler((data: any) => {
            if (currentLoadId !== loadingIdRef.current) return;
            if (!data) { setLoading(false); return; }
            if (data.noChanges) { setLoading(false); return; }
            try {
              const aggregatedUnits = applyStatsData(data, shift);
              console.info('[App] getShiftData (stats/map) auth=' + JSON.stringify(data.auth) + ' units=' + aggregatedUnits.length);
              if (data.updatedAt) {
                snapSave('shift|' + dateStr + '|' + shift, { updatedAt: data.updatedAt, units: data.units || [], allSectorSettings: data.allSectorSettings || {}, settings: data.settings });
              }
            } catch (e) {
              console.error('Error aggregating statistics data:', e);
            } finally {
              setLoading(false);
            }
          })
          .withFailureHandler((err: any) => {
            if (currentLoadId !== loadingIdRef.current) return;
            console.error('Failed to get shift data for statistics', err);
            setLoading(false);
          })
          .getShiftData(dateStr, shift, currentSector, lastStatsTimestampRef.current);

        // Safety timeout: force stop loading after 15 seconds to prevent hanging
        setTimeout(() => {
          if (loadingIdRef.current === currentLoadId) {
            console.warn('Loading statistics/map data timed out.');
            setLoading(false);
          }
        }, 15000);

        return;
      }

      if (view === 'RETEN') {
        const currentLoadId = loadId;
        const retenSnap = snapLoad('reten|' + getFetchKey(dateStr, shift, currentSector))
          || snapLoad('sector|' + getFetchKey(dateStr, shift, currentSector));
        if (retenSnap) {
          if (retenSnap.settings) {
            setSettings(prev => buildSafeSettings({ ...prev, ...retenSnap.settings }, currentSector, shift));
          }
          if (retenSnap.updatedAt) {
            lastFetchedAtMap.current[getFetchKey(dateStr, shift, currentSector)] = retenSnap.updatedAt;
          }
        }
        google.script.run
          .withSuccessHandler((data) => {
            if (currentLoadId !== loadingIdRef.current) return;
            if (data && (data as any).noChanges) { setLoading(false); return; }
            if (data && data.settings) {
              setSettings(prev => buildSafeSettings({ ...prev, ...data.settings }, currentSector, shift));
            }
            if ((data as any)?.updatedAt) {
              lastFetchedAtMap.current[getFetchKey(dateStr, shift, currentSector)] = (data as any).updatedAt;
              snapSave('reten|' + getFetchKey(dateStr, shift, currentSector), { settings: data?.settings, updatedAt: (data as any).updatedAt });
            }
            setLoading(false);
          })
          .withFailureHandler((err) => {
            if (currentLoadId !== loadingIdRef.current) return;
            console.error('Failed to get reten sector data', err);
            setLoading(false);
          })
          .getSectorData(dateStr, shift, currentSector, lastFetchedAtMap.current[getFetchKey(dateStr, shift, currentSector)]);
        return;
      }

      const successHandler = (data: { settings: AppSettings, allSectorSettings?: Record<string, AppSettings>, units: UnitData[] } | null) => {
          if (loadId !== loadingIdRef.current) return;
          // Guard: GAS may return null if the payload is too large or an error occurs server-side
          if (!data) {
            console.warn('getShiftData/getSectorData returned null — no data for this date/shift or a server error occurred.');
            if (view !== 'VISUALIZATION') setUnits([]);
            setLoading(false);
            return;
          }

          // Unchanged since the last read: keep what is on screen.
          if ((data as any).noChanges) {
            setLoading(false);
            return;
          }

          // Remember the shift/sector timestamp to make the next reload cheap.
          if ((data as any).updatedAt) {
            lastFetchedAtMap.current[getFetchKey(dateStr, shift, currentSector)] = (data as any).updatedAt;
            snapSave('sector|' + getFetchKey(dateStr, shift, currentSector), { settings: data.settings, allSectorSettings: (data as any).allSectorSettings || {}, units: data.units || [], updatedAt: (data as any).updatedAt });
          }

          // 1. Map and clean incoming units
          const rawIncomingUnits: UnitData[] = (data.units || []).map((u, idx) => ({
            ...u,
            id: String(u.id || '').trim(),
            unit_id: u.unit_id || `LEGACY-${idx}`, // Fallback for old records
            sector: (u.sector || '').trim().toUpperCase() === '' ? currentSector : u.sector,
            type: u.type as any,
            personnel1: String(u.personnel1 || ''),
            personnel2: String(u.personnel2 || ''),
            plate: String(u.plate || ''),
            indicative: String(u.indicative || ''),
            radio: String(u.radio || ''),
            status: (u.status || '') as any,
            reason: String(u.reason || ''),
            km: `${String(u.kmStart || '0')} / ${String(u.kmEnd || '0')} / ${String(u.totalKm || '0')} / ${String(u.kmRecarga || '0')}`,
            kmStart: String(u.kmStart || '0'),
            kmEnd: String(u.kmEnd || '0'),
            totalKm: String(u.totalKm || '0'),
            kmRecarga: String(u.kmRecarga || '0'),
            hours: String(u.hours || ''),
            fuel: String(u.fuel || '-- / --'),
            expense: String(u.expense || 'S/ 0.00'),
            fuel2: String(u.fuel2 || ''),
            expense2: String(u.expense2 || ''),
            quadrant: String(u.quadrant || ''),
            mechanics: String(u.mechanics || ''),
            model: String(u.model || ''),
            lugarEstado: String(u.lugarEstado || ''),
            motivoEstado: String(u.motivoEstado || ''),
            taser: String(u.taser || ''),
            bodycam: String(u.bodycam || ''),
            codigoBodycam: String(u.codigoBodycam || ''),
            obsBodycam: String(u.obsBodycam || ''),
            codigoTaser: String(u.codigoTaser || '')
          }));

          // 2. Deduplicate by unit_id (keep last)
          const deduplicatedMap = new Map<string, UnitData>();
          rawIncomingUnits.forEach(u => {
            if (u.unit_id) deduplicatedMap.set(u.unit_id, u);
          });
          const incomingUnits = Array.from(deduplicatedMap.values());

          // 3. Granular Deduplication for ALL units (by display ID to hide past duplicates within same sector)
          const finalUnitsMap = new Map<string, UnitData>();
          const existingSectorIds = new Set<string>(); // Track sector+id combos for defaults injection
          incomingUnits.forEach(u => {
            const displayId = (u.id || '').toUpperCase();
            const sectorKey = (u.sector || '').trim().toUpperCase();
            const personnelKey = (u.personnel1 || '').trim().toUpperCase();
            const uniqueKey = `${sectorKey}_${displayId}_${personnelKey}`; // Include personnel1 so distinct serenos sharing the same id are NOT collapsed
            
            if (displayId && !displayId.startsWith('NEW-')) {
               existingSectorIds.add(`${sectorKey}_${displayId}`);
               // If multiple rows exist for the same unit, prefer the one with more data or the last one
               const existing = finalUnitsMap.get(uniqueKey);
               if (!existing || (u.personnel1 && !existing.personnel1)) {
                 finalUnitsMap.set(uniqueKey, u);
               }
            } else {
              // Units without ID or new units are kept by their unit_id
              finalUnitsMap.set(u.unit_id || `TEMP-${Math.random()}`, u);
            }
          });

          // 4. Inject Missing Defaults (Only for current sector to keep dashboard populated)
          const currentSectorNormalized = currentSector.trim().toUpperCase();
          const defaults = selectMobileDefaults(mobileData, currentSector);
          defaults.forEach(d => {
            const displayId = d.id.toUpperCase();
            const uniqueKey = `${currentSectorNormalized}_${displayId}`;
            if (!existingSectorIds.has(uniqueKey)) {
              finalUnitsMap.set(uniqueKey + '_', {
                id: d.id,
                unit_id: `DEF-${currentSectorNormalized.replace(/\s+/g, '')}-${cleanUnitIdPart(d.id)}-${dateStr.replace(/-/g, '')}-${shift}`,
                type: d.type as any,
                sector: currentSector,
                plate: d.plate,
                quadrant: d.quadrant,
                status: '',
                kmStart: '0',
                kmEnd: '0',
                totalKm: '0',
                kmRecarga: '0',
                fuel: '-- / --',
                expense: 'S/ 0.00',
                fuel2: '',
                expense2: '',
                personnel1: '',
                personnel2: '',
                indicative: '',
                // Solo C4 y COVV prellenan la radio por defecto (columna TETRA).
                radio: (currentSectorNormalized === 'C4' || currentSectorNormalized === 'COVV') ? (d.tetra || '') : '',
                reason: '',
                mechanics: '',
                hours: '--:-- - --:--',
                model: d.model || '',
                lugarEstado: '',
                motivoEstado: '',
                taser: '',
                bodycam: '',
                codigoBodycam: '',
                obsBodycam: '',
                codigoTaser: ''
              });
            }
          });

          const allUnitsToUse = Array.from(finalUnitsMap.values());

          if (view === 'VISUALIZATION') {
            // Build visualization data without touching units state (preserves pending queue saves)
            const updatedSettings = data.allSectorSettings || sectorSettingsMap;
            const visData: Record<string, { units: UnitData[], settings: AppSettings }> = {};

            SECTORS.forEach(s => {
              const sectorSpecificSettings = updatedSettings[s] || {
                ...settings,
                nombrePuesto: s,
                operador: '',
                supervisor: '',
                supervisorRol: 'SUPERVISOR',
                permanencia: ''
              };
              let sectorUnits = allUnitsToUse.filter(u => u.sector === s);
              const defaults = selectMobileDefaults(mobileData, s);

              if (sectorUnits.length === 0) {
                sectorUnits = defaults.map(d => ({
id: d.id,
                        unit_id: `DEF-${s.replace(/\s+/g, '')}-${cleanUnitIdPart(d.id)}-${dateStr.replace(/-/g, '')}-${shift}`,
                        type: d.type as any,
                  sector: s,
                  plate: d.plate,
                  quadrant: d.quadrant,
                  status: '',
                  kmStart: '0', kmEnd: '0', totalKm: '0', kmRecarga: '0',
                  fuel: '-- / --', expense: 'S/ 0.00',
                  fuel2: '', expense2: '',
                  personnel1: '', personnel2: '', indicative: '',
                  radio: (s === 'C4' || s === 'COVV') ? (d.tetra || '') : '', reason: '', mechanics: '',
                  hours: '--:-- - --:--'
                }));
              } else {
                const isTechnicalSector = s === 'C4' || s === 'COVV';
                const isRescate = s === 'RESCATE';
                
                const typesToLoad = isTechnicalSector 
                  ? ['SERENO'] as const 
                  : (isRescate ? ['CHOFER'] as const : ['CHOFER', 'MOTO', 'SERENO'] as const);

                typesToLoad.forEach(type => {
                  // OTRAS AREAS no usa la sección Serenos
                  if (isOtrasAreasSector(s) && type === 'SERENO') return;
                  if (!sectorUnits.some(u => u.type === type)) {
                    const typeDefaults = defaults
                      .filter(d => d.type === type)
                      .map(d => ({
                        id: d.id,
                        unit_id: `DEF-${s.replace(/\s+/g, '')}-${cleanUnitIdPart(d.id)}-${dateStr.replace(/-/g, '')}-${shift}`,
                        type: d.type as any,
                        sector: s,
                        plate: d.plate,
                        quadrant: d.quadrant,
                        status: '',
                        kmStart: '0', kmEnd: '0', totalKm: '0', kmRecarga: '0',
                        fuel: '-- / --', expense: 'S/ 0.00',
                        personnel1: '', personnel2: '', indicative: '',
                        radio: (s === 'C4' || s === 'COVV') ? (d.tetra || '') : '', reason: '', mechanics: '',
                        hours: '--:-- - --:--'
                      }));
                    sectorUnits = [...sectorUnits, ...typeDefaults];
                  }
                });
              }
            visData[s] = { units: sectorUnits, settings: buildSafeSettings(sectorSpecificSettings, s, shift) };
          });
            console.log('[DEBUG VISUALIZATION] visData sectors:', Object.keys(visData));

            setVisualizationSectorsData(visData);
            if (data.allSectorSettings) setSectorSettingsMap(data.allSectorSettings);
            setSettings(buildSafeSettings({ ...settings, ...data.settings }, currentSector, shift));
            setLoading(false);
            return;
          }

          setUnits(allUnitsToUse);

          if (data.allSectorSettings) {
            setSectorSettingsMap(data.allSectorSettings);
          }

          const finalSettings = buildSafeSettings({ ...settings, ...data.settings }, currentSector, shift);
          setSettings(finalSettings);
          setLoading(false);

          // Initialize lastSavedRef with the same structure used in persistData to prevent immediate redundant save
          const normalizedUnits = allUnitsToUse.filter(u => {
            if (u.unit_id && u.unit_id.trim() !== '') return true;
            if (u.id && !String(u.id).startsWith('NEW-')) return true;
            if (u.tempId && u.tempId.startsWith('NEW-')) {
              return (u.personnel1 && u.personnel1.trim() !== '') || (u.id && u.id.trim() !== '');
            }
            return true;
          });
          
          lastSavedRef.current = JSON.stringify({ 
            settings: finalSettings, 
            units: normalizedUnits 
          });
        };

        // Restaurar snapshot del sector tras recarga: el successHandler lo
        // aplica tal cual; luego la llamada real confirma con timestamp
        // (noChanges si nada cambió en el servidor).
        const sectorSnap = snapLoad('sector|' + getFetchKey(dateStr, shift, currentSector));
        if (sectorSnap && Array.isArray(sectorSnap.units)) {
          try { successHandler(sectorSnap); } catch (eSnapSector) { /* snapshot no utilizable */ }
        }

        const runner = google.script.run.withSuccessHandler(successHandler).withFailureHandler((err: any) => {
          if (loadId !== loadingIdRef.current) return;
          console.error('Failed to get data', err);
          if (view !== 'VISUALIZATION') setUnits([]);
          setLoading(false);
        });

        runner.getSectorData(dateStr, shift, currentSector, lastFetchedAtMap.current[getFetchKey(dateStr, shift, currentSector)]);
    } else {
      setTimeout(() => {
        if (loadId !== loadingIdRef.current) return;
        if (view !== 'VISUALIZATION') setUnits([]);
        setLoading(false);
      }, 500);
    }
  };
  loadDataRef.current = loadData;

  useEffect(() => { togglingUnitIdRef.current = togglingUnitId; }, [togglingUnitId]);

  /**
   * Aplica unidades cambiadas al estado local (merge) en lugar de recargar todo el turno.
   * Se usa en el sondeo selectivo por unidad para evitar descargar ~397 KB por cambio.
   */
  const applyChangedUnits = (unitsById: UnitData[]) => {
    if (!unitsById || unitsById.length === 0) return;
    const changedById = new Map<string, UnitData>();
    unitsById.forEach(u => {
      const key = String(u.unit_id || u.id || '').trim();
      if (key) changedById.set(key, u);
    });
    if (changedById.size === 0) return;

    setUnits(prev => prev.map(u => {
      const key = String(u.unit_id || u.id || '').trim();
      const changed = changedById.get(key);
      return changed ? { ...u, ...changed } : u;
    }));

    setVisualizationSectorsData(prev => {
      const changedKeys = Array.from(changedById.keys());
      const next: Record<string, { units: UnitData[]; settings: AppSettings }> = { ...prev };
      Object.keys(next).forEach(sector => {
        const sectorData = next[sector];
        if (!sectorData || !sectorData.units) return;
        const hasChange = sectorData.units.some(u => changedKeys.includes(String(u.unit_id || u.id || '').trim()));
        if (!hasChange) return;
        sectorData.units = sectorData.units.map(u => {
          const key = String(u.unit_id || u.id || '').trim();
          const changed = changedById.get(key);
          return changed ? { ...u, ...changed } : u;
        });
      });
      return next;
    });
  };

  // Sincronización entre despachadores: Apps Script no puede hacer push, así
  // que se sondea el meta del turno cada 35 s. La consulta solo trae el timestamp.
  // Si algo cambió, se descargan solo las unidades modificadas (sondeo selectivo),
  // no el turno completo.
  useEffect(() => {
    if (currentView !== 'VISUALIZATION' || isReadOnly) return;
    // Fechas pasadas: datos cerrados, sin sondeo (evita lecturas RTDB inútiles).
    const todayStr = new Date().toLocaleDateString('en-CA');
    if (selectedDate && selectedDate < todayStr) return;

    let checking = false;
    const check = () => {
      if (typeof google === 'undefined' || !google.script || !google.script.run) return;
      // Pestaña en segundo plano: no gastar lecturas de RTDB.
      if (document.visibilityState === 'hidden') return;
      // Evitar disparos duplicados por focus/visibilitychange justo después del tick del temporizador.
      if (Date.now() - lastPollRef.current < 55000) { checking = false; return; }
      lastPollRef.current = Date.now();
      // No sobrescribir el valor optimista mientras se guarda el clic local.
      if (togglingUnitIdRef.current || checking) return;
      checking = true;
      // Sondeo barato: primero solo el meta del turno (lectura minima). Si el
      // timestamp cambio, se descargan SOLO las unidades que cambiaron (sondeo
      // selectivo por unidad) en lugar de todo el turno (~397 KB).
      google.script.run
        .withSuccessHandler((res: { updatedAt?: string } | null) => {
          checking = false;
          if (togglingUnitIdRef.current) return;
          const updatedAt = res && res.updatedAt ? res.updatedAt : '';
          if (!updatedAt || updatedAt === lastShiftTimestampRef.current) return;
          google.script.run
            .withSuccessHandler((changedUnits: Array<{ unitId: string; sector: string; updatedAt: string }>) => {
              if (togglingUnitIdRef.current) return;
              if (!changedUnits || changedUnits.length === 0) {
                lastShiftTimestampRef.current = updatedAt;
                return;
              }
              google.script.run
                .withSuccessHandler((unitsById: UnitData[]) => {
                  checking = false;
                  if (togglingUnitIdRef.current) return;
                  applyChangedUnits(unitsById);
                  // El timestamp avanza: el snapshot guardado debe reflejar
                  // estas unidades, si no una recarga lo restauraría viejo
                  // y el servidor respondería noChanges sobre datos viejos.
                  const pollSnapKey = 'shift|' + selectedDate + '|' + settings.turno;
                  const pollSnap = snapLoad(pollSnapKey);
                  if (pollSnap && Array.isArray(pollSnap.units)) {
                    snapSave(pollSnapKey, { ...pollSnap, updatedAt: updatedAt, units: mergeSnapshotUnits(pollSnap.units, unitsById) });
                  }
                  lastShiftTimestampRef.current = updatedAt;
                })
                .withFailureHandler(() => { checking = false; })
                .getUnitsByIds(selectedDate, settings.turno, changedUnits);
            })
            .withFailureHandler(() => { checking = false; })
            .getChangedUnits(selectedDate, settings.turno, lastShiftTimestampRef.current);
        })
        .withFailureHandler(() => { checking = false; })
        .checkShiftTimestamp(selectedDate, settings.turno);
    };
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    const timer = window.setInterval(check, 35000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [currentView, selectedDate, settings.turno, isReadOnly]);

  const handleSectorChange = (sector: Sector) => {
    setCurrentSector(sector);
    const specificSettings = sectorSettingsMap[sector];
    if (specificSettings) {
      setSettings(prev => ({ ...specificSettings, turno: prev.turno }));
    } else {
      setSettings(prev => ({ ...prev, nombrePuesto: sector, operador: '', supervisor: '', supervisorRol: 'SUPERVISOR', permanencia: '' }));
    }
  };

  // KM reminder toast: check every 30s
  useEffect(() => {
    const check = () => {
      const now = new Date();
      const totalMinutes = now.getHours() * 60 + now.getMinutes();
      const shift = settings.turno;

      let threshold: number;
      if (shift === 'MAÑANA') threshold = 690;
      else if (shift === 'TARDE') threshold = 1170;
      else threshold = 210;

      if (totalMinutes < threshold) {
        setKmToastVisible(false);
        setKmToastClosing(false);
        kmToastDismissedAt.current = 0;
        setKmToastList([]);
        return;
      }

      const pending = units.filter(u =>
        u.type !== 'SERENO' &&
        u.status !== 'FALTO' &&
        u.status !== 'SIN VEHICULO' &&
        u.status !== 'DESPERFECTOS' &&
        u.status !== 'APOYO' &&
        u.status !== 'SINIESTRO' &&
        u.status !== 'SIN CONDUCTOR' &&
        u.status !== 'FIN APOYO' &&
        u.status !== '' &&
        u.status !== '--' &&
        (u.kmStart === '' || u.kmStart === '0' || u.kmStart === '0.0')
      );

      if (pending.length === 0) {
        setKmToastVisible(false);
        setKmToastClosing(false);
        kmToastDismissedAt.current = 0;
        setKmToastList([]);
        return;
      }

      const extractId = (u: UnitData): string => {
        if (u.id) return u.id;
        const uid = u.unit_id || '';
        const parts = uid.split('_');
        // Try last segment (GAS format: date_shift_sector_id)
        if (parts.length >= 4) {
          const last = parts[parts.length - 1];
          if (last && !/^\d{8}$/.test(last) && !['MAÑANA', 'TARDE', 'NOCHE'].includes(last)) return last;
          // Try second segment (frontend format: type_id_sector_date_shift)
          const second = parts[1];
          if (second && !['MAÑANA', 'TARDE', 'NOCHE', 'CHOFER', 'MOTO', 'SERENO'].includes(second)) return second;
        }
        return uid || '(sin ID)';
      };
      const list = pending.map(u => ({ id: extractId(u), name: u.personnel1 || '(sin personal)' }));
      setKmToastList(list);

      if (!kmToastVisibleRef.current && !kmToastClosingRef.current) {
        if (kmToastDismissedAt.current === 0) {
          setKmToastClosing(false);
          setKmToastVisible(true);
        } else if (Date.now() - kmToastDismissedAt.current >= 300000) {
          setKmToastClosing(false);
          setKmToastVisible(true);
        }
      }
    };

    check();
    kmToastIntervalRef.current = window.setInterval(check, 30000);
    return () => { if (kmToastIntervalRef.current !== null) window.clearInterval(kmToastIntervalRef.current); };
  }, [units, settings.turno]);

  const { clearSaveError, enqueueSave, saveErrors, saveStatus } = useUnitSaveQueue({
    date: selectedDate,
    settings,
    setUnits,
    setEditingId,
    actor: auditActor
  });

  const hasPendingChanges = editingId !== null || Object.keys(saveStatus).length > 0;

  const hasNewRecordInCurrentSector = useMemo(() => {
    const sectorKey = currentSector.trim().toUpperCase();
    return units.some(u => {
      const unitSector = (u.sector || '').trim().toUpperCase();
      const isNewRecord = !!u.tempId?.startsWith('NEW-');
      return unitSector === sectorKey && isNewRecord;
    });
  }, [units, currentSector]);

  const hasModifiedDefaultUnitInCurrentSector = useMemo(() => {
    const sectorKey = currentSector.trim().toUpperCase();
    const normalize = (value: unknown) => String(value ?? '').trim().toUpperCase();

    return units.some(u => {
      const unitSector = normalize(u.sector);
      const isDefaultLoaded = String(u.unit_id || '').startsWith('DEF-');
      if (unitSector !== sectorKey || !isDefaultLoaded) return false;

      const source = mobileData.find(m =>
        sourceSectorsFor(sectorKey).includes(normalize(m.sector)) &&
        normalize(m.id) === normalize(u.id) &&
        normalize(m.plate) === normalize(u.plate)
      );

      const baseline = {
        personnel1: '',
        personnel2: '',
        indicative: '',
        radio: source?.radio || '',
        status: '' as string,
        reason: '',
        km: '0 / 0 / 0',
        kmStart: '0',
        kmEnd: '0',
        totalKm: '0',
        kmRecarga: '0',
        hours: '',
        fuel: '-- / --',
        expense: 'S/ 0.00',
        fuel2: '',
        expense2: '',
        quadrant: source?.quadrant || '',
        mechanics: '',
        lugarEstado: '',
        motivoEstado: '',
        taser: '',
        bodycam: '',
        codigoBodycam: '',
        obsBodycam: '',
        codigoTaser: '',
        obsTaser: ''
      };

      return (
        normalize(u.personnel1) !== normalize(baseline.personnel1) ||
        normalize(u.personnel2) !== normalize(baseline.personnel2) ||
        normalize(u.indicative) !== normalize(baseline.indicative) ||
        normalize(u.radio) !== normalize(baseline.radio) ||
        normalize(u.status) !== normalize(baseline.status) ||
        normalize(u.reason) !== normalize(baseline.reason) ||
        normalize(u.km) !== normalize(baseline.km) ||
        normalize(u.kmStart) !== normalize(baseline.kmStart) ||
        normalize(u.kmEnd) !== normalize(baseline.kmEnd) ||
        normalize(u.totalKm) !== normalize(baseline.totalKm) ||
        normalize(u.kmRecarga) !== normalize(baseline.kmRecarga) ||
        normalize(u.hours) !== normalize(baseline.hours) ||
        normalize(u.fuel) !== normalize(baseline.fuel) ||
        normalize(u.expense) !== normalize(baseline.expense) ||
        normalize(u.quadrant) !== normalize(baseline.quadrant) ||
        normalize(u.mechanics) !== normalize(baseline.mechanics) ||
        normalize(u.lugarEstado) !== normalize(baseline.lugarEstado) ||
        normalize(u.motivoEstado) !== normalize(baseline.motivoEstado)
      );
    });
  }, [units, currentSector, mobileData]);

  const headerFieldsComplete = (appSettings?: Partial<AppSettings> | null) => {
    return !!String(appSettings?.operador || '').trim() &&
      !!String(appSettings?.supervisor || '').trim() &&
      !!String(appSettings?.permanencia || '').trim();
  };

  const handleViewChange = (newView: ViewMode) => {
    if (newView === currentView) return;
    if (hasPendingChanges) {
      setPendingViewChange(newView);
    } else {
      setCurrentView(newView);
    }
  };

  const pendingViewMessage = pendingViewChange
    ? (editingId
        ? 'Tiene cambios sin guardar en una unidad. Si sale sin guardar, los cambios se perderán.'
        : 'Hay una operación de guardado en proceso. ¿Está seguro de cambiar de vista?')
    : '';

  const confirmViewChange = () => {
    if (pendingViewChange) {
      setCurrentView(pendingViewChange);
      setPendingViewChange(null);
    }
  };

  const buildSafeSettings = (base: Partial<AppSettings> | undefined | null, sector: string, turno: string): AppSettings => ({
    nombrePuesto: sector,
    operador: String(base?.operador || ''),
    supervisor: String(base?.supervisor || ''),
    supervisorRol: String(base?.supervisorRol || 'SUPERVISOR'),
    permanencia: String(base?.permanencia || ''),
    turno,
    ipServidor: String(base?.ipServidor || settings.ipServidor || ''),
    version: String(base?.version || settings.version || ''),
    supervisorTaser: String(base?.supervisorTaser || ''),
    supervisorBodycam: String(base?.supervisorBodycam || ''),
    supervisorCodigoTaser: String(base?.supervisorCodigoTaser || ''),
    supervisorCodigoBodycam: String(base?.supervisorCodigoBodycam || ''),
    supervisorEstado: String(base?.supervisorEstado || ''),
    supervisorRadio: String(base?.supervisorRadio || ''),
    supervisorEncargado: String(base?.supervisorEncargado || ''),
    permanenciaTaser: String(base?.permanenciaTaser || ''),
    permanenciaBodycam: String(base?.permanenciaBodycam || ''),
    permanenciaCodigoTaser: String(base?.permanenciaCodigoTaser || ''),
    permanenciaCodigoBodycam: String(base?.permanenciaCodigoBodycam || ''),
    permanenciaEstado: String(base?.permanenciaEstado || ''),
    permanenciaRadio: String(base?.permanenciaRadio || ''),
    permanenciaEncargado: String(base?.permanenciaEncargado || ''),
    supervisorMotivo: String(base?.supervisorMotivo || ''),
    permanenciaMotivo: String(base?.permanenciaMotivo || '')
  });

  const cancelViewChange = () => {
    setPendingViewChange(null);
  };

  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (hasPendingChanges) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    if (hasPendingChanges) {
      window.addEventListener('beforeunload', handler);
    }
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasPendingChanges]);

  const handleSave = (updatedUnit: UnitData) => {
    if (isReadOnly) return;
    const unitWithSector = { ...updatedUnit, id: String(updatedUnit.id || '').trim(), sector: updatedUnit.sector || currentSector };
    // Identificar la unidad que se estaba editando
    let newUnits = units.map(u => {
      if ((u.unit_id && u.unit_id === editingId) || (u.tempId && u.tempId === editingId) || (u.id && u.id === editingId)) {
        const savedUnit = { ...unitWithSector };
        if (!savedUnit.id || String(savedUnit.id).trim() === '') {
          savedUnit.tempId = u.tempId || `TEMP-${Date.now()}`;
        }
        return savedUnit;
      }
      return u;
    });
    setUnits(newUnits);
    setEditingId(null);
    // Non-blocking save via queue (does NOT freeze the UI)
    enqueueSave(unitWithSector);
  };

  const currentSectorUnits = units
    .filter(u => {
      const uSector = (u.sector || '').trim().toUpperCase();
      const currSector = currentSector.trim().toUpperCase();
      return uSector === currSector;
    })
    .sort((a, b) => {
      const specialStatuses = [
        UnitStatus.MANTENIMIENTO,
        UnitStatus.DESPERFECTOS,
        UnitStatus.SIN_CONDUCTOR,
        UnitStatus.SIN_VEHICULO,
        UnitStatus.SINIESTRO
      ];

      // 1. Prioritize units being NEWLY created (unsaved and currently editing)
      const isNewA = !!(a.tempId?.startsWith('NEW-') && editingId === a.tempId);
      const isNewB = !!(b.tempId?.startsWith('NEW-') && editingId === b.tempId);
      if (isNewA && !isNewB) return -1;
      if (!isNewA && isNewB) return 1;

      // 2. Special statuses go to the very bottom
      const isASpecial = specialStatuses.includes(a.status?.toUpperCase());
      const isBSpecial = specialStatuses.includes(b.status?.toUpperCase());
      if (isASpecial && !isBSpecial) return 1;
      if (!isASpecial && isBSpecial) return -1;

      // 3. For the rest, sort by ID to keep them organized
      const idA = String(a.id || '').trim();
      const idB = String(b.id || '').trim();
      
      if (!idA && idB) return 1;
      if (idA && !idB) return -1;
      
      return idA.localeCompare(idB, undefined, { numeric: true, sensitivity: 'base' });
    });

  const allSectorsData: Record<string, { units: UnitData[], settings: AppSettings }> = {};
  SECTORS.forEach(s => {
    const sectorSpecificSettings = sectorSettingsMap[s] || {
      ...settings,
      nombrePuesto: s,
      operador: '',
      supervisor: '',
      supervisorRol: 'SUPERVISOR',
      permanencia: ''
    };
    let sectorUnits = units.filter(u => u.sector === s);
    const defaults = selectMobileDefaults(mobileData, s);
    
    if (sectorUnits.length === 0) {
      sectorUnits = defaults.map(d => ({
        id: d.id,
        type: d.type as any,
        sector: s,
        plate: d.plate,
        quadrant: d.quadrant,
        status: '',
        kmStart: '0',
        kmEnd: '0',
        totalKm: '0',
        kmRecarga: '0',
        fuel: '-- / --',
        expense: 'S/ 0.00',
        fuel2: '',
        expense2: '',
        personnel1: '',
        personnel2: '',
        indicative: '',
        radio: (s === 'C4' || s === 'COVV') ? (d.tetra || '') : '',
        reason: '',
        mechanics: '',
hours: '--:-- - --:--',
              unit_id: `DEF-${s.replace(/\s+/g, '')}-${cleanUnitIdPart(d.id)}-${selectedDate.replace(/-/g, '')}-${settings.turno}`
            }));
    } else {
      const isTechnicalSector = s === 'C4' || s === 'COVV';
      const isRescate = s === 'RESCATE';
      
      const typesToLoad = isTechnicalSector 
        ? ['SERENO'] as const 
        : (isRescate ? ['CHOFER'] as const : ['CHOFER', 'MOTO', 'SERENO'] as const);

      typesToLoad.forEach(type => {
        // OTRAS AREAS no usa la sección Serenos
        if (isOtrasAreasSector(s) && type === 'SERENO') return;
        const hasType = sectorUnits.some(u => u.type === type);
        if (!hasType) {
          const typeDefaults = defaults
            .filter(d => d.type === type)
            .map(d => ({
              id: d.id,
              type: d.type as any,
              sector: s,
              plate: d.plate,
              quadrant: d.quadrant,
              status: '',
              kmStart: '0',
              kmEnd: '0',
              totalKm: '0',
              kmRecarga: '0',
              fuel: '-- / --',
              expense: 'S/ 0.00',
              personnel1: '',
              personnel2: '',
              indicative: '',
              radio: (s === 'C4' || s === 'COVV') ? (d.tetra || '') : '',
              reason: '',
              mechanics: '',
              hours: '--:-- - --:--',
              unit_id: `DEF-${s.replace(/\s+/g, '')}-${cleanUnitIdPart(d.id)}-${selectedDate.replace(/-/g, '')}-${settings.turno}`
            }));
          sectorUnits = [...sectorUnits, ...typeDefaults];
        }
      });
    }
    allSectorsData[s] = {
      units: sectorUnits,
      settings: sectorSpecificSettings
    };
  });

  const allOperatorNames = useMemo(() => {
    const names = new Set<string>();
    Object.values(allSectorsData).forEach(sd => {
      sd.units.forEach(u => {
        if (u.personnel1 && u.personnel1.trim() !== '') names.add(u.personnel1.trim());
      });
    });
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [allSectorsData]);

  const handleSaveSettings = (newSettings: AppSettings) => {
    setSettings(newSettings);
    // Removed immediate persistData(newSettings, units) to avoid multiple server calls on focus loss
    // Persistence now happens on Global Save or Sector Change
  };

  const handleGlobalSave = (currentSettings?: AppSettings) => {
    if (isReadOnly) return;
    const settingsToSave = currentSettings || settings;
    if (!settingsToSave.operador.trim() || !settingsToSave.supervisor.trim() || !settingsToSave.permanencia.trim()) {
      return;
    }
    persistSettingsOnly(settingsToSave);
  };

  // Toggle de disponibilidad de la vista del despachador. Es una marca
  // independiente del estado operativo: no toca `status` ni los reportes.
  const handleToggleAvailability = (u: UnitData, disponible: boolean) => {
    if (isReadOnly || togglingUnitId) return;
    const unitId = String(u.unit_id || u.id || '').trim();
    if (!unitId) return;

    const dateStr = selectedDate;
    const shift = settings.turno;
    const sector = normalizeUnitSector(u.sector || settings.nombrePuesto);

    const apply = (value: boolean) => {
      const disponiblePor = value ? '' : String(session?.user || '').trim().toUpperCase();
      const matches = (x: UnitData) => String(x.unit_id || x.id || '').trim() === unitId;
      setVisualizationSectorsData(prev => {
        const next: typeof prev = {};
        Object.keys(prev).forEach(s => {
          next[s] = {
            ...prev[s],
            units: prev[s].units.map(x => matches(x) ? { ...x, disponible: value, disponiblePor } : x)
          };
        });
        return next;
      });
      setUnits(prev => prev.map(x => matches(x) ? { ...x, disponible: value, disponiblePor } : x));
    };

    setAvailabilityError(null);
    apply(disponible);
    setTogglingUnitId(unitId);

    if (typeof google === 'undefined' || !google.script || !google.script.run) {
      apply(!disponible);
      setTogglingUnitId(null);
      setAvailabilityError('La disponibilidad solo se puede cambiar dentro de Google Apps Script.');
      return;
    }
    if (!session?.sessionToken) {
      apply(!disponible);
      setTogglingUnitId(null);
      setAvailabilityError('La sesión venció. Cierre sesión e ingrese nuevamente.');
      return;
    }

    google.script.run
      .withSuccessHandler((res: { success?: boolean; disponible?: boolean; error?: string }) => {
        setTogglingUnitId(null);
        if (!res || !res.success) {
          apply(!disponible);
          setAvailabilityError(res?.error || 'No se pudo guardar la disponibilidad.');
          return;
        }
        const finalValue = typeof res.disponible === 'boolean' ? res.disponible : disponible;
        apply(finalValue);
        logAuditEvent({
          actor: auditActor,
          action: finalValue ? 'MARCAR DISPONIBLE' : 'MARCAR OCUPADO',
          date: dateStr,
          shift: shift,
          sector: sector,
          entity: unitId,
          detail: 'ID ' + String(u.id || '').trim()
        });
      })
      .withFailureHandler((err: any) => {
        setTogglingUnitId(null);
        apply(!disponible);
        setAvailabilityError('No se pudo guardar la disponibilidad. ' + (err?.message || ''));
      })
      .setUnitAvailability(dateStr, shift, sector, unitId, disponible, session.sessionToken);
  };

  const persistSettingsOnly = (newSettings: AppSettings) => {
    setSaving(true);
    setHeaderSaveStatus('saving');
    if (typeof google !== 'undefined' && google.script && google.script.run) {
      google.script.run
        .withSuccessHandler((res: { success: boolean, error?: string }) => {
          setSaving(false);
          if (res.success) {
            setSettings(newSettings);
            setSectorSettingsMap(prev => ({
              ...prev,
              [newSettings.nombrePuesto || '1A']: newSettings
            }));
            setVisualizationSectorsData(prev => {
              const sectorName = newSettings.nombrePuesto || '1A';
              const existing = prev[sectorName];
              if (!existing) return prev;
              return { ...prev, [sectorName]: { ...existing, settings: newSettings } };
            });
            setHeaderSaveStatus('saved');
            setTimeout(() => setHeaderSaveStatus('idle'), 2000);
          } else {
            setHeaderSaveStatus('error');
            console.error('GAS Save Settings Error:', res.error);
            alert('Error al guardar configuración: ' + res.error);
          }
        })
        .saveShiftSettings(selectedDate, newSettings.turno, newSettings);
    } else {
      setTimeout(() => setSaving(false), 300);
    }
  };

  const handleHeaderSave = (currentSettings?: AppSettings) => {
    if (isReadOnly) return;
    persistSettingsOnly(currentSettings || settings);
  };

  const motivoStatusOptions = useMemo(() => {
    const map: Record<string, string[]> = {};
    if (motivoFaltoOptions.length) map['FALTO'] = motivoFaltoOptions;
    if (motivoDesperfectosOptions.length) map['DESPERFECTOS'] = motivoDesperfectosOptions;
    if (motivoMantenimientoOptions.length) map['MANTENIMIENTO'] = motivoMantenimientoOptions;
    if (motivoSiniestroOptions.length) map['SINIESTRO'] = motivoSiniestroOptions;
    if (motivoSinDocumentosOptions.length) map['SIN DOCUMENTOS'] = motivoSinDocumentosOptions;
    if (motivoSinVehiculoOptions.length) map['SIN VEHICULO'] = motivoSinVehiculoOptions;
    return map;
  }, [motivoFaltoOptions, motivoDesperfectosOptions, motivoMantenimientoOptions, motivoSiniestroOptions, motivoSinDocumentosOptions, motivoSinVehiculoOptions]);

  const usedTaserCodes = useMemo(() => {
    const codes = new Set<string>();
    if (settings.supervisorCodigoTaser) codes.add(settings.supervisorCodigoTaser);
    if (settings.permanenciaCodigoTaser) codes.add(settings.permanenciaCodigoTaser);
    units.forEach(u => { if (u.codigoTaser) codes.add(u.codigoTaser); });
    return codes;
  }, [settings.supervisorCodigoTaser, settings.permanenciaCodigoTaser, units]);

  const usedBodycamCodes = useMemo(() => {
    const codes = new Set<string>();
    if (settings.supervisorCodigoBodycam) codes.add(settings.supervisorCodigoBodycam);
    if (settings.permanenciaCodigoBodycam) codes.add(settings.permanenciaCodigoBodycam);
    units.forEach(u => { if (u.codigoBodycam) codes.add(u.codigoBodycam); });
    return codes;
  }, [settings.supervisorCodigoBodycam, settings.permanenciaCodigoBodycam, units]);

  const availableTaserOptions = useMemo(() =>
    codigoTaserOptions.filter(c => !usedTaserCodes.has(c)),
  [codigoTaserOptions, usedTaserCodes]);

  const availableBodycamOptions = useMemo(() =>
    codigoBodycamOptions.filter(c => !usedBodycamCodes.has(c)),
  [codigoBodycamOptions, usedBodycamCodes]);

  const handleAddUnit = (type: 'CHOFER' | 'MOTO' | 'SERENO') => {
    if (isReadOnly) return;
    // Guard: si ya existe una card en blanco (NEW-) del mismo tipo sin ID ni personal, no crear otra
    const existingBlank = units.find(u =>
      u.type === type &&
      u.tempId?.startsWith('NEW-') &&
      (!u.id || String(u.id).trim() === '') &&
      (!u.personnel1 || String(u.personnel1).trim() === '')
    );
    if (existingBlank) {
      // Solo activar edición sobre la card en blanco ya existente
      setEditingId(existingBlank.tempId || existingBlank.unit_id || existingBlank.id);
      return;
    }

    const tempId = `NEW-${Date.now()}`;
    const newUnit: UnitData = {
      id: '',
      tempId: tempId,
      sector: currentSector,
      type,
      personnel1: '',
      personnel2: '',
      plate: '',
      indicative: '',
      radio: '',
      status: '' as any,
      reason: '',
      km: '0 / 0 / 0',
      kmStart: '0',
      kmEnd: '0',
      totalKm: '0',
      kmRecarga: '0',
      hours: '',
      fuel: '-- / --',
      expense: 'S/ 0.00',
      quadrant: '',
      mechanics: '',
      lugarEstado: '',
      motivoEstado: '',
      taser: '',
      bodycam: '',
      codigoBodycam: '',
      obsBodycam: '',
      codigoTaser: '',
      unit_id: generateUnitId(type, '', currentSector, selectedDate, settings.turno)
    };
    // Prepend the new unit to the list so it appears at the top of its section
    setUnits(prev => [newUnit, ...prev]);
    setEditingId(tempId);
  };

  const handleEdit = (id: string) => {
    if (isReadOnly) return;
    setEditingId(id);
  };

  const handleCancel = () => {
    if (editingId && String(editingId).startsWith('NEW-')) {
      // Eliminar la unidad temporal si se cancela la creación
      setUnits(prev => prev.filter(u => u.tempId !== editingId));
    }
    if (editingId) {
      clearSaveError(editingId);
    }
    setEditingId(null);
  };

  const lastShiftTimestampRef = useRef<string | null>(null);
  
  const handleGenerateReport = async (type: string, date: string, shift: string, operatorName?: string) => {
    setIsGeneratingStructuredReport(true);

    try {
      const reportGenerators = window.reportGenerators;
      if (!reportGenerators) {
        throw new Error('El módulo de reportes no se ha cargado. Recarga la aplicación e inténtalo nuevamente.');
      }

      // 1. Cargar datos del turno completo.
      // Optimizacion 1: reutilizar snapshot en memoria cuando ya tenemos el turno completo
      // (Estadísticas/Mapa/Visualización) para evitar descargar ~360-400 KB de RTDB.
      // Optimizacion 2: si hay que ir al servidor, pasar timestamp conocido y aceptar
      // noChanges solo cuando exista un snapshot completo local como respaldo.
      const sameShift = date === selectedDate && shift === settings.turno;
      let localFullUnits: UnitData[] | null = null;
      let localAllSectorSettings: Record<string, AppSettings> | null = null;
      let localUpdatedAt: string | null = null;

      if (sameShift && (currentView === 'STATISTICS' || currentView === 'MAP') && (units.length > 0 || !!lastStatsTimestampRef.current)) {
        localFullUnits = units;
        localAllSectorSettings = sectorSettingsMap;
        localUpdatedAt = lastStatsTimestampRef.current;
      } else if (sameShift && currentView === 'VISUALIZATION' && Object.keys(visualizationSectorsData).length > 0) {
        localFullUnits = SECTORS.flatMap(s => (visualizationSectorsData[s]?.units || []));
        const mergedSettings: Record<string, AppSettings> = { ...sectorSettingsMap };
        SECTORS.forEach(s => {
          if (visualizationSectorsData[s]?.settings) {
            mergedSettings[s] = { ...(mergedSettings[s] || {} as AppSettings), ...visualizationSectorsData[s].settings };
          }
        });
        localAllSectorSettings = mergedSettings;
        localUpdatedAt = lastShiftTimestampRef.current;
      }

      let dataToUse: { units: UnitData[]; allSectorSettings: Record<string, AppSettings> };

      if (localFullUnits && localAllSectorSettings) {
        dataToUse = { units: localFullUnits, allSectorSettings: localAllSectorSettings };
        console.info('[App] reporte: reutilizando datos en memoria units=' + localFullUnits.length);
      } else {
        const knownUpdatedAt = (sameShift && localUpdatedAt) ? localUpdatedAt : null;
        const fetchShiftData = (lastTimestamp: string | null) => new Promise<any>((resolve, reject) => {
          if (typeof google !== 'undefined' && google?.script?.run) {
            google.script.run
              .withSuccessHandler(resolve)
              .withFailureHandler(reject)
              .getShiftData(date, shift, currentSector, lastTimestamp);
          } else {
            // Dev fallback
            resolve({ units, allSectorSettings: sectorSettingsMap });
          }
        });

        const res: any = await fetchShiftData(knownUpdatedAt);

        if (res && (res as any).noChanges) {
          // Solo se llega aquí si se envió timestamp y existe snapshot local completo.
          if (localFullUnits && localAllSectorSettings) {
            dataToUse = { units: localFullUnits, allSectorSettings: localAllSectorSettings };
            console.info('[App] reporte: noChanges, reutilizando snapshot local');
          } else {
            // Sin snapshot completo local: forzar lectura completa.
            const fullRes: any = await fetchShiftData(null);
            if (!fullRes || !fullRes.units) throw new Error('No se pudo cargar la información del turno.');
            dataToUse = { units: fullRes.units, allSectorSettings: fullRes.allSectorSettings || {} };
            console.info('[App] getShiftData (reporte, retry) auth=' + JSON.stringify(fullRes.auth) + ' units=' + fullRes.units.length);
            if (sameShift) {
              setUnits(fullRes.units);
              if (fullRes.allSectorSettings) setSectorSettingsMap(fullRes.allSectorSettings);
              if (fullRes.updatedAt) lastShiftTimestampRef.current = fullRes.updatedAt;
            }
            if (fullRes.updatedAt) {
              snapSave('shift|' + date + '|' + shift, { updatedAt: fullRes.updatedAt, units: fullRes.units, allSectorSettings: fullRes.allSectorSettings || {}, settings: (fullRes as any).settings });
            }
          }
        } else if (res && res.units) {
          dataToUse = { units: res.units, allSectorSettings: res.allSectorSettings || {} };
          console.info('[App] getShiftData (reporte) auth=' + JSON.stringify(res.auth) + ' units=' + res.units.length);

          // Update local state and timestamp
          if (sameShift) {
            setUnits(res.units);
            if (res.allSectorSettings) setSectorSettingsMap(res.allSectorSettings);
            if (res.updatedAt) lastShiftTimestampRef.current = res.updatedAt;
          }
          if (res.updatedAt) {
            snapSave('shift|' + date + '|' + shift, { updatedAt: res.updatedAt, units: res.units, allSectorSettings: res.allSectorSettings || {}, settings: (res as any).settings });
          }
        } else {
          throw new Error('No se pudo cargar la información del turno.');
        }
      }

      if (type === 'operatividad') {
        const retenData: RetenReplacement[] = await new Promise((resolve) => {
          if (typeof google !== 'undefined' && google?.script?.run) {
            google.script.run
              .withSuccessHandler((d: RetenReplacement[]) => resolve(d || []))
              .withFailureHandler(() => resolve([]))
              .getRetenData(date, shift);
          } else {
            resolve([]);
          }
        });
        reportGenerators.generateOperatividadReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, mobileData, retenData);
      } else if (type === 'motos') {
        reportGenerators.generateMotoReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, 'YAMAHA XTZ150', 'YAMAHA XTZ150', operatorName, mobileData);
      } else if (type === 'motos_honda') {
        reportGenerators.generateMotoReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, 'HONDA SAHARA XRE 300', 'HONDA SAHARA XRE 300', operatorName, mobileData);
      } else if (type === 'motos_consolidado') {
        reportGenerators.generateConsolidatedMotoReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, mobileData);
       } else if (type === 'consolidado') {
         const retenData: RetenReplacement[] = await new Promise((resolve) => {
           if (typeof google !== 'undefined' && google?.script?.run) {
             google.script.run
               .withSuccessHandler((d: RetenReplacement[]) => resolve(d || []))
               .withFailureHandler(() => resolve([]))
               .getRetenData(date, shift);
           } else {
             resolve([]);
           }
         });
         reportGenerators.generateConsolidatedMobileReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, mobileData, retenData);
       } else if (type === 'moviles' || type === 'sipcop') {
        const retenData: RetenReplacement[] = await new Promise((resolve) => {
          if (typeof google !== 'undefined' && google?.script?.run) {
            google.script.run
              .withSuccessHandler((d: RetenReplacement[]) => resolve(d || []))
              .withFailureHandler(() => resolve([]))
              .getRetenData(date, shift);
          } else {
            resolve([]);
          }
        });
        if (type === 'sipcop') {
          reportGenerators.generateSipcopReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, mobileData, retenData);
        } else {
          reportGenerators.generateVehicleReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, mobileData, retenData);
        }
      } else if (type === 'asistencia_regimen') {
        if (personnelList.length > 0) {
            reportGenerators.generatePersonnelAbsenceReport(dataToUse.units, personnelList, dataToUse.allSectorSettings || {}, date, shift, operatorName);
        } else {
            const loadedPersonnel = await new Promise<PersonnelData[]>((resolve, reject) => {
                if (typeof google !== 'undefined' && google?.script?.run) {
                  google.script.run.withSuccessHandler(resolve).withFailureHandler(reject).getPersonnelList(true);
                } else {
                  resolve([]);
                }
            });
            setPersonnelList(loadedPersonnel);
            reportGenerators.generatePersonnelAbsenceReport(dataToUse.units, loadedPersonnel, dataToUse.allSectorSettings || {}, date, shift, operatorName);
        }
      } else if (type === 'asistencia_estado') {
        if (personnelList.length > 0) {
            reportGenerators.generatePersonnelStatusReport(dataToUse.units, personnelList, dataToUse.allSectorSettings || {}, date, shift, operatorName);
        } else {
            const loadedPersonnel = await new Promise<PersonnelData[]>((resolve, reject) => {
                if (typeof google !== 'undefined' && google?.script?.run) {
                  google.script.run.withSuccessHandler(resolve).withFailureHandler(reject).getPersonnelList(true);
                } else {
                  resolve([]);
                }
            });
            setPersonnelList(loadedPersonnel);
            reportGenerators.generatePersonnelStatusReport(dataToUse.units, loadedPersonnel, dataToUse.allSectorSettings || {}, date, shift, operatorName);
        }
      } else if (type === 'general') {
        reportGenerators.generateAllRecordsReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName);
      } else if (type === 'taser') {
        reportGenerators.generateTaserReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, taserCodesBySector);
      } else if (type === 'radios_tetra') {
        reportGenerators.generateTetraRadioReport(dataToUse.units, dataToUse.allSectorSettings || {}, date, shift, operatorName, mobileData, radioDataRows);
      } else if (type === 'calendario_patrullaje') {
        // Calendario mensual de patrullaje: usa el MES de la fecha seleccionada
        const yearMonth = (date || '').substring(0, 7);
        const monthData: any = await new Promise((resolve, reject) => {
          if (typeof google !== 'undefined' && google?.script?.run) {
            google.script.run
              .withSuccessHandler(resolve)
              .withFailureHandler(reject)
              .getMonthlyShiftData(yearMonth);
          } else {
            resolve({ yearMonth, daysInMonth: 31, fleet: [], refs: [] });
          }
        });
        reportGenerators.generateMonthlyPatrolReport(monthData, operatorName, dataToUse.allSectorSettings || {});
      } else {
        alert(`El reporte de "${type}" se encuentra en desarrollo.`);
      }
    } catch (err) {
      console.error('Error al generar el reporte:', err);
      alert('Error al generar el reporte: ' + err);
    } finally {
      setIsGeneratingStructuredReport(false);
    }
  };

  const personnelStats = useMemo(() => {
    return {
      total: personnelList.length,
      activos: personnelList.filter(p => String(p.estado || '').trim().toUpperCase() === 'ACTIVO').length,
      inactivos: personnelList.filter(p => ['CESADO', 'INACTIVO'].includes(String(p.estado || '').trim().toUpperCase())).length,
    };
  }, [personnelList]);

  // El autocompletado del dashboard sale de getMobileData (cacheado aparte).
  // Se completa con la lista de personal recién leída para que un registro
  // nuevo se pueda seleccionar sin esperar a que expire esa cache.
  useEffect(() => {
    const nombres = personnelList
      .filter(p => String(p.estado || '').trim().toUpperCase() === 'ACTIVO')
      .map(p => String(p.apellidos_nombres || '').trim())
      .filter(Boolean);
    if (nombres.length === 0) return;
    setPersonnelOptions(prev => {
      const merged = new Set(prev);
      nombres.forEach(n => merged.add(n));
      return Array.from(merged).sort();
    });
  }, [personnelList]);

  const personnelRegimenMap = useMemo(() => {
    const map: Record<string, string> = {};
    personnelList.forEach(p => {
      const key = p.apellidos_nombres.trim().toUpperCase();
      if (key && p.regimen_laboral) map[key] = p.regimen_laboral;
    });
    return map;
  }, [personnelList]);

  if (!session) {
    return <LoginScreen onSuccess={handleLoginSuccess} />;
  }

  return (
    <div className="h-screen bg-[#f8fafc] relative">
      {loading && (
        <div className="absolute inset-0 z-[1050] flex flex-col items-center justify-center bg-white/70 backdrop-blur-sm transition-opacity">
          <div className="w-12 h-12 border-4 border-secondary border-t-transparent rounded-full animate-spin mb-4"></div>
          <p className="text-[14px] font-medium tracking-[0.2em] animate-pulse uppercase text-slate-600">Cargando Datos...</p>
        </div>
      )}
      {pendingViewChange && (
        <ConfirmModal
          message={pendingViewMessage}
          onConfirm={confirmViewChange}
          onCancel={cancelViewChange}
        />
      )}

      <style>{`
        @keyframes km-fade-slide-in {
          from { transform: translateY(-24px); opacity: 0; }
          to { transform: translateY(0); opacity: 1; }
        }
        @keyframes km-fade-slide-out {
          from { transform: translateY(0); opacity: 1; }
          to { transform: translateY(-24px); opacity: 0; }
        }
        .km-anim-in { animation: km-fade-slide-in 0.3s ease-out forwards; }
        .km-anim-out { animation: km-fade-slide-out 0.25s ease-in forwards; }
      `}</style>
      {(kmToastVisible || kmToastClosing) && kmToastList.length > 0 && (
        <div key={kmToastVisible ? 'in' : 'out'} className={`fixed top-4 right-4 z-[9999] ${kmToastClosing ? 'km-anim-out' : 'km-anim-in'}`}
          onAnimationEnd={() => { if (kmToastClosing) { setKmToastVisible(false); setKmToastClosing(false); } }}>
          <div className="flex items-start gap-3 bg-red-50 rounded-xl p-4 pr-10 shadow-lg border border-red-300 min-w-[300px] max-w-[420px] relative">
            <div className="flex-shrink-0 w-7 h-7 flex items-center justify-center rounded-lg bg-red-100">
              <TriangleAlert className="w-5 h-5 text-red-600" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-[#1e3a5f]">KM INICIO PENDIENTE</p>
              <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 max-h-[180px] overflow-y-auto">
                {kmToastList.map((item, i) => (
                  <span key={i} className="inline-flex items-center gap-1.5 text-[11px]">
                    <span className="bg-red-50 text-red-700 font-medium px-1.5 py-0.5 rounded-md border border-red-200">{item.id}</span>
                    <span className="text-slate-500">{item.name}</span>
                  </span>
                ))}
              </div>
              <p className="text-[10px] text-slate-400 mt-1">{kmToastList.length} unidad(es) sin kilometraje inicial</p>
            </div>
            <button className="absolute top-2 right-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 w-5 h-5 flex items-center justify-center rounded" onClick={() => { setKmToastClosing(true); kmToastDismissedAt.current = Date.now(); }}>×</button>
          </div>
        </div>
      )}

      <Sidebar
        currentView={currentView}
        onViewChange={handleViewChange}
        userName={session?.user}
        userDisplayName={session?.nombre}
      />
      <main className="ml-[76px] flex flex-col h-screen">
        <Header
          settings={settings}
          onSaveSettings={handleSaveSettings}
          onGlobalSave={handleGlobalSave}
          onHeaderSave={handleHeaderSave}
          onGeneratePDF={() => handleViewChange('REPORTS')}
          onRefresh={currentView === 'PERSONNEL' ? loadPersonnel : () => loadData(selectedDate, settings.turno, currentView, false, false)}
          isSaving={saving}
          headerSaveStatus={headerSaveStatus}
          currentSector={currentSector}
          onSectorChange={handleSectorChange}
          currentView={currentView}
          selectedDate={selectedDate}
          onDateChange={setSelectedDate}
          personnelOptions={personnelOptions}
          operatorOptions={operatorOptions}
          personnelStats={personnelStats}
          readOnly={isReadOnly}
          radioOptions={radioOptions}
          codigoTaserOptions={codigoTaserOptions}
          codigoBodycamOptions={codigoBodycamOptions}
          codigoTaserSuggestions={availableTaserOptions}
          codigoBodycamSuggestions={availableBodycamOptions}
          motivoFaltoOptions={motivoFaltoOptions}
          hasPendingChanges={hasPendingChanges}
          userName={session?.user}
          onLogout={handleLogout}
          forceHeaderError={currentView === 'DASHBOARD' && (hasNewRecordInCurrentSector || hasModifiedDefaultUnitInCurrentSector) && !headerFieldsComplete(settings)}
        />

        <div className="flex-1 overflow-y-auto scroll-smooth p-4" id="report-content">
          {currentView === 'DASHBOARD' ? (
            <>
              {currentSector !== 'C4' && currentSector !== 'COVV' && (
                <UnitSection
                  title="CHOFERES" type="CHOFER" icon="minor_crash"
                  badge={currentSectorUnits.filter(u => u.type === 'CHOFER').length.toString()}
                  units={currentSectorUnits.filter(u => u.type === 'CHOFER')}
                  allUnits={units}
                  saveErrors={saveErrors}
                  editingId={editingId}
                  onEdit={handleEdit} onSave={handleSave} onCancel={handleCancel} onAdd={handleAddUnit}
                  showAdd={!isOtrasAreasSector(currentSector)}
                  mobileData={mobileData}
                  statusOptions={statusOptions}
                  indicativeOptions={indicativeOptions}
                  personnelOptions={personnelOptions}
                  quadrantOptions={quadrantOptions}
                  radioOptions={radioOptions}
                  lugarOptions={lugarOptions}
                  motivoStatusOptions={motivoStatusOptions}
                  currentDate={selectedDate}
                  currentShift={settings.turno}
                  isSaving={saving}
                  saveStatus={saveStatus}
                  readOnly={isReadOnly}
                  personnelRegimenMap={personnelRegimenMap}
                  codigoBodycamOptions={codigoBodycamOptions}
                  codigoTaserOptions={codigoTaserOptions}
                  codigoBodycamSuggestions={availableBodycamOptions}
                  codigoTaserSuggestions={availableTaserOptions}
                />
              )}
              {currentSector !== 'RESCATE' && currentSector !== 'C4' && currentSector !== 'COVV' && (
                <UnitSection
                  title="MOTORIZADOS" type="MOTO" icon="moped"
                  badge={currentSectorUnits.filter(u => u.type === 'MOTO').length.toString()}
                  units={currentSectorUnits.filter(u => u.type === 'MOTO')}
                  allUnits={units}
                  saveErrors={saveErrors}
                  editingId={editingId}
                  onEdit={handleEdit} onSave={handleSave} onCancel={handleCancel} onAdd={handleAddUnit}
                  showAdd={!isOtrasAreasSector(currentSector)}
                  mobileData={mobileData}
                  statusOptions={statusOptions}
                  indicativeOptions={indicativeOptions}
                  personnelOptions={personnelOptions}
                  quadrantOptions={quadrantOptions}
                  radioOptions={radioOptions}
                  lugarOptions={lugarOptions}
                  motivoStatusOptions={motivoStatusOptions}
                  currentDate={selectedDate}
                  currentShift={settings.turno}
                  isSaving={saving}
                  saveStatus={saveStatus}
                  readOnly={isReadOnly}
                  personnelRegimenMap={personnelRegimenMap}
                  codigoBodycamOptions={codigoBodycamOptions}
                  codigoTaserOptions={codigoTaserOptions}
                  codigoBodycamSuggestions={availableBodycamOptions}
                  codigoTaserSuggestions={availableTaserOptions}
                />
              )}
              {currentSector !== 'RESCATE' && !isOtrasAreasSector(currentSector) && (
                <UnitSection
                  title={(currentSector === 'C4' || currentSector === 'COVV') ? 'OPERADORES' : 'SERENOS'} 
                  type="SERENO" icon="hail"
                  badge={currentSectorUnits.filter(u => u.type === 'SERENO').length.toString()}
                  units={currentSectorUnits.filter(u => u.type === 'SERENO')}
                  allUnits={units}
                  saveErrors={saveErrors}
                  editingId={editingId}
                  onEdit={handleEdit} onSave={handleSave} onCancel={handleCancel} onAdd={handleAddUnit}
                  mobileData={mobileData}
                  statusOptions={statusOptions}
                  indicativeOptions={indicativeOptions}
                  personnelOptions={personnelOptions}
                  quadrantOptions={quadrantOptions}
                  radioOptions={radioOptions}
                  lugarOptions={lugarOptions}
                  motivoStatusOptions={motivoStatusOptions}
                  currentDate={selectedDate}
                  currentShift={settings.turno}
                  isSaving={saving}
                  saveStatus={saveStatus}
                  readOnly={isReadOnly}
                  personnelRegimenMap={personnelRegimenMap}
                  codigoBodycamOptions={codigoBodycamOptions}
                  codigoTaserOptions={codigoTaserOptions}
                  codigoBodycamSuggestions={availableBodycamOptions}
                  codigoTaserSuggestions={availableTaserOptions}
                />
              )}
            </>
          ) : currentView === 'VISUALIZATION' ? (
           <VisualizationView
              allSectorsData={Object.keys(visualizationSectorsData).length > 0 ? visualizationSectorsData : allSectorsData}
              settings={settings}
              mobileData={mobileData}
              highlightMissingHeader={!headerFieldsComplete(settings)}
               onToggleAvailability={handleToggleAvailability}
               currentUser={session.user}
               readOnly={isReadOnly}
               togglingUnitId={togglingUnitId}
               availabilityError={availabilityError}
            />
           ) : currentView === 'REPORTS' ? (
             <ReportGeneratorView
               selectedDate={selectedDate}
               selectedShift={settings.turno}
               onGenerateReport={handleGenerateReport}
               isGenerating={isGeneratingStructuredReport}
               operatorOptions={reportOperatorOptions}
             />
           ) : currentView === 'PERSONNEL' ? (
            <PersonnelView
              data={personnelList}
              isLoading={loadingPersonnel}
              onRefresh={loadPersonnel}
            />
          ) : currentView === 'RETEN' ? (
            <RetenManagementView
              settings={settings}
              selectedDate={selectedDate}
              mobileData={mobileData}
              motivoTallerOptions={motivoTallerOptions}
            />
          ) : currentView === 'VEHICLE_SEARCH' ? (
            <VehicleSearchView operatorOptions={reportOperatorOptions} />
          ) : currentView === 'MAP' ? (
            <MapView allSectorsData={allSectorsData} settings={settings} />
          ) : currentView === 'WANTED' ? (
            <WantedView />
          ) : (
            <StatisticsView units={units} selectedDate={selectedDate} selectedShift={settings.turno} />
          )}
        </div>
      </main>
    </div>
  );
};

export default App;

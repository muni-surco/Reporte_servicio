import React, { useEffect, useState } from 'react';
import { ViewMode } from '../types';

interface SidebarProps {
  currentView: ViewMode;
  onViewChange: (view: ViewMode) => void;
  userName?: string;
  userDisplayName?: string;
}

interface MenuGroup {
  label: string;
  icon: string;
  items: { id: ViewMode; icon: string; label: string }[];
}

interface ExternalLink {
  href: string;
  icon: string;
  label: string;
}

const EXTERNAL_GROUP_LABEL = 'Recursos externos';

const menuGroups: MenuGroup[] = [
  {
    label: 'Operación',
    icon: 'space_dashboard',
    items: [
      { id: 'DASHBOARD', icon: 'dashboard', label: 'Panel de Control' },
      { id: 'VISUALIZATION', icon: 'description', label: 'Vista de Despachador' },
      { id: 'RETEN', icon: 'swap_horizontal_circle', label: 'Registro de Retenes' },
      { id: 'MAP', icon: 'map', label: 'Mapa de Cuadrantes' },
    ],
  },
  {
    label: 'Consultas',
    icon: 'search',
    items: [
      { id: 'VEHICLE_SEARCH', icon: 'search', label: 'Buscador de Vehículos' },
      { id: 'WANTED', icon: 'scan', label: 'Rostros Buscados' },
    ],
  },
  {
    label: 'Gestión y análisis',
    icon: 'analytics',
    items: [
      { id: 'PERSONNEL', icon: 'group', label: 'Personal C4' },
      { id: 'STATISTICS', icon: 'bar_chart', label: 'Estadísticas' },
      { id: 'REPORTS', icon: 'summarize', label: 'Centro de Reportes' },
    ],
  },
];

const externalLinks: ExternalLink[] = [
  {
    href: 'https://script.google.com/a/macros/munisurco.gob.pe/s/AKfycbxa_ovUDOm_O4fHRAITZff42qVNJFIXL0MM7fMeZUwfOP9Fr3hiw9Dx4K2IpkqdMXVK/exec',
    icon: 'videocam',
    label: 'Mapa de Cámaras',
  },
  {
    href: 'https://script.google.com/a/macros/munisurco.gob.pe/s/AKfycbwldHrl0EaMmJJt67XkHVkb_PDNixckDRSQIciTLyWbGKxq5ZVwljq9YDjy4LZV4GFu/exec',
    icon: 'science',
    label: 'Casos Forenses',
  },
  {
    href: 'https://script.google.com/a/macros/munisurco.gob.pe/s/AKfycbxmfgdAOeI5tE4o11UuHK6GQX8v8S9Jh5SG-vgtPghUnWLu2kDboUqcQMvhLKLKBwuswA/exec',
    icon: 'assignment',
    label: 'Documentación',
  },
];

const Sidebar: React.FC<SidebarProps> = ({ currentView, onViewChange, userName, userDisplayName }) => {
  const [isExpanded, setIsExpanded] = useState(false);

  const displayName = String(userDisplayName || userName || '').trim();
  const initials = displayName
    ? displayName.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w.charAt(0)).join('').toUpperCase()
    : 'C4';

  // Etiqueta del grupo donde vive la vista activa.
  const activeGroupLabel = menuGroups.find(g => g.items.some(i => i.id === currentView))?.label || menuGroups[0].label;

  // Solo un submenú abierto a la vez. Al cambiar de vista se abre su grupo.
  const [openGroup, setOpenGroup] = useState<string | null>(activeGroupLabel);
  useEffect(() => { setOpenGroup(activeGroupLabel); }, [activeGroupLabel]);

  const handleGroupClick = (label: string) => {
    if (!isExpanded) {
      setIsExpanded(true);
      setOpenGroup(label);
      return;
    }
    setOpenGroup(prev => (prev === label ? null : label));
  };

  // Tooltip de respaldo cuando el menú está colapsado.
  const renderTooltip = (label: string) =>
    !isExpanded ? (
      <div className="absolute left-16 bg-slate-800 text-white text-[10px] py-1 px-2 rounded opacity-0 group-hover:opacity-100 pointer-events-none transition-opacity whitespace-nowrap z-50 uppercase tracking-widest border border-white/10">
        {label}
      </div>
    ) : null;

  const categoryRowClass = (isOpen: boolean, isActive: boolean) =>
    `w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl transition-all group relative text-left ${isOpen
      ? 'bg-white/5 text-white'
      : isActive
        ? 'text-white/80 hover:text-white hover:bg-white/10'
        : 'text-slate-400 hover:text-white hover:bg-white/10'
    }`;
  const categoryLabelClass = `text-[10px] font-bold uppercase tracking-wider whitespace-nowrap transition-all duration-300 ${isExpanded ? 'opacity-100 translate-x-0' : 'opacity-0 -translate-x-4 pointer-events-none'}`;
  const submenuItemClass = (isActive: boolean) =>
    `w-full flex items-center gap-3 pl-3 pr-2 py-2 rounded-lg transition-all text-left ${isActive
      ? 'bg-primary-dark text-white shadow-lg shadow-black/30'
      : 'text-slate-400 hover:text-white hover:bg-white/10'
    }`;
  const submenuLabelClass = 'text-[10px] font-bold uppercase tracking-wider whitespace-nowrap truncate';

  return (
    <aside
      onMouseEnter={() => setIsExpanded(true)}
      onMouseLeave={() => setIsExpanded(false)}
      className={`bg-primary h-screen fixed left-0 top-0 flex flex-col transition-all duration-300 ease-in-out z-[1030] shadow-2xl no-print overflow-hidden ${isExpanded ? 'w-[260px]' : 'w-[76px]'
        }`}
    >
      {/* Logo Area */}
      <div className="h-[72px] flex items-center px-4 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-4">
          <div className="bg-secondary p-2 rounded-xl text-white shadow-lg shadow-black/20 shrink-0">
            <span className="text-xl font-bold">C4</span>
          </div>
          <div className={`transition-all duration-300 ${isExpanded ? 'opacity-100 translate-x-0' : 'opacity-0 -translate-x-4 pointer-events-none'}`}>
            <h1 className="text-white font-bold text-sm tracking-tighter leading-none">SISTEMA DE GESTIÓN</h1>
            <span className="text-white/40 text-[10px] font-medium uppercase tracking-widest mt-1 block">C4 - Alerta Surco</span>
          </div>
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 py-4 px-3 flex flex-col gap-1 overflow-y-auto overflow-x-hidden" aria-label="Menú principal">
        {menuGroups.map((group) => {
          const isOpen = openGroup === group.label;
          const isActive = group.items.some(i => i.id === currentView);
          return (
            <div key={group.label} className="flex flex-col">
              <button
                onClick={() => handleGroupClick(group.label)}
                className={categoryRowClass(isOpen, isActive)}
                aria-expanded={isExpanded ? isOpen : undefined}
                title={!isExpanded ? group.label : undefined}
              >
                <span className="material-symbols-outlined text-[24px] shrink-0">{group.icon}</span>
                <span className={categoryLabelClass}>{group.label}</span>
                {isExpanded && (
                  <span className={`material-symbols-outlined text-[18px] ml-auto opacity-50 transition-transform ${isOpen ? 'rotate-180' : ''}`}>
                    expand_more
                  </span>
                )}
                {renderTooltip(group.label)}
              </button>
              {isExpanded && (
                <div className={`grid transition-all duration-300 ease-in-out ${isOpen ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0 pointer-events-none'}`} aria-hidden={!isOpen}>
                  <div className="overflow-hidden">
                    <div className="flex flex-col gap-0.5 ml-6 pl-3 my-1 border-l border-white/10">
                      {group.items.map((item) => (
                        <button
                          key={item.id}
                          onClick={() => onViewChange(item.id)}
                          className={submenuItemClass(currentView === item.id)}
                          tabIndex={isOpen ? 0 : -1}
                        >
                          <span className="material-symbols-outlined text-[18px] shrink-0">{item.icon}</span>
                          <span className={submenuLabelClass}>{item.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {/* Enlaces externos */}
        <div className="flex flex-col">
          <button
            onClick={() => handleGroupClick(EXTERNAL_GROUP_LABEL)}
            className={categoryRowClass(openGroup === EXTERNAL_GROUP_LABEL, false)}
            aria-expanded={isExpanded ? openGroup === EXTERNAL_GROUP_LABEL : undefined}
            title={!isExpanded ? EXTERNAL_GROUP_LABEL : undefined}
          >
            <span className="material-symbols-outlined text-[24px] shrink-0">apps</span>
            <span className={categoryLabelClass}>{EXTERNAL_GROUP_LABEL}</span>
            {isExpanded && (
              <span className={`material-symbols-outlined text-[18px] ml-auto opacity-50 transition-transform ${openGroup === EXTERNAL_GROUP_LABEL ? 'rotate-180' : ''}`}>
                expand_more
              </span>
            )}
            {renderTooltip(EXTERNAL_GROUP_LABEL)}
          </button>
          {isExpanded && (
            <div className={`grid transition-all duration-300 ease-in-out ${openGroup === EXTERNAL_GROUP_LABEL ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0 pointer-events-none'}`} aria-hidden={openGroup !== EXTERNAL_GROUP_LABEL}>
              <div className="overflow-hidden">
                <div className="flex flex-col gap-0.5 ml-6 pl-3 my-1 border-l border-white/10">
                  {externalLinks.map((link) => (
                    <a
                      key={link.href}
                      href={link.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={submenuItemClass(false)}
                      tabIndex={openGroup === EXTERNAL_GROUP_LABEL ? 0 : -1}
                    >
                      <span className="material-symbols-outlined text-[18px] shrink-0">{link.icon}</span>
                      <span className={submenuLabelClass}>{link.label}</span>
                      <span className="material-symbols-outlined text-[12px] ml-auto opacity-40 shrink-0">open_in_new</span>
                    </a>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </nav>

      {/* User / Footer */}
      <div className="p-4 border-t border-white/10" title={displayName ? `${displayName}${userName && userName !== displayName ? ' · ' + userName : ''}` : undefined}>
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 rounded-xl bg-white/10 text-white flex items-center justify-center text-[12px] font-bold border border-white/20 shrink-0">
            {initials}
          </div>
          <div className={`min-w-0 transition-all duration-300 ${isExpanded ? 'opacity-100 translate-x-0' : 'opacity-0 -translate-x-4'}`}>
            <p className="text-white text-[10px] font-bold leading-none uppercase truncate max-w-[165px]">{displayName || 'Municipalidad'}</p>
            <p className="text-white/40 text-[9px] font-medium mt-1 uppercase tracking-tight truncate max-w-[165px]">
              {displayName && userName && userName !== displayName ? userName : 'USUARIO ACTIVO'}
            </p>
          </div>
        </div>
      </div>
    </aside>
  );
};

export default Sidebar;

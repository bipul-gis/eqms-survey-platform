import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardList, FileUp, Folder, Layers, Map as MapIcon, Users } from 'lucide-react';

export type AdminNavKey = 'projects' | 'map' | 'surveys' | 'users' | 'layers';

const ITEMS = [
  { key: 'projects', label: 'All projects', Icon: Folder },
  { key: 'map', label: 'Map', Icon: MapIcon },
  { key: 'surveys', label: 'Surveys', Icon: ClipboardList },
  { key: 'users', label: 'Users', Icon: Users },
  { key: 'layers', label: 'Layers', Icon: Layers },
] as const;

/** One menu shared by every admin screen. Map and Layers need the geospatial segment. */
export const AdminNav: React.FC<{
  active: AdminNavKey;
  hasGeo: boolean;
  onSelect: (key: AdminNavKey | 'import-layers') => void;
}> = ({ active, hasGeo, onSelect }) => {
  // Screen position of the open Layers menu. It is portalled to <body> so that no
  // header or side panel stacking context can cover it.
  const [menuAt, setMenuAt] = useState<{ top: number; left: number } | null>(null);
  const layerMenu = menuAt !== null;
  const pick = (key: AdminNavKey | 'import-layers') => {
    setMenuAt(null);
    onSelect(key);
  };
  return (
  <nav aria-label="Admin menu" className="flex justify-center gap-1">
    {ITEMS.filter((item) => hasGeo || (item.key !== 'map' && item.key !== 'layers')).map(({ key, label, Icon }) => (
      <div key={key} className="relative flex flex-1">
      <button
        type="button"
        aria-current={active === key ? 'page' : undefined}
        aria-expanded={key === 'layers' ? layerMenu : undefined}
        onClick={(event) => {
          if (key !== 'layers') return pick(key);
          const box = event.currentTarget.getBoundingClientRect();
          // 240px = menu width (w-60); keep it inside the viewport.
          const left = Math.max(8, Math.min(box.right - 240, window.innerWidth - 248));
          setMenuAt(layerMenu ? null : { top: box.bottom + 8, left });
        }}
        className={`flex flex-1 flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1.5 whitespace-nowrap rounded-lg px-2 sm:px-3 py-2 text-[12px] font-semibold transition-colors ${
          active === key ? 'text-blue-700 bg-blue-50' : 'text-slate-500 hover:text-slate-800 hover:bg-slate-50'
        }`}
      >
        <Icon size={16} />
        {label}
      </button>
      {key === 'layers' && menuAt && createPortal(
        <>
          <button type="button" aria-label="Close layer menu" className="fixed inset-0 z-[3000] cursor-default" onClick={() => setMenuAt(null)} />
          <div style={menuAt} className="fixed z-[3001] w-60 rounded-xl border border-slate-200 bg-white p-1.5 text-left shadow-xl">
            <button type="button" onClick={() => pick('import-layers')} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100">
              <FileUp size={15} /> Import map layers
            </button>
            <button type="button" onClick={() => pick('layers')} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100">
              <Layers size={15} /> Manage uploaded layers
            </button>
          </div>
        </>,
        document.body
      )}
      </div>
    ))}
  </nav>
  );
};

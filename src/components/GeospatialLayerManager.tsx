import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Layers, Trash2, X, Loader2, ChevronDown, ChevronRight, Search, Download, FileSpreadsheet, FolderArchive } from 'lucide-react';
import type { GeoFeature, SurveyLayerAction, ZoneLayer, ZonePolygon } from '../types';
import type { Questionnaire } from '../types';
import { geosurveyApi } from '../lib/geosurveyApi';
import { zoneLayersApi } from '../lib/zoneLayersApi';
import {
  downloadLayerAsCsv,
  downloadLayerAsShpZip,
  downloadZonePolygonsAsShpZip,
  filterFeaturesByStatus,
  filterZonePolygonsByStatus,
  type StatusFilterOption,
} from '../lib/geospatialExport';
import {
  DEFAULT_MAP_LAYER_STYLE,
  DEFAULT_FEATURE_STATUS_COLORS,
  mapLayerStyleKey,
  readMapLayerSettings,
  writeMapLayerStyle,
  type MapLayerStyle,
} from '../lib/mapLayerSettings';

interface Props {
  projectId: string;
  activeSurveyLayerKeys: string[];
  surveyLayerActions: Record<string, SurveyLayerAction>;
  surveyLayerQuestionFields: Record<string, string[]>;
  surveyLayerQuestionnaireIds: Record<string, string>;
  questionnaires: Questionnaire[];
  projectStyles: Record<string, MapLayerStyle>;
  assignmentLayerId?: string | null;
  assignmentField?: string | null;
  features: GeoFeature[];
  zoneLayers: ZoneLayer[];
  onClose: () => void;
  onFeaturesChanged: () => void;
  onZonesChanged: () => void;
  onActiveSurveyLayersChanged: (layerKeys: string[], actions: Record<string, SurveyLayerAction>, questionFields: Record<string, string[]>, questionnaireIds: Record<string, string>) => Promise<void>;
  onLayerStylesChanged: (styles: Record<string, MapLayerStyle>) => Promise<void>;
  onAssignmentLayerChanged: (layerId: string | null, field: string | null) => Promise<void>;
}

type ManagedLayer = {
  key: string;
  id: string;
  name: string;
  kind: 'feature' | 'zone';
  count: number;
  fields: string[];
  featureIds?: string[];
  surveyKey: string;
};

const layerNameOf = (feature: GeoFeature) => {
  const attrs = feature.attributes || {};
  const name = String(attrs.__layerName || attrs.layerName || (feature as any).layerName || '').trim();
  if (name) return name;
  const surveyLayerKey = String(attrs.__surveyLayerKey || feature.surveyLayerKey || '').trim();
  const linkedLayerName = surveyLayerKey.startsWith('feature:') ? surveyLayerKey.slice('feature:'.length).trim() : '';
  return linkedLayerName && linkedLayerName.toLocaleLowerCase() !== 'unassigned layer' ? linkedLayerName : '';
};

export const GeospatialLayerManager: React.FC<Props> = ({
  projectId,
  activeSurveyLayerKeys,
  surveyLayerActions,
  surveyLayerQuestionFields,
  surveyLayerQuestionnaireIds,
  questionnaires,
  projectStyles,
  assignmentLayerId,
  assignmentField,
  features,
  zoneLayers,
  onClose,
  onFeaturesChanged,
  onZonesChanged,
  onActiveSurveyLayersChanged,
  onLayerStylesChanged,
  onAssignmentLayerChanged,
}) => {
  const managedLayers = useMemo<ManagedLayer[]>(() => {
    const grouped = new Map<string, GeoFeature[]>();
    for (const feature of features) {
      const name = layerNameOf(feature);
      if (!name) continue;
      grouped.set(name, [...(grouped.get(name) || []), feature]);
    }
    const featureLayers = [...grouped.entries()].map(([name, items]) => {
      const fields = new Set<string>();
      items.forEach((feature) => Object.keys(feature.attributes || {}).filter((field) => !field.startsWith('__')).forEach((field) => fields.add(field)));
      return {
        key: mapLayerStyleKey('feature', name), id: name, name, kind: 'feature' as const, surveyKey: `feature:${name}`,
        count: items.length, fields: [...fields].sort((a, b) => a.localeCompare(b)),
        featureIds: items.map((feature) => String(feature.id)),
        isPolygon: items.length > 0 && items.every((feature) => ['Polygon', 'MultiPolygon'].includes(String(feature.geometry?.type))),
      };
    });
    const boundaries = zoneLayers.map((layer) => ({
      key: mapLayerStyleKey('zone', layer.id), id: layer.id, name: layer.name, kind: 'zone' as const, surveyKey: `zone:${layer.id}`,
      count: layer.featureCount, fields: layer.attributeFields || [],
      isPolygon: true,
    }));
    return [...boundaries, ...featureLayers];
  }, [features, zoneLayers]);

  const [selectedKey, setSelectedKey] = useState('');
  const selected = managedLayers.find((item) => item.key === selectedKey) || managedLayers[0] || null;
  const [styles, setStyles] = useState(() => ({ ...readMapLayerSettings(projectId), ...projectStyles }));
  const migratedProjectStylesRef = useRef('');
  const [activeSurveyKeys, setActiveSurveyKeys] = useState(activeSurveyLayerKeys);
  const [layerActions, setLayerActions] = useState(surveyLayerActions);
  const [linkedQuestionFields, setLinkedQuestionFields] = useState(surveyLayerQuestionFields);
  const [linkedQuestionnaireIds, setLinkedQuestionnaireIds] = useState(surveyLayerQuestionnaireIds);
  const style: MapLayerStyle = { ...DEFAULT_MAP_LAYER_STYLE, ...(selected?.kind === 'zone' ? { labelsVisible: true } : {}), ...(selected ? styles[selected.key] : {}) };
  const featureZoomDraftKey = selected ? `${selected.key}:showFromZoom` : '';
  const labelZoomDraftKey = selected ? `${selected.key}:labelsFromZoom` : '';
  const [rows, setRows] = useState<Array<{ id: string; properties: Record<string, unknown> }>>([]);
  const [showAttributeTable, setShowAttributeTable] = useState(false);
  const [showLayerManagement, setShowLayerManagement] = useState(true);
  const [showPopupSettings, setShowPopupSettings] = useState(true);
  const [attributeSearchQuery, setAttributeSearchQuery] = useState('');
  const [showAllRows, setShowAllRows] = useState(false);
  const [popupLabelDrafts, setPopupLabelDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [savingSurveyLayer, setSavingSurveyLayer] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoomDrafts, setZoomDrafts] = useState<Record<string, string>>({});
  const [downloadStatusFilter, setDownloadStatusFilter] = useState<StatusFilterOption>('all');
  const [downloadFormat, setDownloadFormat] = useState<'shp' | 'csv'>('shp');
  const [isExporting, setIsExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleDownloadLayer = async () => {
    if (!selected) return;
    setIsExporting(true);
    setExportNotice(null);
    try {
      if (selected.kind === 'feature') {
        const layerFeatures = features.filter((f) => layerNameOf(f) === selected.name);
        if (downloadFormat === 'shp') {
          const { count } = await downloadLayerAsShpZip(selected.name, layerFeatures, downloadStatusFilter);
          setExportNotice({
            type: 'success',
            message: `Exported ${count} feature(s) as SHP ZIP (${downloadStatusFilter === 'all' ? 'All' : downloadStatusFilter}).`,
          });
        } else {
          const filteredFeatures = filterFeaturesByStatus(layerFeatures, downloadStatusFilter);
          if (filteredFeatures.length === 0) {
            throw new Error(`No records match the status "${downloadStatusFilter}".`);
          }
          const items = filteredFeatures.map((f) => {
            const coords = f.geometry?.type === 'Point' && Array.isArray(f.geometry.coordinates)
              ? [Number(f.geometry.coordinates[0]), Number(f.geometry.coordinates[1])] as [number, number]
              : undefined;
            return {
              id: f.id,
              properties: f.attributes || {},
              coordinates: coords,
              status: f.status,
            };
          });
          downloadLayerAsCsv(selected.name, items, columns, downloadStatusFilter);
          setExportNotice({
            type: 'success',
            message: `Exported ${items.length} feature(s) as CSV (${downloadStatusFilter === 'all' ? 'All' : downloadStatusFilter}).`,
          });
        }
      } else {
        // Zone boundary layer
        const { items: zonePolygons } = await zoneLayersApi.listPolygons({ layerId: selected.id });
        if (downloadFormat === 'shp') {
          const { count } = await downloadZonePolygonsAsShpZip(selected.name, zonePolygons, downloadStatusFilter);
          setExportNotice({
            type: 'success',
            message: `Exported ${count} zone polygon(s) as SHP ZIP (${downloadStatusFilter === 'all' ? 'All' : downloadStatusFilter}).`,
          });
        } else {
          const filteredZones = filterZonePolygonsByStatus(zonePolygons, downloadStatusFilter);
          if (filteredZones.length === 0) {
            throw new Error(`No zone polygons match the status "${downloadStatusFilter}".`);
          }
          const items = filteredZones.map((p) => ({
            id: p.id,
            properties: p.properties || {},
            status: String(p.properties?.Status || p.properties?.QC_Status || 'pending'),
          }));
          downloadLayerAsCsv(selected.name, items, columns, downloadStatusFilter);
          setExportNotice({
            type: 'success',
            message: `Exported ${items.length} zone polygon(s) as CSV (${downloadStatusFilter === 'all' ? 'All' : downloadStatusFilter}).`,
          });
        }
      }
    } catch (err) {
      console.error('Download layer error:', err);
      const msg = err instanceof Error ? err.message : String(err);
      setExportNotice({ type: 'error', message: msg });
    } finally {
      setIsExporting(false);
    }
  };

  useEffect(() => setActiveSurveyKeys(activeSurveyLayerKeys), [activeSurveyLayerKeys]);
  useEffect(() => setLayerActions(surveyLayerActions), [surveyLayerActions]);
  useEffect(() => setLinkedQuestionFields(surveyLayerQuestionFields), [surveyLayerQuestionFields]);
  useEffect(() => setLinkedQuestionnaireIds(surveyLayerQuestionnaireIds), [surveyLayerQuestionnaireIds]);
  useEffect(() => setStyles((current) => ({ ...current, ...projectStyles })), [projectStyles]);
  useEffect(() => {
    if (!projectId || migratedProjectStylesRef.current === projectId) return;
    migratedProjectStylesRef.current = projectId;
    const legacyStyles = readMapLayerSettings(projectId);
    const merged = { ...legacyStyles, ...projectStyles };
    setStyles(merged);
    if (Object.keys(legacyStyles).some((key) => !projectStyles[key])) {
      void onLayerStylesChanged(merged).catch((e) => setError(e instanceof Error ? e.message : String(e)));
    }
  }, [projectId]);

  useEffect(() => {
    setShowAttributeTable(false);
    setShowLayerManagement(true);
    setShowPopupSettings(true);
    setAttributeSearchQuery('');
    setShowAllRows(false);
    setPopupLabelDrafts({});
  }, [selected?.key]);

  useEffect(() => {
    if (!selected) {
      setRows([]);
      return;
    }
    if (selected.kind === 'feature') {
      setRows(features.filter((feature) => layerNameOf(feature) === selected.name).map((feature) => ({ id: feature.id, properties: feature.attributes || {} })));
      return;
    }
    let cancelled = false;
    void zoneLayersApi.listPolygons({ layerId: selected.id }).then(({ items }) => {
      if (!cancelled) setRows(items.map((polygon: ZonePolygon) => ({ id: polygon.id, properties: polygon.properties || {} })));
    }).catch((e) => {
      if (!cancelled) setError(e instanceof Error ? e.message : String(e));
    });
    return () => { cancelled = true; };
  }, [selected?.key, features, zoneLayers]);

  const columns = useMemo(() => {
    if (selected?.fields.length) return selected.fields;
    const fields = new Set<string>();
    rows.forEach((row) => Object.keys(row.properties).forEach((field) => fields.add(field)));
    return [...fields].sort((a, b) => a.localeCompare(b));
  }, [selected, rows]);
  const popupFields = columns.filter((field) => !field.startsWith('_') && !field.startsWith('__'));

  const filteredRows = useMemo(() => {
    const query = attributeSearchQuery.trim().toLowerCase();
    if (!query) return rows;
    return rows.filter((row) =>
      Object.values(row.properties).some((val) => {
        if (val == null) return false;
        return String(val).toLowerCase().includes(query);
      })
    );
  }, [rows, attributeSearchQuery]);

  const changeLayerStyle = (key: string, patch: Partial<MapLayerStyle>) => {
    const currentStyle = { ...DEFAULT_MAP_LAYER_STYLE, ...(styles[key] || {}) };
    const next = { ...currentStyle, ...patch };
    const updated = { ...styles, [key]: next };
    setStyles(updated);
    writeMapLayerStyle(projectId, key, next);
    void onLayerStylesChanged(updated).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };

  const changeStyle = (patch: Partial<MapLayerStyle>) => {
    if (selected) changeLayerStyle(selected.key, patch);
  };

  const changePopupFieldVisibility = (field: string, visible: boolean) => {
    const hidden = new Set(style.popupHiddenFields || []);
    if (visible) hidden.delete(field);
    else hidden.add(field);
    changeStyle({ popupHiddenFields: [...hidden] });
  };

  const commitPopupFieldLabel = (field: string) => {
    if (!selected) return;
    const draftKey = `${selected.key}:${field}`;
    const draft = popupLabelDrafts[draftKey];
    if (draft === undefined) return;
    const labels = { ...(style.popupFieldLabels || {}) };
    const label = draft.trim();
    if (!label || label === field) delete labels[field];
    else labels[field] = label;
    changeStyle({ popupFieldLabels: labels });
    setPopupLabelDrafts((current) => {
      const next = { ...current };
      delete next[draftKey];
      return next;
    });
  };

  const commitZoomDraft = (draftKey: string, field: 'showFromZoom' | 'labelsFromZoom', currentValue: number) => {
    const draft = zoomDrafts[draftKey];
    if (draft === undefined) return;
    const parsed = Number.parseInt(draft, 10);
    const value = draft.trim() === '' || Number.isNaN(parsed)
      ? currentValue
      : Math.max(0, Math.min(30, parsed));
    changeStyle({ [field]: value });
    setZoomDrafts((current) => {
      const next = { ...current };
      delete next[draftKey];
      return next;
    });
  };

  const toggleSurveyLayer = async (layerName: string) => {
    if (savingSurveyLayer) return;
    const next = activeSurveyKeys.includes(layerName)
      ? activeSurveyKeys.filter((key) => key !== layerName)
      : [...activeSurveyKeys, layerName];
    setActiveSurveyKeys(next);
    setError(null);
    setSavingSurveyLayer(true);
    try {
      await onActiveSurveyLayersChanged(next, layerActions, linkedQuestionFields, linkedQuestionnaireIds);
    } catch (e) {
      setActiveSurveyKeys(activeSurveyKeys);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSurveyLayer(false);
    }
  };

  const changeSurveyLayerAction = async (layerKey: string, action: SurveyLayerAction) => {
    if (savingSurveyLayer) return;
    const next = { ...layerActions, [layerKey]: action };
    setLayerActions(next);
    setSavingSurveyLayer(true);
    setError(null);
    try {
      await onActiveSurveyLayersChanged(activeSurveyKeys, next, linkedQuestionFields, linkedQuestionnaireIds);
    } catch (e) {
      setLayerActions(layerActions);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSurveyLayer(false);
    }
  };

  const toggleQuestionField = async (field: string) => {
    if (!selected || savingSurveyLayer) return;
    const current = linkedQuestionFields[selected.surveyKey] || [];
    const fields = current.includes(field) ? current.filter((item) => item !== field) : [...current, field];
    const next = { ...linkedQuestionFields, [selected.surveyKey]: fields };
    setLinkedQuestionFields(next);
    setSavingSurveyLayer(true);
    setError(null);
    try {
      await onActiveSurveyLayersChanged(activeSurveyKeys, layerActions, next, linkedQuestionnaireIds);
    } catch (e) {
      setLinkedQuestionFields(linkedQuestionFields);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSurveyLayer(false);
    }
  };

  const changeLayerQuestionnaire = async (layerKey: string, questionnaireId: string) => {
    if (savingSurveyLayer) return;
    const next = { ...linkedQuestionnaireIds };
    if (questionnaireId) next[layerKey] = questionnaireId;
    else delete next[layerKey];
    setLinkedQuestionnaireIds(next);
    setSavingSurveyLayer(true);
    setError(null);
    try {
      await onActiveSurveyLayersChanged(activeSurveyKeys, layerActions, linkedQuestionFields, next);
    } catch (e) {
      setLinkedQuestionnaireIds(linkedQuestionnaireIds);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSurveyLayer(false);
    }
  };

  const removeLayer = async (target: ManagedLayer) => {
    if (!window.confirm(`Delete "${target.name}" and all ${target.count.toLocaleString()} records from the server? This cannot be undone.`)) return;
    setBusy(true);
    setError(null);
    try {
      if (target.kind === 'zone') {
        await zoneLayersApi.deleteLayer(target.id);
        onZonesChanged();
      } else {
        const ids = target.featureIds || [];
        const result = await geosurveyApi.bulkDeleteFeatures(ids);
        if (result.count !== ids.length) throw new Error(`Server deleted ${result.count} of ${ids.length} features. Refresh and retry.`);
        if (activeSurveyKeys.includes(target.surveyKey)) {
          const next = activeSurveyKeys.filter((key) => key !== target.surveyKey);
          const nextActions = { ...layerActions };
          delete nextActions[target.surveyKey];
          const nextQuestionFields = { ...linkedQuestionFields };
          delete nextQuestionFields[target.surveyKey];
          const nextQuestionnaireIds = { ...linkedQuestionnaireIds };
          delete nextQuestionnaireIds[target.surveyKey];
          await onActiveSurveyLayersChanged(next, nextActions, nextQuestionFields, nextQuestionnaireIds);
          setLayerActions(nextActions);
          setLinkedQuestionFields(nextQuestionFields);
          setLinkedQuestionnaireIds(nextQuestionnaireIds);
          setActiveSurveyKeys(next);
        }
        onFeaturesChanged();
      }
      if (target.kind === 'zone' && activeSurveyKeys.includes(target.surveyKey)) {
        const next = activeSurveyKeys.filter((key) => key !== target.surveyKey);
        const nextActions = { ...layerActions };
        delete nextActions[target.surveyKey];
        const nextQuestionFields = { ...linkedQuestionFields };
        delete nextQuestionFields[target.surveyKey];
        const nextQuestionnaireIds = { ...linkedQuestionnaireIds };
        delete nextQuestionnaireIds[target.surveyKey];
        await onActiveSurveyLayersChanged(next, nextActions, nextQuestionFields, nextQuestionnaireIds);
        setLayerActions(nextActions);
        setLinkedQuestionFields(nextQuestionFields);
        setLinkedQuestionnaireIds(nextQuestionnaireIds);
        setActiveSurveyKeys(next);
      }
      if (selectedKey === target.key) setSelectedKey('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-white shadow-2xl border-r border-gray-200 w-full sm:w-[440px] md:w-[500px] lg:w-[540px]" role="dialog" aria-modal="true" aria-label="Manage map layers">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <header className="flex items-center justify-between border-b border-gray-100 bg-gray-50/70 px-4 py-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-sky-100 flex items-center justify-center text-sky-700 shrink-0">
              <Layers size={18} />
            </div>
            <div className="min-w-0">
              <h2 className="font-semibold text-gray-800 text-sm truncate">Manage Map Layers</h2>
              <p className="text-[11px] text-gray-500 truncate">Pick a layer to change how it looks and is used</p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-1 hover:bg-gray-200 rounded-full transition-colors text-gray-500 shrink-0 ml-2" aria-label="Close layer manager"><X size={20} /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <aside className="max-h-64 sm:max-h-72 shrink-0 overflow-y-auto border-b border-slate-200 p-3 bg-slate-50/50">
            <p className="mb-2 text-[11px] font-bold uppercase tracking-wide text-slate-500">Project layers ({managedLayers.length})</p>
            <div className="space-y-1">
              {managedLayers.map((item) => {
                return (
                <div key={item.key} className={`flex items-center gap-2 rounded-lg border px-2 py-2 ${selected?.key === item.key ? 'border-sky-300 bg-sky-50' : 'border-transparent hover:bg-slate-50'}`}>
                  <button type="button" onClick={() => { setSelectedKey(item.key); setError(null); }} className="min-w-0 flex-1 text-left">
                    <span className="flex items-center gap-2">
                      <span className="h-3.5 w-3.5 shrink-0 rounded-sm border" style={{ backgroundColor: (styles[item.key]?.opacity ?? DEFAULT_MAP_LAYER_STYLE.opacity) === 0 ? 'transparent' : (styles[item.key]?.fillColor || DEFAULT_MAP_LAYER_STYLE.fillColor), borderColor: styles[item.key]?.boundaryColor || DEFAULT_MAP_LAYER_STYLE.boundaryColor, borderWidth: `${Math.max(1, Number(styles[item.key]?.borderWidth ?? DEFAULT_MAP_LAYER_STYLE.borderWidth ?? 2))}px`, opacity: 1 }} />
                      <span className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-800">{item.name}</span>
                    </span>
                    <span className="block pl-5 text-[11px] text-slate-500">{item.kind === 'zone' ? 'Boundary SHP' : 'Map feature layer'} · {item.count.toLocaleString()} records</span>
                  </button>
                  <label title="Show or hide this layer for everyone on the project map" className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-slate-600">
                    <input type="checkbox" checked={styles[item.key]?.visible !== false} disabled={busy} onChange={(event) => changeLayerStyle(item.key, { visible: event.target.checked })} />Show
                  </label>
                  <button type="button" title={`Delete ${item.name}`} aria-label={`Delete ${item.name}`} disabled={busy} onClick={() => void removeLayer(item)} className="shrink-0 rounded p-1.5 text-red-600 hover:bg-red-50 disabled:opacity-40"><Trash2 size={14} /></button>
                </div>
                );
              })}
              {managedLayers.length === 0 && <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">No uploaded map layers in this project.</p>}
            </div>
          </aside>
          {selected ? (
            <main className="min-h-0 flex-1 overflow-y-auto p-3">
              {error && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
              {busy && <div className="mb-4 h-1.5 overflow-hidden rounded-full bg-red-100"><div className="h-full w-1/3 animate-pulse rounded-full bg-red-500" /></div>}
              <section className="mb-4 flex flex-col items-start gap-2 rounded-xl border border-slate-200 p-3">
                <h3 className="text-sm font-bold text-slate-800">How this layer is used</h3>
                  {activeSurveyKeys.includes(selected.surveyKey) && <select aria-label={`${selected.name} survey popup actions`} title="Actions available from this layer's map popup" value={layerActions[selected.surveyKey] || 'both'} disabled={busy || savingSurveyLayer} onChange={(event) => void changeSurveyLayerAction(selected.surveyKey, event.target.value as SurveyLayerAction)} className="rounded border border-emerald-200 bg-white px-1.5 py-1 text-xs text-slate-700 disabled:opacity-50">
                    <option value="edit">Edit attributes</option>
                    <option value="questionnaire">Questionnaire survey</option>
                    <option value="both">Both</option>
                  </select>}
                  {selected.isPolygon && <label title="Use this polygon layer to assign enumerator boundaries" className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-sky-800"><input type="checkbox" checked={assignmentLayerId === selected.key || assignmentLayerId === selected.id} disabled={busy} onChange={() => void onAssignmentLayerChanged(assignmentLayerId === selected.key || assignmentLayerId === selected.id ? null : (selected.kind === 'zone' ? selected.id : selected.key), selected.kind === 'zone' ? null : (selected.fields[0] || null))} />Use for work areas</label>}
                  {selected.kind === 'feature' && assignmentLayerId === selected.key && <select aria-label={`${selected.name} boundary assignment field`} title="Attribute used to assign boundary areas" value={assignmentField || ''} onChange={(event) => void onAssignmentLayerChanged(selected.key, event.target.value || null)} className="rounded border border-sky-200 bg-white px-1 py-1 text-xs text-sky-900">{selected.fields.map((field) => <option key={field} value={field}>{field}</option>)}</select>}
                  <label title="Allow enumerators to select this layer for questionnaire surveys" className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs font-medium text-emerald-800">
                    <input type="checkbox" checked={activeSurveyKeys.includes(selected.surveyKey)} disabled={busy || savingSurveyLayer} onChange={() => void toggleSurveyLayer(selected.surveyKey)} />Enumerators can survey this layer
                  </label>
              </section>
              {activeSurveyKeys.includes(selected.surveyKey) && <section className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50/40 p-3">
                <label className="block text-[11px] font-bold uppercase tracking-wide text-emerald-900" htmlFor="layer-questionnaire">Questionnaire for this layer</label>
                <select id="layer-questionnaire" value={linkedQuestionnaireIds[selected.surveyKey] || ''} disabled={busy || savingSurveyLayer} onChange={(event) => void changeLayerQuestionnaire(selected.surveyKey, event.target.value)} className="mt-2 w-full rounded-lg border border-emerald-200 bg-white px-3 py-2 text-xs text-slate-800 disabled:opacity-50">
                  <option value="">Let enumerator choose</option>
                  {questionnaires.map((questionnaire) => <option key={questionnaire.id} value={questionnaire.id}>{questionnaire.title || questionnaire.id}</option>)}
                </select>
                <p className="mt-1 text-[11px] text-slate-500">Choose which active project questionnaire opens from this map layer.</p>
              </section>}
              <section className="mb-4 rounded-xl border border-slate-200 p-3">
                <button type="button" aria-expanded={showLayerManagement} onClick={() => setShowLayerManagement((shown) => !shown)} className="flex w-full items-center gap-2 text-left text-[11px] font-bold uppercase tracking-wide text-slate-600">
                  {showLayerManagement ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Layer management
                </button>
                {showLayerManagement && <>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-slate-600">Fill color</span>
                      <label title="Disable fill (transparent interior)" className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-slate-600">
                        <input
                          type="checkbox"
                          checked={style.opacity === 0}
                          onChange={(e) => {
                            if (e.target.checked) {
                              changeStyle({ opacity: 0 });
                            } else {
                              changeStyle({ opacity: 0.25 });
                            }
                          }}
                          className="h-3 w-3 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                        />
                        <span>No fill</span>
                      </label>
                    </div>
                    <input
                      type="color"
                      disabled={style.opacity === 0}
                      value={style.fillColor}
                      onChange={(e) => changeStyle({ fillColor: e.target.value })}
                      className="mt-1 block h-9 w-full cursor-pointer rounded border border-slate-200 p-1 disabled:cursor-not-allowed disabled:opacity-40"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="min-w-0 flex-1 text-[11px] font-semibold text-slate-600">
                      Boundary / line color
                      <input type="color" value={style.boundaryColor} onChange={(e) => changeStyle({ boundaryColor: e.target.value })} className="mt-1 block h-9 w-full cursor-pointer rounded border border-slate-200 p-1" />
                    </label>
                    <label title="Boundary or line stroke width in points/pixels (e.g. 1, 1.5, 2, 3 pt)" className="w-20 shrink-0 text-[11px] font-semibold text-slate-600">
                      Width (pt)
                      <input
                        aria-label="Boundary or line stroke width"
                        type="number"
                        min="0.5"
                        max="20"
                        step="0.1"
                        value={style.borderWidth ?? 2}
                        onChange={(e) => {
                          const val = parseFloat(e.target.value);
                          if (!Number.isNaN(val)) {
                            const rounded = Math.round(val * 10) / 10;
                            changeStyle({ borderWidth: rounded });
                          }
                        }}
                        className="mt-1 block h-9 w-full rounded border border-slate-200 px-2 py-1 text-right font-mono text-xs text-slate-800 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500"
                      />
                    </label>
                  </div>
                  <label className="text-[11px] font-semibold text-slate-600">Fill opacity · {Math.round(style.opacity * 100)}%<input type="range" min="0" max="1" step="0.05" value={style.opacity} onChange={(e) => changeStyle({ opacity: Number(e.target.value) })} className="mt-2 block w-full" /></label>
                  <label className="text-[11px] font-semibold text-slate-600">Label field<select value={style.labelField} onChange={(e) => changeStyle({ labelField: e.target.value })} className="mt-1 block w-full rounded-lg border border-slate-200 px-2 py-2 text-xs"><option value="">Use layer default</option>{columns.map((field) => <option key={field} value={field}>{field}</option>)}</select></label>
                  {selected.kind === 'feature' && activeSurveyKeys.includes(selected.surveyKey) && <div className="col-span-2 grid grid-cols-3 gap-2 border-t border-slate-100 pt-2">
                    {(['pending', 'verified', 'rejected'] as const).map((status) => <label key={status} className="text-[11px] font-semibold capitalize text-slate-600">
                      {status} color
                      <input aria-label={`${selected.name} ${status} status color`} type="color" value={style.statusColors?.[status] || DEFAULT_FEATURE_STATUS_COLORS[status]} onChange={(event) => changeStyle({ statusColors: { ...DEFAULT_FEATURE_STATUS_COLORS, ...(style.statusColors || {}), [status]: event.target.value } })} className="mt-1 block h-8 w-full cursor-pointer rounded border border-slate-200 p-1" />
                    </label>)}
                    <p className="col-span-3 text-[11px] font-normal text-slate-500">Used for features in this survey-enabled layer.</p>
                  </div>}
                  <div className="col-span-2 grid grid-cols-[minmax(6.5rem,1fr)_auto_auto_minmax(6rem,auto)] items-center gap-2 border-t border-slate-100 pt-2">
                    <label className="flex items-center gap-2 whitespace-nowrap text-[11px] font-semibold text-slate-600">
                      <input type="checkbox" checked={style.labelsVisible} onChange={(e) => changeStyle({ labelsVisible: e.target.checked })} />
                      <span>Show labels only from zoom</span>
                      {style.labelsVisible && <input aria-label="Show labels from zoom level" type="number" min="0" max="30" step="1" value={zoomDrafts[labelZoomDraftKey] ?? style.labelsFromZoom} onChange={(e) => setZoomDrafts((current) => ({ ...current, [labelZoomDraftKey]: e.target.value }))} onBlur={() => commitZoomDraft(labelZoomDraftKey, 'labelsFromZoom', style.labelsFromZoom)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} className="h-8 w-14 rounded-lg border border-slate-200 px-2 text-xs font-semibold" />}
                    </label>
                    <label title="Label text color" className="flex items-center gap-1 text-[11px] text-slate-500">Text<input aria-label="Label text color" type="color" value={style.labelColor} onChange={(e) => changeStyle({ labelColor: e.target.value })} className="h-7 w-8 cursor-pointer rounded border border-slate-200 p-0.5" /></label>
                    <label title="Label halo color" className="flex items-center gap-1 text-[11px] text-slate-500">Halo<input aria-label="Label halo color" type="color" value={style.haloColor} onChange={(e) => changeStyle({ haloColor: e.target.value })} className="h-7 w-8 cursor-pointer rounded border border-slate-200 p-0.5" /></label>
                    <label title="Label font size in pixels (e.g. 11, 11.5, 12)" className="flex items-center gap-1 text-[11px] text-slate-600 font-medium">
                      Size
                      <div className="flex items-center">
                        <input
                          aria-label="Label font size in pixels"
                          type="number"
                          min="4"
                          max="48"
                          step="0.1"
                          value={style.fontSize ?? 11}
                          onChange={(e) => {
                            const val = parseFloat(e.target.value);
                            if (!Number.isNaN(val)) {
                              const rounded = Math.round(val * 10) / 10;
                              changeStyle({ fontSize: rounded });
                            }
                          }}
                          className="h-7 w-16 rounded border border-slate-200 px-1.5 py-0.5 text-right font-mono text-xs text-slate-800 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500"
                        />
                        <span className="ml-1 text-[11px] text-slate-400">px</span>
                      </div>
                    </label>
                  </div>
                </div>
                <p className="mt-2 text-[11px] text-slate-400">Changes apply immediately and sync to enumerator devices.</p>
                </>}
              </section>
              <section>
                <div className="mb-4 rounded-xl border border-violet-200 bg-violet-50/40 p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <button type="button" aria-expanded={showPopupSettings} onClick={() => setShowPopupSettings((shown) => !shown)} className="flex items-center gap-2 text-left text-[11px] font-bold uppercase tracking-wide text-violet-800">
                      {showPopupSettings ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Feature click popup
                    </button>
                    {showPopupSettings && <>
                    <div className="flex shrink-0 gap-1">
                      <button type="button" onClick={() => changeStyle({ popupHiddenFields: [] })} className="rounded border border-violet-200 bg-white px-2 py-1 text-[11px] font-semibold text-violet-700 hover:bg-violet-100">Show all</button>
                      <button type="button" onClick={() => changeStyle({ popupHiddenFields: [...popupFields] })} className="rounded border border-violet-200 bg-white px-2 py-1 text-[11px] font-semibold text-violet-700 hover:bg-violet-100">Hide all</button>
                    </div>
                    </>}
                  </div>
                  {showPopupSettings && <>
                  {popupFields.length > 0 ? (
                    <div className="max-h-52 space-y-1 overflow-y-auto rounded-lg border border-violet-100 bg-white p-2">
                      {popupFields.map((field) => {
                        const draftKey = `${selected.key}:${field}`;
                        const visible = !(style.popupHiddenFields || []).includes(field);
                        return (
                          <div key={field} className={`grid grid-cols-[auto_minmax(0,1fr)_minmax(7rem,1.1fr)] items-center gap-2 rounded px-1.5 py-1 ${visible ? '' : 'bg-slate-50 opacity-70'}`}>
                            <input
                              type="checkbox"
                              aria-label={`Show ${field} in feature popup`}
                              checked={visible}
                              onChange={(event) => changePopupFieldVisibility(field, event.target.checked)}
                              className="h-3.5 w-3.5 accent-violet-600"
                            />
                            <span className="truncate text-[11px] font-medium text-slate-600" title={field}>{field}</span>
                            <input
                              type="text"
                              aria-label={`Popup label for ${field}`}
                              value={popupLabelDrafts[draftKey] ?? style.popupFieldLabels?.[field] ?? field}
                              onChange={(event) => setPopupLabelDrafts((current) => ({ ...current, [draftKey]: event.target.value }))}
                              onBlur={() => commitPopupFieldLabel(field)}
                              onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                              placeholder={field}
                              className="h-7 min-w-0 rounded border border-slate-200 px-2 text-[11px] text-slate-800 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
                            />
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="rounded-lg border border-violet-100 bg-white p-2 text-[11px] text-slate-400">No attributes found for this layer.</p>
                  )}
                  </>}
                </div>
              </section>
              {/* Export / Download Layer Data Section */}
              <section className="mb-4 rounded-xl border border-sky-200 bg-sky-50/40 p-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-1.5">
                    <Download size={15} className="text-sky-700" />
                    <span className="text-[12px] font-bold uppercase tracking-wide text-sky-900">
                      Download Layer Data
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-500 font-medium">
                    {selected.count.toLocaleString()} record(s)
                  </span>
                </div>

                <p className="text-[11px] text-slate-500 mb-2.5">
                  Export features as a Shapefile ZIP (.shp, .dbf, .shx, .prj) or CSV spreadsheet, filtered by QC status.
                </p>

                <div className="grid grid-cols-2 gap-2 mb-2.5">
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                      Status Filter
                    </label>
                    <select
                      value={downloadStatusFilter}
                      disabled={isExporting}
                      onChange={(e) => setDownloadStatusFilter(e.target.value as StatusFilterOption)}
                      className="w-full h-8 rounded-lg border border-slate-200 bg-white px-2 text-[12px] font-medium text-slate-800 focus:border-sky-500 focus:outline-none"
                    >
                      <option value="all">All statuses</option>
                      <option value="verified">Verified only</option>
                      <option value="pending">Pending only</option>
                      <option value="rejected">Rejected only</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                      Format
                    </label>
                    <div className="grid grid-cols-2 gap-1 h-8">
                      <button
                        type="button"
                        onClick={() => setDownloadFormat('shp')}
                        className={`flex items-center justify-center gap-1 rounded-lg border text-[12px] font-semibold transition ${
                          downloadFormat === 'shp'
                            ? 'border-sky-500 bg-sky-600 text-white shadow-xs'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <FolderArchive size={13} />
                        SHP
                      </button>
                      <button
                        type="button"
                        onClick={() => setDownloadFormat('csv')}
                        className={`flex items-center justify-center gap-1 rounded-lg border text-[12px] font-semibold transition ${
                          downloadFormat === 'csv'
                            ? 'border-sky-500 bg-sky-600 text-white shadow-xs'
                            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <FileSpreadsheet size={13} />
                        CSV
                      </button>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void handleDownloadLayer()}
                  disabled={isExporting || selected.count === 0}
                  className="w-full h-8.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold transition flex items-center justify-center gap-2 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isExporting ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      <span>Generating {downloadFormat.toUpperCase()}…</span>
                    </>
                  ) : (
                    <>
                      <Download size={14} />
                      <span>
                        Download as {downloadFormat.toUpperCase()} ({downloadStatusFilter === 'all' ? 'All' : downloadStatusFilter})
                      </span>
                    </>
                  )}
                </button>

                {exportNotice && (
                  <div
                    className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] font-medium flex items-center justify-between ${
                      exportNotice.type === 'success'
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                        : 'bg-red-100 text-red-800 border border-red-200'
                    }`}
                  >
                    <span>{exportNotice.message}</span>
                    <button
                      type="button"
                      onClick={() => setExportNotice(null)}
                      className="ml-2 text-slate-400 hover:text-slate-600"
                    >
                      <X size={12} />
                    </button>
                  </div>
                )}
              </section>

              <section>
                <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-1.5 transition hover:border-slate-300">
                  <button
                    type="button"
                    aria-expanded={showAttributeTable}
                    onClick={() => setShowAttributeTable((shown) => !shown)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span className="shrink-0 text-slate-500">
                      {showAttributeTable ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    </span>
                    <span className="min-w-0 truncate">
                      <span className="block text-[12px] font-bold uppercase tracking-wide text-slate-700">Attribute table</span>
                      <span className="block text-[11px] text-slate-400">
                        {rows.length.toLocaleString()} record(s) · {showAttributeTable ? (showAllRows ? 'All' : 'Top 5') : 'Click to expand'}
                      </span>
                    </span>
                  </button>

                  {/* Search input appears on the same header line ONLY while the table is expanded */}
                  {showAttributeTable && (
                    <div className="relative flex w-44 shrink-0 items-center animate-in fade-in duration-150 sm:w-52">
                      <Search size={13} className="pointer-events-none absolute left-2 text-slate-400" />
                      <input
                        type="text"
                        value={attributeSearchQuery}
                        onChange={(e) => {
                          setAttributeSearchQuery(e.target.value);
                          setShowAllRows(false);
                        }}
                        placeholder="Search attributes..."
                        className="h-7 w-full rounded-md border border-slate-200 bg-slate-50/70 pl-7 pr-6 text-[12px] text-slate-800 placeholder-slate-400 focus:border-sky-500 focus:bg-white focus:outline-none focus:ring-1 focus:ring-sky-500"
                      />
                      {attributeSearchQuery && (
                        <button
                          type="button"
                          onClick={() => setAttributeSearchQuery('')}
                          className="absolute right-1.5 text-slate-400 hover:text-slate-600"
                          title="Clear search"
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {showAttributeTable && (
                  <div className="space-y-2">
                    <div className="max-h-[26vh] overflow-auto rounded-xl border border-slate-200 bg-white">
                      {filteredRows.length > 0 ? (
                        <>
                          <table className="min-w-full text-[11px]">
                            <thead className="sticky top-0 z-10 bg-slate-50 shadow-sm">
                              <tr>
                                <th className="w-8 px-2 py-1.5 text-center font-bold text-slate-400">#</th>
                                {columns.map((field) => (
                                  <th key={field} className="whitespace-nowrap px-2 py-1.5 text-left font-bold text-slate-600">
                                    <div>{field}</div>
                                    {selected && activeSurveyKeys.includes(selected.surveyKey) && (
                                      <label title={`Include ${field} in the linked questionnaire response`} className="mt-1 flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                                        <input
                                          type="checkbox"
                                          checked={(linkedQuestionFields[selected.surveyKey] || []).includes(field)}
                                          disabled={savingSurveyLayer}
                                          onChange={() => void toggleQuestionField(field)}
                                        />
                                        Link
                                      </label>
                                    )}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {(showAllRows ? filteredRows : filteredRows.slice(0, 5)).map((row, idx) => (
                                <tr key={row.id} className="border-t border-slate-100 hover:bg-slate-50/60">
                                  <td className="px-2 py-1 text-center font-mono text-[11px] text-slate-400">{idx + 1}</td>
                                  {columns.map((field) => (
                                    <td key={field} className="max-w-48 truncate whitespace-nowrap px-2 py-1 text-slate-700">
                                      {row.properties[field] == null ? '' : String(row.properties[field])}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>

                          {filteredRows.length > 5 && (
                            <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/80 px-3 py-1.5 text-[11px] text-slate-500">
                              <span>
                                Showing {showAllRows ? filteredRows.length : 5} of {filteredRows.length.toLocaleString()} matching row(s)
                              </span>
                              <button
                                type="button"
                                onClick={() => setShowAllRows((prev) => !prev)}
                                className="font-semibold text-sky-600 hover:text-sky-800 hover:underline"
                              >
                                {showAllRows ? 'Show top 5 only' : `Show all ${filteredRows.length.toLocaleString()} rows`}
                              </button>
                            </div>
                          )}
                        </>
                      ) : rows.length === 0 ? (
                        <p className="p-3 text-xs text-slate-400">Loading attribute records…</p>
                      ) : (
                        <p className="p-3 text-xs text-slate-400">No matching attribute records found for "{attributeSearchQuery}".</p>
                      )}
                    </div>
                  </div>
                )}
              </section>
            </main>
          ) : <main className="flex items-center justify-center p-8 text-sm text-slate-400">Select a layer to manage it.</main>}
        </div>
      </div>
    </div>
  );
};

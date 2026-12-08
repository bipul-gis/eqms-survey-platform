import React, { useState, useEffect, useMemo } from 'react';
import { GeoFeature, FeatureStatus, type FeatureType } from '../types';
import { X, Save, MapPin, User, Clock, CheckCircle, AlertCircle, FileText, Plus } from 'lucide-react';
import {
  isTrivialWardValue,
  landmarkWardFromProperties,
  TASK_WARD_ATTR,
  withBaselineTaskWard
} from '../lib/wardGeometry';
import {
  isSlumCategory,
  shouldShowSlumNumericFields,
  SLUM_DEMOGRAPHIC_KEYS,
  SLUM_DEMOGRAPHIC_KEY_SET
} from '../lib/slumFeatureFields';
import { isLandmarkPointFormComplete } from '../lib/landmarkQcCompleteness';
import { useAuth } from './AuthProvider';
import { useGeoLocation } from './GeoLocationProvider';
import { formatChangeAtReadable } from '../lib/formatChangeAt';
import { appendAdminRm } from '../lib/adminRm';
import { stampsForUpdatedBy } from '../lib/featureUpdatedBy';
import { updateFeature } from '../lib/featuresApi';
import { DEFAULT_MAP_LAYER_STYLE, type MapLayerStyle } from '../lib/mapLayerSettings';
import { distanceToGeometryMeters } from '../lib/pointInPolygon';

// Match the attribute order in MapComponent popup (FID / Zone hidden but still stored on save)
const LANDMARK_ATTRIBUTE_ORDER = ['name', 'Category', 'Type', 'Ownership', 'Ward_Name'] as const;
const READ_ONLY_ATTRIBUTES = new Set(['_source']); // Fields that cannot be edited

const CATEGORY_OPTIONS = [
  'Commercial',
  'Cultural Site',
  'Educational',
  'Health Facilities',
  'Public Institutional Building',
  'Recreational Area',
  'Religious Place',
  'Transport'
] as const;

const CATEGORY_TYPE_OPTIONS: Record<string, string[]> = {
  Commercial: ['Shopping Mall', 'Supermarket', 'Market'],
  'Cultural Site': ['Museum', 'Monument'],
  Educational: ['School', 'College', 'University'],
  'Health Facilities': ['Dentist', 'Hospital', 'Clinic', 'Pharmacy'],
  'Public Institutional Building': ['Communications Tower', 'Courthouse', 'Ward Councilor Office', 'Military Training Academy'],
  'Recreational Area': ['Park', 'Stadium'],
  'Religious Place': ['Buddhist Temple', 'Church', 'Mosque', 'Madrasa', 'Temple'],
  Transport: ['Air Port', 'Rail station']
};

const OWNERSHIP_OPTIONS = ['CCC', 'Government', 'Informal', 'NGO/Institutional', 'Private'] as const;
const SLUM_STRUCTURE_TYPE_OPTIONS = ['Katcha', 'Semi Pucca', 'Pucca'] as const;
const SLUM_SOCIO_ECONOMIC_OPTIONS = ['Lower Income', 'Lower Middle Income', 'Middle Income'] as const;
const POSITIVE_INTEGER_ONLY_FIELDS = new Set(['Female_Pop', 'HH_No_', 'Total_Pop_', 'Slum_ID']);

const HIDDEN_EDITOR_KEYS = new Set([
  'FID',
  'Zone',
  'ZONE',
  'WardName',
  'WARDNAME',
  'ChangeAt',
  'ChangeBy',
  'projectId',
  'project_id',
  '__source',
  '__taskWard',
]);

const isPositiveIntegerString = (value: unknown): boolean => {
  const s = String(value ?? '').trim();
  return /^[1-9]\d*$/.test(s);
};

export const isGenericGeoJsonFeature = (feature: GeoFeature): boolean => {
  if (feature.attributes?.__source === 'geojson_upload') return true;
  if (feature.attributes?.projectId || (feature as any).projectId) return true;
  // If it doesn't have standard CCC landmark categories/wards, treat as generic feature
  const attrs = feature.attributes || {};
  const hasCccKeys = 'Category' in attrs && ('Type' in attrs || 'Ward_Name' in attrs || 'WARDNAME' in attrs);
  return !hasCccKeys;
};

const getOrderedAttributes = (
  attrs: Record<string, any>,
  featureType: FeatureType,
  isGeneric: boolean = false,
  layerStyle?: MapLayerStyle
): Array<[string, any]> => {
  const a = attrs || {};
  const hiddenFields = new Set(layerStyle?.popupHiddenFields || []);

  if (isGeneric) {
    return Object.entries(a)
      .filter(([k]) => !k.startsWith('__') && !k.startsWith('_') && !HIDDEN_EDITOR_KEYS.has(k) && !hiddenFields.has(k))
      .sort((a, b) => a[0].localeCompare(b[0])) as Array<[string, any]>;
  }

  const selectedCategory = String(a.Category ?? '').trim();
  const showOwnership = selectedCategory === 'Health Facilities';
  const normalized: Record<string, any> = {
    name: a.name ?? a.Name ?? '',
    Category: a.Category ?? '',
    Type: a.Type ?? '',
    Ward_Name: a.Ward_Name ?? a.WARDNAME ?? a.WardName ?? ''
  };
  if (showOwnership) {
    normalized.Ownership = a.Ownership ?? '';
  }

  const slum = shouldShowSlumNumericFields(a, featureType);
  if (slum) {
    for (const k of SLUM_DEMOGRAPHIC_KEYS) {
      normalized[k] = a[k] ?? '';
    }
  }

  const seen = new Set<string>(Object.keys(normalized));
  const extra = Object.entries(a)
    .filter(([k]) => {
      if (SLUM_DEMOGRAPHIC_KEY_SET.has(k) && !slum) return false;
      return !seen.has(k) && !k.startsWith('__') && !k.startsWith('_') && !HIDDEN_EDITOR_KEYS.has(k);
    })
    .sort((a, b) => a[0].localeCompare(b[0]));

  const order = [
    ...LANDMARK_ATTRIBUTE_ORDER.filter((k) => (k === 'Ownership' ? showOwnership : true)),
    ...(slum ? SLUM_DEMOGRAPHIC_KEYS : [])
  ];
  const ordered = order.map((k) => [k, normalized[k] ?? a[k] ?? '']);
  const allOrdered = [...ordered, ...extra] as Array<[string, any]>;

  if (hiddenFields.size > 0) {
    return allOrdered.filter(([k]) => !hiddenFields.has(k));
  }
  return allOrdered;
};

const normalizeEditorHex = (value: string | undefined, fallback: string) =>
  value && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;

interface FeatureEditorProps {
  feature: GeoFeature;
  allFeatures?: GeoFeature[];
  wardOptions?: string[];
  /** Distinct `Category` values from landmark GeoJSON (merged with built-in categories). */
  categoryOptions?: string[];
  /** Baseline task ward when `attributes.__taskWard` is missing (set once on save; unchanged while editor is open). */
  taskWardFreeze?: string | number;
  onClose: () => void;
  isAdmin: boolean;
  isNewFeature?: boolean;
  onCreateFeature?: (payload: { attributes: Record<string, any>; status: FeatureStatus }) => Promise<void>;
  /** Called after Firestore/Postgres persist succeeds (e.g. admin client refetches features). */
  onPersistSuccess?: () => void;
  /** Triggered when the user wants to fill/link a questionnaire for this geospatial feature */
  onFillQuestionnaire?: (feature: GeoFeature) => void;
  layerStyle?: MapLayerStyle;
  assignedBoundaryWarning?: string;
}

export const FeatureEditor: React.FC<FeatureEditorProps> = ({
  feature,
  allFeatures = [],
  wardOptions = [],
  categoryOptions = [],
  taskWardFreeze = '',
  onClose,
  isAdmin,
  isNewFeature = false,
  onCreateFeature,
  onPersistSuccess,
  onFillQuestionnaire,
  layerStyle,
  assignedBoundaryWarning,
}) => {
  const { user, userProfile } = useAuth();
  const { location, requestLocation } = useGeoLocation();
  const [attributes, setAttributes] = useState<Record<string, any>>(feature.attributes);
  const [status, setStatus] = useState<FeatureStatus>(feature.status);
  const [isSaving, setIsSaving] = useState(false);
  const [rejectionRemarks, setRejectionRemarks] = useState('');
  const [isDirty, setIsDirty] = useState(false);
  const [customType, setCustomType] = useState('');
  const [customOwnership, setCustomOwnership] = useState('');
  const [typeOtherMode, setTypeOtherMode] = useState(false);
  const [ownershipOtherMode, setOwnershipOtherMode] = useState(false);

  const mergedCategoryOptions = useMemo(() => {
    const fromGeo = categoryOptions.map((c) => String(c ?? '').trim()).filter(Boolean);
    return [...new Set([...(CATEGORY_OPTIONS as readonly string[]), ...fromGeo])].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
  }, [categoryOptions]);

  const dynamicTypeOptionsByCategory = useMemo(() => {
    const byCategory: Record<string, Set<string>> = {};
    for (const category of mergedCategoryOptions) {
      byCategory[category] = new Set(CATEGORY_TYPE_OPTIONS[category] || []);
    }
    for (const f of allFeatures) {
      const c = String(f.attributes?.Category ?? '').trim();
      const t = String(f.attributes?.Type ?? '').trim();
      if (!c || !t) continue;
      if (!byCategory[c]) byCategory[c] = new Set<string>();
      byCategory[c].add(t);
    }
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(byCategory)) out[k] = Array.from(v);
    return out;
  }, [allFeatures, mergedCategoryOptions]);

  const dynamicOwnershipOptions = useMemo(() => {
    const extra = allFeatures
      .filter((f) => String(f.attributes?.Category ?? '').trim() === 'Health Facilities')
      .map((f) => String(f.attributes?.Ownership ?? '').trim())
      .filter(Boolean);
    return [...new Set([...OWNERSHIP_OPTIONS, ...extra])];
  }, [allFeatures]);

  const mergedWardOptions = useMemo(
    () => [...new Set(wardOptions.map((w) => String(w ?? '').trim()).filter(Boolean))],
    [wardOptions]
  );

  useEffect(() => {
    setAttributes(feature.attributes);
    setStatus(feature.status);
    setIsDirty(false);
    setRejectionRemarks((feature as any).remarks || '');

    const category = String(feature.attributes?.Category ?? '').trim();
    const type = String(feature.attributes?.Type ?? '').trim();
    const ownership = String(feature.attributes?.Ownership ?? '').trim();
    const knownTypes = dynamicTypeOptionsByCategory[category] || [];

    const isKnownCategory = mergedCategoryOptions.includes(category);
    if (category && !isKnownCategory) {
      setAttributes((prev) => ({ ...prev, Category: '' }));
    }
    setTypeOtherMode(Boolean(type) && !knownTypes.includes(type));
    setOwnershipOtherMode(Boolean(ownership) && !dynamicOwnershipOptions.includes(ownership));
    setCustomType(type && !knownTypes.includes(type) ? type : '');
    setCustomOwnership(ownership && !dynamicOwnershipOptions.includes(ownership) ? ownership : '');
  }, [feature, dynamicOwnershipOptions, dynamicTypeOptionsByCategory, mergedCategoryOptions]);

  useEffect(() => {
    if (!isAdmin && !isNewFeature) requestLocation();
  }, [feature.id, isAdmin, isNewFeature, requestLocation]);

  const setAttributeValue = (key: string, value: string) => {
    const nextValue = POSITIVE_INTEGER_ONLY_FIELDS.has(key)
      ? value.replace(/[^\d]/g, '')
      : value;
    setAttributes((prev) => {
      const nextAttributes = { ...prev, [key]: nextValue };
    if (!isNewFeature) {
        // Default changed records to Verified, while allowing the user to
        // explicitly choose Pending or Rejected before saving.
        setStatus((current) => current === feature.status || current === 'verified' ? 'verified' : current);
      } else if (feature.type === 'point') {
        const draftFeature: GeoFeature = { ...feature, attributes: nextAttributes };
        setStatus(isLandmarkPointFormComplete(draftFeature) ? 'verified' : 'pending');
      }
      return nextAttributes;
    });
    setIsDirty(true);
  };

  const isGeneric = useMemo(() => isGenericGeoJsonFeature(feature), [feature]);
  const [newAttrKey, setNewAttrKey] = useState('');
  const [showAddAttr, setShowAddAttr] = useState(false);

  const selectedCategory = String(attributes?.Category ?? '').trim();
  const editorStyle = { ...DEFAULT_MAP_LAYER_STYLE, ...(layerStyle || {}) };
  const typeOptions = dynamicTypeOptionsByCategory[selectedCategory] || [];

  const validateOtherInputs = () => {
    if (isGeneric) return true;
    if (!isSlumCategory(attributes) && typeOtherMode && !String(attributes?.Type ?? '').trim()) {
      alert('Please write a custom Type value for "Other".');
      return false;
    }
    if (selectedCategory === 'Health Facilities' && ownershipOtherMode && !String(attributes?.Ownership ?? '').trim()) {
      alert('Please write a custom Ownership value for "Other".');
      return false;
    }
    return true;
  };

  const validateRequiredAttributes = () => {
    if (isGeneric) {
      // Generic features don't require CCC landmark fields. Check non-empty or basic validity only.
      return true;
    }
    const ordered = getOrderedAttributes(attributes, feature.type, false);
    const missing: string[] = [];
    const invalidPositiveIntegers: string[] = [];

    for (const [key, value] of ordered) {
      if (READ_ONLY_ATTRIBUTES.has(key)) continue;
      if (key.startsWith('__') || key.startsWith('_')) continue;
      if (key === 'Ownership' && selectedCategory !== 'Health Facilities') continue;
      if (key === 'Type' && isSlumCategory(attributes)) continue;
      if (!String(value ?? '').trim()) missing.push(key);
      if (POSITIVE_INTEGER_ONLY_FIELDS.has(key) && String(value ?? '').trim() && !isPositiveIntegerString(value)) {
        invalidPositiveIntegers.push(key);
      }
    }

    if (missing.length > 0) {
      alert(`Please fill all required attribute fields: ${missing.join(', ')}`);
      return false;
    }
    if (invalidPositiveIntegers.length > 0) {
      alert(`These fields must be valid integers greater than 0: ${invalidPositiveIntegers.join(', ')}`);
      return false;
    }
    return true;
  };

  const handleStatusClick = (s: FeatureStatus) => {
    if (!isAdmin && s === 'rejected') return;
    if (!isAdmin && s === 'verified') {
      if (
        !window.confirm(
          'Have you checked that all attribute information is correct?\n\nSelecting Verified confirms the data is accurate.'
        )
      ) {
        return;
      }
    }
    setStatus(s);
  };

  const handleSave = async () => {
    if (!user) return;
    if (!isAdmin && !isNewFeature) {
      if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lng)) {
        requestLocation();
        alert('Current GPS location is required to edit this feature. Enable location and try again.');
        return;
      }
      if (!Number.isFinite(location.accuracy) || location.accuracy > 50) {
        requestLocation();
        alert(`GPS accuracy must be 50 m or better before editing. Current accuracy: ${Math.round(location.accuracy)} m.`);
        return;
      }
      const distance = distanceToGeometryMeters(location.lng, location.lat, feature.geometry);
      if (distance > 50) {
        alert(`You must be within 50 m of the selected feature to save attribute edits. Current distance: ${Math.round(distance)} m.`);
        return;
      }
    }
    // Admin-only: allow downgrading a record back to `pending` without enforcing attribute completeness.
    // Enumerators (and any verified action) must still pass validation.
    const isAdminDowngradeToPending =
      isAdmin && !isNewFeature && status === 'pending' && feature.status === 'verified' && !isDirty;
    if (!isAdminDowngradeToPending) {
      if (!validateOtherInputs()) return;
      if (!validateRequiredAttributes()) return;
    }
    setIsSaving(true);
    try {
      const nextStatus: FeatureStatus = isNewFeature
        ? (feature.type === 'point' && isLandmarkPointFormComplete({ ...feature, attributes }) ? 'verified' : 'pending')
        : status;
      const verificationJustApplied =
        !isNewFeature && nextStatus === 'verified' && feature.status !== 'verified';
      const shouldStampChangeMeta = !isNewFeature && (isDirty || verificationJustApplied);
      const baseAttrs = shouldStampChangeMeta
        ? {
            ...attributes,
            ChangeBy: user.email || '',
            ChangeAt: formatChangeAtReadable(new Date())
          }
        : { ...attributes };
      const nextTaskWard =
        feature.attributes?.[TASK_WARD_ATTR] != null && !isTrivialWardValue(feature.attributes[TASK_WARD_ATTR])
          ? feature.attributes[TASK_WARD_ATTR]
          : taskWardFreeze !== '' && taskWardFreeze !== undefined && taskWardFreeze !== null
            ? taskWardFreeze
            : landmarkWardFromProperties(baseAttrs);
      const attributesToSave = isNewFeature
        ? withBaselineTaskWard(baseAttrs)
        : {
            ...baseAttrs,
            ...(!isTrivialWardValue(nextTaskWard) ? { [TASK_WARD_ATTR]: nextTaskWard } : {})
          };
      if (isNewFeature) {
        if (!onCreateFeature) {
          throw new Error('Create feature handler is missing.');
        }
        await onCreateFeature({ attributes: attributesToSave, status: nextStatus });
      } else {
        const sharedPayload = {
          attributes: attributesToSave,
          status: nextStatus,
          updatedAt: new Date().toISOString(),
          ...(verificationJustApplied && {
            verifiedAt: new Date().toISOString(),
            verifiedBy: user.email || ''
          }),
          ...(location && {
            collectorLocation: {
              lat: location.lat,
              lng: location.lng,
              accuracy: location.accuracy
            }
          })
        };
        await updateFeature(
          feature.id,
          isAdmin
            ? {
                ...feature,
                ...sharedPayload,
                adminRM: appendAdminRm(feature.adminRM, 'Attribute / QC update (admin profile)', user.email || '')
              }
            : {
                ...feature,
                ...sharedPayload,
                ...stampsForUpdatedBy(user, userProfile)
              }
        );
      }
      onPersistSuccess?.();
      setIsSaving(false);
      onClose();
    } catch (error) {
      console.error('Save feature failed:', error);
      alert(error instanceof Error ? error.message : 'Failed to save feature changes');
      setIsSaving(false);
    }
  };

  const handleReject = async () => {
    if (!isAdmin) {
      if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lng) || !Number.isFinite(location.accuracy) || location.accuracy > 50) {
        requestLocation();
        alert('A current GPS location with accuracy of 50 m or better is required to reject this feature.');
        return;
      }
      const distance = distanceToGeometryMeters(location.lng, location.lat, feature.geometry);
      if (distance > 50) {
        alert(`You must be within 50 m of the selected feature to reject it. Current distance: ${Math.round(distance)} m.`);
        return;
      }
    }
    if (!window.confirm('Are you sure you want to reject this feature?')) return;
    try {
      if (!user) return;
      const remarks = rejectionRemarks.trim();
      if (!remarks) {
        alert('Rejection remarks are required.');
        return;
      }

      // Admin and enumerator both reject with mandatory remarks.
      await updateFeature(feature.id, {
        ...feature,
        remarks,
        status: 'rejected',
        ...(isAdmin
          ? {
              adminRM: appendAdminRm(feature.adminRM, 'Rejected (admin profile)', user.email || '')
            }
          : stampsForUpdatedBy(user, userProfile)),
        updatedAt: new Date().toISOString(),
        ...(feature.status === 'verified'
          ? { verifiedAt: null, verifiedBy: null }
          : {})
      });
      onPersistSuccess?.();
      onClose();
    } catch (error) {
      console.error('Reject feature failed:', error);
      alert(error instanceof Error ? error.message : 'Failed to reject feature');
    }
  };

  const canDeleteFeature = isAdmin || feature.type === 'point';

  return (
    <div className="flex flex-col h-full bg-white shadow-2xl border-l border-gray-200 w-full md:w-96">
      <div className="border-b border-gray-100 flex items-center justify-between bg-gray-50/50 pt-[calc(env(safe-area-inset-top,0px)+1rem)] px-4 pb-4">
        <h2 className="font-semibold text-gray-800 flex items-center gap-2">
          {feature.type === 'point' ? 'Landmark' : feature.type === 'line' ? 'Road' : 'Slum Boundary'}
          <span className="text-xs font-normal text-gray-400">#{feature.id.slice(0, 8)}</span>
        </h2>
        <button onClick={onClose} className="p-1 hover:bg-gray-200 rounded-full transition-colors">
          <X size={20} className="text-gray-500" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-6">
        {/* Assigned Boundary Warning Banner */}
        {assignedBoundaryWarning && (
          <div className="bg-amber-50 border border-amber-300 text-amber-900 p-3 rounded-lg flex items-start gap-2 shadow-sm">
            <AlertCircle size={18} className="text-amber-600 shrink-0 mt-0.5" />
            <div className="text-xs">
              <p className="font-semibold text-amber-950">Boundary Warning</p>
              <p className="mt-0.5 text-amber-800 leading-relaxed">{assignedBoundaryWarning}</p>
            </div>
          </div>
        )}

        {/* Verification Alert */}
        {isAdmin && feature.collectorLocation && (
          <div className="bg-blue-50 border border-blue-100 p-3 rounded-lg flex items-start gap-2 mb-4">
            <MapPin size={18} className="text-blue-500 mt-0.5" />
            <div>
              <p className="text-sm font-medium text-blue-800">Verification Info</p>
              <p className="text-xs text-blue-600">
                Collector was at ({feature.collectorLocation.lat.toFixed(4)}, {feature.collectorLocation.lng.toFixed(4)}) 
                when this feature was last updated.
              </p>
            </div>
          </div>
        )}

        {/* Status — auto-switches to Verified when attributes below are edited (existing features). */}
        <section>
          <label className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-2 block">Status</label>
          {!isNewFeature && (
            <p className="text-[11px] text-gray-500 mb-2 leading-snug">
              Attribute edits default to <span className="font-semibold text-green-700">Verified</span>. You can choose Pending or Rejected before saving.
            </p>
          )}
          <div className="grid grid-cols-3 gap-2">
            {(['pending', 'verified', 'rejected'] as FeatureStatus[]).map((s) => (
              <button
                key={s}
                type="button"
                disabled={!isAdmin && s === 'rejected'}
                title={
                  !isAdmin && s === 'rejected'
                    ? 'Use Reject below with remarks'
                    : s === 'verified'
                      ? 'Mark as verified after confirming attributes'
                      : undefined
                }
                onClick={() => handleStatusClick(s)}
                className={`text-xs py-2 px-1 rounded-md border capitalize transition-all flex flex-col items-center gap-1 ${
                  status === s 
                    ? s === 'verified' ? 'bg-green-100 border-green-500 text-green-700' :
                      s === 'rejected' ? 'bg-red-100 border-red-500 text-red-700' :
                      'bg-amber-100 border-amber-500 text-amber-700'
                    : 'bg-white border-gray-200 text-gray-500 hover:border-gray-300'
                }`}
              >
                {s === 'verified' ? <CheckCircle size={14} /> : s === 'rejected' ? <AlertCircle size={14} /> : <Clock size={14} />}
                {s}
              </button>
            ))}
          </div>
        </section>

        {/* Attributes Section */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <label className="text-xs font-bold text-gray-400 uppercase tracking-wider block">Attributes</label>
            {isGeneric && (
              <button
                type="button"
                onClick={() => setShowAddAttr((prev) => !prev)}
                className="text-[12px] font-semibold text-blue-600 hover:text-blue-700 flex items-center gap-1"
              >
                <Plus size={12} /> Add Field
              </button>
            )}
          </div>

          {layerStyle && <div className="mb-3 flex items-center gap-2 rounded-lg border border-gray-100 bg-gray-50 px-2.5 py-2">
            <span className="h-5 w-5 shrink-0 rounded border" style={{ backgroundColor: normalizeEditorHex(editorStyle.fillColor, DEFAULT_MAP_LAYER_STYLE.fillColor), borderColor: normalizeEditorHex(editorStyle.boundaryColor, DEFAULT_MAP_LAYER_STYLE.boundaryColor), opacity: editorStyle.opacity }} />
            <span className="text-[11px] text-gray-600">Layer symbology</span>
            <span className="ml-auto flex items-center gap-1 text-[11px] text-gray-500"><i className="h-2.5 w-2.5 rounded-full border" style={{ backgroundColor: normalizeEditorHex(editorStyle.labelColor, DEFAULT_MAP_LAYER_STYLE.labelColor) }} />Label <i className="ml-1 h-2.5 w-2.5 rounded-full border" style={{ backgroundColor: normalizeEditorHex(editorStyle.haloColor, DEFAULT_MAP_LAYER_STYLE.haloColor) }} />Halo</span>
          </div>}

          {showAddAttr && (
            <div className="mb-3 p-2 bg-blue-50/70 border border-blue-100 rounded-lg flex items-center gap-2">
              <input
                type="text"
                placeholder="Field name (e.g. status, condition)"
                value={newAttrKey}
                onChange={(e) => setNewAttrKey(e.target.value)}
                className="flex-1 px-2.5 py-1.5 text-xs border border-gray-200 rounded bg-white outline-none focus:ring-1 focus:ring-blue-500"
              />
              <button
                type="button"
                disabled={!newAttrKey.trim()}
                onClick={() => {
                  const k = newAttrKey.trim();
                  if (!k) return;
                  if (attributes[k] !== undefined) {
                    alert('Field already exists.');
                    return;
                  }
                  setAttributeValue(k, '');
                  setNewAttrKey('');
                  setShowAddAttr(false);
                }}
                className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium rounded disabled:opacity-40"
              >
                Add
              </button>
            </div>
          )}

          <div className="space-y-3">
            {getOrderedAttributes(attributes, feature.type, isGeneric, layerStyle).map(([key, value]) => {
              const isReadOnly = READ_ONLY_ATTRIBUTES.has(key);
              const stringValue = String(value ?? '');
              const displayLabel = layerStyle?.popupFieldLabels?.[key]?.trim() || key;

              if (!isGeneric && key === 'Category') {
                return (
                  <div key={key} className="flex gap-2 items-start">
                    <div className="flex-1 space-y-2">
                      <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5">
                        {key} <span className="text-red-500">*</span>
                      </p>
                      <select
                        value={stringValue}
                        onChange={(e) => {
                          const next = e.target.value;
                          setTypeOtherMode(false);
                          setOwnershipOtherMode(false);
                          setCustomType('');
                          setCustomOwnership('');
                          setAttributeValue('Category', next);
                          setAttributeValue('Type', '');
                          setAttributeValue('Ownership', '');
                        }}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                      >
                        <option value="">Select Category</option>
                        {mergedCategoryOptions.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              }

              if (!isGeneric && key === 'Type') {
                if (isSlumCategory(attributes)) return null;
                const isOther = stringValue && !typeOptions.includes(stringValue);
                return (
                  <div key={key} className="flex gap-2 items-start">
                    <div className="flex-1 space-y-2">
                      <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5">
                        {key} <span className="text-red-500">*</span>
                      </p>
                      <select
                        value={typeOtherMode || isOther ? 'Other' : stringValue}
                        onChange={(e) => {
                          const next = e.target.value;
                          if (next === 'Other') {
                            setTypeOtherMode(true);
                            const nextCustom = stringValue && !typeOptions.includes(stringValue) ? stringValue : '';
                            setCustomType(nextCustom);
                            setAttributeValue('Type', nextCustom);
                            return;
                          }
                          setTypeOtherMode(false);
                          setCustomType('');
                          setAttributeValue('Type', next);
                        }}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                      >
                        <option value="">{typeOptions.length > 0 ? 'Select Type' : 'Select Category first'}</option>
                        {typeOptions.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                        <option value="Other">Other</option>
                      </select>
                      {(typeOtherMode || isOther || customType) && (
                        <input
                          type="text"
                          value={stringValue}
                          onChange={(e) => {
                            setCustomType(e.target.value);
                            setAttributeValue('Type', e.target.value);
                          }}
                          placeholder="Write custom type"
                          className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                        />
                      )}
                    </div>
                  </div>
                );
              }

              if (!isGeneric && key === 'Ownership') {
                if (selectedCategory !== 'Health Facilities') return null;
                const isOther = stringValue && !dynamicOwnershipOptions.includes(stringValue);
                return (
                  <div key={key} className="flex gap-2 items-start">
                    <div className="flex-1 space-y-2">
                      <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5">
                        {key} <span className="text-red-500">*</span>
                      </p>
                      <select
                        value={ownershipOtherMode || isOther ? 'Other' : stringValue}
                        onChange={(e) => {
                          const next = e.target.value;
                          if (next === 'Other') {
                            setOwnershipOtherMode(true);
                            const nextCustom = stringValue && !dynamicOwnershipOptions.includes(stringValue) ? stringValue : '';
                            setCustomOwnership(nextCustom);
                            setAttributeValue('Ownership', nextCustom);
                            return;
                          }
                          setOwnershipOtherMode(false);
                          setCustomOwnership('');
                          setAttributeValue('Ownership', next);
                        }}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                      >
                        <option value="">Select Ownership</option>
                        {dynamicOwnershipOptions.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                        <option value="Other">Other</option>
                      </select>
                      {(ownershipOtherMode || isOther || customOwnership) && (
                        <input
                          type="text"
                          value={stringValue}
                          onChange={(e) => {
                            setCustomOwnership(e.target.value);
                            setAttributeValue('Ownership', e.target.value);
                          }}
                          placeholder="Write custom ownership"
                          className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                        />
                      )}
                    </div>
                  </div>
                );
              }

              if (!isGeneric && key === 'Ward_Name') {
                return (
                  <div key={key} className="flex gap-2 items-start">
                    <div className="flex-1 space-y-2">
                      <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5">
                        {key} <span className="text-red-500">*</span>
                      </p>
                      <select
                        value={stringValue}
                        onChange={(e) => setAttributeValue('Ward_Name', e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                      >
                        <option value="">Select Ward</option>
                        {mergedWardOptions.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              }

              if (key === 'Avg_Strc_T') {
                if (!isSlumCategory(attributes)) return null;
                return (
                  <div key={key} className="flex gap-2 items-start">
                    <div className="flex-1 space-y-2">
                      <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5">
                        {key} <span className="text-red-500">*</span>
                      </p>
                      <select
                        value={stringValue}
                        onChange={(e) => setAttributeValue(key, e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                      >
                        <option value="">Select Avg_Strc_T</option>
                        {SLUM_STRUCTURE_TYPE_OPTIONS.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              }

              if (key === 'Avg_Sc_eco') {
                if (!isSlumCategory(attributes)) return null;
                return (
                  <div key={key} className="flex gap-2 items-start">
                    <div className="flex-1 space-y-2">
                      <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5">
                        {key} <span className="text-red-500">*</span>
                      </p>
                      <select
                        value={stringValue}
                        onChange={(e) => setAttributeValue(key, e.target.value)}
                        className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all"
                      >
                        <option value="">Select Avg_Sc_eco</option>
                        {SLUM_SOCIO_ECONOMIC_OPTIONS.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              }

              return (
                <div key={key} className="flex gap-2 items-center">
                  <div className="flex-1">
                    <p className="text-[11px] text-gray-400 font-medium ml-1 mb-0.5 flex items-center gap-1">
                      {displayLabel}
                      {!isReadOnly && !isGeneric && !(key === 'Ownership' && selectedCategory !== 'Health Facilities') && (
                        <span className="text-red-500">*</span>
                      )}
                      {isReadOnly && <span className="text-gray-300 text-[11px]">🔒</span>}
                    </p>
                    <input
                      type="text"
                      inputMode={POSITIVE_INTEGER_ONLY_FIELDS.has(key) ? 'numeric' : undefined}
                      pattern={POSITIVE_INTEGER_ONLY_FIELDS.has(key) ? '[1-9][0-9]*' : undefined}
                      value={stringValue}
                      onKeyDown={(e) => {
                        if (!POSITIVE_INTEGER_ONLY_FIELDS.has(key)) return;
                        if (['-', '+', '.', ',', 'e', 'E'].includes(e.key)) {
                          e.preventDefault();
                        }
                      }}
                      onChange={(e) => {
                        setAttributeValue(key, e.target.value);
                      }}
                      disabled={isReadOnly}
                      className={`w-full px-3 py-2 text-sm border rounded-lg outline-none transition-all ${
                        isReadOnly
                          ? 'bg-gray-100 border-gray-200 text-gray-500 cursor-not-allowed'
                          : 'border-gray-200 focus:ring-2 focus:ring-blue-500 focus:border-blue-500'
                      }`}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-amber-600 mt-2">
            🔒 = Read-only field. You can edit other values only.
          </p>
        </section>

        <section className="pt-4 text-[11px] text-gray-400 space-y-1">
          <div className="flex items-center gap-1">
            <User size={10} /> 
            <span>Last updated by: {feature.updatedBy || 'System'}</span>
          </div>
          <div className="flex items-center gap-1">
            <Clock size={10} />
            <span>Updated at: {feature.updatedAt ? new Date(feature.updatedAt).toLocaleString() : 'N/A'}</span>
          </div>
        </section>
      </div>

      {onFillQuestionnaire && !isNewFeature && (
        <div className="px-4 py-2.5 bg-indigo-50 border-t border-indigo-100 flex items-center justify-between">
          <div className="flex items-center gap-2 text-indigo-900">
            <FileText size={16} className="text-indigo-600" />
            <span className="text-xs font-semibold">Questionnaire Survey</span>
          </div>
          <button
            type="button"
            onClick={() => onFillQuestionnaire(feature)}
            className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg shadow-sm transition-all flex items-center gap-1.5"
          >
            <FileText size={13} />
            Fill Survey
          </button>
        </div>
      )}

      <div className="p-4 border-t border-gray-100 bg-gray-50 flex gap-2">
        {!isAdmin && canDeleteFeature && (
          <div className="flex-1">
            <label className="text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1 block">
              Rejection Remarks (Required)
            </label>
            <input
              type="text"
              value={rejectionRemarks}
              onChange={(e) => setRejectionRemarks(e.target.value)}
              placeholder="Reason for rejecting this feature"
              className="w-full px-3 py-2 text-xs border border-gray-200 rounded-lg focus:ring-2 focus:ring-red-400 focus:border-red-400 outline-none"
            />
          </div>
        )}
        {isAdmin && canDeleteFeature && (
          <div className="flex-1">
            <label className="text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-1 block">
              Rejection Remarks (Required)
            </label>
            <input
              type="text"
              value={rejectionRemarks}
              onChange={(e) => setRejectionRemarks(e.target.value)}
              placeholder="Reason for rejecting this feature"
              className="w-full px-3 py-2 text-xs border border-gray-200 rounded-lg focus:ring-2 focus:ring-red-400 focus:border-red-400 outline-none"
            />
          </div>
        )}
        <button
          onClick={handleReject}
          disabled={!canDeleteFeature || !rejectionRemarks.trim()}
          className="px-3 py-2.5 text-red-600 font-medium hover:bg-red-50 rounded-xl transition-colors border border-red-100 disabled:opacity-30 disabled:hover:bg-transparent"
          title={canDeleteFeature ? "Reject Feature" : "Only admins can reject non-point features"}
        >
          Reject
        </button>
        <button
          onClick={handleSave}
          disabled={isSaving}
          className="flex-1 bg-blue-600 text-white font-medium py-2.5 rounded-xl flex items-center justify-center gap-2 hover:bg-blue-700 disabled:opacity-50 transition-all shadow-lg shadow-blue-200"
        >
          {isSaving ? (isNewFeature ? 'Saving...' : 'Updating...') : <><Save size={20} /> {isNewFeature ? 'Save' : 'Update'}</>}
        </button>
      </div>
    </div>
  );
};

/**
 * ProjectPicker — admin's first screen after sign-in.
 *
 * Lists existing projects, lets the admin open one (which becomes the scope
 * for everything below — geospatial features, questionnaires, user task
 * assignments), and supports create / edit / archive. The picker also seeds
 * the canonical default project the first time it's opened, so an admin
 * never lands on an empty screen.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Folder,
  ChevronRight,
  MapPin,
  ClipboardList,
  AlertCircle,
  RefreshCw,
  Search,
  Loader2,
  Info,
  LogOut,
  User,
  Trash2,
  Database
} from 'lucide-react';
import { Project } from '../types';
import { AppFooter } from './AppFooter';
import {
  countAllQuestionnairesByProject,
  deactivateProjectForGeosurvey,
  deleteProjectDatabase,
  listProjects,
  searchMisProjects,
  updateProjectSegments,
  activateProjectForGeosurvey
} from '../lib/projects';
import { useAuth } from './AuthProvider';
import { zoneLayersApi } from '../lib/zoneLayersApi';
import { ASSIGNED_ZONE_BUFFER_METERS } from '../lib/pointInPolygon';

interface ProjectPickerProps {
  currentUserUid: string;
  currentUserName?: string;
  isAdmin?: boolean;
  onOpen: (project: Project) => void;
  onSignOut?: () => void;
  onOpenProfile?: () => void;
}

export const ProjectPicker: React.FC<ProjectPickerProps> = ({
  currentUserName,
  isAdmin: isAdminProp,
  onOpen,
  onSignOut,
  onOpenProfile
}) => {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(''); // "Add project" dialog search
  const [filter, setFilter] = useState(''); // filters the projects already added
  const [showAdd, setShowAdd] = useState(false);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [allMisProjects, setAllMisProjects] = useState<Project[] | null>(null);
  const [misLoading, setMisLoading] = useState(false);
  const [misError, setMisError] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const misLoadInflight = useRef<Promise<Project[]> | null>(null);

  /** Fast path: only GeoSurvey-activated projects (+ questionnaire counts). */
  const refresh = async () => {
    try {
      setLoading(true);
      setError(null);
      const [list, countMap] = await Promise.all([
        listProjects(),
        countAllQuestionnairesByProject().catch(() => ({} as Record<string, number>))
      ]);
      setProjects(list);
      setCounts(countMap);
    } catch (e) {
      console.error('Failed to load projects:', e);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  /** Lazy MIS catalog — fetched once, on first search (or Refresh while searching). */
  const ensureMisProjects = async (): Promise<Project[]> => {
    if (allMisProjects) return allMisProjects;
    if (misLoadInflight.current) return misLoadInflight.current;
    setMisLoading(true);
    setMisError(null);
    const task = searchMisProjects()
      .then((list) => {
        setAllMisProjects(list);
        return list;
      })
      .catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        setMisError(msg);
        throw e;
      })
      .finally(() => {
        misLoadInflight.current = null;
        setMisLoading(false);
      });
    misLoadInflight.current = task;
    return task;
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load the full MIS list only after the admin starts typing a search.
  useEffect(() => {
    const q = search.trim();
    if (!q) return;
    if (allMisProjects || misLoading || misLoadInflight.current) return;
    const timer = window.setTimeout(() => {
      void ensureMisProjects().catch(() => {
        /* misError already set */
      });
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, allMisProjects, misLoading]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return projects.filter((p) =>
      q ? `${p.name} ${p.code} ${p.description || ''}`.toLowerCase().includes(q) : true
    );
  }, [projects, filter]);

  const searchResults = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q || !allMisProjects) return [] as Project[];
    return allMisProjects
      .filter((p) => `${p.name} ${p.code} ${p.description || ''}`.toLowerCase().includes(q))
      .slice(0, 12);
  }, [allMisProjects, search]);

  const handleToggleActive = async (project: Project, active: boolean) => {
    try {
      setActivatingId(project.id);
      setError(null);
      if (active) {
        await deactivateProjectForGeosurvey(project.id);
        setProjects((prev) => prev.filter((item) => item.id !== project.id));
      } else {
        const saved = await activateProjectForGeosurvey(project);
        setProjects((prev) => {
          const rest = prev.filter((item) => item.id !== saved.id);
          return [...rest, saved].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        });
        setSearch('');
        setShowAdd(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActivatingId(null);
    }
  };

  const { userProfile } = useAuth();
  // Only true admins add projects or delete data.
  const isAdmin = userProfile?.role === 'admin' && isAdminProp !== false;

  const [projectToPurge, setProjectToPurge] = useState<Project | null>(null);
  const [purgeConfirmText, setPurgeConfirmText] = useState('');
  const [purging, setPurging] = useState(false);
  const [purgeNotice, setPurgeNotice] = useState<string | null>(null);

  const handleDeleteDatabase = async () => {
    if (!projectToPurge) return;
    try {
      setPurging(true);
      setError(null);
      const res = await deleteProjectDatabase(projectToPurge.id);
      setProjects((prev) => prev.filter((item) => item.id !== projectToPurge.id));
      setPurgeNotice(
        `Database for project "${projectToPurge.name}" was deleted. Purged ${res.result.deletedResponses} response(s), ${res.result.deletedQuestionnaires} questionnaire(s), ${res.result.deletedZonePolygons} polygon(s).`
      );
      setProjectToPurge(null);
      setPurgeConfirmText('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPurging(false);
    }
  };

  const showSearchDropdown = search.trim().length > 0;

  return (
    <div className="min-h-[100dvh] bg-gradient-to-br from-slate-50 to-blue-50/40 flex flex-col">
      <header className="bg-white/80 backdrop-blur border-b border-slate-200 px-6 pt-[calc(env(safe-area-inset-top,0px)+1rem)] pb-4">
        <div className="max-w-6xl mx-auto flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-bold text-slate-800 flex items-center gap-2">
                <img
                  src="/eqms-logo.png"
                  alt="EQMS"
                  className="h-7 sm:h-8 w-auto select-none"
                  draggable={false}
                />
                <span>Geosurvey</span>
              </h1>
              <p className="text-[12px] sm:text-xs text-slate-500 truncate">
                {isAdmin ? 'Admin' : 'Project team'} · {currentUserName || 'Signed in'} · Select a project to continue
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {onOpenProfile && (
              <button
                onClick={onOpenProfile}
                className="text-xs font-semibold px-3 py-2 rounded-lg text-slate-600 hover:bg-slate-100 hover:text-blue-600 inline-flex items-center gap-1.5 transition-colors"
                title="My Profile"
              >
                <User size={14} /> <span className="hidden sm:inline">My Profile</span>
              </button>
            )}
            <button
              onClick={() => {
                void refresh();
                // Drop cached MIS catalog so next search re-fetches.
                setAllMisProjects(null);
                setMisError(null);
              }}
              className="text-xs font-semibold px-3 py-2 rounded-lg text-slate-600 hover:bg-slate-100 inline-flex items-center gap-1"
              title="Reload projects"
            >
              <RefreshCw size={14} /> <span className="hidden sm:inline">Refresh</span>
            </button>
            {onSignOut && (
              <button
                onClick={onSignOut}
                className="text-xs font-semibold px-3 py-2 rounded-lg text-slate-600 hover:bg-slate-100 hover:text-red-600 inline-flex items-center gap-1 transition-colors"
                title="Sign out"
              >
                <LogOut size={14} /> <span className="hidden sm:inline">Sign out</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-10">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl sm:text-2xl font-bold text-slate-800">
            Projects
            {!loading && <span className="ml-2 text-sm font-semibold text-slate-400">{projects.length}</span>}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            {projects.length > 6 && (
              <input
                type="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Search projects…"
                aria-label="Search projects"
                className="w-56 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-blue-400"
              />
            )}
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => setShowAdd(true)}
                  className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700"
                >
                  + Add project
                </button>
              </>
            )}
          </div>
        </div>

        {isAdmin && showAdd && (
          <Dialog title="Add project" onClose={() => { setShowAdd(false); setSearch(''); }}>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Type a project name or code…"
                className="w-full rounded-lg border border-slate-200 py-2.5 pl-9 pr-3 text-sm outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
              />
            </div>
            {showSearchDropdown && (
              <div className="mt-3 max-h-[50dvh] overflow-y-auto rounded-xl border border-slate-200">
                {misLoading && (
                  <div className="px-4 py-3 text-xs text-slate-500 inline-flex items-center gap-2">
                    <Loader2 size={14} className="animate-spin" />
                    Loading MIS projects…
                  </div>
                )}
                {!misLoading && misError && (
                  <div className="px-4 py-3 text-xs text-red-600 flex items-start justify-between gap-2">
                    <span>Could not load MIS projects: {misError}</span>
                    <button
                      type="button"
                      className="shrink-0 font-semibold text-red-700 hover:underline"
                      onClick={() => {
                        setAllMisProjects(null);
                        void ensureMisProjects().catch(() => undefined);
                      }}
                    >
                      Retry
                    </button>
                  </div>
                )}
                {!misLoading && !misError && searchResults.length === 0 && (
                  <div className="px-4 py-3 text-xs text-slate-500">
                    No MIS projects match “{search.trim()}”.
                  </div>
                )}
                {searchResults.map((p) => {
                  const active = projects.some((item) => item.id === p.id);
                  return (
                    <div
                      key={p.id}
                      className="px-4 py-3 border-b last:border-b-0 border-slate-100"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-slate-400 uppercase tracking-wide">
                              {p.code || '—'}
                            </div>
                            <div className="text-sm font-semibold text-slate-800 truncate">{p.name}</div>
                            <div className="text-xs text-slate-500 truncate">{p.description || 'PM: —'}</div>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={activatingId === p.id}
                          onClick={() => void handleToggleActive(p, active)}
                          className={`shrink-0 self-center rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                            active ? 'border border-slate-200 text-slate-600 hover:bg-slate-100' : 'bg-blue-600 text-white hover:bg-blue-700'
                          }`}
                        >
                          {activatingId === p.id ? 'Saving…' : active ? 'Remove' : 'Add'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Dialog>
        )}

        {purgeNotice && (
          <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg px-4 py-3 mb-4 flex items-start justify-between gap-2 text-sm">
            <div className="flex items-center gap-2">
              <Database size={16} className="shrink-0 text-emerald-600" />
              <span>{purgeNotice}</span>
            </div>
            <button
              onClick={() => setPurgeNotice(null)}
              className="text-xs font-semibold text-emerald-700 hover:text-emerald-900"
            >
              Dismiss
            </button>
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg px-4 py-3 mb-4 flex items-start gap-2 text-sm">
            <AlertCircle size={16} className="shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="font-semibold">Could not load projects.</p>
              <p className="text-xs">{error}</p>
            </div>
            <button
              onClick={() => void refresh()}
              className="text-xs font-bold bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 rounded"
            >
              Retry
            </button>
          </div>
        )}

        {loading ? (
          <div className="flex items-center justify-center text-slate-500 py-16">
            <Loader2 size={20} className="animate-spin mr-2" /> Loading GeoSurvey projects…
          </div>
        ) : filtered.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
            <Folder size={32} className="mx-auto mb-3 text-slate-300" />
            <p className="text-sm font-semibold text-slate-700">
              No projects yet.
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {isAdmin ? 'Use “+ Add project” to pick one from MIS.' : 'Ask an administrator to give you access to a project.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {filtered.map((p) => (
              <ProjectCard
                key={p.id}
                project={p}
                isAdmin={isAdmin}
                questionnaireCount={counts[p.id] ?? 0}
                busy={activatingId === p.id || (purging && projectToPurge?.id === p.id)}
                onOpen={() => onOpen(p)}
                onPurgeDatabase={() => {
                  setProjectToPurge(p);
                  setPurgeConfirmText('');
                }}
                onSegmentsChange={async (segments) => {
                  try {
                    setActivatingId(p.id);
                    setError(null);
                    const saved = await updateProjectSegments(p.id, segments);
                    setProjects((prev) =>
                      prev.map((item) => (item.id === saved.id ? saved : item))
                    );
                    // Keep zone-layer geofence in sync with boundary settings.
                    if (segments.boundaryAppliesTo || typeof segments.questionnaireGeofence === 'boolean') {
                      try {
                        const { items: layers } = await zoneLayersApi.listLayers(p.id);
                        const layer = layers[0];
                        if (layer) {
                          const ba = segments.boundaryAppliesTo || saved.segments?.boundaryAppliesTo;
                          const strict = ba === 'both' || ba === 'questionnaire';
                          await zoneLayersApi.updateLayer(layer.id, { strictGeofence: strict });
                        }
                      } catch (syncErr) {
                        console.warn('Could not sync zone-layer geofence', syncErr);
                      }
                    }
                  } catch (e) {
                    setError(e instanceof Error ? e.message : String(e));
                  } finally {
                    setActivatingId(null);
                  }
                }}
              />
            ))}
          </div>
        )}
      </main>

      {/* Admin confirmation modal to purge project survey database from server */}
      {projectToPurge && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in duration-200">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-red-100">
            <div className="bg-gradient-to-r from-red-600 to-rose-700 px-6 py-4 text-white flex items-center gap-3">
              <div className="p-2 bg-white/10 rounded-xl">
                <Trash2 size={22} className="text-white" />
              </div>
              <div>
                <h3 className="text-base font-bold">Delete Survey Database</h3>
                <p className="text-xs text-red-100">Project-based server data purge</p>
              </div>
            </div>

            <div className="p-6 space-y-4">
              <div className="bg-red-50 border border-red-200 rounded-xl p-3.5 text-xs text-red-800 space-y-2">
                <p className="font-bold flex items-center gap-1.5 text-red-900">
                  <AlertCircle size={15} /> Warning: Irreversible Action
                </p>
                <p>
                  This will permanently delete all survey data stored on the server for project{' '}
                  <span className="font-bold underline">{projectToPurge.name}</span> (Code: {projectToPurge.code}):
                </p>
                <ul className="list-disc pl-4 space-y-1 text-red-700">
                  <li>All submitted questionnaire responses and survey records</li>
                  <li>All questionnaires and questions created under this project</li>
                  <li>All uploaded zone layers, SHP polygon boundaries and geofences</li>
                  <li>All user enumerator task assignments for this project</li>
                </ul>
              </div>

              <div className="space-y-2">
                <label className="text-xs font-semibold text-slate-700 block">
                  To confirm, type <span className="font-mono font-bold text-red-600 bg-red-50 px-1.5 py-0.5 rounded border border-red-200">DELETE</span> below:
                </label>
                <input
                  type="text"
                  value={purgeConfirmText}
                  onChange={(e) => setPurgeConfirmText(e.target.value)}
                  placeholder="Type DELETE to confirm"
                  disabled={purging}
                  className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-red-500 focus:border-red-500 outline-none uppercase font-mono tracking-wider"
                  autoFocus
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    if (!purging) {
                      setProjectToPurge(null);
                      setPurgeConfirmText('');
                    }
                  }}
                  disabled={purging}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-lg transition"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteDatabase()}
                  disabled={purgeConfirmText.trim() !== 'DELETE' || purging}
                  className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg shadow-sm flex items-center gap-1.5 transition"
                >
                  {purging ? (
                    <>
                      <Loader2 size={14} className="animate-spin" /> Purging from Server…
                    </>
                  ) : (
                    <>
                      <Trash2 size={14} /> Permanently Delete
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <AppFooter className="border-t border-slate-200 bg-white/70 backdrop-blur" />
    </div>
  );
};

const Dialog: React.FC<{
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, subtitle, onClose, children }) => (
  <div className="fixed inset-0 z-40 flex items-start justify-center bg-black/40 p-4 pt-[12dvh]" onClick={onClose}>
    <div
      role="dialog"
      aria-label={title}
      className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-bold text-slate-800">{title}</h3>
          {subtitle && <p className="mt-0.5 text-xs text-slate-500 line-clamp-2">{subtitle}</p>}
        </div>
        <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100">
          Close
        </button>
      </div>
      {children}
    </div>
  </div>
);

// ---------------------------------------------------------------------------
// Project card
// ---------------------------------------------------------------------------

const ProjectCard: React.FC<{
  project: Project;
  questionnaireCount: number;
  busy?: boolean;
  isAdmin?: boolean;
  onOpen: () => void;
  onPurgeDatabase?: () => void;
  onSegmentsChange: (segments: {
    geospatial?: boolean;
    questionnaire?: boolean;
    questionnaireGeofence?: boolean;
    boundaryAppliesTo?: 'geospatial' | 'questionnaire' | 'both';
  }) => void | Promise<void>;
}> = ({
  project,
  questionnaireCount,
  busy,
  isAdmin,
  onOpen,
  onPurgeDatabase,
  onSegmentsChange
}) => {
  const isArchived = project.isActive === false;
  const segGeo = project.segments?.geospatial === true;
  const segQ = project.segments?.questionnaire !== false;
  const boundaryAppliesTo = project.segments?.boundaryAppliesTo;
  const boundaryQsn = boundaryAppliesTo === 'questionnaire' || boundaryAppliesTo === 'both';

  return (
    <div
      className={`group rounded-xl border bg-white shadow-sm hover:shadow-md transition-all flex flex-col ${
        isArchived ? 'opacity-70 border-slate-200' : 'border-slate-200'
      }`}
    >
      <div className="px-4 pt-4 pb-3 flex-1">
        <h3 className="text-sm font-bold text-slate-800 leading-snug line-clamp-2" title={project.name}>
          {project.name}
        </h3>
        <p className="mt-1.5 text-xs text-slate-500 truncate">
          {[project.code, project.description].filter(Boolean).join(' · ') || '—'}
        </p>
        <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 text-sm text-slate-700">
            <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Survey types</p>
            <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
              <span className="inline-flex items-center gap-2"><MapPin size={14} /> Map survey</span>
              <input
                type="checkbox"
                checked={segGeo}
                disabled={busy || isArchived}
                onChange={(e) => {
                  const geospatial = e.target.checked;
                  void onSegmentsChange({
                    geospatial,
                    ...(geospatial ? { boundaryAppliesTo: 'both' as const } : {}),
                  });
                }}
                className="h-4 w-4 rounded border-slate-300 text-blue-600"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
              <span className="inline-flex items-center gap-2"><ClipboardList size={14} /> Questionnaire{segQ ? ` · ${questionnaireCount}` : ''}</span>
              <input
                type="checkbox"
                checked={segQ}
                disabled={busy || isArchived}
                onChange={(e) => void onSegmentsChange({ questionnaire: e.target.checked })}
                className="h-4 w-4 rounded border-slate-300 text-emerald-600"
              />
            </label>
            {segGeo && segQ && (
              <label className="flex items-center justify-between gap-2 cursor-pointer select-none border-t border-slate-100 pt-2 text-xs text-slate-600">
                <span>Questionnaires only inside assigned zones (+{ASSIGNED_ZONE_BUFFER_METERS} m)</span>
                <input
                  type="checkbox"
                  checked={boundaryQsn}
                  disabled={busy || isArchived}
                  onChange={(e) => {
                    const qsn = e.target.checked;
                    void onSegmentsChange({
                      boundaryAppliesTo: qsn ? 'both' : 'geospatial',
                      questionnaireGeofence: qsn,
                    });
                  }}
                  className="h-4 w-4 shrink-0 rounded border-slate-300 text-cyan-600"
                />
              </label>
            )}
        </div>
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-slate-100 px-4 py-3">
        <button
          onClick={onOpen}
          disabled={isArchived || (!segGeo && !segQ) || busy}
          className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          Open <ChevronRight size={14} />
        </button>
        <div className="flex items-center gap-1">
          {isAdmin && (
            <button
              type="button"
              onClick={onPurgeDatabase}
              disabled={busy}
              aria-label="Delete database"
              title="Delete database"
              className="rounded-lg p-2 text-slate-400 hover:bg-red-50 hover:text-red-600"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

import type { NextFunction, Response } from 'express';
import type { GeosurveyAuthenticatedRequest } from './authMiddleware';
import { pool } from './db';
import { findUserById, type DbUser } from './userStore';

const DEFAULT_PROJECT_ID = 'project_20612601105';

type Dict = Record<string, unknown>;

async function column(sql: string, params: unknown[]): Promise<string[]> {
  const { rows } = await pool.query(sql, params);
  return rows.map((row) => String(row.project_id || DEFAULT_PROJECT_ID));
}

const questionnaireProjects = (ids: string[]) =>
  column('SELECT project_id FROM questionnaires WHERE id = ANY($1::text[])', [ids]);
const responseProjects = (ids: string[]) =>
  column(
    `SELECT q.project_id FROM questionnaire_responses r
     JOIN questionnaires q ON q.id = r.questionnaire_id WHERE r.id = ANY($1::text[])`,
    [ids]
  );
const layerProjects = (ids: string[]) =>
  column('SELECT project_id FROM zone_layers WHERE id = ANY($1::text[])', [ids]);

/** Projects an account belongs to: explicit membership plus anything already assigned. */
export async function projectsOfUser(user: DbUser): Promise<string[]> {
  const fromQuestionnaires = user.assignedQuestionnaireIds.length
    ? await questionnaireProjects(user.assignedQuestionnaireIds)
    : [];
  return [
    ...new Set([
      ...user.projectIds,
      ...user.assignedGeospatialProjectIds,
      ...Object.keys(user.projectZoneAssignments),
      ...Object.keys(user.projectWardAssignments),
      ...Object.keys(user.projectSlumAssignments),
      ...fromQuestionnaires,
    ]),
  ];
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const changed = (before: string[], after: string[]) => [
  ...before.filter((x) => !after.includes(x)),
  ...after.filter((x) => !before.includes(x)),
];

/** A team member may only change an enumerator's assignments inside their own projects. */
async function mayAssign(target: DbUser, patch: Dict, mine: Set<string>): Promise<boolean> {
  if (target.role !== 'enumerator') return false;
  const memberOf = await projectsOfUser(target);
  if (!memberOf.some((id) => mine.has(id))) return false;
  const outside = memberOf.some((id) => !mine.has(id));

  for (const [key, value] of Object.entries(patch)) {
    const before = (target as unknown as Dict)[key];
    if (same(before, value)) continue;
    switch (key) {
      case 'assignedQuestionnaireIds': {
        const ids = changed(list(before), list(value));
        const projects = await questionnaireProjects(ids);
        if (projects.length !== ids.length || !projects.every((id) => mine.has(id))) return false;
        break;
      }
      case 'assignedGeospatialProjectIds':
        if (!changed(list(before), list(value)).every((id) => mine.has(id))) return false;
        break;
      case 'projectZoneAssignments':
      case 'projectZoneBufferMeters':
      case 'projectWardAssignments':
      case 'projectSlumAssignments': {
        const a = (before || {}) as Dict;
        const b = (value || {}) as Dict;
        const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
        if (!keys.filter((k) => !same(a[k], b[k])).every((k) => mine.has(k))) return false;
        break;
      }
      // Older account-wide fields: only safe when the enumerator works nowhere else.
      case 'assignedWardName':
      case 'assignedWardNames':
      case 'assignedZoneValues':
        if (outside) return false;
        break;
      case 'assignedZoneLayerId':
        if (outside) return false;
        if (value && !(await layerProjects([String(value)])).every((id) => mine.has(id))) return false;
        break;
      default:
        // Role, status, email, name, team projects: administrators only.
        return false;
    }
  }
  return true;
}

/**
 * Decide whether a team member may run this request. Anything not listed is refused.
 * Returns false (refuse), 'self' (run as themselves) or 'manage' (run the project action).
 */
async function decide(req: GeosurveyAuthenticatedRequest, mine: Set<string>): Promise<false | 'self' | 'manage'> {
  const me = req.geosurveySession!.user;
  const method = req.method;
  const path = req.path.replace(/\/+$/, '');
  const body = (req.body || {}) as Dict;
  const query = (key: string) => (req.query[key] ? String(req.query[key]).trim() : '');
  // Every target must resolve to one of the member's projects, and none may be missing.
  const own = (ids: string[]) => (ids.length > 0 && ids.every((id) => mine.has(id)) ? 'manage' : false);
  let m: RegExpMatchArray | null;
  const id = () => decodeURIComponent(m![1]);

  if (path === '/geosurvey-projects') return method === 'GET' ? 'self' : false;
  if ((m = path.match(/^\/geosurvey-projects\/([^/]+)\/(segments|survey-layers|map-layer-styles)$/))) {
    return method === 'PATCH' ? own([id()]) : false;
  }

  if (path === '/questionnaires/counts') return method === 'GET' ? 'self' : false;
  if (path === '/questionnaires') {
    if (method === 'GET') {
      if (query('ids')) return own(await questionnaireProjects(query('ids').split(',').filter(Boolean)));
      return query('projectId') ? own([query('projectId')]) : 'self';
    }
    if (method === 'POST') {
      const existing = body.id ? await questionnaireProjects([String(body.id)]) : [];
      return own([String(body.projectId || ''), ...existing]);
    }
    return false;
  }
  if ((m = path.match(/^\/questionnaires\/([^/]+)$/))) {
    const existing = await questionnaireProjects([id()]);
    if (method === 'PUT') return own([String(body.projectId || ''), ...existing]);
    return method === 'DELETE' ? own(existing) : false;
  }

  if (path === '/responses' && method === 'GET') {
    if (query('questionnaireId')) return own(await questionnaireProjects([query('questionnaireId')]));
    return own([query('projectId')].filter(Boolean));
  }
  if (path === '/responses/locations' && method === 'GET') return own([query('projectId')].filter(Boolean));
  if (path === '/responses/export-batch' && method === 'POST') {
    return own(await responseProjects(list(body.ids)));
  }
  if (path === '/responses' && method === 'POST') {
    const existing = body.id ? await responseProjects([String(body.id)]) : [];
    const target = await questionnaireProjects([String(body.questionnaireId || '')]);
    return target.length ? own([...target, ...existing]) : false;
  }
  if ((m = path.match(/^\/responses\/([^/]+)$/))) {
    const existing = await responseProjects([id()]);
    if (method === 'PUT') {
      const target = await questionnaireProjects([String(body.questionnaireId || '')]);
      return target.length ? own([...target, ...existing]) : false;
    }
    return method === 'GET' || method === 'DELETE' ? own(existing) : false;
  }

  const featureProjects = async (ids: string[]) =>
    (await pool.query('SELECT project_id FROM features WHERE id = ANY($1::text[])', [ids])).rows.map((r) =>
      String(r.project_id || '')
    );
  const incomingProject = (item: Dict) =>
    String(item.projectId ?? item.project_id ?? (item.attributes as Dict | undefined)?.projectId ?? '').trim();
  if (path === '/features') {
    if (method === 'GET') return own([query('projectId')].filter(Boolean));
    if (method !== 'POST') return false;
    return own([incomingProject(body), ...(body.id ? await featureProjects([String(body.id)]) : [])]);
  }
  if (path === '/features/bulk' && method === 'POST') {
    const items = (Array.isArray(body.items) ? body.items : []) as Dict[];
    const ids = items.map((item) => String(item.id || '')).filter(Boolean);
    return own([...items.map(incomingProject), ...(await featureProjects(ids))]);
  }
  if (path === '/features/bulk-delete' && method === 'POST') return own(await featureProjects(list(body.ids)));
  if ((m = path.match(/^\/features\/([^/]+)$/))) {
    const existing = await featureProjects([id()]);
    if (method === 'PUT') return own([incomingProject(body), ...existing]);
    return method === 'DELETE' ? own(existing) : false;
  }

  if (path === '/zone-layers' && method === 'GET') return own([query('projectId')].filter(Boolean));
  if (path === '/zone-layers/import' && method === 'POST') {
    const existing = body.id ? await layerProjects([String(body.id)]) : [];
    return own([String(body.projectId || '').trim(), ...existing]);
  }
  if ((m = path.match(/^\/zone-layers\/([^/]+)(\/assign-values)?$/))) {
    if (m[2] && method !== 'GET') return false;
    return ['GET', 'PATCH', 'DELETE'].includes(method) ? own(await layerProjects([id()])) : false;
  }
  if (path === '/zone-polygons' && method === 'GET') {
    const targets = query('layerId') ? await layerProjects([query('layerId')]) : [];
    return own([...targets, query('projectId')].filter(Boolean));
  }

  if (path === '/users' && method === 'GET') return 'manage';
  if (path === '/users/enumerator' && method === 'POST') return own([String(body.projectId || '')]);
  if ((m = path.match(/^\/users\/([^/]+)\/change-password$/))) return id() === me.id ? 'self' : false;
  if ((m = path.match(/^\/users\/([^/]+)$/))) {
    if (id() === me.id) return method === 'GET' || method === 'PATCH' ? 'self' : false;
    if (method !== 'PATCH') return false;
    const target = await findUserById(id());
    return target && (await mayAssign(target, body, mine)) ? 'manage' : false;
  }
  return false;
}

export async function teamAccess(
  req: GeosurveyAuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = req.geosurveySession?.user;
  if (!user || user.role !== 'team') return next();
  try {
    const verdict = user.status === 'approved' ? await decide(req, new Set(user.projectIds)) : false;
    if (!verdict) {
      res.status(403).json({ error: 'You do not have access to this project or action.' });
      return;
    }
    // The existing admin handlers serve the request, now that its target is verified.
    if (verdict === 'manage') req.geosurveySession!.user = { ...user, role: 'admin' };
    req.teamMember = user;
    next();
  } catch (error) {
    console.error('Team access check failed:', error);
    res.status(503).json({ error: 'Could not verify project access. Please retry.' });
  }
}

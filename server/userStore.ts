import { pool } from './db';

export interface DbUser {
  id: string;
  email: string;
  displayName: string;
  mobileNumber?: string;
  role: 'admin' | 'team' | 'enumerator';
  projectIds: string[];
  status: 'pending' | 'approved' | 'rejected';
  landmarkIconScale?: number;
  assignedWardName?: string | null;
  assignedWardNames: string[];
  projectWardAssignments: Record<string, string[]>;
  assignedQuestionnaireIds: string[];
  assignedSlumIds: string[];
  projectSlumAssignments: Record<string, string[]>;
  assignedZoneValues: string[];
  projectZoneAssignments: Record<string, string[]>;
  projectZoneBufferMeters: Record<string, number>;
  assignedZoneLayerId?: string | null;
  assignedGeospatialProjectIds: string[];
  createdAt: string;
  updatedAt: string;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    } catch {
      /* ignore */
    }
  }
  return [];
}

function asStringMap(value: unknown): Record<string, string[]> {
  const raw =
    typeof value === 'string' && value.trim()
      ? (() => {
          try {
            return JSON.parse(value);
          } catch {
            return null;
          }
        })()
      : value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = asStringArray(v);
  }
  return out;
}

function asNumberMap(value: unknown): Record<string, number> {
  const raw = typeof value === 'string' && value.trim() ? (() => { try { return JSON.parse(value); } catch { return null; } })() : value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) out[key] = number;
  }
  return out;
}

function rowToUser(row: Record<string, unknown>): DbUser {
  return {
    id: row.id as string,
    email: row.email as string,
    displayName: (row.display_name as string) || '',
    mobileNumber: (row.mobile_number as string) || undefined,
    role: row.role as DbUser['role'],
    status: row.status as DbUser['status'],
    projectIds: asStringArray(row.project_ids),
    landmarkIconScale: row.landmark_icon_scale as number | undefined,
    assignedWardName: row.assigned_ward_name as string | null | undefined,
    assignedWardNames: asStringArray(row.assigned_ward_names),
    projectWardAssignments: asStringMap(row.project_ward_assignments),
    assignedQuestionnaireIds: asStringArray(row.assigned_questionnaire_ids),
    assignedSlumIds: asStringArray(row.assigned_slum_ids),
    projectSlumAssignments: asStringMap(row.project_slum_assignments),
    assignedZoneValues: asStringArray(row.assigned_zone_values),
    projectZoneAssignments: asStringMap(row.project_zone_assignments),
    projectZoneBufferMeters: asNumberMap(row.project_zone_buffer_meters),
    assignedZoneLayerId: (row.assigned_zone_layer_id as string) || null,
    assignedGeospatialProjectIds: asStringArray(row.assigned_geospatial_project_ids),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export function userToProfile(user: DbUser) {
  return {
    uid: user.id,
    email: user.email,
    displayName: user.displayName,
    mobileNumber: user.mobileNumber,
    role: user.role,
    status: user.status,
    projectIds: user.projectIds,
    landmarkIconScale: user.landmarkIconScale,
    assignedWardName: user.assignedWardName,
    assignedWardNames: user.assignedWardNames,
    projectWardAssignments: user.projectWardAssignments,
    assignedQuestionnaireIds: user.assignedQuestionnaireIds,
    assignedSlumIds: user.assignedSlumIds,
    projectSlumAssignments: user.projectSlumAssignments,
    assignedZoneValues: user.assignedZoneValues,
    projectZoneAssignments: user.projectZoneAssignments,
    projectZoneBufferMeters: user.projectZoneBufferMeters,
    assignedZoneLayerId: user.assignedZoneLayerId,
    assignedGeospatialProjectIds: user.assignedGeospatialProjectIds,
  };
}

const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || 'bipul.paul@eqmscl.com,admin@ccc.gov.bd')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

export function isWhitelistedAdmin(email: string): boolean {
  return ADMIN_EMAILS.has(email.trim().toLowerCase());
}

export async function findUserByEmail(email: string): Promise<DbUser | null> {
  const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function findUserById(id: string): Promise<DbUser | null> {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function listUsers(): Promise<DbUser[]> {
  const { rows } = await pool.query('SELECT * FROM users ORDER BY display_name, email');
  return rows.map(rowToUser);
}

export async function createUser(input: {
  id: string;
  email: string;
  displayName: string;
  mobileNumber?: string;
  role: 'admin' | 'team' | 'enumerator';
  status: 'pending' | 'approved' | 'rejected';
  projectIds?: string[];
}): Promise<DbUser> {
  const email = input.email.trim().toLowerCase();
  const role = isWhitelistedAdmin(email) ? 'admin' : input.role;
  const status = isWhitelistedAdmin(email) ? 'approved' : input.status;
  const { rows } = await pool.query(
    `INSERT INTO users (id, email, display_name, mobile_number, role, status, project_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [input.id, email, input.displayName, input.mobileNumber ?? null, role, status, JSON.stringify(input.projectIds || [])]
  );
  return rowToUser(rows[0]);
}

export async function updateUser(id: string, patch: Partial<DbUser>): Promise<DbUser | null> {
  const existing = await findUserById(id);
  if (!existing) return null;
  // Only apply keys that are explicitly present (ignore undefined) so partial
  // PATCH bodies do not wipe unrelated assignment fields.
  const merged: DbUser = { ...existing, id };
  for (const [key, value] of Object.entries(patch) as [keyof DbUser, DbUser[keyof DbUser]][]) {
    if (value !== undefined) {
      (merged as unknown as Record<string, unknown>)[key as string] = value;
    }
  }
  if (patch.email !== undefined) {
    const newEmail = String(patch.email).trim().toLowerCase();
    if (newEmail !== existing.email) {
      const duplicate = await findUserByEmail(newEmail);
      if (duplicate && duplicate.id !== id) {
        throw new Error('An account with this email address already exists.');
      }
      merged.email = newEmail;
    }
  }

  if (isWhitelistedAdmin(merged.email)) {
    merged.role = 'admin';
    merged.status = 'approved';
  }
  const { rows } = await pool.query(
    `UPDATE users SET
      email = $2, display_name = $3, mobile_number = $4, role = $5, status = $6,
      landmark_icon_scale = $7, assigned_ward_name = $8, assigned_ward_names = $9,
      project_ward_assignments = $10, assigned_questionnaire_ids = $11,
      assigned_slum_ids = $12, project_slum_assignments = $13,
      assigned_zone_values = $14, project_zone_assignments = $15,
      assigned_zone_layer_id = $16,
      assigned_geospatial_project_ids = $17,
      project_zone_buffer_meters = $18, project_ids = $19, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [
      id,
      merged.email,
      merged.displayName,
      merged.mobileNumber ?? null,
      merged.role,
      merged.status,
      merged.landmarkIconScale ?? null,
      merged.assignedWardName ?? null,
      JSON.stringify(merged.assignedWardNames || []),
      JSON.stringify(merged.projectWardAssignments || {}),
      JSON.stringify(merged.assignedQuestionnaireIds || []),
      JSON.stringify(merged.assignedSlumIds || []),
      JSON.stringify(merged.projectSlumAssignments || {}),
      JSON.stringify(merged.assignedZoneValues || []),
      JSON.stringify(merged.projectZoneAssignments || {}),
      merged.assignedZoneLayerId ?? null,
      JSON.stringify(merged.assignedGeospatialProjectIds || []),
      JSON.stringify(merged.projectZoneBufferMeters || {}),
      JSON.stringify(merged.projectIds || []),
    ]
  );
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function isUserBlocked(uid: string, _email?: string): Promise<boolean> {
  const uidCheck = await pool.query('SELECT 1 FROM deleted_users WHERE uid = $1', [uid]);
  return Boolean(uidCheck.rowCount);
}

/** Admin-created or registered accounts explicitly restore a previously tombstoned email. */
export async function clearDeletedEmailBlock(email: string): Promise<void> {
  const emailKey = encodeURIComponent(email.trim().toLowerCase());
  await pool.query('DELETE FROM deleted_user_emails WHERE email_key = $1 OR email = $2', [
    emailKey,
    email.trim().toLowerCase(),
  ]);
}

export async function blockDeletedUser(
  uid: string,
  email: string,
  _deletedBy: string,
  _payload: Record<string, unknown> = {}
): Promise<void> {
  // Clear any tombstone so email can be registered again
  await clearDeletedEmailBlock(email);
  await pool.query('DELETE FROM deleted_users WHERE uid = $1', [uid]);

  // Clean up all user data from PostgreSQL (sessions, reset tokens, credentials, and user record)
  await pool.query('DELETE FROM auth_sessions WHERE user_id = $1', [uid]);
  await pool.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [uid]);
  await pool.query('DELETE FROM user_credentials WHERE user_id = $1', [uid]);
  await pool.query('DELETE FROM users WHERE id = $1', [uid]);
}

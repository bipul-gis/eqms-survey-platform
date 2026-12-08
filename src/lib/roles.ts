/** Admins and team members share the management screens; the server limits team members to their projects. */
export const isManagerRole = (role?: string | null): boolean => role === 'admin' || role === 'team';

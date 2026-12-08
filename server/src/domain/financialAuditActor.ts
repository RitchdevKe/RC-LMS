import type { DatabaseSync } from 'node:sqlite';

export function financialAuditActor(db: DatabaseSync, userId: string) {
  const user = db.prepare('SELECT role, portal FROM users WHERE id=?').get(userId) as
    {role:string; portal:string} | undefined;
  if (!user) throw new Error('Financial action requires an identifiable operator.');
  return user;
}

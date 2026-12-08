// Single parser for the UNIFIED_TEAM_ENABLED rollout flag, shared by the team
// admin routes and the signed identity/team-unit-contacts/v1 read.
export function unifiedTeamEnabled(env) {
  const value = String(env?.UNIFIED_TEAM_ENABLED || '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
}

export const scopes = ['lookup','prepare','submit'];
export function permits(grant, scope) {
  return !!grant && grant.active === true && grant.account_active === true && grant.app_active === true && scopes.includes(scope) && grant.scopes.includes(scope);
}

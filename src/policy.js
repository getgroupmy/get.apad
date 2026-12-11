// personal_data (db/024.sql) runs nothing by itself: with lookup, it releases result fields marked
// personal (src/portal/schema.js, withholdPersonal); without it they are blanked.
export const scopes = ['lookup','prepare','submit','personal_data'];
export function permits(grant, scope) {
  // max_scopes is the client's own limit (db/016.sql). It must be present: a query that forgets to select
  // it denies rather than allows.
  return !!grant && grant.active === true && grant.account_active === true && grant.app_active === true && scopes.includes(scope) && grant.scopes.includes(scope)
    && Array.isArray(grant.max_scopes) && grant.max_scopes.includes(scope)
    // unexpired is computed by the database at query time (db/019.sql); absent means denied.
    && grant.unexpired === true;
}

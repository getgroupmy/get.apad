# iSPKP system map (from the portal's front-end)

Read-only study of the iSPKP web app on 2026-12-10, from the operator's own signed-in session. Sources:
the Angular `main-es2017` bundle the portal serves to every signed-in user, and the requests the page
made during normal use. No endpoint was called to explore it, nothing was submitted, and no personal
data is recorded. See [ISPKP-EVP-FINDINGS.md](ISPKP-EVP-FINDINGS.md) for the Add eVP form itself.

This describes how the portal works. It is not permission to call these endpoints from get.apad:
CLAUDE.md still applies (APAD authorisation first, no live portal operations, no replay).

## Architecture

```
Browser (Angular SPA, ispkp.apad.gov.my/apad/#/...)
  ├── OData API       https://ispkp.apad.gov.my/ispkp/odata/APAD/<Entity>     (portal data, CRUD)
  ├── Integration     PUT https://ispkp.apad.gov.my/iapi/integration           (relay to agencies)
  │      body: { url: "<internal agency URL>", json: {...}, method: "POST" }
  │      └── internal host http://integration.ispkp.gov.my:46908/Prod/ispkp/...
  ├── Entity routes   "/get|put|add|verify/<Name>" mapped to "entity/<module>/<version>/<Name>"
  ├── File upload     /api/file/upload, /file/upload/
  └── FPX payments    ispkp.gov.my/fpx{apad,sabah,sarawak}/{BankList,AERequest,PaymentConfirm,PaymentResponse}
```

- One code base serves three tenants: `ispkp.apad.gov.my` (Peninsular, APAD), `ispkp.lpkpsabah.gov.my`
  and `ispkp.lpkpsarawak.gov.my`. A staging host `stag.ispkp.gov.my` is referenced.
- The browser chooses the internal agency URL and sends it inside the integration request body. The
  `/iapi/integration` gateway forwards it. Agency calls are therefore visible in the browser network log.
- Reference config is cached in localStorage (e.g. `allIBLConfig` with `MaxVehicleYearAllowed`,
  integration-type config).

## External agency integrations (via `/iapi/integration`)

| Path (under the integration host) | Agency | Used for |
| --- | --- | --- |
| `/jpj/4.15/CheckingVehicleInfo` | JPJ | Vehicle lookup by plate (eVP Verify) — fields in the findings doc |
| `/jpj/...` (driver) | JPJ | Driver PSV/permit check (`verifyJPJDriver`; errors: invalid permit, record expired, record not found, server error) |
| `/jpn/post` | JPN | IC validity check (`verifyJPN(ICNumber)`, `IsJpnCheck`; errors `jpncheck` inactive, `jpnchecksystem`) |
| `/ssm/post` | SSM | Company registration |
| `/skm/post` | SKM | Co-operative registration |
| `/ros/4.1/checkorgreg` | ROS | Society/organisation registration |
| `/jpa/govofficerinfo` | JPA | Government officer lookup (`SemakanPenjawatAwam`) |
| `/pdrm/...` | PDRM | Police record checks (`update-response-list`, `view-history-list`) |

Driver eVP flow runs both JPN (IC) and JPJ (PSV) checks, then compares expiry dates.

## Entity API catalogue

237 `entity/<module>/<version>/<Name>` names in the bundle, by module:

| Module / version | Count | Scope |
| --- | --- | --- |
| `mot/17.200.001` | 130 | Core: profiles, companies, licences, applications, IBL/eVP, driver cards, payments |
| `training/17.200.001` | 33 | Training providers and courses |
| `railway/17.200.001` | 19 | Railway licensing and events |
| `crossborder/17.200.001` | 14 | Cross-border vehicles |
| `get/17.200.001` | 10 | Read views |
| `compliance/17.200.001` | 7 | Compliance |
| `motview/17.200.001` | 7 | Read views (e.g. `apiispkpgetvli`, `apiispkpolvli`, `apiispkpgetstk`, `apiispkpactiveolvli`) |
| `Terminal/172.200.001` | 5 | Terminals |
| `Mobile/1.0` | 5 | `IBLDetailsByIC`, `IBLDetailsByVehRegNo`, `DriverCardInfoByIC`, `DriverCardInfoByVehRegNo`, `LandDetailsByVehRegNo` |
| `PDRM/17.200.001` | 3 | Police checks |
| `auth` | 2 | `logintolock`, `logout` |
| `Receipt/17.200.002`, `motv/17.200.001` | 1 each | `PaymentLog`, `VarianceApplication` |

IBL / eVP / driver entities relevant to get.ride:
`IBLApplication`, `IBLConfiguration`, `IBLDriverApplication`, `IBLOperatorLicense`, `IBLEHOLicense`,
`IBLRenewalApplication` (get), `EVPRegistration`, `EVPCancellation`, `EVPDriverDeletion`,
`EPVehicleInformation`, `EPDriverInformation`, `EPVehicleBodyType` (get), `IdentityType` (get),
`VehicleInformation`, `VehicleAgeLimit`, `IspkpLicenseQuota`, `ApplicationQuota`,
`CheckVehicleInPendingApps`, `VehicleInPendingVarianceApp` (verify), `CheckVehicleLicense`,
`DriverCardInfo`, `DriverCardRegInfo`, `DriverCardApplicationCheck`, `DigitalDriverCard`,
`OwnershipTransferType`, `ispkpVehicleLicense`.

OData collections seen: `OdataSpecialVehicle` (queried on every Verify), `odataevpvehciletype`,
`odatavehicleregistration`, `odataDriverInformation`, `odataApplicationSummary`,
`odataapplicationdash`, `ispkpodataapplicationlist`, `odataprofilevehicle`,
`odataDriverCardApplicationCheck`, `odatagetinvoiceinfo`.

## IBL / eVP screens (SPA routes)

`intermediate-business-license`, `ibl-new-application`, `ibl-renew-application`,
`ibl-cancel-application`, `intermediate-business-license/eho-variation/`, `evp-register`
(+`/edit/:id`), `evp-renewal` (+`/edit/:id`), `evp-cancel` (+`/edit/:id`), `evp-driver-register`
(+`/edit/:id`), `evp-driver-deletion` (+`/edit/:id`), `review-pay`, `fpx-review`, `driver`.
87 routes in total.

## eVP registration flow (as built)

1. IBL holder opens eVP Registration (quota from `IspkpLicenseQuota`).
2. Add eVP → Verify plate: `OdataSpecialVehicle` lookup + JPJ `CheckingVehicleInfo` via integration.
3. Operator picks vehicle class, state, owner details and ID type/number.
4. Front-end checks: body type allowed, usage type allowed, vehicle age ≤ `MaxVehicleYearAllowed`,
   not duplicate, not cancelled, owner name matches JPJ.
5. Save → Review Application → Integration Verification (JPN/JPJ identity and driver checks) →
   Declaration → payment (FPX).

## Implications for get.apad
- Everything needed for a vehicle pre-check (make, model, year, body, seats, owner name) comes from
  one JPJ call that only the portal's integration gateway can make. get.apad should collect these
  fields from the operator or an approved APAD/JPJ channel, not by replaying `/iapi/integration`.
- Age, body-type and usage-type rules can be enforced locally from `IBLConfiguration` values once
  captured with APAD's agreement.
- Owner identity and driver PSV checks happen server-side after Save; get.apad should treat them as
  results to reconcile, not as something it can pre-verify.

# iSPKP eVP registration: observed behaviour

Notes from manually walking the iSPKP **Add eVP** form on 2026-12-10, signed in as an operator with
an IBL licence (vehicle class PRIVATE). The operator did the sign-in and all form entry; this records
what the portal did in response. No owner names, addresses, ID numbers, chassis or engine numbers are
kept here.

This is reference material for adapter design. It does not authorise replaying any portal or JPJ
endpoint: CLAUDE.md still applies (APAD authorisation first, no live portal operations, discovered
selectors only).

The test-portal types built from these findings are described in [EVP.md](EVP.md).

## Where it is

IBL → eVP Registration → *Add Information* opens the **Add eVP** dialog.

Left menu steps: IBL, eVP Registration, Review Application, Integration Verification, Declaration.

## Add eVP dialog fields

| Field | Source / behaviour |
| --- | --- |
| Type of Vehicle Class (header) | Prefilled from the IBL licence (e.g. `PRIVATE`). Not from JPJ. |
| Vehicle Reg No. + **Verify** | Runs the JPJ vehicle check (below). On success shows "JPJ check successful". |
| Type of Vehicle Class * | Dropdown, chosen by the operator (see options). |
| Vehicle Body Type | Filled from JPJ `Body_type`, read-only. |
| Seating Capacity | Filled from JPJ `Seating_capacity`, read-only. |
| Operational State | Dropdown. |
| Owner's Name | Filled from JPJ `Owner_name`. Page code has a JPJ name check ("name doesn't match"). |
| Owner's Phone Number | International phone input. |
| Owner's Application Date | Date picker. |
| Owner's Identity Type * | Dropdown (see options). |
| Owner's Identity Number | Free text. |
| Driver's Owner | Checkbox: owner is also the driver. Unticked → driver section with its own checks. |
| Save / Cancel | Save enables once required fields are filled. |

**The Reg No. field locks after Verify.** To check another plate, Cancel and reopen *Add
Information*. Anything unsaved in the dialog is lost.

### Type of Vehicle Class options
- `PERSENDIRIAN MOTOKAR INDIVIDU`
- `PSDN JIP/VAN/ BAS/KVN INDIVIDU`
- `PSDN MOTOKAR SYARIKAT`
- `PSDN JIP/VAN/ BAS/KVN SYARIKAT`

JPJ does not return this value. It is derived from `Body_type` (MKR → MOTOKAR, JIP → JIP/VAN) and
whether the owner is an individual or a company (inferred from the owner; JPJ gives no ID).

### Owner's Identity Type options
- `NO KAD PENGENALAN`
- `NO PERMASTAUTIN TETAP`
- `TENTERA`
- `POLIS`
- `SYARIKAT`

## JPJ vehicle check (Verify)

The browser sends:

```
PUT https://ispkp.apad.gov.my/iapi/integration
{
  "url": "http://integration.ispkp.gov.my:46908/Prod/ispkp/jpj/4.15/CheckingVehicleInfo",
  "json": { "Veh_reg_no": "<plate>", "Branchcode": "APAD" },
  "method": "POST"
}
```

Response fields (flat JSON, all strings unless null):

| Field | Notes |
| --- | --- |
| `Response_code` | `GLB000000I` = success |
| `Veh_reg_no` | Plate as queried |
| `STK_no` | null in all tests |
| `Owner_name` | Registered owner |
| `Owner_address` | Registered address (trailing space) |
| `Vehicle_make` | 3-letter code, e.g. `PRO` = Proton, `MIN` = MINI |
| `Vehicle_model` | Full model string, e.g. `X70 1.8 TGDI PREMIUM X 2WD` |
| `Chassis_no`, `Engine_no` | |
| `Year_made` | e.g. `2020` |
| `Reg_date` | `YYYY-MM-DD` |
| `Veh_status` | `C` in all tests (probably current/active) |
| `Engine_displacement` | cc |
| `Usage_type` | `AB` seen with MKR cars, `AD` with a JIP. Meaning not documented. |
| `Body_type` | e.g. `MKR` (car), `JIP` (jeep/SUV) |
| `Overall_length`, `Overall_width`, `Overall_height`, `R_O_H` | `0` for private cars |
| `Seating_capacity` | |
| `BGK`, `BTT`, `BDM`, `BTM`, `BG1`–`BG12` | Weights / axle weights, `0` for private cars |
| `Inspection_date` | null in all tests |
| `Colour` | Malay code, e.g. `KEL` (kelabu), `BIR` (biru) |

Not in the response: owner IC / ID number, vehicle class or "PRIVATE", road tax or insurance expiry,
blacklist flags, ownership history.

### Sample results (plates omitted)

| Make | Model | Year | cc | Body | Usage |
| --- | --- | --- | --- | --- | --- |
| PRO | X70 1.8 TGDI PREMIUM X 2WD | 2020 | 1799 | JIP | AD |
| PRO | S70 1.5TD FLAGSHIP X | 2026 | 1499 | MKR | AB |
| MIN | COOPER S COUNTRYMAN (F60) | 2019 | 1998 | MKR | AB |

## Owner identity checks

Selecting an identity type and entering a number **sends no request**. Save simply becomes enabled.
The JPN / JPJ identity checks therefore run on Save or in the *Integration Verification* step; this
was not yet observed.

Validation strings in the page bundle point to what is checked: `jpjError`, `jpnError`, `jpncheck`,
`jpjdrivercheck`, `jpjnamecheck` ("name doesn't match"), "JPJ Check mandatory", "JPN Check mandatory",
plus duplicate vehicle, vehicle cancelled, `AgeOver`, `invalidUsageType`, disallowed usage type and
disallowed body type. Maximum vehicle age comes from `MaxVehicleYearAllowed` in the `allIBLConfig`
object the page keeps in localStorage.

## Not-found response

A plate JPJ does not know (tested with a made-up one) returns `Response_code` `VEL000001E` with every
other field null except `Veh_reg_no`. The dialog shows "JPJ validation failed!" under the plate field
and leaves the field editable. The reply took about 20 seconds; found plates took 5 to 10.

## Selectors (observed)

| Element | Selector |
| --- | --- |
| Open dialog | button with text "Add Information" |
| Dialog | `mat-dialog-container` (title "Add eVP") |
| Plate | `input[formcontrolname="vehRegNo"]` |
| Verify | `button.btn_save` with text "Verify" |
| Not-found message | `div.error-message` |
| Cancel | `button.btn_previous` with text "Cancel" |
| Other controls | `formcontrolname`: `type`, `licensetype`, `bodyType`, `seating`, `opState`, `ownerName`, `ownerPhone`, `ownerDate`, `ownerIdentityType`, `ownerIdentityNo` |

These and the response parser are in `src/portal/apad.js` (tests: `test/apad.test.js`).

## Session behaviour (blocks the current worker design)

- Sign-in is user ID + password + Google reCAPTCHA ("I'm not a robot") at `/apad/`. Only a person
  can do it.
- **A page reload signs the operator out.** Reloading a signed-in page left `AccessToken` in
  localStorage but the portal's API calls failed (empty licence data, dashboard counts at 0) and the
  base address showed the sign-in page. A session therefore does not survive a fresh page load.
- The eVP Registration step cannot be opened by address on a fresh load: it needs the licence chosen
  in the IBL step first (dashboard → Intermediation Business Licensing → IBL → eVP Registration).
  In-app navigation (changing the hash without reloading) does work.
- The app has an idle timer (`ng2Idle`, `logoutTime`) and a `multi-login-restrict` route, so one
  account is likely limited to one live session at a time.

Consequence: `src/worker.js` opens a new browser context per job from a stored `storageState`. That
is a fresh page load, so on this portal it would always land on the sign-in page. The live adapter
therefore runs under `src/live.js`: a person signs in once in a window the gateway opened, and the
gateway keeps that one page and runs lookups inside it with in-app navigation only (docs/LIVE.md).

## Click path to eVP Registration (observed, no writes sent)

1. `#/dashboard`: tile `div.cursPoint` with text "Intermediation Business Licensing" → `#/intermediate-business-license`.
2. Tile with text "EVP Registration" (exact, capital EVP) → `#/intermediate-business-license/evp-register`, IBL step.
3. IBL step: a `mat-row` per licence class; the class name is in `mat-cell.mat-column-type`, the
   choice is a `mat-radio-button` in the same row. "Next" (`button.btn_save`) is disabled until one is picked.
4. Next → eVP Registration step with the "Add Information" button.

Signed-in pages have the company selector `mat-select.loginUCls1` in the header; the sign-in page has
`input[type="password"]`. Idle sign-out is 60 minutes (`logoutTime`). Origins the app loads from:
the portal, `www.google.com` and `www.gstatic.com` (reCAPTCHA), `fonts.gstatic.com`, `cdnjs.cloudflare.com`.

## Open questions
- Whether the stored-token failure after reload is by design or a side effect of the multi-login lock.
- What the Save / Integration Verification step sends and returns for the JPN and JPJ identity checks.
- Meanings of `Usage_type` codes and `Veh_status` values other than `C`.

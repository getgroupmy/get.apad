# eVP registration types (test portal only)

Two fixture types let API clients build eVP registration against the shape of the iSPKP **Add eVP**
dialog before any live adapter exists. Their shape comes from the hand-recorded findings in
[ISPKP-EVP-FINDINGS.md](ISPKP-EVP-FINDINGS.md). They run only against the loopback test portal
(`PORTAL_ADAPTER=fixture`) and in sandbox organisations, with made-up data. **Nothing here contacts
APAD, iSPKP or JPJ.** A live adapter still needs APAD authorisation and selectors studied with an
authorised test account (CLAUDE.md, docs/DISCOVERY.md).

Definitions: `src/portal/evp.js`. Fixture pages: `test/fixtures/fake-portal.js` (the test portal's own
pages and selectors, not iSPKP's).

## `fixture.evp_vehicle_check` (lookup)
The JPJ check behind **Verify**. It is the gateway's plate lookup, so the SDK's `lookupVehicleByPlate`
finds it. Its input and output are exactly those of the live portal's Verify reply as parsed by
`src/portal/apad.js`, so a client built against it keeps working once a live adapter exists.

Input `{plate}`: uppercase letters and digits, no spaces (the SDK normalises what people type).

Output: `found`, `plate`, `make` (JPJ code, e.g. `PRO`), `model`, `yearMade`, `registeredOn`, `status`
(JPJ code), `engineCc`, `usageType` (`AB`, `AD`, …; meanings not documented), `bodyType` (`MKR`, `JIP`, …),
`seats`, `colour` (JPJ code), `ownerName`, and one extra field, `classGroup`.
- `ownerName` is personal data (`personal: true`): `null` for clients without the `personal_data`
  permission on the account (docs/API.md, Personal data).
- `classGroup` is derived, not read: `MKR` → `MOTOKAR`, `JIP` → `JIP_VAN`, any other body type → `null`
  (no guess). With whether the owner is an individual or a company, it gives the vehicle class.
- **Left out on purpose:** owner address, chassis and engine numbers. JPJ returns them, but the dialog
  does not need them, so the gateway does not read or return them.
- Like any lookup, the input and result are sealed and deleted after the retention period, and never
  written to the audit or logs.

## `fixture.evp_registration` (submission)
The Add eVP form, for the case where the owner is also the driver. Payload:

| Field | Type |
| --- | --- |
| `vehicleRegNo` | as above |
| `vehicleClass` | one of the four "Type of Vehicle Class" options, exactly as recorded |
| `operationalState` | text (the portal's options are not recorded yet) |
| `ownerName` | must match JPJ's owner name |
| `ownerPhone` | international format, e.g. `+60123456789` |
| `applicationDate` | `YYYY-MM-DD` |
| `ownerIdType` | one of the five "Owner's Identity Type" options, exactly as recorded |
| `ownerIdNumber` | letters, digits and dashes |
| `ownerIsDriver` | must be `true` |

Rules across fields, checked when the draft is created (400 `invalid_payload` with the fields), and
listed as `rules` in `GET /v1/submission-types`:
- a class ending in `SYARIKAT` needs `ownerIdType` `SYARIKAT`, and the `INDIVIDU` classes need a personal
  identity type;
- `ownerIsDriver` must be `true`, because the driver section has not been studied.

It goes through the usual draft, request, approval (two-person if the organisation requires it) and
send steps (docs/SUBMISSIONS.md). The receipt is `{evpReference}`, `EVP-TEST-nnnnn` on the test portal:
the portal's real reference format is not known.

The test portal refuses a registration the way the findings suggest the real one checks it, with its own
reason codes: `jpj_check_failed` (unknown vehicle), `name_mismatch`, `invalid_body_type` (class does not
fit the body type), `duplicate_vehicle`, and `driver_details_required`. In a sandbox, the usual special
values apply (docs/SANDBOX.md).

## Not modelled yet
- The Operational State options, and the driver section when the owner is not the driver.
- What Save and the *Integration Verification* step send and return for the JPN and JPJ identity checks.
- Maximum vehicle age (`MaxVehicleYearAllowed`) and the usage and body types the portal disallows.
- The meanings of `Usage_type` codes and of `Veh_status` values.
- The portal's own selectors and reference format.

## The integration endpoint
In the findings, the browser asks the portal to call JPJ for it, by sending the target URL to
`PUT /iapi/integration`. The gateway must never call that endpoint, or any iSPKP or JPJ endpoint,
directly. A live adapter would click **Verify** in the page as a person does, once APAD has authorised
it. A portal endpoint that requests whatever URL it is sent may be a security weakness on APAD's side;
it is for APAD to assess, through their own channel.

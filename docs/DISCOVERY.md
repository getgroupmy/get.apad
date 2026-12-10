# Portal discovery kit

How a real APAD lookup gets built. CLAUDE.md requires that portal selectors are discovered with an
authorised test account and never invented. This kit records what the portal's pages look like, with
the personal data masked, and turns that into a **draft** adapter for a developer to check and finish.

It is a tool for an operator's own computer. It never runs on the gateway, the gateway never loads its
output, and it does not enable live portal operations.

## Before you start
- You need APAD's authorisation for this gateway and an **authorised test account**. The capture
  command asks for the authorisation reference and stores it with the run. Do not run discovery
  without it, and never with a production operator's account.
- You sign in yourself, in a visible browser. The kit never types portal credentials and never touches
  a CAPTCHA or two-step check: those are yours to complete, as in `npm run reauth`.
- The kit does not click, crawl or submit anything. You browse; it only reads the page you are on when
  you ask it to.

## 1. Capture
```bash
npm run discover -- capture --origin https://portal.example.gov.my --start https://portal.example.gov.my/login --authorisation "APAD ref ..."
```
A browser opens. It can only reach the `--origin` origins (comma-separated, https only). Requests
anywhere else are blocked, through the same guard the worker uses. In the terminal:

| Command | What it does |
| --- | --- |
| `login <name>` | Snapshot the current page as the **sign-in page**. Take it before you sign in. |
| `snap <name>` | Snapshot the current page. Names are lowercase letters, digits and hyphens. |
| `list` | List the snapshots in this run. |
| `quit` | Close the browser. No cookies or storage are kept. |

For a lookup, capture at least: the sign-in page (`login sign-in`), the search page (`snap search`),
a result (`snap found`) and a search that finds nothing (`snap not-found`). Capturing two or three
different results helps you check the selectors hold.

Files go to `discovery/<time>/` (or `--out`), which git ignores. The folder is readable by you only.

### What a snapshot contains
- **Structure**: elements, safe attributes and selectors. Each selector was checked to be unique on
  the live page and is ranked by how stable it is: id, data attribute, name, link target, aria label,
  class, and last a structural path (flagged for review).
- **Forms**: each field's label, type, `maxlength`, `pattern` and selector, the submit button, and
  how many hidden fields the form carries. Field values are never read.
- **Label/value pairs**: `<dt>`/`<dd>`, key/value tables, column headers over the first row, and
  "Label:" cells, each with a masked sample of the value (`999999-99-9999`, `99/99/9999`, `Xxxxx Xxx`).

### What is masked
Masking happens inside the browser, so unmasked text never reaches the terminal or the disk.
- All text is masked (letters become `x`/`X`, digits `9`) **except labels**: `<label>`, `<dt>`,
  `<legend>`, `<caption>`, `<summary>`, column headers, the header cells of key/value tables, submit
  buttons outside menus, and short texts ending in ":". Kept text still has any run of 3+ digits masked.
  Text that repeats a word shown as data on the page is masked whole.
- **Navigation links, headings and the page title are masked**, because they often show the signed-in
  person's name or the record.
- Attribute values are kept only if they look like identifiers and do not repeat a word shown as data.
  For URLs, only the path is kept, with data-like segments replaced by `*`, plus the names of query
  parameters (`/vehicles?plate=*`).
- Dropdown option texts are masked. Add `--keep-options` to keep them, for example when the options
  are a fixed list such as vehicle classes. Only do this on pages where the options are not about people.
- No screenshots, cookies, storage, network logs or frame contents (frames are counted, not entered).
- Every snapshot is checked before it is saved: any unmasked text in it stops the save.

These rules are deliberately cautious, and they can still miss data: for example, a person's name
used as a `<dt>` label, or a lowercase name in a URL path. **Read every file before it leaves your
computer**, and delete runs you no longer need.

## 2. Generate a draft
```bash
npm run discover -- generate discovery/<run> --type apad.vehicle --search search --result found --not-found not-found
```
This step is offline. It writes `discovery/<run>/apad.vehicle/adapter-draft.js` and `REVIEW.md`:
- **Input**: the search form's visible fields. A field labelled like a plate number becomes `plate`,
  following the plate lookup convention (docs/PORTAL.md), so the SDK's `lookupVehicleByPlate` will
  find it. Other fields get a placeholder pattern to tighten.
- **Run**: open the search page, fill the fields, press the form's submit button and wait for the next
  page. The form's hidden fields are sent as the portal set them.
- **Output**: one nullable field for each label/value pair on the result page, plus `found`. Values
  shaped like dates become `date` fields (day/month/year order is flagged for you to confirm).
- **Signed in**: a selector present on every signed-in snapshot and absent from the sign-in page, with
  a sign-out link preferred. **Not found**: a selector present on the not-found page only.
- **REVIEW.md**: every selector with its stability, the masked samples, and a to-do list. It always
  includes deciding which output fields the gateway should return at all, because every returned field
  is personal data that an application receives.

## 3. Replay and test
```bash
npm run discover -- replay discovery/<run>
```
This serves the masked pages on 127.0.0.1, with stand-in characters in place of the masking (`x`→`a`,
`X`→`A`, `9`→`1`), so a draft and its fixture tests can run without the portal. When several snapshots
share a path, `show <name>` chooses which one answers. `test/discovery.test.js` is a worked example: it
captures the test portal, generates a draft plate lookup, and runs it against both the portal and the replay.

## 4. From draft to adapter
1. Work through REVIEW.md with the test account: confirm each selector on several records, replace
   structural paths where the page offers something steadier, and tighten inputs and outputs.
2. Move the lookup into a real adapter in `src/portal/adapters.js`, with fixture tests built from the
   replay pages.
3. Register the adapter only once APAD's authorisation and the authenticated workflow are confirmed.
   Until then `PORTAL_ADAPTER` stays `disabled` in every deployment. (The `apad` adapter's one lookup
   was studied by hand instead: docs/ISPKP-EVP-FINDINGS.md.)

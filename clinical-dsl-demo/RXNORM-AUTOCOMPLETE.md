# Apply a default RxNorm product with Tab

Type an ingredient or brand prefix on a new line in a trusted VS Code workspace. Type `ibu` or `tyl` to search by name alone. To request a particular product strength, type `tyl 500mg` or `aspirin 500 mg` on a new line. The number in this search identifies the strength of the product. Once the local service verifies the product and its source, the editor previews the declaration. Press **Tab** to insert it as editable text. The Medication name comes from the product’s RxNorm ingredients. Existing same-file Plan references follow a renamed declaration.

On the tested catalog release, `tyl` selects Tylenol Regular Strength 325 mg. Entering `tyl 500mg` selects a 500 mg Tylenol tablet. The July 3, 2024 Canadian monograph for Tylenol Extra Strength yields

```text
Medication acetaminophen: dose 500 mg route PO frequency 4-6H PRN strength 500 mg
```

Each field is ordinary editable DSL text. The dose and interval in this example represent one passage for the specified presentation and population. The source passage also sets single-dose and daily limits. [Tylenol monograph, page 14](https://pdf.hres.ca/dpd_pm/00076531.PDF#page=14).

For the aspirin 500 mg oral tablet (RxCUI `198471`, DIN `02150336`), the November 18, 2026 monograph gives a distinct instruction for pain and fever in adults aged 18 and over. Page 57 of the Aspirin Extra Strength patient leaflet gives one or two tablets per dose, with a maximum of eight tablets daily. The draft uses the lower stated dose. The adjacent migraine instructions have a different initial dose. [Aspirin monograph, page 57](https://pdf.hres.ca/dpd_pm/00086743.PDF#page=57).

```text
Medication aspirin: dose 500 mg route PO frequency 4-6H PRN strength 500 mg
```

For the marketed ibuprofen 200 mg tablet (RxCUI `310965`, DIN `02439689`), the draft with the lower of the two labelled tablet counts is

```text
Medication ibuprofen: dose 200 mg route PO frequency 4-6H PRN strength 200 mg
```

The tablet count, interval, as-needed condition and daily ceiling are read together from the selected presentation’s document. [Ibuprofen monograph](https://pdf.hres.ca/dpd_pm/00082918.PDF).

Prefixes of two or more characters are matched case-insensitively. A fresh installation looks up all prefixes in the imported RxNorm and Canadian Drug Product Database catalogs. A strength written in the document filters the candidates even when a workspace has a saved preference. If that strength has no verified match, the user can change the search. A clear match can trigger a first-use download of the English Health Canada monograph. Subsequent previews reuse the verified local PDF. The preview leaves your document unchanged until Tab. To display it, enable `editor.inlineSuggest.enabled`.

Hover over **Product Details** below the medication to see the full RxNorm product name, RxCUI, DIN, release, current order fields and, once the PDF is recorded, its checksum. Click the control to keep those details open. Enable VS Code's `editor.codeLens` setting if the control is hidden. A verified regimen also shows its population, indication when stated, and PDF page in the same workspace. To open the PDF, place the cursor in the medication and run **Clinical DSL: Open Health Canada Product Monograph**.

## Set up the catalog and optional product preferences

Use the matching `scala-testing-lab` checkout with the RxNorm release, Canadian Drug Product Database (DPD) and monographs installed by bootstrap. Start the local terminology service in the Scala checkout:

```sh
sbt "run serve-products 8765"
```

If sbt is installed via the project launcher, use:

```sh
java -Dsbt.supershell=false -Dsbt.log.noformat=true -jar /path/to/sbt-launch.jar "run serve-products 8765"
```

Keep the service running. It connects to local PostgreSQL using the Scala process environment. Configure the Scala project path, tools, database and password in the extension for final resolution. From `clinical-dsl-demo`, run `npm ci`, `npm run langium:generate` and `npm run build` after updating the checkout, then reload the extension development host.

The extension ships with this configuration. Set the release to the one imported locally:

```json
{
  "clinicalDsl.rxnorm.searchEnabled": true,
  "clinicalDsl.rxnorm.searchUrl": "http://127.0.0.1:8765",
  "clinicalDsl.rxnorm.release": "2026-10-05",
  "clinicalDsl.rxnorm.defaultProducts": {}
}
```

The empty preference map is the installation default. A workspace that needs a local shortcut can optionally map a name to an exact `rxcui` and `din`, both strings, and supply `substances` as alternate search terms. The service returns the verified RxNorm ingredients used to name the Medication.

A preference pins a specific Canadian presentation. An existing preferred product such as Tylenol Extra Strength can coexist with newly discovered products. On an empty colon the editor can use a workspace preference marked `default: true`. For a typed prefix the catalog resolves the matching ingredient or brand and checks which presentations are marketed in Canada. With no preference, a uniquely matched family uses the lowest verified marketed strength of a plain, single-ingredient oral tablet when available. Other formulations must resolve uniquely. Where several unrelated marketed ingredients match, type more letters. The bootstrap manifest seeds the cache for a few products. Other prescriptions use the same catalog discovery and monograph lookup. Product Details identifies the actual presentation and downloaded PDF.

## If typing a prefix shows nothing

In the trusted Extension Development Host, open a `.clinical` file, check that the status bar shows **Clinical DSL**, and type `tyl` on an empty line. Put the cursor immediately after the `l`. A first lookup can take a few seconds. Press Tab to accept or to see a catalog connection error. The preview requires both `clinicalDsl.rxnorm.searchEnabled` and `editor.inlineSuggest.enabled`.

To check the native Windows installation independently of VS Code, run this PowerShell command on the machine running Scala. Use the port and release from your settings if they differ.

```powershell
Invoke-RestMethod 'http://127.0.0.1:8765/default-product?release=2026-10-05&q=tyl' -Headers @{'X-Aurora-Client'='vscode'} | Select-Object status, reason
```

A `selected` result confirms that the service found a Canadian product. If the connection is refused, check that the Scala service is running and can reach the PostgreSQL host and port selected at setup. If the response says `Unknown endpoint`, check whether an older Scala process is listening. The bootstrap can start the catalog service for the existing installation. In a container-based installation, run the check inside the runtime hosting the extension and Scala.

## Where the inline values come from

| Field | Source |
| --- | --- |
| `strength` | An unambiguous supported strength for the exact Canadian presentation. |
| `route` | A single Canadian catalog route the DSL can represent, such as oral → `PO`. |
| `dose` and `frequency` | One supported regimen extracted from the verified English product monograph for that presentation. |

The editor fills missing fields and preserves values already entered. When only dose or frequency is present, a draft must agree with that value to fill its counterpart. If the PDF or an applicable regimen is unavailable, supported catalog values can still appear. Unsupported or ambiguous values remain for the clinician to enter. The clinician can review and edit all four fields before final resolution.

## Saving, copying and validating

An existing declaration such as `Medication Dimineata: ace` becomes `Medication acetaminophen:`. The editor updates linked Plan references in the same file. It declines a rename that would break a reference in another file. If `acetaminophen` is already in use, the new order uses an available name such as `acetaminophen_2`. The generated `// @rxnorm` comment stores the declaration name, RxCUI, release, DIN and exact product display. A separate `// @monograph` comment records the matching PDF checksum. Keep both when copying the declaration to preserve its identity across workspaces and preference changes.

Langium checks edits to dose and frequency against the pinned source and marks the affected field. A missing, superseded or unsupported source is reported. Use **Clinical DSL: Open Health Canada Product Monograph** to review the source or a revised PDF for the saved DIN. Changing the RxNorm release requires reapplying and verifying the product against the intended release. Final resolution verifies the exact binding, any supplied product qualifiers and the dose and frequency against the pinned monograph.

The companion bridge exports `productBinding` with `rxcui`, `display` and `release`. A pinned monograph adds `monographSource` with `din` and `sha256` to the mention and uses request schema `3` (`explicit-monograph-v1`). A product-only binding uses schema `2` (`explicit-product-v1`). Unbound documents keep schema `1` (`exact-v1`). Older declarations with inline `product` and `rxcui` remain readable.
